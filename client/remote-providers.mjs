// SPDX-License-Identifier: MPL-2.0
// These operations can take minutes. Their lifetime is bounded by the panel and
// the transport, which already detects stalled connections and lost grants.
const longOperations = new Set(["server.updateProvider", "server.prepareAcpRegistryAgent",
  "server.runStorageCleanup", "server.previewStorageCleanup", "server.getUsageSummary",
  "mcpGateway.servers", "mcpGateway.signIn.complete"]);

export function remoteProviders(channel, notify) {
  const pending = new Map();
  let sequence = 0;
  channel.onmessage = reply => {
    if (reply?.state) notify(reply.state);
    else pending.get(reply?.id)?.(reply);
  };
  channel.onclose = () => {
    for (const finish of pending.values()) finish();
  };
  return {
    close: () => channel.close(),
    request(method, input, proof) {
      return new Promise((resolve, reject) => {
        if (!channel.active) return reject(new Error("Management disconnected."));
        const id = ++sequence;
        const long = longOperations.has(method) ||
          (input?.refresh && (method === "getUsageLimits" || method === "listProviders"));
        const timer = long ? undefined : setTimeout(finish, 45_000);
        function finish(reply) {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          if (!reply || reply.error) reject(Object.assign(new Error("Provider request failed."), { code: reply?.code }));
          else resolve(reply.value);
        }
        pending.set(id, finish);
        channel.recordUse?.();
        channel.send({ id, method, input, ...(proof && { proof }) }).catch(() => finish());
      });
    },
  };
}

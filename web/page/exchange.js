// SPDX-License-Identifier: MPL-2.0
const piece = 48 * 1024;
const maxFile = 50 * 1024 * 1024;
const failure = (status, message) => Object.assign(new Error(message), { status });

// One request covers the metadata and the ordered bodies of all attachments.
// Only the final RPC result confirms dispatch. A file acknowledgement never does.
export function binaryExchange(channel) {
  let next = 0;
  const pending = new Map();
  channel.onmessage = reply => pending.get(reply.request)?.finish(reply);
  channel.onbinary = (id, bytes) => pending.get(id)?.write(bytes);
  channel.onclose = () => {
    for (const request of pending.values()) request.finish();
  };
  return (action, data, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request = ++next;
    const method = action === "call" && data.method;
    const download = ["previewFile", "openFile", "openSaved"].includes(method);
    const files = (method === "send" || method === "respond") && data.params.files;
    const parts = [];
    let size = 0;
    function abort() {
      if (!pending.has(request)) return;
      void channel.send({ request, abort: true }).catch(() => {});
      finish();
    }
    function write(bytes) {
      if (!download || !bytes.length || bytes.length > piece || (size += bytes.length) > maxFile) return abort();
      parts.push(bytes);
    }
    function finish(reply) {
      if (!pending.delete(request)) return;
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      if (!reply && action === "call") return reject(failure(503,
        "No confirmation received. Check the conversation before repeating this action."));
      if (!reply) return reject(action === "poll" ? failure(410, "Reopen this conversation.") :
        failure(503, "This computer is offline. Try again when it reconnects."));
      if (reply.status !== 200) return reject(failure(reply.status, reply.error || "Couldn’t complete the request."));
      const { value } = reply;
      if (!download) return resolve(value);
      if (value?.size !== size) return reject(failure(502, "Incomplete attachment."));
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      // Inline previews use the same local bridge as the native client.
      resolve(method === "previewFile" ? { ...value, base64: bytes.toBase64() } : { ...value, bytes });
    }
    async function send() {
      if (files?.length) {
        const metadata = files.map(({ name, mime, file }) => ({ name, mime, size: file.size }));
        data = { ...data, params: { ...data.params, files: metadata } };
      }
      await channel.send({ request, action, data });
      if (!files) return;
      for (const { file } of files) {
        for (let i = 0; i < file.size; i += piece) {
          if (!pending.has(request)) return;
          const bytes = new Uint8Array(await file.slice(i, i + piece).arrayBuffer());
          if (!pending.has(request)) return;
          await channel.sendBinary(request, bytes);
        }
        if (!pending.has(request)) return;
        await channel.send({ request, end: true });
      }
    }
    pending.set(request, { finish, write });
    signal?.addEventListener("abort", abort, { once: true });
    void send().catch(abort);
  });
}

export function searchResults(results, current, hasContact) {
  const visible = new Set(current.threads.map(row => JSON.stringify([row.environmentId, row.threadId])));
  let partial = results.partial || (!current.home && hasContact);
  const hits = [];
  for (const result of results.values) {
    if (result.host.request !== result.request || result.host.session !== result.session) {
      partial = true;
      continue;
    }
    const { host, value } = result;
    partial ||= !!value.partial;
    for (const hit of value.hits) {
      const { environmentId, threadId } = hit.ref;
      if (host.route.service === "tet") {
        if (current.split === host.route.host && hit.contact) hits.push(hit);
      } else if (!hit.contact && hit.ref.source === "seszat" &&
          host.nav.threads.some(row => row.threadId === threadId && row.environmentId === environmentId) &&
          visible.has(JSON.stringify([environmentId, threadId]))) hits.push(hit);
    }
  }
  return { hits, partial };
}

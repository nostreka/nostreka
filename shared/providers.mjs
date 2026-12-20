// SPDX-License-Identifier: MPL-2.0
import { PROVIDER_DISPLAY_NAMES } from "@seszat/contracts";
import { createSeszatClient } from "@seszat/sdk";
import { requireManagement } from "./seszat.mjs";

function check(valid) {
  if (!valid) throw new Error("Invalid provider request.");
}

function providerRow({ instanceId, driver, displayName, enabled, installed, auth, status, availability, usageLimits, setup }) {
  const url = URL.parse(auth.endpoint);
  const origin = url && ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  return {
    instanceId, driver, enabled, installed, status, availability, origin,
    displayName: displayName && displayName !== instanceId ? displayName : PROVIDER_DISPLAY_NAMES[driver] ?? instanceId,
    auth: { status: auth.status, canLogout: auth.canLogout, canAuthenticate: setup?.canAuthenticate === true },
    usageLimits: usageLimits && {
      zeroSpendCap: usageLimits.zeroSpendCap,
      needsUsageAccess: usageLimits.needsUsageAccess,
      unavailable: usageLimits.unavailable ? { reason: usageLimits.unavailable.reason } : undefined,
      windows: usageLimits.windows.map(({ label, usedPercent, exhausted, resetsAt }) =>
        ({ label, usedPercent, exhausted, resetsAt })),
    },
  };
}

// A manager owns one sign-in at a time. Settings and saved credentials never leave this process.
export function providerManager(client, notify, local = false) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const rpc = (method, input) => client.rpc(method, input, signal);
  let subscription, flow, starting;
  const active = state => state.flowId && ["starting", "waiting", "verifying"].includes(state.phase);
  function observe(state) {
    if (flow && state.flowId === flow.flowId && !active(state)) flow = null;
    return state;
  }
  async function cancelFlow() {
    if (starting) await starting.catch(() => {});
    const owned = flow;
    flow = null;
    if (owned) await client.rpc("provider.auth.cancel", owned, AbortSignal.timeout(3000)).catch(() => {});
  }
  async function watch(instanceId, watchSignal) {
    try {
      for await (const state of client.subscribe("provider.auth.subscribe", { instanceId }, { signal: watchSignal })) {
        if (watchSignal.aborted) return;
        await notify(observe(state));
      }
    } catch { /* A closed or broken stream needs a fresh subscription. */ }
    if (watchSignal.aborted) return;
    await cancelFlow();
    if (watchSignal.aborted) return;
    subscription = null;
    await notify({ instanceId, phase: "failed" });
  }
  async function request(method, input = {}) {
    signal.throwIfAborted();
    const { instanceId, enabled, refresh, flowId, interactionId, response, methodId, callbackUrl } = input;
    if (method === "listProviders") {
      check(refresh === undefined || typeof refresh === "boolean");
      const config = refresh ? await rpc("server.refreshProviders", { fresh: true }) : await rpc("server.getConfig", {});
      return config.providers.map(providerRow);
    }
    check(typeof instanceId === "string" && instanceId.trim() && Object.hasOwn(input, "instanceId"));
    switch (method) {
      case "setProviderEnabled": {
        check(typeof enabled === "boolean" && Object.keys(input).length === 2);
        const { providers, settings } = await rpc("server.getConfig", {});
        const row = providers.find(p => p.instanceId === instanceId);
        check(row);
        const previous = Object.hasOwn(settings.providerInstances, instanceId) ?
          settings.providerInstances[instanceId] : { driver: row.driver };
        check(previous.driver === row.driver);
        signal.throwIfAborted();
        await rpc("server.updateSettings", { patch: {}, providerInstanceMutation: {
          operation: "upsert", instanceId, instance: { ...previous, enabled },
        } });
        return true;
      }
      case "provider.auth.subscribe": {
        check(!flow && !starting);
        subscription?.abort();
        subscription = new AbortController();
        const watchSignal = AbortSignal.any([signal, subscription.signal]);
        void watch(instanceId, watchSignal).catch(() => {});
        return true;
      }
      case "provider.auth.start":
        check(!flow && !starting);
        // Keep the start reply until close can cancel even a just-created flow.
        starting = client.rpc(method, { instanceId, ...(methodId !== undefined && { methodId }),
          callbackMode: local ? "server" : "client" },
          AbortSignal.timeout(15000)).then(state => {
            if (active(state)) flow = { instanceId, flowId: state.flowId };
            return state;
          });
        try { return await starting; } finally { starting = null; }
      case "provider.auth.logout":
        check(!flow && !starting);
        return rpc(method, { instanceId });
      case "provider.auth.cancel":
        check(flow && flow.instanceId === instanceId && flow.flowId === flowId);
        try { return await rpc(method, { instanceId, flowId }); }
        finally {
          if (flow?.instanceId === instanceId && flow.flowId === flowId) flow = null;
        }
      case "provider.auth.respond":
      case "provider.auth.complete":
        check(flow && flow.instanceId === instanceId && flow.flowId === flowId);
        return observe(await rpc(method, { instanceId, flowId,
          ...(method === "provider.auth.respond" && { interactionId, response }),
          ...(method === "provider.auth.complete" && { callbackUrl }),
        }));
      default: throw new Error("Unknown provider action.");
    }
  }
  return {
    request,
    async close() {
      lifetime.abort();
      await cancelFlow();
      await client.close();
    },
  };
}

export async function openProviders(host, notify, signal, local = false) {
  const client = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: host.environmentId,
    reconnect: { enabled: false } });
  try {
    await client.connect();
    await requireManagement({ ...host, client }, signal);
    signal.throwIfAborted();
    return providerManager(client, notify, local);
  } catch {
    await client.close();
    throw new Error("Provider management unavailable.");
  }
}

// The management channel carries `{ id, method, input }` and answers `{ id, value }` or
// `{ id, error: true }`, plus `{ state }` sign-in notifications. Provider methods are
// `listProviders`, `setProviderEnabled` and `provider.auth.*` above. A registered host
// also serves `hostUpdate.status`, `hostUpdate.now` and `hostUpdate.rollback` through
// `hostUpdate` (connect/updates.mjs), each with an empty input; see HOST.md.
export async function serveProviders(channel, host, current, release, hostUpdate) {
  const stop = new AbortController();
  let manager;
  channel.onclose = () => {
    stop.abort();
    void Promise.resolve(manager?.close()).catch(() => {}).finally(release);
  };
  async function send(value) {
    if (!current()) return channel.close();
    await channel.send(value).catch(() => channel.close());
  }
  manager = await openProviders(host, state => send({ state }), stop.signal);
  if (!current()) return channel.close();
  channel.onmessage = async message => {
    if (!current() || !Number.isSafeInteger(message?.id)) return channel.close();
    const { id, method, input } = message;
    try {
      const value = hostUpdate && typeof method === "string" && method.startsWith("hostUpdate.")
        ? await hostUpdate(method, input) : await manager.request(method, input);
      await send({ id, value });
    } catch { await send({ id, error: true }); }
  };
}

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
    request(method, input) {
      return new Promise((resolve, reject) => {
        if (!channel.active) return reject(new Error("Management disconnected."));
        const id = ++sequence;
        const timer = setTimeout(() => channel.close(), 45000);
        pending.set(id, reply => {
          clearTimeout(timer);
          pending.delete(id);
          if (!reply || reply.error) reject(new Error("Provider request failed."));
          else resolve(reply.value);
        });
        channel.send({ id, method, input }).catch(() => channel.close());
      });
    },
  };
}

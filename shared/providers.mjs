// SPDX-License-Identifier: MPL-2.0
import { PROVIDER_DISPLAY_NAMES } from "@seszat/contracts";
import { createSeszatClient } from "@seszat/sdk";
import { voice } from "./dictation.mjs";
import { hostManagement } from "./management.mjs";
import { requireManagement, usageSocket } from "./seszat.mjs";

function check(valid) {
  if (!valid) throw new Error("Invalid provider request.");
}

// Engine messages can name private paths, accounts and raw errors, so only a known reason leaves the host.
const problems = [
  ["checking", /has not been checked in this session yet|^Checking /],
  ["keychain", /could not read its local credentials from the macOS Keychain/],
  ["credentials", /could not read its local credentials/],
  ["tokenSharing", /token sharing is disabled/],
  ["path", /Make sure the configured executable exists/],
  ["plan", /needs a paid plan/],
  ["server", /reach the configured .* server|connect to the configured .* server/],
  ["blocked", /^macOS (is blocking|killed)/],
  ["timeout", /timed out|did not respond/i],
  ["failed", /failed to (run|execute)|probe failed|failed while checking|could not complete its local health check/i],
  ["unverified", /Could not (verify|confirm) .*(authentication|sign-in)|login state could not be determined|access is not checked yet|^Antigravity is installed\. Connect/],
];

function providerProblem({ enabled, availability, status, message, auth }) {
  if (!enabled || availability === "unavailable" || !["error", "warning"].includes(status)) return undefined;
  if (auth.action) return "unverified";
  return problems.find(([, pattern]) => pattern.test(message))?.[0] ?? "unknown";
}

function providerRow(provider) {
  const { instanceId, driver, displayName, enabled, installed, auth, status, availability, usageLimits, setup,
    version, installedVersion, versionAdvisory, updateState, applicationOnly, mcpStartupFailures, usageAccounts } = provider;
  const url = URL.parse(auth.endpoint);
  const origin = url && ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  return {
    instanceId, driver, enabled, installed, status, availability, origin, version, installedVersion,
    applicationOnly, mcpStartupFailures, usageAccounts, problem: providerProblem(provider),
    setup: setup && { canInstall: setup.canInstall, documentationUrl: setup.documentationUrl },
    versionAdvisory: versionAdvisory && { status: versionAdvisory.status, canUpdate: versionAdvisory.canUpdate,
      latestVersion: versionAdvisory.latestVersion, currentVersion: versionAdvisory.currentVersion },
    updateState: updateState && { status: updateState.status, message: updateState.message },
    displayName: displayName && displayName !== instanceId ? displayName : PROVIDER_DISPLAY_NAMES[driver] ?? instanceId,
    auth: { status: auth.status, action: auth.action, canLogout: auth.canLogout, canAuthenticate: setup?.canAuthenticate === true },
    usageLimits: usageLimits && {
      checkedAt: usageLimits.checkedAt,
      resetCredits: driver === "codex" ? usageLimits.resetCredits : undefined,
      zeroSpendCap: usageLimits.zeroSpendCap,
      needsUsageAccess: usageLimits.needsUsageAccess,
      unavailable: usageLimits.unavailable ? { reason: usageLimits.unavailable.reason } : undefined,
      windows: usageLimits.windows.map(({ label, usedPercent, exhausted, resetsAt }) =>
        ({ label, usedPercent, exhausted, resetsAt })),
    },
  };
}

const providerMethods = ["listProviders", "provider.auth.subscribe", "provider.auth.start",
  "provider.auth.logout", "provider.auth.cancel", "provider.auth.respond", "provider.auth.complete"];

// A manager owns one sign-in at a time. The raw settings and engine session stay on the host.
export function providerManager(client, notify, options = {}) {
  const { local, legacy, verify } = options;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const challenge = verify && crypto.randomUUID();
  const critical = method => method.startsWith("provider.auth.") || method === "server.acceptAcpRegistryUrlAuth";
  const auth = new AbortController();
  const authSignal = AbortSignal.any([signal, auth.signal]);
  let until, timer;
  const rpc = (method, input) => client.rpc(method, input, critical(method) ? authSignal : signal);
  const management = hostManagement(client, rpc, signal, providerRow, options);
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
  function expire() {
    if (auth.signal.aborted) return;
    auth.abort();
    void cancelFlow();
  }
  function requireWindow() {
    if (until && Date.now() >= until) expire();
    if (!until || auth.signal.aborted) throw Object.assign(new Error("Unlock Fleet again."), { code: "passphrase" });
  }
  async function watch(instanceId, watchSignal) {
    try {
      for await (const state of client.subscribe("provider.auth.subscribe", { instanceId }, { signal: watchSignal })) {
        if (watchSignal.aborted) return;
        if (verify) requireWindow();
        await notify(observe(state));
      }
    } catch { /* A closed or broken stream needs a fresh subscription. */ }
    if (watchSignal.aborted) return;
    await cancelFlow();
    if (watchSignal.aborted) return;
    subscription = null;
    await notify({ instanceId, phase: "failed" });
  }
  async function request(method, input = {}, proof) {
    signal.throwIfAborted();
    if (method === "capabilities") {
      check(!Object.keys(input).length);
      if (verify && proof !== undefined) {
        check(!until && typeof proof === "string");
        const deadline = await verify(challenge, proof);
        signal.throwIfAborted();
        const now = Date.now();
        check(!until && Number.isSafeInteger(deadline) && deadline > now);
        until = Math.min(deadline, now + 30 * 60_000);
        timer = setTimeout(expire, until - now);
      }
      return { methods: ["capabilities", ...providerMethods, ...(legacy ? ["setProviderEnabled"] : await management.available())],
        ...(verify && (until ? { criticalUntil: until } : { challenge })),
        settingsKeys: legacy ? [] : management.settingsKeys };
    }
    if (verify && critical(method)) requireWindow();
    if (!providerMethods.includes(method)) {
      check(!legacy || method === "setProviderEnabled");
      return management.request(method, input);
    }
    const { instanceId, refresh, flowId, interactionId, response, methodId, callbackUrl } = input;
    if (method === "listProviders") {
      check(Object.keys(input).every(k => k === "refresh") && (refresh === undefined || typeof refresh === "boolean"));
      const config = refresh ? await rpc("server.refreshProviders", { fresh: true }) : await rpc("server.getConfig", {});
      return config.providers.map(providerRow);
    }
    check(typeof instanceId === "string" && instanceId.trim() && Object.hasOwn(input, "instanceId"));
    switch (method) {
      case "provider.auth.subscribe": {
        check(!flow && !starting);
        subscription?.abort();
        subscription = new AbortController();
        const watchSignal = AbortSignal.any([authSignal, subscription.signal]);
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
        try {
          const state = await starting;
          if (verify) requireWindow();
          return state;
        } finally { starting = null; }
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
      clearTimeout(timer);
      lifetime.abort();
      await cancelFlow();
      await client.close();
    },
  };
}

export async function openProviders(host, notify, signal, options = {}) {
  const client = createSeszatClient({
    url: host.url, auth: host.auth, expectedEnvironmentId: host.environmentId,
    webSocketConstructor: usageSocket(),
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    await requireManagement({ ...host, client }, signal, options.legacy);
    signal.throwIfAborted();
    return providerManager(client, notify, { ...options, voice: voice(host) });
  } catch {
    await client.close();
    throw new Error("Provider management unavailable.");
  }
}

// The management channel carries `{ id, method, input }` and answers `{ id, value }` or
// `{ id, error: true }`, plus `{ state }` sign-in notifications. Provider methods are
// `listProviders`, `setProviderEnabled` and `provider.auth.*` above. A registered host
// also serves `hostUpdate.status`, `hostUpdate.now` and `hostUpdate.rollback` through
// `hostUpdate` (connect/updates.mjs), each with an empty input, and `addons.list` and
// `addons.set` through `hostAddons` (connect/addons.mjs); see HOST.md.
export async function serveProviders(channel, host, current, release, { hostUpdate, hostAddons, verify, answerLink }) {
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
  manager = await openProviders(host, state => send({ state }), stop.signal, { verify, answerLink });
  if (!current()) return channel.close();
  channel.onmessage = async message => {
    if (!current() || !Number.isSafeInteger(message?.id)) return channel.close();
    const { id, method, input } = message;
    try {
      const operation = typeof method !== "string" ? undefined
        : method.startsWith("hostUpdate.") ? hostUpdate : method.startsWith("addons.") ? hostAddons : undefined;
      const value = operation ? await operation(method, input) : await manager.request(method, input, message.proof);
      if (method === "capabilities" && hostUpdate) {
        value.methods.push("hostUpdate.status", "hostUpdate.now", "hostUpdate.rollback");
      }
      if (method === "capabilities" && hostAddons) value.methods.push("addons.list", "addons.set");
      await send({ id, value });
    } catch (error) {
      await send({ id, error: true, ...(error?.code === "passphrase" && { code: "passphrase" }) });
    }
  };
}

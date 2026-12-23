// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { granted } from "../shared/seszat.mjs";
import { viewer } from "./hosts.mjs";
import { PROVIDER_DISPLAY_NAMES, WS_METHODS } from "@seszat/contracts";

// Take one snapshot only while the page is open. The ordinary SDK subscription
// omits hubs and HTTP sources. Older hosts may never send this event.
async function snapshot(client, signal) {
  let providers;
  for await (const event of client.subscribe(WS_METHODS.subscribeServerConfig,
    { usageLimitSources: true, omitKeybindings: true }, { signal })) {
    if (event.type === "snapshot") providers = event.config.providers;
    if (event.type === "usageLimitSourcesUpdated") return { providers, sources: event.payload.sources };
  }
  throw new Error("Missing usage sources.");
}

function hubKey(source, environmentId) {
  const host = URL.parse(source.endpoint)?.hostname;
  return !host || /^(?:127\.|0\.0\.0\.0$|\[::1?\]$)|(?:^|\.)localhost\.?$/i.test(host)
    ? [environmentId, source.id] : source.endpoint;
}

// Only the equalities matter to the view. Never pass credential fingerprints,
// hub endpoints, settings or credit IDs to a conversation client.
export async function readLimits(hosts, signal) {
  // Connect answers separately on each computer, so IDs must compare across replies.
  const identity = parts => createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
  return Promise.all([...hosts.values()].filter(granted).map(async host => {
    const { client, name, environmentId, config, controller } = host;
    const info = { name, environmentId };
    if (!host.ready || !config) return { ...info, offline: true };
    const guest = viewer(host);
    const scope = AbortSignal.any([controller.signal, AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
    const [state, reports] = await Promise.all([
      config.environment.capabilities.threadModelRouting
        ? client.rpc(WS_METHODS.serverGetModelRoutingState, {}, scope).catch(() => null) : null,
      guest ? null : snapshot(client, scope).catch(() => null),
    ]);
    if (!granted(host) || controller.signal.aborted || !host.ready || hosts.get(environmentId) !== host) return { ...info, offline: true };
    const pools = (state?.pools ?? []).filter(p => p.published).map(({ poolId, known, windows }) =>
      ({ poolId, known, windows, stale: state.poolBudgetFresh === false }));
    if (guest || viewer(host)) return { ...info, pools, update: !state };
    const accounts = [], missing = [];
    function add(driver, label, email, workspaceId, limits, fallback, source, plan) {
      const login = email?.trim().toLowerCase();
      const id = login ? ["email", login] : limits.credentialFingerprint
        ? ["credential", limits.credentialFingerprint] : fallback;
      accounts.push({ identity: identity([driver, id]), workspace: workspaceId && identity([driver, workspaceId]),
        driver, provider: PROVIDER_DISPLAY_NAMES[driver] ?? driver, label: email || label, plan, source,
        checkedAt: limits.checkedAt, windows: limits.windows, unavailable: !!limits.unavailable,
        zeroSpendCap: limits.zeroSpendCap });
    }
    for (const p of reports?.providers ?? config.providers) {
      if (!p.enabled || !p.installed || p.applicationOnly) continue;
      const limits = p.usageLimits;
      if (limits && !limits.needsUsageAccess && limits.unavailable?.reason !== "unsupported") {
        add(p.driver, p.displayName || p.instanceId, p.auth.email, p.auth.workspaceId, limits,
          [environmentId, p.instanceId]);
      }
      for (const a of p.usageAccounts ?? []) {
        add(p.driver, a.label, null, null, a.usageLimits, ["runtime", a.id]);
      }
    }
    for (const s of reports?.sources ?? []) {
      if (s.error || (!s.accounts.length && !s.quotaAccounts?.length)) missing.push(s.label);
      for (const driver of s.unreadProviders ?? []) missing.push(s.label + " · " + driver);
      for (const a of s.accounts) {
        add(a.driver, a.id.replace(/\.json$/i, ""), a.email, a.workspaceId, a.usageLimits,
          [hubKey(s, environmentId), a.id], s.label, a.plan);
      }
      for (const a of s.quotaAccounts ?? []) {
        add("http", a.label, null, null, { windows: a.windows, checkedAt: s.checkedAt },
          [hubKey(s, environmentId), a.id], s.label);
      }
    }
    return { ...info, pools, accounts, missing, update: !state || !reports };
  }));
}

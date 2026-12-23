// SPDX-License-Identifier: MPL-2.0
const time = value => Date.parse(value) || 0;
const byRemaining = (a, b) => (a.remaining ?? Infinity) - (b.remaining ?? Infinity);

// A failed hub probe can retain its previous snapshot. Hide readings older
// than three default provider polls, and never predict what a reset restored.
function reading(window, stale, unavailable, now) {
  stale ||= !!window.resetsAt && time(window.resetsAt) <= now;
  const left = window.exhausted ? 0 : window.remainingPercent ??
    (Number.isFinite(window.usedPercent) ? 100 - window.usedPercent : null);
  const remaining = !stale && !unavailable && Number.isFinite(left) ? Math.max(0, Math.min(100, left)) : null;
  return { ...window, remaining, stale };
}

export function collectLimits(hosts, now = Date.now()) {
  const pools = new Map(), accounts = new Map(), workspaces = new Map();
  const stale = a => now - time(a.checkedAt) > 15 * 60_000;
  function prefer(a, b) {
    const current = row => !row.unavailable && !stale(row);
    if (current(a) !== current(b)) return current(a);
    if (!!a.source !== !!b.source) return !!a.source;
    return time(a.checkedAt) > time(b.checkedAt);
  }
  for (const host of hosts) {
    for (const { identity, workspace } of host.accounts ?? []) {
      if (!workspace) continue;
      const previous = workspaces.get(identity);
      workspaces.set(identity, previous === undefined || previous === workspace ? workspace : null);
    }
  }
  for (const host of hosts) {
    for (const pool of host.pools ?? []) {
      const group = pools.get(pool.poolId) ?? { name: pool.poolId, hosts: new Set(), windows: new Map() };
      pools.set(pool.poolId, group);
      group.hosts.add(host.name);
      for (const w of pool.windows) {
        const key = JSON.stringify([w.windowId, w.model]);
        const old = group.windows.get(key);
        // Pool.known describes ranking headroom. Even an unranked pool can
        // have a fresh session window or an explicit refusal.
        const row = reading(w, pool.stale || w.stale, w.state === "unknown" || (!w.state && !pool.known), now);
        if (!old || (old.remaining === null && row.remaining !== null) ||
            (old.remaining === null) === (row.remaining === null) && time(w.observedAt) > time(old.observedAt)) {
          group.windows.set(key, row);
        }
      }
    }
    for (const [index, a] of (host.accounts ?? []).entries()) {
      // Only infer a missing workspace when the login identifies exactly one.
      const workspace = a.workspace ?? workspaces.get(a.identity);
      const key = JSON.stringify([a.identity, workspace === null ? [host.environmentId, index] : workspace]);
      let item = accounts.get(key);
      if (!item) {
        item = { hosts: new Set(), account: a };
        accounts.set(key, item);
      }
      item.hosts.add(host.name);
      if (prefer(a, item.account)) item.account = a;
    }
  }
  function sorted(groups) {
    return groups.map(g => ({ ...g, hosts: [...g.hosts], windows: [...g.windows.values()].sort(byRemaining) }))
      .sort((a, b) => byRemaining(a.windows[0] ?? {}, b.windows[0] ?? {}));
  }
  return {
    pools: sorted([...pools.values()]),
    accounts: sorted([...accounts.values()].map(({ hosts, account: a }) => {
      return { ...a, hosts, windows: a.windows.map(w => reading(w, stale(a), a.unavailable, now)) };
    })),
  };
}

const day = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
  String(date.getDate()).padStart(2, "0")].join("-");

export function usageRange(days, end = new Date()) {
  const start = new Date(end);
  if (days === 1) start.setTime(end.getTime() - 86400000);
  else start.setDate(end.getDate() - days + 1);
  return { sinceDay: day(start), untilDay: day(end), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    awaitRefresh: true, ...(days === 1 && { resolution: "hour", sinceTime: start.toISOString(), untilTime: end.toISOString() }) };
}

function add(row, bucket) {
  const totals = bucket.totals;
  row.cost += bucket.costUsd;
  row.tokens += totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens + totals.outputTokens;
  row.unpriced ||= bucket.unpricedRecords > 0;
}

const total = label => ({ label, tokens: 0, cost: 0, unpriced: false });
function model(map, bucket) {
  if (!map.has(bucket.model)) map.set(bucket.model, total(bucket.model));
  add(map.get(bucket.model), bucket);
}

export function usageTotals(summaries, range) {
  const seen = new Set(), models = new Map(), periods = new Map(), sum = total();
  const hourly = range.resolution === "hour";
  const date = new Date(range.sinceTime ?? range.sinceDay + "T12:00:00");
  while (hourly ? date.toISOString() < range.untilTime : day(date) <= range.untilDay) {
    const key = hourly ? date.toISOString() : day(date);
    periods.set(key, { ...total(key), models: new Map() });
    if (hourly) date.setTime(date.getTime() + 3600000);
    else date.setDate(date.getDate() + 1);
  }
  // The same transcript directory can be mounted on several computers.
  for (const { buckets, sources } of summaries) {
    const duplicates = new Set();
    for (const { fingerprint: f, status } of sources) {
      if (status === "missing" || status === "failed") continue;
      const keys = [JSON.stringify([f.provider, f.hostId, f.resolvedHomePath, f.volumeId])];
      if (f.physicalSourceId) keys.push(JSON.stringify([f.provider, f.physicalSourceId]));
      if (keys.some(key => seen.has(key))) duplicates.add(f);
      for (const key of keys) seen.add(key);
    }
    for (const b of buckets) {
      const period = periods.get(hourly ? b.hourStart : b.day);
      if (!period || [...duplicates].some(f => f.provider === b.provider &&
          (b.sourcePath === undefined || b.sourcePath === f.resolvedHomePath))) continue;
      add(sum, b);
      add(period, b);
      model(models, b);
      model(period.models, b);
    }
  }
  return { sum, periods: [...periods.values()], models };
}

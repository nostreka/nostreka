// SPDX-License-Identifier: MPL-2.0
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { attachControl } from "../shared/control.mjs";
import { binding, checkOperator, requireBinding } from "./pair.mjs";

// A directory can withdraw authority, never restore it. Record withdrawals
// before acknowledging retire or opening a channel, including after a crash.
function history(file, operator) {
  const db = new DatabaseSync(file + ".fleet.sqlite", { timeout: 1000 });
  db.exec("CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, operator TEXT, retired INTEGER);" +
    "CREATE TABLE IF NOT EXISTS blocked (id TEXT PRIMARY KEY)");
  const block = db.prepare("INSERT OR IGNORE INTO blocked VALUES (?)");
  const blocked = db.prepare("SELECT 1 FROM blocked WHERE id=?");
  const active = db.prepare("SELECT id FROM routes WHERE operator=? AND retired=0");
  const remember = db.prepare("INSERT OR IGNORE INTO routes VALUES (?,?,0)");
  const retire = db.prepare("INSERT OR REPLACE INTO routes VALUES (?,?,1)");
  const retired = db.prepare("SELECT 1 FROM routes WHERE id=? AND retired=1");
  return {
    close: () => db.close(),
    block: id => block.run(id),
    revoke: id => retire.run(id, operator),
    retired: id => !!retired.get(id),
    observe({ devices, routes = [], people = [] }, managerId) {
      const live = new Set();
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const device of devices) if (device.blocked) block.run(device.id);
        for (const route of routes) {
          if (!route || (route.host !== operator && route.device !== operator)) continue;
          if (typeof route.id !== "string" || !/^[\w-]{43}$/.test(route.id)) continue;
          if (route.pending || typeof route.host !== "string" || typeof route.device !== "string" ||
              blocked.get(route.host) || blocked.get(route.device) || retired.get(route.id)) retire.run(route.id, operator);
          else live.add(route.id);
        }
        for (const { home, id } of people) {
          if (home === operator && /^[\w-]{43}$/.test(id)) live.add("person/" + id);
        }
        for (const { id } of active.all(operator)) if (!live.has(id)) retire.run(id, operator);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (blocked.get(operator) || blocked.get(managerId)) {
        throw Object.assign(new Error("Blocked operator or owner."), { status: 403 });
      }
      return live;
    },
    allow(route) {
      if (retired.get(route.id) || blocked.get(route.host) || blocked.get(route.device)) return false;
      // A new edit envelope cannot revive a contact this operator already retired.
      if (route.tetRouteId && retired.get(route.tetRouteId)) return false;
      if (route.expires !== undefined && (!Number.isSafeInteger(route.expires) || route.expires <= Date.now())) {
        retire.run(route.id, operator);
        return false;
      }
      remember.run(route.id, operator);
      return true;
    },
  };
}

// The engine deletes this row only after it has stopped all work under the
// grant. Leave the withdrawal pending in Fleet while that is still in flight.
function peerRetired(file, id) {
  const path = file + ".peers.sqlite";
  if (!existsSync(path)) return true;
  try {
    using peers = new DatabaseSync(path, { readOnly: true, timeout: 100 });
    return !peers.prepare("SELECT 1 FROM peers WHERE id=?").get(id);
  } catch { return false; }
}

export function operator(saved, client, update, { file, services, select, reconcile, observe, onHint, onStatus, signal, people, peerAvailable }) {
  requireBinding(saved);
  const local = history(file, client.id);
  const expected = JSON.stringify(saved);
  const lifetime = new AbortController();
  const stopped = AbortSignal.any([lifetime.signal, signal]);
  let control, version, dirty = true, task, terminal, retryAt = 0, backoff = 500;
  let peer;
  const watchers = new Map();
  let generation = 0, requested = [], allowed = [], checked = 0, mono = 0, lastSubscribed = "", marked = -Infinity;
  let attemptController = new AbortController();
  // Bound directory freshness by the same 15s as a control lease. Check on
  // every frame, since JavaScript timers can run after queued I/O on wake.
  function authorized() {
    const age = Date.now() - checked;
    return !stopped.aborted && version != null && control?.active &&
      age >= 0 && age < 15000 && performance.now() - mono < 15000;
  }
  function canOpen() {
    return authorized() && control.version === version && !dirty && !retryAt;
  }
  function checkBinding() {
    if (JSON.stringify(binding(file)) !== expected) {
      throw Object.assign(new Error("Binding changed."), { status: 403 });
    }
  }
  function watch(requested) {
    if (!observe) return;
    for (const [service, controller] of watchers) if (!requested.includes(service)) {
      controller.abort();
      watchers.delete(service);
    }
    for (const service of requested) {
      if (watchers.has(service) || !services.includes(service) || stopped.aborted) continue;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, stopped]);
      watchers.set(service, controller);
      let timer;
      const hint = () => {
        if (timer || signal.aborted) return;
        timer = setTimeout(() => {
          timer = null;
          if (!signal.aborted && authorized()) control.hint(service);
        }, 300);
      };
      void (async () => {
        while (!signal.aborted) {
          try { await observe(service, signal, hint); } catch { /* Recheck the local session before resuming. */ }
          await delay(4000, undefined, { signal }).catch(() => {});
        }
        clearTimeout(timer);
      })();
    }
  }
  function invalidate() {
    dirty = true;
    version = null;
    checked = 0;
    mono = 0;
    allowed = [];
    update([]);
    people?.([]);
    watch([]);
  }
  function reset() {
    generation++;
    attemptController.abort();
    attemptController = new AbortController();
    task = null;
    const old = control;
    control = null;
    requested = [];
    lastSubscribed = "";
    invalidate();
    old?.close();
  }
  function changed(source) {
    if (source !== control || stopped.aborted) return;
    // A notification says the directory changed, not which grants ended.
    // Keep serving verified routes inside their existing 15-second lease.
    dirty = true;
    retryAt = 0;
    queueMicrotask(() => { void tick()?.catch(() => {}); });
  }
  function revoked(id) {
    if (stopped.aborted) return;
    try {
      local.revoke(id);
      for (const route of allowed) if (route.tetRouteId === id) local.revoke(route.id);
    } catch (error) { terminal = error; reset(); return; }
    allowed = allowed.filter(r => r.id !== id && r.tetRouteId !== id);
    update.prune(allowed);
    watchAllowed();
    if (control && !stopped.aborted) {
      dirty = true;
      queueMicrotask(() => { void tick()?.catch(() => {}); });
    }
  }
  async function incoming(id, offer, source) {
    if (stopped.aborted || source !== control || !offer || local.retired(id)) return;
    if (source.version !== version || !allowed.some(r => r.id === id)) dirty = true;
    await tick();
    if (source !== control || !canOpen() || local.retired(id)) return;
    return update.incoming(id, offer, source);
  }
  function watchAllowed() {
    watch(requested.filter(service => service !== "tools" && allowed.some(r => r.side === "host" && r.service === service &&
      (r.expires === undefined || r.expires > Date.now()))));
  }
  async function refresh() {
    const attempt = generation;
    const attemptSignal = AbortSignal.any([attemptController.signal, stopped]);
    const current = () => attempt === generation && !stopped.aborted;
    while (dirty && current()) {
      dirty = false;
      const start = Date.now(), started = performance.now();
      // Leave room for another poll before the previous snapshot expires.
      const poll = version == null ? attemptSignal : AbortSignal.any([attemptSignal, AbortSignal.timeout(6000)]);
      let status;
      try {
        status = await client.status(poll, { sessionManage: 1 });
      } catch (error) {
        if (!current()) return;
        if (error.status === 401) local.block(client.id);
        const transient = [408, 429, 500, 502, 503, 504].includes(error.status) ||
          (error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message)) ||
          (poll.aborted && (error === poll.reason || error.name === "AbortError"));
        if (transient && authorized()) {
          checkBinding();
          dirty = true;
          retryAt = Date.now() + 500;
          return;
        }
        throw error;
      }
      if (!current()) return;
      if (status.status !== "connected") {
        local.observe({ devices: [], routes: [] }, saved.managerId);
        reset();
        retryAt = Date.now() + 2000;
        return;
      }
      const live = local.observe(status, saved.managerId);
      checkOperator(saved, client, status);
      // A slow or malformed unrelated envelope cannot delay a withdrawal.
      allowed = allowed.filter(r => live.has(r.id) && (!r.tetRouteId || live.has(r.tetRouteId)));
      update.prune(allowed);
      watchAllowed();
      if (dirty) continue;
      const list = await client.routes(status, saved.managerId);
      const pairs = people && await client.people(status, saved.managerId);
      if (!current()) return;
      const wanted = list.filter(route => route.service === "peer" ? peer : select(route, status)).filter(route => {
        if (!["control", "offline"].includes(route.mode)) throw new Error("Unsupported route.");
        return local.allow(route);
      });
      const wantedIds = new Set(wanted.map(r => r.id));
      allowed = allowed.filter(r => wantedIds.has(r.id));
      update.prune(allowed);
      watchAllowed();
      if (reconcile) await reconcile(wanted);
      if (!current()) return;
      for (const route of status.routes ?? []) if (route.host === client.id && route.pending) {
        if (route.service === "peer" && !peerRetired(file, route.id)) continue;
        await client.retire(route.id);
        if (!current()) return;
      }
      if (!control) {
        const info = await client.attach(attemptSignal);
        if (!current()) return;
        if (info.instance !== status.instance) throw new Error("Connect installation changed.");
        const next = await attachControl(client.origin, info, {
          services, sessionManage: 1, peer, signal: attemptSignal, onchange: changed, onoffer: incoming, canOpen,
          onhint: id => onHint?.(id),
          onlost(_code, source) { if (control === source) reset(); },
          onwatch(list, source) {
            if (source !== control) return;
            requested = list;
            watchAllowed();
          },
        });
        if (!current()) return next.close();
        control = next;
        if (control.version !== status.version) dirty = true;
      }
      if (!control.active) throw new Error("Connect disconnected.");
      if (dirty) continue;
      checkBinding();
      const age = Date.now() - start;
      if ((version != null && !authorized()) || status.version == null ||
          (status.version === version && control.version !== version) || age < 0 || age >= 15000 ||
          performance.now() - started >= 15000) {
        throw new Error("Stale directory.");
      }
      // HTTP can overtake the matching control event. Do not renew the
      // lease or authorize a new channel until both snapshots agree.
      if (control.version !== status.version) { dirty = true; return; }
      version = status.version;
      checked = start;
      mono = started;
      if (!authorized()) throw new Error("Stale directory.");
      // The supervisor confirms an update only after such a refresh.
      if (file && started - marked >= 60000) {
        marked = started;
        try { writeFileSync(file + ".connected", "", { mode: 0o600 }); } catch {}
      }
      allowed = wanted;
      retryAt = 0;
      const subscriptions = wanted.filter(r => r.side === "device" && ["storage", "browser"].includes(r.service)).map(r => r.id).sort();
      const subKey = subscriptions.join(",");
      if (subKey !== lastSubscribed) {
        lastSubscribed = subKey;
        control.subscribe(subscriptions);
      }
      update(wanted, control, { authorized, revoked });
      if (people) {
        const active = pairs.filter(p => local.allow({ id: "person/" + p.id, host: client.id, device: p.peer.id }));
        people(active, client, authorized);
      }
      onStatus?.(status, client.id, wanted);
      watchAllowed();
      backoff = 500;
    }
  }
  function tick() {
    if (terminal) return Promise.reject(terminal);
    if (stopped.aborted) return;
    try { checkBinding(); } catch (error) { reset(); return Promise.reject(error); }
    const available = peerAvailable?.() ? 1 : undefined;
    if (peer !== available || version != null && !authorized()) reset();
    peer = available;
    if (task || Date.now() < retryAt) return task;
    if (Date.now() - checked >= 6000 || performance.now() - mono >= 6000) dirty = true;
    if (!dirty) return;
    const attempt = generation;
    const run = refresh().catch(error => {
      if (stopped.aborted || attempt !== generation) return;
      reset();
      if ([401, 403].includes(error.status)) terminal = error;
      retryAt = Date.now() + backoff * (0.8 + Math.random() * 0.4);
      backoff = Math.min(30000, backoff * 2);
      throw error;
    }).finally(() => { if (task === run) task = null; });
    task = run;
    return run;
  }
  return {
    tick, reset,
    notify(event) {
      return authorized() && !!control?.notify(event);
    },
    guidanceFor(spaceId) {
      if (!authorized()) return;
      const shares = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "use" && r.guidance.spaceId === spaceId &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      const syncs = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "sync" && r.guidance.spaceId === "personal" &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      const imports = allowed.filter(r => r.side === "host" && r.service === "guidance" &&
        r.guidance?.access === "import" && r.guidance.spaceId === "personal" &&
        r.guidance.homeEnvironmentId === saved.environmentId);
      return {
        host: client.id,
        grants: shares.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
        syncGrants: syncs.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
        importGrants: imports.map(({ id, device, guidance }) => ({ id, device, ...guidance })),
      };
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      reset();
      local.close();
    },
  };
}

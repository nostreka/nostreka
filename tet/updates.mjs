// SPDX-License-Identifier: MPL-2.0

const ONLINE_LIMIT_MS = 30 * 60_000;
const OFFLINE_LIMIT_MS = 24 * 60 * 60_000;

function validBuild(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validDeviceId(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("/");
}

function isHolderOnline(status, holderId, selfDeviceId) {
  if (holderId === selfDeviceId) return true;
  if (Array.isArray(status.routes) && status.routes.some(r =>
    r && r.host === holderId && !r.pending && typeof r.mode === "string" && r.mode !== "offline")) {
    return true;
  }
  if (Array.isArray(status.devices) && status.devices.some(d =>
    d && d.id === holderId && d.online === true)) {
    return true;
  }
  return false;
}

function formatEvent(build, state, deviceId, host) {
  const eventId = deviceId ? `update/${build}/${state}/${deviceId}` : `update/${build}/${state}`;
  const label = host || deviceId;
  let text;
  if (state === "failed") {
    text = label
      ? `Host update to build ${build} failed on ${label}. Rollout halted.`
      : `Host update to build ${build} failed. Rollout halted.`;
  } else if (state === "stalled") {
    text = `Host update to build ${build} on ${label} has not confirmed after 30 minutes online. Rollout halted.`;
  } else {
    text = `Host update to build ${build} on ${label} has been offline for 24 hours without confirming. Rollout halted.`;
  }
  return { eventId, text };
}

export function createUpdateMonitor(db, { home, work, deliver, changed, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_update_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    holderId TEXT,
    build INTEGER,
    onlineSince INTEGER,
    offlineSince INTEGER
  );
  CREATE TABLE IF NOT EXISTS tet_update_holders (
    build INTEGER PRIMARY KEY,
    deviceId TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_update_events (
    build INTEGER NOT NULL,
    state TEXT NOT NULL,
    eventId TEXT NOT NULL,
    deviceId TEXT,
    text TEXT NOT NULL,
    deliveredAt INTEGER,
    PRIMARY KEY (build, state)
  )`);
  const sql = db.createTagStore();
  const stop = new AbortController();
  let flushing = null;

  function queueEvent(build, state, deviceId, routes) {
    if (sql.get`SELECT 1 FROM tet_update_events WHERE build=${build} AND state=${state}`) return;
    const host = deviceId ? (work?.hostName?.(deviceId, routes) ?? deviceId) : null;
    const { eventId, text } = formatEvent(build, state, deviceId, host);
    sql.run`INSERT OR IGNORE INTO tet_update_events (build, state, eventId, deviceId, text, deliveredAt)
      VALUES (${build}, ${state}, ${eventId}, ${deviceId}, ${text}, NULL)`;
  }

  function flush() {
    if (stop.signal.aborted || !home?.ready) return Promise.resolve();
    if (flushing) return flushing;
    const run = (async () => {
      const pending = sql.all`SELECT build, state, eventId, text FROM tet_update_events
        WHERE deliveredAt IS NULL ORDER BY rowid`;
      for (const row of pending) {
        if (stop.signal.aborted || !home?.ready) break;
        try {
          await deliver(row.eventId, row.text, stop.signal);
          if (stop.signal.aborted) break;
          sql.run`UPDATE tet_update_events SET deliveredAt=${now()}
            WHERE build=${row.build} AND state=${row.state} AND deliveredAt IS NULL`;
          changed?.();
        } catch {
          // Retry on the next status tick; Seszat deduplicates identical eventIds.
          break;
        }
      }
    })().finally(() => { if (flushing === run) flushing = null; });
    flushing = run;
    return run;
  }

  function observe(status, selfDeviceId) {
    if (stop.signal.aborted) return Promise.resolve();
    const updates = status?.updates;
    if (!updates || typeof updates !== "object") return Promise.resolve();
    const ts = now();
    const routes = Array.isArray(status.routes) ? status.routes : [];

    // Remember the active holder before checking failedBuilds, so a holder that
    // transitions to failed can still be named.
    const holder = updates.holder && typeof updates.holder === "object" &&
      validDeviceId(updates.holder.id) && validBuild(updates.holder.build)
      ? { id: updates.holder.id, build: updates.holder.build }
      : null;

    if (holder) {
      sql.run`INSERT OR REPLACE INTO tet_update_holders (build, deviceId) VALUES (${holder.build}, ${holder.id})`;
      const online = isHolderOnline(status, holder.id, selfDeviceId);
      const prev = sql.get`SELECT holderId, build, onlineSince, offlineSince FROM tet_update_state WHERE id=1`;
      const same = prev && prev.holderId === holder.id && prev.build === holder.build;
      const onlineSince = online ? (same && prev.onlineSince != null ? prev.onlineSince : ts) : null;
      const offlineSince = online ? null : (same && prev.offlineSince != null ? prev.offlineSince : ts);
      sql.run`INSERT OR REPLACE INTO tet_update_state (id, holderId, build, onlineSince, offlineSince)
        VALUES (1, ${holder.id}, ${holder.build}, ${onlineSince}, ${offlineSince})`;
      if (online && ts - onlineSince >= ONLINE_LIMIT_MS) {
        queueEvent(holder.build, "stalled", holder.id, routes);
      } else if (!online && ts - offlineSince >= OFFLINE_LIMIT_MS) {
        queueEvent(holder.build, "offline", holder.id, routes);
      }
    } else {
      sql.run`DELETE FROM tet_update_state WHERE id=1`;
    }

    if (Array.isArray(updates.failedBuilds)) {
      const failed = [...new Set(updates.failedBuilds.filter(validBuild))].sort((a, b) => a - b);
      for (const build of failed) {
        const known = sql.get`SELECT deviceId FROM tet_update_holders WHERE build=${build}`;
        queueEvent(build, "failed", known?.deviceId ?? null, routes);
      }
    }

    return flush();
  }

  return {
    observe,
    flush,
    async close() {
      stop.abort();
      await flushing?.catch(() => {});
    },
  };
}

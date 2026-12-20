// SPDX-License-Identifier: MPL-2.0

const ONLINE_LIMIT_MS = 30 * 60_000;
const OFFLINE_LIMIT_MS = 24 * 60 * 60_000;

function validBuild(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validDeviceId(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("/");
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

  function observe(status) {
    if (stop.signal.aborted) return Promise.resolve();
    const updates = status?.updates;
    if (!updates || typeof updates !== "object") return Promise.resolve();
    const ts = now();
    const routes = Array.isArray(status.routes) ? status.routes : [];

    const holder = updates.holder && typeof updates.holder === "object" &&
      validDeviceId(updates.holder.id) && validBuild(updates.holder.build)
      ? {
          id: updates.holder.id,
          build: updates.holder.build,
          online: typeof updates.holder.online === "boolean" ? updates.holder.online : null,
        }
      : null;

    if (holder) {
      if (holder.online !== null) {
        const prev = sql.get`SELECT holderId, build, onlineSince, offlineSince FROM tet_update_state WHERE id=1`;
        const same = prev && prev.holderId === holder.id && prev.build === holder.build;
        const onlineSince = holder.online ? (same && prev.onlineSince != null ? prev.onlineSince : ts) : null;
        const offlineSince = holder.online ? null : (same && prev.offlineSince != null ? prev.offlineSince : ts);
        sql.run`INSERT OR REPLACE INTO tet_update_state (id, holderId, build, onlineSince, offlineSince)
          VALUES (1, ${holder.id}, ${holder.build}, ${onlineSince}, ${offlineSince})`;
        if (holder.online && ts - onlineSince >= ONLINE_LIMIT_MS) {
          queueEvent(holder.build, "stalled", holder.id, routes);
        } else if (!holder.online && ts - offlineSince >= OFFLINE_LIMIT_MS) {
          queueEvent(holder.build, "offline", holder.id, routes);
        }
      }
    } else {
      sql.run`DELETE FROM tet_update_state WHERE id=1`;
    }

    if (Array.isArray(updates.failures)) {
      const seen = new Map();
      for (const entry of updates.failures) {
        if (!entry || typeof entry !== "object" || !validBuild(entry.build)) continue;
        if (!seen.has(entry.build)) seen.set(entry.build, validDeviceId(entry.device) ? entry.device : null);
      }
      for (const build of [...seen.keys()].sort((a, b) => a - b)) {
        queueEvent(build, "failed", seen.get(build), routes);
      }
    } else if (Array.isArray(updates.failedBuilds)) {
      const failed = [...new Set(updates.failedBuilds.filter(validBuild))].sort((a, b) => a - b);
      for (const build of failed) {
        queueEvent(build, "failed", null, routes);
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

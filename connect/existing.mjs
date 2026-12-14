// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { attachSeszat, revoke, runtimeOrigin } from "../shared/host-grant.mjs";

// Keep the credential in this process only. The random labels let the next
// operator retire its own sessions after a crash without touching other users.
export function existingSessions(db, saved) {
  db.exec("CREATE TABLE IF NOT EXISTS sessions (tag TEXT PRIMARY KEY, route TEXT UNIQUE)");
  const sessions = new Map();
  const runtime = () => JSON.parse(readFileSync(join(saved.home, "userdata/server-runtime.json"), "utf8"));
  let server;
  let active = new Map();
  function allowed(route) {
    const grant = active.get(route.id);
    return grant && grant.service === route.service && grant.device === route.device &&
      (!grant.expires || grant.expires > Date.now());
  }
  async function retire(row) {
    if (sessions.get(row.route)?.tag === row.tag) sessions.delete(row.route);
    await revoke({ home: saved.home, tag: row.tag });
    db.prepare("DELETE FROM sessions WHERE tag=?").run(row.tag);
  }
  return {
    online() {
      try {
        const record = runtime();
        runtimeOrigin(record);
        const { pid, ownerId } = record;
        process.kill(pid, 0);
        if (ownerId === server && ownerId) return true;
        server = ownerId;
      } catch { server = null; }
      active.clear();
      sessions.clear();
      return false;
    },
    async reconcile(routes) {
      active = new Map(routes.map(r => [r.id, r]));
      for (const row of db.prepare("SELECT tag, route FROM sessions").all()) {
        const current = sessions.get(row.route);
        if (active.has(row.route) && current && !(current.expires <= Date.now())) continue;
        // Reconnect only this channel. The next open checks the original grant
        // again before issuing a session. Never replay a command on renewal.
        active.delete(row.route);
        await current?.host.catch(() => {});
        await retire(row);
      }
      const keep = [...active.values()];
      active = new Map(routes.map(r => [r.id, r]));
      return keep;
    },
    async acquire(route) {
      if (!allowed(route)) throw new Error("Grant unavailable.");
      let current = sessions.get(route.id);
      if (!current) {
        const tag = randomBytes(16).toString("hex");
        db.prepare("INSERT INTO sessions VALUES (?,?)").run(tag, route.id);
        current = { host: attachSeszat(saved, tag), tag };
        sessions.set(route.id, current);
      }
      const host = await current.host.catch(error => {
        if (sessions.get(route.id) === current) sessions.delete(route.id);
        throw error;
      });
      current.expires = Date.parse(host.person?.expiresAt ?? host.expiresAt);
      if (!allowed(route) || current !== sessions.get(route.id) || !(current.expires > Date.now())) {
        throw new Error("Session ended.");
      }
      return host;
    },
  };
}

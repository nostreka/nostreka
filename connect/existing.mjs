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
      sessions.clear();
      return false;
    },
    async reconcile(routes) {
      for (const row of db.prepare("SELECT tag, route FROM sessions").all()) {
        if (routes.some(r => r.id === row.route) && sessions.has(row.route)) continue;
        await sessions.get(row.route)?.host.catch(() => {});
        await retire(row);
      }
    },
    async acquire(route) {
      const current = sessions.get(route.id);
      if (current) return current.host;
      const tag = randomBytes(16).toString("hex");
      db.prepare("INSERT INTO sessions VALUES (?,?)").run(tag, route.id);
      const host = attachSeszat(saved, tag);
      sessions.set(route.id, { host, tag });
      try { return await host; } catch (error) { sessions.delete(route.id); throw error; }
    },
  };
}

// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { attachSeszat, revoke, revokeSession, runtimeOrigin } from "../shared/host-grant.mjs";

const renewMargin = 60_000;

// Keep the credential in this process only. The random labels let the next
// operator retire its own sessions after a crash without touching other users.
export function existingSessions(db, saved, {
  attach = attachSeszat,
  revokeTag = revoke,
  revokeById = revokeSession,
} = {}) {
  db.exec("CREATE TABLE IF NOT EXISTS sessions (tag TEXT PRIMARY KEY, route TEXT UNIQUE)");
  const sessions = new Map(), retiring = new Map();
  const runtime = () => JSON.parse(readFileSync(join(saved.home, "userdata/server-runtime.json"), "utf8"));
  let server;
  let active = new Map();
  function allowed(route) {
    if (route.id === ":navigation") return [...active.values()].some(r =>
      r.service === "host" && (!r.expires || r.expires > Date.now()));
    const grant = active.get(route.id);
    return grant && grant.service === route.service && grant.device === route.device &&
      (!grant.expires || grant.expires > Date.now());
  }
  function release(id) {
    if (retiring.has(id)) return retiring.get(id);
    const current = sessions.get(id);
    sessions.delete(id);
    const row = db.prepare("SELECT tag FROM sessions WHERE route=?").get(id);
    if (!row) return;
    const task = (async () => {
      const settled = await current?.host.catch(() => null);
      const sessionId = current?.sessionId ?? settled?.sessionId;
      if (sessionId) await revokeById({ home: saved.home, sessionId });
      else await revokeTag({ home: saved.home, tag: row.tag });
      db.prepare("DELETE FROM sessions WHERE tag=?").run(row.tag);
    })().finally(() => retiring.delete(id));
    retiring.set(id, task);
    return task;
  }
  return {
    release,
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
      return false;
    },
    async reconcile(routes) {
      active = new Map(routes.map(r => [r.id, r]));
      for (const row of db.prepare("SELECT tag, route FROM sessions").all()) {
        const current = sessions.get(row.route);
        if ((active.has(row.route) || (row.route === ":navigation" && allowed({ id: row.route }))) &&
            current && !(current.expires <= Date.now())) continue;
        await release(row.route);
      }
    },
    async acquire(route, currentGrant) {
      if (sessions.get(route.id)?.expires <= Date.now() + renewMargin || (!sessions.has(route.id) &&
          db.prepare("SELECT 1 FROM sessions WHERE route=?").get(route.id))) await release(route.id);
      if (!currentGrant() || !allowed(route)) throw new Error("Grant unavailable.");
      let current = sessions.get(route.id);
      if (!current) {
        const tag = randomBytes(16).toString("hex");
        db.prepare("INSERT INTO sessions VALUES (?,?)").run(tag, route.id);
        current = { host: attach(saved, tag, route.service === "host"), tag };
        sessions.set(route.id, current);
      }
      const host = await current.host.catch(error => {
        if (sessions.get(route.id) === current) sessions.delete(route.id);
        throw error;
      });
      current.sessionId = host.sessionId;
      current.expires = Date.parse(host.person?.expiresAt ?? host.expiresAt);
      if (!currentGrant() || !allowed(route) || current !== sessions.get(route.id) || !(current.expires > Date.now())) {
        throw new Error("Session ended.");
      }
      const { sessionId: _, ...grant } = host;
      return grant;
    },
  };
}

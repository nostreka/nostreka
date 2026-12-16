// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../shared/seszat.mjs";

function check(path, directory) {
  const stat = lstatSync(path, { throwIfNoEntry: directory });
  if (stat && (stat.uid !== process.getuid() || stat.mode & 0o077 ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1))) {
    throw new Error("Expected an owner-only host directory and web session database.");
  }
}

export function sessions(home, hostOnly = false) {
  const dir = join(home, "userdata");
  const path = join(dir, "secrets", "web.sqlite");
  check(dir, true);
  check(join(dir, "secrets"), true);
  check(path, false);
  const environment = readFileSync(join(dir, "environment-id"), "utf8").trim();
  if (!environment) throw new Error("Start Nostreka AI first.");
  // Keep old operator approvals out of the local list and approval commands.
  const scope = "local:" + environment;
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS clients (" +
    "id TEXT PRIMARY KEY, digest TEXT UNIQUE, environment TEXT, origin TEXT, approved INTEGER, expires INTEGER)");
  const prune = () => db.prepare("DELETE FROM clients WHERE expires <= ?").run(Date.now());
  prune();
  const lookup = db.prepare("SELECT id, approved, expires FROM clients " +
    "WHERE digest=? AND environment=? AND origin=? AND expires>?");
  function current(digest, origin) {
    return lookup.get(digest, scope, origin, Date.now());
  }
  function remove(id) {
    return db.prepare("DELETE FROM clients WHERE environment=? AND id=?").run(scope, id).changes;
  }
  return {
    environment, current, remove, close: () => db.close(),
    authenticate(header, origin, begin) {
      // The public ID identifies a request on the host. It cannot authenticate the browser.
      const key = /^Bearer ([\w-]{43})$/.exec(header)?.[1];
      if (!key) fail(401, "Request access from this browser.");
      const binding = JSON.stringify([scope, origin, hostOnly]);
      const digest = createHash("sha256").update(binding + "\0" + key).digest("hex");
      let client = current(digest, origin);
      if (begin && !client) {
        prune();
        if (db.prepare("SELECT count(*) AS n FROM clients WHERE environment=? AND approved=0").get(scope).n >= 32) {
          fail(429, "Too many pending requests. Try again in ten minutes.");
        }
        const id = randomBytes(6).toString("hex").match(/.{4}/g).join("-");
        db.prepare("INSERT INTO clients VALUES (?,?,?,?,0,?)")
          .run(id, digest, scope, origin, Date.now() + 10 * 60_000);
        client = current(digest, origin);
      }
      if (!client) fail(401, "This browser no longer has access.");
      return { digest, ...client };
    },
    command(action, id) {
      if (action === "list" && !id) {
        const rows = db.prepare("SELECT id, origin, approved, expires FROM clients WHERE environment=? ORDER BY expires").all(scope);
        for (const row of rows) console.log(row.id, row.approved ? "approved" : "pending", row.origin,
          "until", new Date(row.expires).toISOString());
        if (!rows.length) console.log("No active web clients.");
        return;
      }
      if (!/^[\da-f]{4}(-[\da-f]{4}){2}$/.test(id)) throw new Error("Copy the full request ID from the browser.");
      if (action === "revoke" && remove(id)) return console.log("Web access removed.");
      if (action === "approve") {
        const now = Date.now();
        const expires = now + 24 * 60 * 60_000;
        const row = db.prepare("UPDATE clients SET approved=1, expires=? " +
          "WHERE id=? AND environment=? AND approved=0 AND expires>? RETURNING origin").get(expires, id, scope, now);
        if (row) return console.log("Approved conversations and agent work on", row.origin, "until", new Date(expires).toISOString());
      }
      throw new Error("No matching web request. Check web list.");
    },
  };
}

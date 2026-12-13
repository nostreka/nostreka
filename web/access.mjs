// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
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

export function sessions(home, remote = false) {
  const dir = join(home, "userdata");
  const path = join(dir, "secrets", "web.sqlite");
  if (remote) mkdirSync(join(dir, "secrets"), { recursive: true, mode: 0o700 });
  check(dir, true);
  check(join(dir, "secrets"), true);
  check(path, false);
  const identity = join(dir, "environment-id");
  const local = lstatSync(identity, { throwIfNoEntry: false });
  if (remote && local) throw new Error("Use a separate home for assigned hosts.");
  const environment = local ? readFileSync(identity, "utf8").trim() : "assigned";
  if (!environment || (!local && !remote && !lstatSync(path, { throwIfNoEntry: false }))) {
    throw new Error("Start Nostreka AI first.");
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS clients (" +
    "id TEXT PRIMARY KEY, digest TEXT UNIQUE, environment TEXT, origin TEXT, approved INTEGER, expires INTEGER)");
  const prune = () => db.prepare("DELETE FROM clients WHERE expires <= ?").run(Date.now());
  prune();
  const lookup = db.prepare("SELECT id, approved, expires FROM clients " +
    "WHERE digest=? AND environment=? AND origin=? AND expires>?");
  function current(digest, origin) {
    return lookup.get(digest, environment, origin, Date.now());
  }
  function remove(id) {
    return db.prepare("DELETE FROM clients WHERE environment=? AND id=?").run(environment, id).changes;
  }
  return {
    environment, current, remove, close: () => db.close(),
    expire(origin) {
      db.prepare("DELETE FROM clients WHERE environment=? AND origin=?").run(environment, origin);
    },
    authenticate(header, origin, begin, binding) {
      // The public ID identifies a request on the host. It cannot authenticate the browser.
      const key = /^Bearer ([\w-]{43})$/.exec(header)?.[1];
      if (!key) fail(401, "Request access from this browser.");
      const digest = createHash("sha256").update(binding + "\0" + key).digest("hex");
      let client = current(digest, origin);
      if (begin && !client) {
        prune();
        if (db.prepare("SELECT count(*) AS n FROM clients WHERE approved=0").get().n >= 32) {
          fail(429, "Too many pending requests. Try again in ten minutes.");
        }
        const id = randomBytes(6).toString("hex").match(/.{4}/g).join("-");
        db.prepare("INSERT INTO clients VALUES (?,?,?,?,0,?)")
          .run(id, digest, environment, origin, Date.now() + 10 * 60_000);
        client = current(digest, origin);
      }
      if (!client) fail(401, "This browser no longer has access.");
      return { digest, ...client };
    },
    command(action, id) {
      if (action === "list" && !id) {
        const rows = db.prepare("SELECT id, origin, approved, expires FROM clients WHERE environment=? ORDER BY expires").all(environment);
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
          "WHERE id=? AND environment=? AND approved=0 AND expires>? RETURNING origin").get(expires, id, environment, now);
        if (row) return console.log("Approved conversations and agent work on", row.origin, "until", new Date(expires).toISOString());
      }
      throw new Error("No matching web request. Check web list.");
    },
  };
}

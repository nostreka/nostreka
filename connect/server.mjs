// SPDX-License-Identifier: MPL-2.0
// One private sidebar per data directory. TLS terminates at the owner's proxy.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const directory = process.argv[2] && resolve(process.argv[2]);
const port = Number(process.argv[3] ?? 8765);
if (!directory || !Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("Usage: node connect/server.mjs DATA_DIRECTORY [PORT]");
  process.exit(2);
}
process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(directory, "connect.sqlite"));
db.exec(`
  CREATE TABLE IF NOT EXISTS sidebar (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, box TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS invites (
    ticket TEXT PRIMARY KEY, box TEXT NOT NULL, expires INTEGER NOT NULL,
    author TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    claimed TEXT REFERENCES devices(id) ON DELETE CASCADE
  );
`);
const setup = join(directory, "setup-key");
const initialized = db.prepare("SELECT revision FROM sidebar WHERE id=1");
if (!initialized.get() && !existsSync(setup)) {
  writeFileSync(setup, randomBytes(32).toString("base64url") + "\n", { flag: "wx" });
}
const snapshot = db.prepare("SELECT revision,box FROM sidebar WHERE id=1");
const replace = db.prepare(
  "UPDATE sidebar SET revision=revision+1,box=? WHERE id=1 AND revision=?"
);
const device = db.prepare("SELECT id FROM devices WHERE id=?");
const enroll = db.prepare("INSERT INTO devices(id) VALUES (?)");
const remove = db.prepare("DELETE FROM devices WHERE id=?");
const expire = db.prepare("DELETE FROM invites WHERE expires<=?");
const invite = db.prepare("INSERT INTO invites(ticket,box,expires,author) VALUES (?,?,?,?)");
const lookup = db.prepare("SELECT box,claimed FROM invites WHERE ticket=? AND expires>?");
const mark = db.prepare("UPDATE invites SET claimed=? WHERE ticket=?");

const digest = (value) => createHash("sha256").update(value).digest("base64url");
const validId = (value) => typeof value === "string" && /^[\w-]{43}$/.test(value);
const validBox = (value) => typeof value === "string" && /^[\w-]{38,}$/.test(value);
const MAX_BODY = 4 * 1024 * 1024;

function transaction(write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function send(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(value === undefined ? undefined : JSON.stringify(value));
}

// A local change aborts the client's wait. A successful write wakes other devices.
const readers = new Map();
function read(res, id, revision, wait) {
  if (!device.get(id)) return send(res, 401);
  if (initialized.get().revision !== revision) return send(res, 200, snapshot.get());
  if (!wait) return send(res, 204);
  const old = readers.get(id);
  if (old && !old.res.writableEnded) send(old.res, 204);
  const timer = setTimeout(() => send(res, 204), 20000);
  readers.set(id, { res, revision });
  res.on("close", () => {
    clearTimeout(timer);
    if (readers.get(id)?.res === res) readers.delete(id);
  });
}

function handle(res, path, id, body) {
  if (path === "/v1/start") {
    if (!validId(body.device) || !validBox(body.box)) return send(res, 400);
    if (initialized.get()) return send(res, 409);
    const expected = digest(readFileSync(setup, "utf8").trim());
    if (!timingSafeEqual(Buffer.from(id), Buffer.from(expected))) return send(res, 401);
    transaction(() => {
      enroll.run(body.device);
      db.prepare("INSERT INTO sidebar(id,revision,box) VALUES (1,1,?)").run(body.box);
    });
    rmSync(setup, { force: true });
    return send(res, 201);
  }
  if (path === "/v1/claim") {
    if (!validId(body.device)) return send(res, 400);
    const entry = lookup.get(id, Date.now());
    if (!entry || (entry.claimed && entry.claimed !== body.device)) return send(res, 404);
    // Allow a retry by this device if the first response was lost.
    if (!entry.claimed) {
      if (device.get(body.device)) return send(res, 409);
      transaction(() => {
        enroll.run(body.device);
        mark.run(body.device, id);
      });
    }
    return send(res, 200, { box: entry.box });
  }
  if (!device.get(id)) return send(res, 401);
  if (path === "/v1/invite") {
    if (!validId(body.ticket) || !validBox(body.box) || body.box.length > 4096)
      return send(res, 400);
    expire.run(Date.now());
    if (lookup.get(body.ticket, Date.now())) return send(res, 409);
    invite.run(body.ticket, body.box, Date.now() + 300000, id);
    return send(res, 201);
  }
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) return send(res, 400);
  if (path === "/v1/read") return read(res, id, body.revision, body.wait === true);
  if (!validBox(body.box)) return send(res, 400);
  if (path === "/v1/remove") {
    if (!validId(body.device)) return send(res, 400);
    if (!device.get(body.device)) return send(res, 204);
    if (db.prepare("SELECT count(*) AS n FROM devices").get().n <= 1) return send(res, 409);
    if (initialized.get().revision !== body.revision) return send(res, 409);
    // Revoke the credential and remove its encrypted display name together.
    transaction(() => {
      remove.run(body.device);
      replace.run(body.box, body.revision);
    });
  } else if (path === "/v1/write") {
    if (!replace.run(body.box, body.revision).changes) return send(res, 409);
  } else {
    return send(res, 404);
  }
  const batch = [...readers];
  readers.clear();
  for (const [other, { res: pending, revision }] of batch) {
    if (!pending.writableEnded) read(pending, other, revision, false);
  }
  return send(res, 204);
}

const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
  if (req.method !== "POST" || req.headers["content-type"] !== "application/json") {
    return send(res, 400);
  }
  const key = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? "");
  if (!key) return send(res, 401);
  let length = 0;
  let body;
  try {
    const chunks = [];
    for await (const chunk of req) {
      length += chunk.length;
      if (length > MAX_BODY) return send(res, 413);
      chunks.push(chunk);
    }
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400);
  } catch {
    return send(res, 400);
  }
  try {
    handle(res, req.url, digest(key[1]), body);
  } catch {
    // Request bodies, authorization headers and keys never go to logs.
    if (!res.headersSent) send(res, 500);
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log("Nostreka Connect listening on http://127.0.0.1:" + server.address().port);
});

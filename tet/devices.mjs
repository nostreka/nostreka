// SPDX-License-Identifier: MPL-2.0
// Local operators only. The transport origin is trusted by the operator.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { endpoint, fail } from "../shared/seszat.mjs";

function requirePrivate(path, directory = false) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      !(directory ? stat.isDirectory() : stat.isFile())) {
    fail(400, "Use a private Tet directory and files.");
  }
}

export function readConfig(path) {
  if (!isAbsolute(path)) fail(400, "Expected an absolute Tet configuration path.");
  requirePrivate(dirname(path), true);
  requirePrivate(path);
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A JSON parse error can quote credentials.
    fail(400, "Invalid Tet configuration.");
  }
  const { port, socket, devices, connect } = config;
  if (socket ? port !== undefined : !(Number.isInteger(port) && port > 0 && port <= 65535)) {
    fail(400, "Choose one private socket or local port.");
  }
  if (!Array.isArray(devices) || (!devices.length && connect !== true) || devices.some(key =>
      typeof key !== "string" || !/^[a-zA-Z0-9_-]{32,128}$/.test(key) ||
      config.hosts?.some(host => host.auth?.token === key))) {
    fail(400, "Configure separate device grants for Tet.");
  }
  return config;
}

// Use the initialized home database. A changed config must never retarget a grant.
function database(path, shared) {
  const file = join(dirname(path), "tet.sqlite");
  requirePrivate(file);
  return shared ?? new DatabaseSync(file, { timeout: 5000 });
}

export function grantDigest({ owner, homeEnvironmentId }, authorization) {
  return createHash("sha256").update(JSON.stringify([owner, homeEnvironmentId, authorization])).digest();
}

export function openDevices(path, shared) {
  const db = database(path, shared);
  db.exec("CREATE TABLE IF NOT EXISTS tet_devices (tag TEXT PRIMARY KEY, digest BLOB UNIQUE)");
  const active = db.prepare("SELECT tag FROM tet_devices WHERE digest=?");
  const version = db.prepare("PRAGMA data_version");
  return {
    version: () => version.get().data_version,
    has: digest => !!active.get(digest),
    close() { if (!shared) db.close(); },
  };
}

function operator(path, tag, action) {
  if (typeof tag !== "string" || !/^[0-9a-f]{32}$/.test(tag)) fail(400, "Invalid device tag.");
  const config = readConfig(path);
  if (config.connect !== true) fail(403, "Connect is disabled for this home.");
  using db = database(path);
  const row = db.prepare("SELECT owner, home FROM tet_owner WHERE id=1").get();
  if (!row || row.owner !== config.owner || row.home !== config.homeEnvironmentId) {
    fail(403, "This database belongs to another home.");
  }
  return action(db, config);
}

export async function issue({ config, url, tag }) {
  if (typeof url !== "string" || !URL.canParse(url)) fail(400, "Invalid Tet origin.");
  url = endpoint(url);
  if (!url.startsWith("https://") && process.env.NODE_ENV !== "test") fail(400, "Tet requires HTTPS.");
  return operator(config, tag, (db, home) => {
    const token = randomBytes(32).toString("base64url");
    const inserted = db.prepare("INSERT INTO tet_devices(tag,digest) VALUES (?,?) ON CONFLICT(tag) DO NOTHING")
      .run(tag, grantDigest(home, "Bearer " + token));
    if (!inserted.changes) fail(409, "Device tag already used.");
    return { url, token, owner: home.owner, homeEnvironmentId: home.homeEnvironmentId, tag };
  });
}

export async function revoke({ config, tag }) {
  return operator(config, tag, db => {
    // Retire the tag too, even when revocation races issuance.
    db.prepare("INSERT OR REPLACE INTO tet_devices(tag,digest) VALUES (?,NULL)").run(tag);
    return { revoked: true };
  });
}

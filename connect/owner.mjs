#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

class OperatorError extends Error {}

function check(ok, message) {
  if (!ok) throw new OperatorError(message);
}

function privatePath(path, directory = false) {
  const stat = lstatSync(path);
  check(stat.uid === process.getuid() && (directory
    ? stat.isDirectory() && (stat.mode & 0o777) === 0o700
    : stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600),
  "Use owner-only directories (0700) and regular files (0600).");
  return path;
}

function readPrivate(path) {
  check(isAbsolute(path), "Use absolute paths to local files.");
  return readFileSync(privatePath(path), "utf8").trim();
}

function serviceId(kind, path) {
  check(isAbsolute(path), "Use an absolute local home or Tet configuration path.");
  return createHash("sha256").update(kind + "\0" + path).digest("hex");
}

function services({ hosts = [], tet }) {
  const result = hosts.map(host => ({
    id: serviceId("host", host.home), host,
  }));
  if (tet) result.push({ id: serviceId("tet", tet.config), tet });
  return result;
}

async function revokePending(db, config) {
  let failed = 0;
  for (const { service, tag } of db.prepare("SELECT * FROM grants WHERE pending").all()) {
    try {
      const { host, tet } = services(config).find(s => s.id === service);
      const result = host
        ? await (await import("../shared/host-grant.mjs")).revoke({ home: host.home, tag })
        : await (await import("../tet/devices.mjs")).revoke({ config: tet.config, tag });
      if (result.revoked !== true) throw new Error();
      db.prepare("DELETE FROM grants WHERE tag=?").run(tag);
    } catch {
      failed++;
    }
  }
  check(!failed, failed + " local revocation(s) still pending. Restore access and run reconcile.");
}

// Direct invitations used to export independent host credentials. Retire
// every local issuance without consulting the directory that delivered it.
async function reconcile(directory) {
  const dir = privatePath(resolve(directory), true);
  const config = JSON.parse(readPrivate(join(dir, "owner.json")));
  using db = new DatabaseSync(privatePath(join(dir, "owner.sqlite")));
  db.exec("PRAGMA locking_mode=EXCLUSIVE; UPDATE grants SET pending=1");
  await revokePending(db, config);
}

if (import.meta.main) {
  const [dir, command, ...args] = process.argv.slice(2);
  const usage = "Use ./nostreka-ai connect DIR reconcile to revoke all old direct invitations.";
  if (dir === "--help") console.log(usage);
  else try {
    check(dir && command === "reconcile" && !args.length, usage);
    await reconcile(dir);
    console.log("Direct invitations revoked.");
  } catch (error) {
    console.error(error instanceof OperatorError ? error.message : "Check the local operator directory and retry.");
    process.exitCode = 1;
  }
}

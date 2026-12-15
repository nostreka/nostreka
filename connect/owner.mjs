#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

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

function openState(dir) {
  const path = join(dir, "owner.sqlite");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  }
  return new DatabaseSync(privatePath(path));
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

async function issue({ host, tet }, tag, accountId) {
  if (tet) {
    const { config, url } = tet;
    check(new URL(url).protocol === "https:" && new URL(url).origin === url,
      "Configure a trusted HTTPS origin for Tet.");
    return (await import("../tet/devices.mjs")).issue({ config, url, tag });
  }
  if (host.person) return (await import("../shared/host-grant.mjs")).issuePerson({ ...host, tag }, accountId);
  const { home, origin, name } = host;
  return (await import("../shared/host-grant.mjs")).issue({ home, origin, name, tag });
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

async function approve({ db, config, client }, id, phrase, { hosts = [], sidebar = false, tet = false } = {}) {
  const status = await client.status();
  check(status.status === "connected", "Approve this operator on a trusted computer first.");
  const self = status.devices.find(d => d.id === client.id);
  const device = status.devices.find(d => d.id === id && (status.manager
    ? d.pending && !d.operator : self.operator && self.approvedBy === id && d.manager));
  check(device && device.phrase === phrase, "Match the full ID and phrase on the requesting computer.");
  check(typeof sidebar === "boolean" && typeof tet === "boolean" && Array.isArray(hosts) &&
    (hosts.length || sidebar || tet), "Select at least one grant.");
  check(!sidebar || status.sidebar, "This operator does not have the sidebar key.");
  const available = services(config);
  const selected = hosts.map(name => {
    const matches = available.filter(s => s.host && s.host.name === name);
    check(typeof name === "string" && matches.length === 1, "Choose unique configured host names.");
    return matches[0];
  });
  check(new Set(selected.map(s => s.id)).size === selected.length, "Choose each host once.");
  if (tet) {
    check(config.tet, "Configure local Tet before granting access.");
    selected.push(available.find(s => s.tet));
  }

  for (const service of selected) {
    check(!db.prepare("SELECT 1 FROM grants WHERE device=? AND service=?").get(id, service.id),
      "Access already issued. Revoke that grant before replacing it.");
  }
  const offer = { hosts: [] };
  try {
    for (const service of selected) {
      // Record before issuance. A crash or uncertain delivery leaves a revocation due.
      const tag = randomBytes(16).toString("hex");
      db.prepare("INSERT INTO grants VALUES (?,?,?,1)").run(id, service.id, tag);
      const grant = await issue(service, tag, status.accountId);
      if (service.tet) offer.tet = grant;
      else offer.hosts.push(grant);
    }
    await client.approve(device, { sidebar, manager: sidebar, ...(selected.length && { offer }) });
    for (const grant of [...offer.hosts, ...(offer.tet ? [offer.tet] : [])]) {
      db.prepare("UPDATE grants SET pending=0 WHERE tag=?").run(grant.tag);
    }
  } catch {
    await revokePending(db, config);
    throw new OperatorError("Approval failed. Check list and the selected local services before retrying.");
  }
}

async function reconcile({ db, config, client }) {
  let status;
  try {
    status = await client.status();
  } catch (error) {
    if (error.status === 401) db.exec("UPDATE grants SET pending=1");
  }
  const trusted = status?.status === "connected" && (status.manager ||
    status.devices.some(d => d.id === client.id && d.operator && d.approvedBy));
  if (trusted) {
    const live = new Set(status.devices.filter(d => !d.pending).map(d => d.id));
    for (const { device } of db.prepare("SELECT DISTINCT device FROM grants").all()) {
      if (!live.has(device)) db.prepare("UPDATE grants SET pending=1 WHERE device=?").run(device);
    }
  }
  await revokePending(db, config);
  check(trusted, "Cannot check membership. Verify Connect and this operator's authorization.");
}

export function owner(directory) {
  async function run(action) {
    try {
      const dir = privatePath(resolve(directory), true);
      const config = JSON.parse(readPrivate(join(dir, "owner.json")));
      using db = openState(dir);
      // Serialize one command at a time, including between durable writes. A
      // watcher releases the lock between polls, and a crash releases it too.
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
      db.exec("CREATE TABLE IF NOT EXISTS device (credentials TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS grants (device TEXT, service TEXT, tag TEXT PRIMARY KEY, pending INTEGER)");
      const row = db.prepare("SELECT credentials FROM device").get();
      const client = row && await Connect.restore(JSON.parse(row.credentials));
      try { return await action({ db, config, client }); }
      finally {
        if (client && !JSON.parse(row.credentials).instance && client.credentials().instance) {
          db.prepare("UPDATE device SET credentials=? WHERE credentials=?")
            .run(JSON.stringify(client.credentials()), row.credentials);
        }
      }
    } catch (error) {
      if (error instanceof OperatorError) throw error;
      if (error.errcode === 5) throw new OperatorError("Operator busy. Retry shortly.");
      throw new OperatorError("Check local configuration, enrollment and Connect availability.");
    }
  }

  return {
    web: () => run(async ({ config, client }) => {
      const { webOrigin, origin } = config;
      check(client && origin === client.origin && webOrigin, "Enroll this web host in Connect first.");
      const verify = async () => {
        const { status, accountId, devices } = await client.status();
        const self = devices?.find(d => d.id === client.id);
        check(status === "connected" && self?.operator && !self.pending && self.webOrigin === webOrigin &&
          /^[\w-]{43}$/.test(accountId), "Approve this web address in Connect first.");
        return accountId;
      };
      const accountId = await verify();
      const web = config.webConfig === undefined ? null : JSON.parse(readPrivate(config.webConfig));
      check(config.webConfig === undefined || web?.accountId === accountId,
        "Bind the web sessions to this operator's verified Connect account.");
      return {
        id: client.id, origin, webOrigin, accountId, web,
        tetConfig: config.tet?.url === webOrigin ? config.tet.config : null,
        async check() {
          try { return await verify() === accountId; }
          catch (error) {
            if (error instanceof OperatorError || [401, 403].includes(error.status)) return false;
            throw error;
          }
        },
        async redeem(ticket) {
          const result = await client.redeem(ticket, webOrigin);
          return result.accountId === accountId;
        },
      };
    }),
    enroll: () => run(async ({ db, config, client }) => {
      if (!client) {
        client = await Connect.begin(config.origin, config.name, undefined, { operator: true, webOrigin: config.webOrigin });
        db.prepare("INSERT INTO device VALUES (?)").run(JSON.stringify(client.credentials()));
      }
      return { name: client.name, ...client.signIn };
    }),
    list: () => run(async ({ client }) => {
      const { status, devices, accountId } = await client.status();
      const rows = status === "connected" ? devices : [];
      return { id: client.id, status, accountId, devices: rows.map(d => ({
        id: d.id, name: d.name, phrase: d.phrase, webOrigin: d.webOrigin,
        pending: !!d.pending, manager: !!d.manager, sidebar: !!d.sidebar, operator: !!d.operator,
      })) };
    }),
    start: ({ sidebar = false } = {}) => run(async ({ client }) => {
      check(typeof sidebar === "boolean" && (await client.status()).status === "first",
        "Sign in first. Only the first computer can initialize Connect.");
      await client.start(sidebar ? {} : null);
    }),
    approve: (id, phrase, selection) => run(ctx => approve(ctx, id, phrase, selection)),
    revoke: (id, name) => run(async ({ db, config }) => {
      const match = services(config).filter(s => name === "--tet" ? s.tet : s.host?.name === name);
      check(match.length === 1 && db.prepare("UPDATE grants SET pending=1 WHERE device=? AND service=?")
        .run(id, match[0].id).changes, "Choose an issued grant by computer ID and host name or --tet.");
      await revokePending(db, config);
    }),
    remove: id => run(async ({ db, config, client }) => {
      check(id !== client.id, "Use a different manager to remove this operator.");
      await client.remove(id);
      db.prepare("UPDATE grants SET pending=1 WHERE device=?").run(id);
      await revokePending(db, config);
    }),
    reconcile: () => run(reconcile),
  };
}

async function main([dir, command, ...args]) {
  const operator = owner(dir);
  const usage = "Use ./nostreka-ai connect DIR enroll|list|start|approve|revoke|remove|reconcile. See connect/OWNER.md.";
  if (command === "approve") {
    const [id, phrase, ...flags] = args;
    const { values } = parseArgs({ args: flags, options: {
      host: { type: "string", multiple: true }, sidebar: { type: "boolean" }, tet: { type: "boolean" },
    } });
    return operator.approve(id, phrase, { hosts: values.host, sidebar: values.sidebar, tet: values.tet });
  }
  if (command === "revoke" && args.length === 2) return operator.revoke(args[0], args[1]);
  if (command === "remove" && args.length === 1) return operator.remove(args[0]);
  if (command === "start" && (args.length === 0 || (args.length === 1 && args[0] === "--sidebar"))) {
    return operator.start({ sidebar: !!args.length });
  }
  if (command === "reconcile" && args.length === 1 && args[0] === "--watch") {
    for (;;) {
      try {
        await operator.reconcile();
      } catch (error) {
        console.error(error.message);
      }
      await delay(30_000);
    }
  }
  check(["enroll", "list", "reconcile"].includes(command) && !args.length, usage);
  return operator[command]();
}

if (import.meta.main && process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(`Usage: ./nostreka-ai connect DIR COMMAND

  enroll
  list
  start [--sidebar]
  approve ID PHRASE [--host NAME]... [--tet] [--sidebar]
  revoke ID NAME|--tet
  remove ID
  reconcile [--watch]

See connect/OWNER.md for setup and device verification.`);
} else if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)) ?? { ok: true }, null, 2));
  } catch (error) {
    console.error(error instanceof OperatorError ? error.message : "Invalid command. See connect/OWNER.md.");
    process.exitCode = 1;
  }
}

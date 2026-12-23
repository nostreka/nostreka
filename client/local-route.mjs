// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { browserOpening } from "./browser-channel.mjs";
import { threadReadSocket } from "./thread-read.mjs";

function operatorId(saved) {
  return createHash("sha256").update(saved.credentials.publicKey).digest("base64url");
}

// All paths, the engine identity and the person come from this installation.
async function installationAt(root) {
  const config = join(dirname(root), "hosting.json");
  const { binding, bindingPath, requireBinding } = await import(pathToFileURL(join(root, "connect/pair.mjs")));
  const installation = binding(config);
  if (!installation || installation.initializing || !["agent", "both"].includes(installation.role)) return;
  const { home, operator, environmentId, external } = installation;
  const file = bindingPath(operator, external);
  const saved = binding(file);
  if (!saved || saved.owner || saved.storageOnly || saved.browserOnly || saved.environmentId !== environmentId ||
      (external ? saved.home !== home : saved.home || saved.person || operator !== home)) return;
  requireBinding(saved);
  const host = operatorId(saved);
  return { host, config, installation, file, binding, saved };
}

export async function localOperator(root) {
  return (await installationAt(root))?.host;
}

// Presentation only. The personal service can be paired alongside the
// configured operator, even when it isn't eligible for an offline route.
export async function localOperators(root, personalHome) {
  const { binding, bindingPath, requireBinding } = await import(pathToFileURL(join(root, "connect/pair.mjs")));
  const installation = binding(join(dirname(root), "hosting.json"));
  const hosts = new Set();
  for (const operator of new Set([installation?.operator, personalHome])) {
    if (!operator) continue;
    for (const external of [false, true]) {
      try {
        const saved = binding(bindingPath(operator, external));
        if (!saved || saved.owner || !saved.environmentId || !saved.credentials?.publicKey ||
            (external ? !saved.home : saved.home || saved.person)) continue;
        requireBinding(saved);
        const home = external ? saved.home : operator;
        if (operator === installation?.operator && external === !!installation.external &&
            (installation.initializing || installation.home !== home ||
             installation.environmentId !== saved.environmentId)) continue;
        const marker = join(home, "userdata/environment-id");
        const stat = lstatSync(marker);
        if (stat.isFile() && stat.uid === process.getuid() &&
            readFileSync(marker, "utf8").trim() === saved.environmentId) hosts.add(operatorId(saved));
      } catch {
        // An unreadable or unsafe binding doesn't identify a local host.
      }
    }
  }
  return [...hosts];
}

export async function localRoute(root, profile) {
  const local = await installationAt(root);
  if (!local || local.host !== profile.host) return;
  const { config, installation, file, binding, saved } = local;
  const { home, environmentId, external, port } = installation;
  const { id, device, owner, host } = profile;
  if (!/^[\w-]{43}$/.test(device) || saved.managerId !== owner ||
      profile.origin !== saved.credentials.origin || profile.instance !== saved.credentials.instance) return;
  const url = "http://127.0.0.1:" + port;
  const runtime = () => JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
  const server = runtime();
  if (server.origin !== url || !server.ownerId) return;

  function authorized() {
    try {
      if (JSON.stringify(binding(file)) !== JSON.stringify(saved) ||
          JSON.stringify(binding(config)) !== JSON.stringify(installation)) return false;
      using db = new DatabaseSync(file + ".fleet.sqlite", { readOnly: true, timeout: 500 });
      return !!db.prepare("SELECT 1 FROM routes WHERE id=? AND operator=? AND retired=0 " +
        "AND NOT EXISTS (SELECT 1 FROM blocked WHERE id IN (?,?,?))").get(id, host, device, host, owner);
    } catch {
      // An unreadable ledger suspends access without declaring the grant revoked.
      return null;
    }
  }
  function online() {
    try {
      const state = runtime();
      return state.ownerId === server.ownerId && state.origin === url;
    } catch { return false; }
  }
  if (!authorized()) return { stale: true, personalHome: external ? undefined : home };
  const peer = await import(pathToFileURL(join(root, "connect/peer.mjs"))).catch(() => null);
  const peerStatus = peer?.peerStatus?.(installation.operator, saved) ?? "update";

  function browserSocket(grant, signal) {
    const browser = browserOpening(home, id, grant, device, signal, () => !signal.aborted);
    return approval => address => {
      const target = new URL(address);
      if (!browser || !authorized() || !online() ||
          target.origin !== url.replace(/^http/, "ws") || target.pathname !== "/ws") throw new Error();
      return browser.open(address, target.searchParams.get("wsTicket"), { ...approval, opening: browser.id });
    };
  }

  async function open(signal) {
    let grant, release;
    if (external) {
      const { existingSessions } = await import(pathToFileURL(join(root, "connect/existing.mjs")));
      // Use the operator's crash recovery with a separate journal per browser.
      const db = new DatabaseSync(file + ".local-" + device + ".sqlite");
      const sessions = existingSessions(db, saved);
      const route = { id, device, service: "host" };
      release = async () => {
        try { await sessions.release(id); } finally { db.close(); }
      };
      try {
        await sessions.reconcile([route]);
        grant = await sessions.acquire(route, () => !signal.aborted && authorized() && online());
      } catch (error) {
        await release();
        throw error;
      }
    } else {
      const { attach } = await import(pathToFileURL(join(root, "web/host.mjs")));
      const link = await attach(home, true, environmentId, () => {}, { ownerSession: true });
      grant = { name: saved.credentials.name, environmentId, url: link.frame.origin, personal: true,
        auth: { type: "bearer", token: link.frame.access }, expiresAt: link.frame.expiresAt };
      release = link.close;
    }
    try {
      if (signal.aborted || !authorized() || !online() || grant.url !== url || grant.environmentId !== environmentId) throw new Error();
      return { ...grant, release, peerStatus,
        threadReadSocket: threadReadSocket(home, grant, device),
        browserSocket: browserSocket(grant, signal) };
    } catch (error) {
      await release();
      throw error;
    }
  }
  return { id, environmentId, online, authorized, open, url, peerStatus,
    browserOperator: host, personalHome: external ? undefined : home, browserSocket };
}

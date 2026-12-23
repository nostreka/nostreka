// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import * as http2 from "node:http2";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspectSeszat } from "../shared/host-grant.mjs";
import { binding, bindingPath, requireBinding } from "./pair.mjs";
import { descriptor, forward, request } from "./peer-http.mjs";

const warn = () => console.error("Could not reconcile Connect peer sessions. Will retry.");
const renewBefore = 60_000;

export function peerOwner(saved, { environmentId, environmentOwnerSubject, people }) {
  if (environmentId !== saved.environmentId) return false;
  if (!environmentOwnerSubject) return !saved.person && !people.length;
  return !!saved.accountId && saved.person?.accountId === saved.accountId &&
    saved.person.subject === environmentOwnerSubject && people.some(p => p.subject === environmentOwnerSubject);
}

export function peerHost(home, origin, file = bindingPath(home)) {
  const directory = dirname(file);
  const history = file + ".fleet.sqlite";
  const links = new Map(), connections = new Map(), pending = new Map(), issuing = new Set();
  let db, api, inspecting, stopped = false;

  // Both operator implementations commit withdrawals here before retiring a
  // grant. A missing database or an unavailable listener proves no withdrawal.
  function state({ id, host, device, side, managerId }) {
    try {
      using fleet = new DatabaseSync(history, { readOnly: true, timeout: 100 });
      if (fleet.prepare("SELECT 1 FROM blocked WHERE id IN (?,?,?)").get(host, device, managerId)) return "ended";
      const route = fleet.prepare("SELECT operator, retired FROM routes WHERE id=?").get(id);
      if (route?.retired) return "ended";
      if (route?.operator === (side === "host" ? host : device)) return "active";
    } catch { /* An uncertain grant stays offline. */ }
    return "offline";
  }
  function save(grant) {
    db.prepare("INSERT OR REPLACE INTO peers VALUES (?,?)").run(grant.id, JSON.stringify(grant));
    links.set(grant.id, grant);
  }
  function close(id) {
    const current = connections.get(id);
    connections.delete(id);
    current?.session?.destroy();
    current?.socket.destroy();
  }
  async function reconcile() {
    for (const grant of links.values()) {
      const status = state(grant);
      if (status !== "active") close(grant.id);
      if (status !== "ended" || pending.has(grant.id)) continue;
      const retire = async () => {
        for (const session of grant.sessions ?? []) await api.revoke(session);
        db.prepare("DELETE FROM peers WHERE id=?").run(grant.id);
        links.delete(grant.id);
      };
      pending.set(grant.id, retire().catch(warn).finally(() => pending.delete(grant.id)));
    }
    await Promise.all(pending.values());
  }

  async function accept(socket, route) {
    const { id, side, environmentId } = route;
    if (stopped || !["host", "device"].includes(side) || state(route) !== "active" || pending.has(id)) return socket.destroy();
    const runtime = JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
    if (runtime.pid !== process.pid || runtime.origin !== origin ||
        readFileSync(join(home, "userdata/environment-id"), "utf8").trim() !== environmentId) return socket.destroy();
    // Both ends check their own pinned account against the current roster.
    // Concurrent channels may share a probe, never cache a previous owner.
    inspecting ??= inspectSeszat(home).finally(() => { inspecting = undefined; });
    const check = await inspecting;
    const saved = binding(file);
    requireBinding(saved);
    const operator = createHash("sha256").update(saved.credentials.publicKey).digest("base64url");
    if (operator !== (side === "host" ? route.host : route.device) || saved.managerId !== route.managerId ||
        (saved.home ?? home) !== home || saved.environmentId !== environmentId || !peerOwner(saved, check) ||
        socket.destroyed || stopped || state(route) !== "active") return socket.destroy();
    if (issuing.has(id)) return socket.destroy();
    close(id);
    const connection = { socket };
    connections.set(id, connection);
    const current = () => !stopped && !socket.destroyed && connections.get(id) === connection && state(route) === "active";
    socket.once("close", () => {
      if (connections.get(id) === connection) connections.delete(id);
      if (!stopped) void reconcile().catch(warn);
    });
    let grant = links.get(id);
    if (grant && (grant.host !== route.host || grant.device !== route.device || grant.managerId !== route.managerId ||
        grant.side !== side || grant.environmentId !== environmentId)) return socket.destroy();
    grant ??= { ...route, linkedAt: Date.now() };
    if (side === "host") {
      if (!grant.session || grant.session.expiresAt <= Date.now() + renewBefore) {
        issuing.add(id);
        const issued = await api.issue("Connect " + route.device.slice(0, 8)).finally(() => issuing.delete(id));
        grant.session = { ...issued, generation: randomUUID() };
        // Work from an earlier generation can outlive the session itself.
        (grant.sessions ??= []).push(issued.sessionId);
        save(grant);
        if (!current()) {
          await reconcile();
          return socket.destroy();
        }
      }
      const server = http2.createServer({ settings: { maxConcurrentStreams: 64 } });
      server.on("session", session => { connection.session = session; });
      server.on("sessionError", () => socket.destroy());
      server.on("stream", (stream, headers) => {
        stream.on("error", () => {});
        if (!current() || !grant.session || grant.session.expiresAt <= Date.now()) return socket.destroy();
        forward(stream, headers, origin, grant.session, expiry => {
          if (!current()) return;
          if (expiry) grant.session.expiresAt = expiry;
          else delete grant.session;
          save(grant);
          if (!expiry) close(id); // Reissue on reconnect. Never replay a failed call.
        }).catch(() => stream.destroy());
      });
      socket.write(Buffer.of(1));
      server.emit("connection", socket);
    } else {
      socket.write(Buffer.of(1));
      const client = connection.session = http2.connect("http://peer.invalid", { createConnection: () => socket });
      client.on("error", () => socket.destroy());
      client.on("goaway", () => socket.destroy());
      let generation, expiresAt;
      function metadata(value, expiry) {
        if (!current() || typeof value !== "string" || !/^[a-f0-9-]{36}$/.test(value) ||
            generation && value !== generation || !Number.isSafeInteger(expiry) || expiry <= Date.now()) return false;
        generation = value;
        expiresAt = Math.max(expiresAt ?? 0, expiry);
        if (connection.link && expiresAt > grant.link.expiresAt) {
          grant.link.expiresAt = expiresAt;
          save(grant);
        }
        return true;
      }
      const response = await request(client, descriptor, { signal: AbortSignal.timeout(15000) }, metadata);
      const info = await response.json();
      if (!response.ok || !current() || !info.environmentId?.trim() || !info.label?.trim() ||
          info.environmentId === environmentId || grant.link && grant.link.environmentId !== info.environmentId) return socket.destroy();
      grant.link = { id: id + "/" + generation, label: info.label, environmentId: info.environmentId, linkedAt: grant.linkedAt, expiresAt };
      save(grant);
      connection.link = grant.link;
      connection.fetch = (path, init) => {
        if (!current()) throw new Error("Peer is offline.");
        return request(client, path, init, metadata);
      };
    }
  }

  function peerLinks() {
    const result = [];
    for (const grant of links.values()) {
      if (!grant.link) continue;
      const status = state(grant);
      if (status === "ended") continue;
      const connection = status === "active" && connections.get(grant.id);
      result.push({ ...grant.link, fetch: connection?.link === grant.link ? connection.fetch : undefined });
    }
    return result;
  }

  async function start() {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const database = file + ".peers.sqlite";
    db = new DatabaseSync(database);
    chmodSync(database, 0o600);
    db.exec("CREATE TABLE IF NOT EXISTS peers (id TEXT PRIMARY KEY, grant_json TEXT NOT NULL)");
    for (const row of db.prepare("SELECT grant_json FROM peers").all()) {
      const grant = JSON.parse(row.grant_json);
      links.set(grant.id, grant);
    }
    await reconcile();
    folder = mkdtempSync("/tmp/nostreka-peer-");
    const path = join(folder, "engine");
    server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      let preface = "";
      function read(chunk) {
        preface += chunk.toString();
        if (preface.length > 2048) return socket.destroy();
        if (!preface.endsWith("\n")) return;
        socket.pause();
        socket.off("data", read);
        try {
          const route = JSON.parse(preface);
          accept(socket, route).catch(() => socket.destroy());
        } catch { socket.destroy(); }
      }
      socket.on("data", read);
    });
    server.listen(path);
    await once(server, "listening");
    const check = () => { if (!stopped) void reconcile().catch(warn); };
    watcher = watch(directory, (_, name) => { if (name?.startsWith(basename(history))) check(); });
    watcher.on("error", warn);
    writeFileSync(file + ".peer", JSON.stringify({ path, pid: process.pid }), { mode: 0o600 });
    timer = setInterval(() => {
      check();
      for (const grant of links.values()) if (grant.session?.expiresAt <= Date.now() + renewBefore) close(grant.id);
    }, 5000);
  }

  let folder, server, watcher, timer;
  function cleanup() {
    clearInterval(timer);
    watcher?.close();
    for (const id of connections.keys()) close(id);
    server?.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
    db?.close();
    links.clear();
  }

  async function peerSessions(sessions) {
    api = sessions;
    const stop = () => {
      stopped = true;
      try { cleanup(); } catch { links.clear(); }
    };
    try { await start(); }
    catch {
      stop();
      console.error("Starting Seszat without Connect links.");
      return () => {};
    }
    return stop;
  }
  return { peerLinks, peerSessions };
}

// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserClient, packet, validRequest } from "../shared/browser-protocol.mjs";

async function prepare(path) {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await lstat(parent);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077))
    throw new Error("Use a private directory for the Gecko relay.");
  const old = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!old) return;
  if (!old.isSocket() || old.uid !== process.getuid()) throw new Error("Gecko relay path in use.");
  const probe = createConnection({ path });
  try {
    await once(probe, "connect");
    throw new Error("Gecko relay already running.");
  } catch (error) {
    if (error.code !== "ECONNREFUSED" || (await lstat(path)).ino !== old.ino) throw error;
    await unlink(path);
  } finally { probe.destroy(); }
}

// The Connect device whose grant set up Browser here. Before the device file, only saved tabs
// named it. Null means the directory does not say.
function browserDevice(dir) {
  try { return readFileSync(join(dir, "device"), "utf8"); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    const peers = new Set(JSON.parse(readFileSync(join(dir, "tabs.json"), "utf8")).tabs.map(t => t.peer));
    return peers.size > 1 ? "" : [...peers][0] ?? null;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Seszat uses Browser instead of Chromium while this directory exists, so remove it only
// when Connect confirms that this device has no Browser grant. `sole` means no other
// person's pairing can own an unnamed directory.
export function forgetBrowser(home, device, sole) {
  const dir = join(home, "userdata/browser");
  try {
    if (!existsSync(dir) || (browserDevice(dir) ?? (sole ? device : null)) !== device) return;
    for (const name of readdirSync(dir))
      if (/^(agent\.sock|device|tabs\.json(\.[\da-f-]{36})?)$/.test(name)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  } catch {}
}

// A repeated pairing gets a new device ID. Its own grants now decide.
export function moveBrowser(home, from, to) {
  const dir = join(home, "userdata/browser");
  try {
    if (existsSync(dir) && browserDevice(dir) === from) writeFileSync(join(dir, "device"), to, { mode: 0o600 });
  } catch {}
}

async function authorized(socket, home) {
  const child = spawn(fileURLToPath(new URL("../nostreka-ai", import.meta.url)),
    ["listen", "--check-browser-peer", home], { stdio: [socket, "ignore", "ignore"], timeout: 5000 });
  return (await once(child, "exit"))[0] === 0;
}

const refused = reason => ({ meta: { refused: reason } });

// Private, PID-checked endpoint for the local server. Only this process holds
// Connect grants. The socket never carries viewport updates or owner input.
export function executorBridge(home, environment, verify = authorized) {
  const path = join(home, "userdata/browser/agent.sock");
  const services = new Map(), sockets = new Set(), bindings = new Map();
  let server, starting;
  const keyOf = thread => JSON.stringify([environment, thread]);
  function lose(socket) {
    sockets.delete(socket);
    for (const [key, record] of bindings) {
      if (record.socket !== socket) continue;
      bindings.delete(key);
      for (const service of services.values()) {
        void service.client.call({ op: "run", environment, thread: record.thread,
          run: null, previousRun: record.run }).catch(() => service.client.close());
      }
    }
  }
  async function handle(socket, body) {
    const { id, op, run, thread, browser, tab } = body;
    if (op === "hello") return { meta: { protocol: 1 } };
    if (body.environment !== environment || typeof thread !== "string" || !thread || thread.length > 512)
      return refused("request");
    const peers = [...services.values()];
    if (op === "catalog") {
      const results = await Promise.all(peers.map(async s => {
        const { meta } = await s.client.call({ op, environment, thread });
        if (!Array.isArray(meta.tabs) || services.get(s.host) !== s) return;
        return { browser: s.host, tabs: meta.tabs.filter(t => t.browser === s.host &&
          t.peer === s.device && t.thread === thread && t.environment === environment),
          closed: meta.closed ?? [] };
      }));
      const live = results.filter(Boolean);
      return { meta: { tabs: live.flatMap(r => r.tabs), online: live.map(r => r.browser),
        closed: live.flatMap(r => r.closed) } };
    }
    const key = keyOf(thread), binding = bindings.get(key);
    if (op === "run") {
      if (run === null) {
        if (!binding || socket !== binding.socket || binding.run !== body.previousRun) return refused("revoked");
        bindings.delete(key);
      } else if (typeof run !== "string" || !run || run.length > 512) return refused("request");
      if (!peers.length) return refused("offline");
      const next = { socket, thread, run, executions: new Map() };
      if (run !== null) bindings.set(key, next);
      await Promise.all(peers.map(async service => {
        const { meta } = await service.client.call({ op, environment, thread, run, previousRun: body.previousRun });
        if (meta.refused || run !== null && meta.generation == null) throw new Error("Run expired.");
        next.executions.set(service, meta.generation);
      }));
      if (run !== null && bindings.get(key) !== next) return refused("revoked");
      return { meta: { ok: true } };
    }
    if (!binding || binding.run !== run || binding.socket !== socket) return refused("revoked");
    if (!["open", "command", "close", "outcome"].includes(op)) return refused("request");
    if (op === "outcome" && !browser && validRequest(body.ref)) {
      const known = (await Promise.all(peers.map(async service => {
        const execution = binding.executions.get(service);
        if (execution == null) return;
        const { meta } = await service.client.call({ op, environment, thread, run, execution, ref: body.ref });
        return meta.disposition;
      }))).filter(d => d && d !== "unknown" && d !== "absent");
      if (bindings.get(key) !== binding) return refused("revoked");
      return { meta: { disposition: known.length === 1 ? known[0] : "unknown" } };
    }
    const candidates = peers.filter(s => op === "open" ? s.placement === "open" : s.host === browser);
    if (candidates.length !== 1) return refused(op === "open" ? "no-default" : "offline");
    const [service] = candidates;
    const execution = binding.executions.get(service);
    if (execution == null) return refused("revoked");
    // The local socket carries file contents as text. Connect does not have to.
    let command = body.command, contents;
    if (command?.op === "upload") {
      if (!service.uploads) return refused("unsupported");
      if (typeof command.data === "string") {
        contents = Buffer.from(command.data, "base64");
        command = { ...command, data: undefined };
      }
    }
    const result = await service.client.call({ op, environment, thread, run, tab, execution,
      assignment: service.generation, worker: body.worker ?? service.worker, url: body.url,
      generation: body.generation, command, ref: body.ref }, id, contents);
    if (bindings.get(key) !== binding || services.get(service.host) !== service) return refused("revoked");
    return result;
  }
  async function accept(socket) {
    if (sockets.size >= 16) return socket.destroy();
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => lose(socket));
    if (!await verify(socket, home) || socket.destroyed) return socket.destroy();
    // A replacement server may connect before the listener has dropped its old grants.
    const peers = [...services.values()];
    if (!peers.length) return socket.destroy();
    if (peers[0].server) {
      const { ownerId } = JSON.parse(await readFile(join(home, "userdata/server-runtime.json"), "utf8"));
      if (peers.some(peer => peer.server !== ownerId || services.get(peer.host) !== peer)) return socket.destroy();
    }
    let line = Buffer.alloc(0);
    const pending = new Set();
    for await (const bytes of socket) {
      line = Buffer.concat([line, bytes]);
      for (let at; (at = line.indexOf(10)) >= 0;) {
        if (at > 120 * 1024 || pending.size >= 24) return socket.destroy();
        const body = JSON.parse(line.toString("utf8", 0, at));
        line = line.subarray(at + 1);
        const { id } = body;
        if (!validRequest(id) || pending.has(id)) return socket.destroy();
        pending.add(id);
        void handle(socket, body).then(({ meta, bytes }) => {
          if (socket.destroyed) return;
          if (socket.writableLength > 32 * 1024 * 1024) return socket.destroy();
          socket.write(packet({ ...meta, id }, bytes));
        }).catch(() => socket.destroy()).finally(() => pending.delete(id));
      }
      if (line.length > 120 * 1024) return socket.destroy();
    }
  }
  async function listen(device) {
    await prepare(path);
    writeFileSync(join(dirname(path), "device"), device, { mode: 0o600 });
    const endpoint = createServer(socket => void accept(socket).catch(() => socket.destroy()));
    endpoint.listen(path);
    await once(endpoint, "listening");
    chmodSync(path, 0o600);
    server = endpoint;
    endpoint.on("error", () => close());
  }
  function close() {
    for (const socket of sockets) socket.destroy();
    for (const service of services.values()) service.client.close();
    services.clear();
    server?.close();
    server = starting = null;
  }
  return {
    close,
    async open(route, channel, current, ownerId) {
      if (route.side !== "device" || route.browser?.scope !== "executor" || route.service !== "browser" ||
          route.web || route.browser.device !== route.device) throw new Error("Invalid Browser grant.");
      const client = browserClient(channel, current);
      const info = await client.hello(route);
      // Turning Browser off removed the directory together with the socket.
      if (server && !existsSync(path)) {
        server.close();
        server = starting = null;
      }
      starting ??= listen(route.device).catch(error => { starting = null; throw error; });
      await starting;
      if (!current() || !channel.active) throw new Error("Browser disconnected.");
      const service = { ...info, client, host: route.host, device: route.device, server: ownerId };
      if ([...services.values()].some(peer => peer.server !== ownerId)) {
        for (const socket of sockets) socket.destroy();
        for (const peer of services.values()) peer.client.close();
        services.clear();
      }
      const previous = channel.onclose;
      channel.onclose = code => {
        if (services.get(route.host) === service) {
          services.delete(route.host);
          // The next authenticated Seszat connection must establish fresh runs.
          for (const socket of sockets) socket.destroy();
        }
        previous?.(code);
      };
      services.get(route.host)?.client.close();
      services.set(route.host, service);
    },
  };
}

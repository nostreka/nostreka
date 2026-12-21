// SPDX-License-Identifier: MPL-2.0
// One Connect tools grant can also carry browser tabs in the opposite
// direction. Work RPCs use numeric IDs. Each local tab connection gets a
// fresh string ID so a delayed packet can never enter a replacement socket.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync } from "node:fs";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute } from "node:path";

const browserId = id => typeof id === "string" && /^gecko:[a-f0-9-]{36}$/.test(id);
const maxLine = 128 * 1024;
const piece = 48 * 1024;

export function geckoPath(route, env = process.env) {
  // A tools grant alone never enables browser access. Both endpoints
  // select that pairing and supply their own private socket path.
  if (route.service !== "tools" || route.mode !== "control" || route.web ||
      !route.id || !route.host || !["host", "device"].includes(route.side)) return;
  // A work host has a single owner browser. Tet can serve several work hosts.
  const grants = env.NOSTREKA_GECKO_GRANTS?.split(",").map(id => id.trim()).filter(Boolean);
  if (!grants?.includes(route.id) || (route.side === "host" && grants.length !== 1)) return;
  const path = route.side === "device" ? env.NOSTREKA_GECKO_SOCKET : env.NOSTREKA_GECKO_RELAY;
  if (path && isAbsolute(path)) return path;
}

function connections(channel, onMessage, onBinary, stop) {
  const tabs = new Map();
  const { onmessage, onbinary, onclose } = channel;
  channel.onmessage = message => {
    if (!browserId(message.id)) return onmessage(message);
    onMessage(tabs, message.id, message.gecko);
  };
  if (onBinary) channel.onbinary = (id, bytes) =>
    browserId(id) ? onBinary(tabs.get(id), bytes) : onbinary(id, bytes);
  channel.onclose = code => {
    stop?.();
    for (const socket of tabs.values()) socket.destroy();
    tabs.clear();
    onclose?.(code);
  };
  return tabs;
}

function end(channel, tabs, id) {
  if (!tabs.delete(id)) return;
  void channel.send({ id, gecko: null }).catch(() => channel.close());
}

function drop(tabs, id) {
  tabs.get(id)?.destroy();
  tabs.delete(id);
}

// Tet connects only to its locally configured Firefox. Never accept a socket
// address or an environment namespace from the other end of the channel.
export function serveGecko(channel, path, environmentId, device) {
  async function replies(tabs, id, socket) {
    try {
      for await (const bytes of socket) {
        for (let offset = 0; offset < bytes.length; offset += piece) {
          if (!tabs.has(id)) return;
          await channel.sendBinary(id, bytes.subarray(offset, offset + piece));
        }
      }
    } catch {
      // The broker invalidates its references on EOF. Never retry a click.
    } finally {
      socket.destroy();
      end(channel, tabs, id);
    }
  }
  connections(channel, (tabs, id, command) => {
    if (command === null) return drop(tabs, id);
    let socket = tabs.get(id);
    if (!socket) {
      if (command?.op !== "bind" || command.environment !== environmentId || tabs.size >= 128) {
        void channel.send({ id, gecko: null }).catch(() => channel.close());
        return;
      }
      command = { op: "bind", environment: JSON.stringify([device, environmentId]),
        thread: command.thread, tab: command.tab };
      socket = createConnection({ path });
      tabs.set(id, socket);
      void replies(tabs, id, socket);
    } else if (command?.op === "bind") {
      return socket.destroy();
    }
    const line = JSON.stringify(command ?? null) + "\n";
    if (Buffer.byteLength(line) > maxLine || socket.writableLength > maxLine * 2) return socket.destroy();
    socket.write(line);
  });
}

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

// The local Seszat broker already serializes requests per tab. Keep the
// binary path flow-controlled all the way to its reader.
export async function relayGecko(channel, path, signal) {
  await prepare(path);
  signal.throwIfAborted();
  const server = createServer(socket => {
    if (signal.aborted || tabs.size >= 128) return socket.destroy();
    const id = "gecko:" + randomUUID();
    tabs.set(id, socket);
    void commands(socket, id);
  });
  async function commands(socket, id) {
    let line = Buffer.alloc(0);
    try {
      for await (const data of socket) {
        line = line.length ? Buffer.concat([line, data]) : data;
        for (let at; (at = line.indexOf(10)) >= 0;) {
          if (at >= maxLine || !tabs.has(id)) return;
          const gecko = JSON.parse(line.toString("utf8", 0, at));
          line = line.subarray(at + 1);
          await channel.send({ id, gecko });
        }
        if (line.length >= maxLine) return;
      }
    } catch {
      // Invalid input or a disconnected route ends this binding.
    } finally {
      socket.destroy();
      end(channel, tabs, id);
    }
  }
  try {
    server.listen(path);
    await once(server, "listening", { signal });
    signal.throwIfAborted();
    chmodSync(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  // Failed listeners must leave the ordinary work channel untouched.
  server.on("error", () => channel.close());
  const tabs = connections(channel, (tabs, id) => drop(tabs, id), (socket, bytes) => {
    if (!socket || socket.destroyed) return;
    return new Promise(resolve => socket.write(bytes, () => resolve()));
  }, () => server.close());
}

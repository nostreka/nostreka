// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { bindingPath } from "./pair.mjs";

function endpoint(home, saved) {
  const file = bindingPath(home, !!saved.home);
  const runtime = JSON.parse(readFileSync(join(saved.home ?? home, "userdata/server-runtime.json"), "utf8"));
  const { pid, path } = JSON.parse(readFileSync(file + ".peer", "utf8"));
  if (pid === runtime.pid && statSync(path).isSocket()) return path;
}

export function peerStatus(home, saved, owner) {
  if (owner && owner !== saved.person?.subject) return "owner";
  try { if (endpoint(home, saved)) return "ready"; } catch { /* No live bridge. */ }
  if (!saved.home) return "update";
  try {
    const service = JSON.parse(readFileSync(join(saved.home, "service.json"), "utf8"));
    const runtime = JSON.parse(readFileSync(join(saved.home, "userdata/server-runtime.json"), "utf8"));
    if (service.pid === runtime.pid) return "update";
  } catch { /* An independent engine has no Nostreka supervisor. */ }
  return "unmanaged";
}

// The local preface comes only from the verified operator grant. Do not mix
// remote bytes into it. Both engines then speak HTTP/2 on this one channel.
export async function openPeer(home, saved, route, channel, current) {
  if (!home || !current() || route.service !== "peer" || route.web ||
      route.expires != null || route.tetRouteId || !channel.binary) return channel.close();
  const { id, host, device, side } = route;
  const { managerId, environmentId } = saved;
  const path = endpoint(home, saved);
  if (!path) return channel.close();
  const socket = connect(path);
  channel.onclose = () => socket.destroy();
  socket.on("error", () => channel.close());
  socket.on("close", () => channel.close());
  socket.write(JSON.stringify({ id, host, device, side, managerId, environmentId }) + "\n");
  const stop = new AbortController();
  socket.once("close", () => stop.abort());
  const ready = once(socket, "readable", { signal: stop.signal }).then(() => {
    if (socket.read(1)?.[0] !== 1) throw new Error("Peer unavailable.");
  });
  channel.onmessage = () => channel.close();
  channel.onbinary = async (id, bytes) => {
    try {
      await ready;
      if (id !== "peer" || !current()) return channel.close();
      if (!socket.write(bytes)) await once(socket, "drain", { signal: stop.signal });
    } catch { channel.close(); }
  };
  await ready;
  async function send() {
    for await (const chunk of socket) {
      for (let i = 0; i < chunk.length; i += 49152) {
        if (!current()) return;
        await channel.sendBinary("peer", chunk.subarray(i, i + 49152));
      }
    }
  }
  send().catch(() => channel.close());
}

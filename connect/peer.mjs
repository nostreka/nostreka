// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

export const peerSocket = home => join(home, "userdata/secrets/peer-socket");

// The local preface comes only from the verified operator grant. Do not mix
// remote bytes into it. Both engines then speak HTTP/2 on this one channel.
export async function openPeer(home, saved, route, channel, current) {
  if (!home || !current() || saved.person || saved.home || route.service !== "peer" || route.web ||
      route.expires != null || route.tetRouteId || !channel.binary) return channel.close();
  const { id, host, device, side } = route;
  const { managerId, environmentId } = saved;
  const socket = connect(readFileSync(peerSocket(home), "utf8"));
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

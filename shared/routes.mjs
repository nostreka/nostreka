// SPDX-License-Identifier: MPL-2.0
import { connectRoute } from "./transport.mjs";

// Reconnect a granted service, never a request. Discard late completions from
// the old channel, even if a new channel for the same service is already open.
export function routes(open, down) {
  const active = new Map();
  function remove(entry) {
    active.delete(entry.route.id);
    clearTimeout(entry.timer);
    clearTimeout(entry.expiry);
    entry.channel?.close();
    down(entry.route, true);
  }
  async function dial(entry) {
    const { route } = entry;
    const { RTCPeerConnection } = await import("werift");
    if (active.get(route.id) !== entry) return;
    const channel = entry.channel = connectRoute(route, {
      Peer: RTCPeerConnection,
      onopen() {
        if (route.expires <= Date.now()) return channel.close();
        entry.retry = 500;
        return open(route, channel, () => entry.channel === channel);
      },
      onclose(code) {
        entry.channel = null;
        if (active.get(route.id) !== entry) return;
        down(route, code === 4003);
        if (code === 4003) return;
        entry.timer = setTimeout(() => dial(entry), entry.retry);
        entry.retry = Math.min(8000, entry.retry * 2);
      },
    });
  }
  return list => {
    const wanted = new Map(list.map(r => [r.id, r]));
    for (const [id, entry] of active) {
      if (!wanted.has(id)) remove(entry);
    }
    for (const route of list) {
      let entry = active.get(route.id);
      if (!entry) {
        entry = { route, retry: 500 };
        active.set(route.id, entry);
        void dial(entry);
      }
      if (route.expires) {
        entry.route.expires = route.expires;
        clearTimeout(entry.expiry);
        entry.expiry = setTimeout(() => remove(entry), Math.max(0, route.expires - Date.now()));
      }
    }
  };
}

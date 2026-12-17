// SPDX-License-Identifier: MPL-2.0
import { connectRoute } from "./transport.mjs";

// A descriptor is a permission. In v2 an operator listens once on control
// and creates a per-grant channel only when a peer actually calls.
export function routes(open, down) {
  const active = new Map();
  let endpoint, authorized, revoked;
  const waiting = new Set();
  let connecting = 0;
  function detach(entry, removed, error = new Error("Service disconnected.")) {
    clearTimeout(entry.retry);
    waiting.delete(entry);
    entry.retry = null;
    const channel = entry.channel;
    entry.channel = null;
    entry.generation++;
    entry.opening?.reject(error);
    entry.opening = null;
    channel?.close();
    if (removed) {
      clearTimeout(entry.expiry);
      active.delete(entry.route.id);
    }
    if (!entry.parked || removed) down(entry.route, removed);
  }

  function outgoing(entry) {
    const { route } = entry;
    if (entry.parked || entry.retry || entry.channel || entry.opening) return;
    if (!endpoint?.active || route.side === "host" || route.mode !== "control") return;
    if (connecting >= 3) { waiting.add(entry); return; }
    connecting++;
    void dial(entry).catch(() => {}).finally(() => {
      connecting--;
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); outgoing(next); }
    });
  }

  async function dial(entry, offer) {
    const { route } = entry;
    if (entry.opening || entry.channel) return entry.opening?.promise;
    if (!endpoint?.active || route.mode !== "control" || route.expires <= Date.now() || !authorized()) {
      throw new Error("Service offline.");
    }
    const generation = ++entry.generation;
    const current = () => generation === entry.generation && active.get(route.id) === entry;
    const ready = entry.opening = Promise.withResolvers();
    ready.promise.catch(() => {});
    const passive = route.side === "host";
    function lost(code, reason, retryAt) {
      if (!current()) return;
      const errors = {
        relay_limited: [429, "Relay limit reached. Try a direct connection on another network."],
        upgrade_required: [426, "Update Nostreka on this computer and its host."],
        expired: [503, "Reconnect to renew access."],
        overloaded: [503, "Connect is busy. Try again shortly."],
        offline: [503, "The selected host is offline."],
      };
      const [status, message] = Object.hasOwn(errors, reason) ? errors[reason] : [503, "Service disconnected."];
      detach(entry, code === 4003, Object.assign(new Error(message), { status, reason, retryAt }));
      if (code === 4003) return revoked?.(route.id);
      if (passive || entry.parked || reason === "upgrade_required" || (endpoint && !endpoint.active)) return;
      entry.retry = setTimeout(() => {
        entry.retry = null;
        outgoing(entry);
      }, Math.max((retryAt || 0) - Date.now(), entry.delay * (0.8 + Math.random() * 0.4)));
      entry.delay = Math.min(8000, entry.delay * 2);
    }
    try {
      const { RTCPeerConnection } = await import("werift");
      if (!current() || !authorized()) throw new Error("Service disconnected.");
      // Both relay and direct paths check the deadline before processing
      // or sending a frame, including on the device side of a tools grant.
      const guarded = { ...route, get expires() { return authorized() ? route.expires : 0; } };
      const channel = entry.channel = connectRoute(guarded, {
        control: endpoint, offer, Peer: RTCPeerConnection, brief: route.brief,
        async onopen(channel) {
          if (!current() || route.expires <= Date.now()) return channel.close();
          await open(route, channel, () => current() && channel.active !== false);
          if (!current()) return;
          entry.delay = 500;
          ready.resolve();
          entry.opening = null;
        },
        onclose: lost,
      });
      if (!current()) channel.close();
    } catch (error) {
      lost();
      throw error;
    }
    // An operator accepts immediately. Its handler binds after key confirmation.
    if (!passive) return ready.promise;
  }

  function update(list, control, policy = {}) {
    authorized = policy.authorized ?? (() => true);
    revoked = policy.revoked;
    const wanted = new Map(list.map(r => [r.id, r]));
    const replaced = endpoint !== control;
    endpoint = control;
    for (const [id, entry] of active) {
      const route = wanted.get(id);
      if (!route) detach(entry, true);
      else if (replaced || route.token !== entry.route.token || route.secret !== entry.route.secret ||
          route.expires !== entry.route.expires || route.mode !== entry.route.mode ||
          route.service !== entry.route.service || route.device !== entry.route.device || route.host !== entry.route.host) {
        entry.parked = false;
        detach(entry, false);
        entry.route = route;
      }
    }
    for (const route of list) {
      let entry = active.get(route.id);
      if (!entry) {
        entry = { route, delay: 500, generation: 0 };
        active.set(route.id, entry);
      }
      clearTimeout(entry.expiry);
      if (route.expires !== undefined) {
        function expire() {
          const left = route.expires - Date.now();
          if (left > 0) entry.expiry = setTimeout(expire, Math.min(2147483647, left));
          else detach(entry, true);
        }
        expire();
      }
      outgoing(entry);
    }
  }
  update.incoming = async (id, offer, control) => {
    const entry = active.get(id);
    if (!entry || !offer || control !== endpoint || !control.active || entry.route.side !== "host") return;
    if (entry.channel) detach(entry, false);
    return dial(entry, offer);
  };
  update.pause = () => {
    for (const entry of active.values()) {
      entry.parked = false;
      detach(entry, false);
    }
    endpoint = null;
  };
  update.prune = list => {
    const ids = new Set(list.map(r => r.id));
    for (const [id, entry] of active) if (!ids.has(id)) detach(entry, true);
  };
  update.park = id => {
    const entry = active.get(id);
    if (entry && endpoint && entry.route.mode === "control") {
      entry.parked = true;
      detach(entry, false);
      return true;
    }
    return false;
  };
  update.acquire = async id => {
    const entry = active.get(id);
    if (!entry || entry.route.side !== "device" || entry.route.mode === "offline") throw new Error("Service offline.");
    entry.parked = false;
    waiting.delete(entry);
    clearTimeout(entry.retry);
    entry.retry = null;
    return dial(entry);
  };
  return update;
}

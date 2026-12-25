// SPDX-License-Identifier: MPL-2.0
import { encryptedChannel } from "./channel.mjs";
import { encode } from "./transport.mjs";

const nonce = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const clock = () => ({ mono: performance.now(), wall: Date.now() });
const fresh = stamp => {
  const wall = stamp && Date.now() - stamp.wall;
  return !!stamp && performance.now() - stamp.mono < 15000 && wall >= 0 && wall < 15000;
};
const id = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const capacity = 1024 * 1024;
const useInterval = 60 * 60 * 1000;
// How long silence may last before asking whether the connection is alive.
const quietMs = 10000, busyMs = 3000;

// One generation per authenticated endpoint. A recipient that loses its socket
// takes the same channels back on a new one while Connect still holds them.
// Otherwise reconnection gets a fresh grant snapshot and fresh keys.
export async function attachControl(origin, info, {
  services = [], web = false, sessionManage, peer, signal, onchange, onoffer, onlost, onhint, onwatch, onwaiting, canOpen,
} = {}) {
  signal?.throwIfAborted();
  const base = origin.replace(/^http/, "ws");
  if (info.wire !== 2 || !/^[\w-]{43}$/.test(info.ticket) || info.relay !== base + "/v2/relay") {
    throw new Error("Unsupported Connect endpoint.");
  }
  let socket;
  const ready = Promise.withResolvers();
  const channels = new Map(), pending = new Map(), offers = new Set();
  const challenges = new Map();
  const queues = [[], []];
  let closed = false, started = false, sequence = 0, version;
  let data, bound = false, requesting = false, ticketTimeout, retry, idle, drain;
  let leaseTimer, previous = 0, queued = 0, quick = 0, failures = 0;
  let resume, resumeMs, waiting, again, ticket, subscribed, spare;
  const attempts = [];
  let heard = 0, heardAt = 0, asked = 0, probing, probeEnd, rtt = 750;
  const auth = setTimeout(() => close(4008), 20000);

  function send(message) {
    if (closed || waiting && socket.readyState !== 1) return;
    if (socket.readyState !== 1 || socket.bufferedAmount > 128 * 1024) return lose(4008);
    try { socket.send(JSON.stringify(message)); } catch { lose(4000); }
  }
  function stop(link, code = 4000, reason, retryAt, notify = true) {
    if (link.closed) return;
    link.closed = true;
    pending.delete(link.nonce);
    if (channels.get(link.id) === link) {
      channels.delete(link.id);
      if (notify) send({ type: "close", channel: link.id });
    }
    link.finish(code, reason, retryAt);
    checkIdle();
  }
  function close(code, intentional = false) {
    if (closed) return;
    closed = true;
    clearTimeout(auth);
    clearTimeout(ticketTimeout);
    clearTimeout(idle);
    clearTimeout(retry);
    clearTimeout(drain);
    clearTimeout(again);
    clearTimeout(probing);
    clearInterval(leaseTimer);
    clearInterval(pulse);
    signal?.removeEventListener("abort", cancel);
    socket.close();
    data?.close();
    leave(spare);
    for (const attempt of attempts.splice(0)) drop(attempt);
    // A control socket can expire independently of every underlying grant.
    // Only a scoped revocation or the next authenticated directory may remove it.
    for (const link of [...channels.values(), ...pending.values()]) stop(link, 4000, "offline");
    offers.clear();
    challenges.clear();
    queues.forEach(queue => { queue.length = 0; });
    if (!started) ready.reject(new Error("Cannot attach to Connect."));
    else if (!intentional) onlost?.(code, control);
  }
  const cancel = () => close(4000, true);
  signal?.addEventListener("abort", cancel, { once: true });

  // The channels stay as they are and hold what they could not deliver.
  function lose(code) {
    if (closed) return;
    if (!resume || code === 4003) return close(code);
    leave(socket);
    leave(data);
    leave(spare);
    lostRelay();
    doubt();
  }
  // Silence can end by itself, but TCP may take as long again to notice. Keep the
  // old connection and race new ones against it. Whichever answers is used.
  function doubt() {
    if (closed || waiting) return;
    // After a long sleep Connect has given the channels up. Asking for them only costs time.
    if (!resume || Date.now() - heardAt > resumeMs) return close(4008);
    clearTimeout(probing);
    probing = null;
    clearTimeout(retry);
    retry = null;
    waiting = Date.now();
    onwaiting?.(true, control);
    // Connect may have closed this connection because a later attempt reached it. Give that one time to answer.
    if (attempts.length) again = setTimeout(reattach, 3000);
    else reattach();
  }
  function reattach() {
    clearTimeout(again);
    if (closed || !waiting) return;
    if (Date.now() - waiting > resumeMs) return close(4008);
    // An attempt made without a signal repeats itself ever more slowly, so start
    // fresh ones, but leave each enough time for a handshake with seconds of delay.
    again = setTimeout(reattach, Math.min(3000, 1000 + (Date.now() - waiting) / 10));
    const attempt = { control: new WebSocket(base + "/v2/control"), relay: wantsRelay() ? new WebSocket(info.relay) : null };
    if (attempts.push(attempt) > 8) drop(attempts.shift());
    const { control: ws, relay } = attempt, early = [];
    ws.onopen = () => ws.send(JSON.stringify({ wire: 2, resume, relay: 1 }));
    // The relay needs no ticket either, and must not wait for the control socket.
    if (relay) {
      relay.binaryType = "arraybuffer";
      relay.onopen = () => relay.send(JSON.stringify({ wire: 2, resume }));
      relay.onmessage = event => { early.push(event); };
    }
    ws.onclose = event => {
      attempts.splice(0, attempts.length, ...attempts.filter(other => other !== attempt));
      // Connect no longer holds these channels. That says nothing about the grants.
      if (event.code === 4003 && waiting) close(4000);
    };
    ws.onmessage = event => {
      let v;
      try { v = JSON.parse(event.data); } catch { return close(4000); }
      attempts.splice(0, attempts.length, ...attempts.filter(other => other !== attempt));
      waiting ??= Date.now();
      leave(socket);
      leave(data);
      lostRelay();
      bind(ws);
      if (relay?.readyState < 2) follow(relay);
      hear();
      resumed(v);
      if (relay && data === relay) for (const event of early.splice(0)) relay.onmessage(event);
    };
  }
  // A goodbye would give up the channels if it still arrived.
  function leave(ws) {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(4001); } catch { /* It is gone either way. */ }
  }
  function drop(attempt) {
    leave(attempt.control);
    leave(attempt.relay);
  }
  function settle() {
    waiting = null;
    clearTimeout(again);
    // Connect follows the last hello it receives, so an attempt that already sent one still takes over.
    for (const attempt of attempts.splice(0)) {
      if (attempt.control.readyState === 1) attempts.push(attempt);
      else drop(attempt);
    }
    onwaiting?.(false, control);
  }
  function resumed(v) {
    if (v.type !== "ready" || v.wire !== 2) return close(4000);
    settle();
    sequence = failures = 0;
    const kept = new Set(v.channels);
    for (const link of [...channels.values()]) {
      const known = kept.delete(link.id);
      // The peers' greetings can be lost with the old socket, and nobody repeats them.
      if (!known || !link.opened()) stop(link, 4000, "offline", undefined, known);
    }
    for (const key of kept) send({ type: "close", channel: key });
    for (const link of pending.values()) send(link.hello);
    if (subscribed) send(subscribed);
    for (const link of channels.values()) if (link.wants) send({ type: "relay", channel: link.id });
    if (v.relayTicket) ticket = { value: v.relayTicket, until: performance.now() + 25000 };
    requestRelay();
    if (v.version !== version) {
      version = v.version;
      onchange?.(control);
    }
    // Hints sent meanwhile are gone. Ask every service that could have sent one.
    for (const id of subscribed?.ids ?? []) onhint?.(id, control);
  }

  // Connect echoes an empty lease. Traffic on either socket also proves the path is alive.
  // Without a resume a wrong guess ends the channels, and an upload can fill a slow link for a while.
  function probe(ms = resume ? Math.min(10000, Math.max(3000, 4 * rtt)) : 10000) {
    if (!started || closed) return;
    if (waiting) return reattach();
    const end = performance.now() + ms;
    if (probing && end >= probeEnd) return;
    clearTimeout(probing);
    probing = setTimeout(doubt, ms);
    probeEnd = end;
    asked = performance.now();
    send({ type: "lease", channels: [], challenge: nonce() });
  }
  function hear() {
    heard = performance.now();
    heardAt = Date.now();
  }
  function answered() {
    hear();
    if (waiting) {
      settle();
      requestRelay();
    }
    if (!probing) return;
    clearTimeout(probing);
    probing = null;
    rtt = rtt * 0.75 + (heard - asked) * 0.25;
  }
  // Nothing reports a connection that died silently. An operator renews leases instead.
  const pulse = setInterval(() => {
    if (!started || waiting || probing || leaseTimer || !(channels.size || pending.size)) return;
    const busy = pending.size || [...channels.values()].some(link => link.unanswered?.());
    if (performance.now() - heard >= (busy ? busyMs : quietMs)) probe();
  }, 1000);

  // Leases start when the operator *sends* a challenge. Neither a delayed
  // answer nor a sleeping event loop can grant another 15 seconds on wake.
  function renew() {
    for (const [key, { sent }] of challenges) if (!fresh(sent)) challenges.delete(key);
    const active = new Map();
    for (const link of channels.values()) {
      if (!link.operator) continue;
      if (!link.alive() || link.live?.() === false) stop(link);
      else if (link.accepted) active.set(link.id, link.nonce);
    }
    if (!active.size) {
      if (![...channels.values()].some(link => link.operator)) {
        clearInterval(leaseTimer);
        leaseTimer = null;
        challenges.clear();
      }
    } else if (performance.now() - previous >= 4900) {
      const challenge = nonce(), sent = clock();
      challenges.set(challenge, { sent, active });
      previous = sent.mono;
      send({ type: "lease", channels: [...active.keys()], challenge });
    }
  }

  function wantsRelay() {
    for (const link of channels.values()) if (link.wants) return true;
    for (const link of pending.values()) if (link.wants) return true;
    return false;
  }
  function checkIdle() {
    if (closed || idle || wantsRelay() || !data) return;
    idle = setTimeout(() => {
      idle = null;
      if (!wantsRelay()) data?.close();
    }, 3000);
  }
  function requestRelay() {
    clearTimeout(idle);
    idle = null;
    if (closed || waiting || data || requesting || retry || !wantsRelay()) return;
    requesting = true;
    const early = ticket?.until > performance.now() && ticket.value;
    ticket = null;
    if (early) return openRelay(early);
    send({ type: "ticket" });
    ticketTimeout = setTimeout(() => {
      if (data) data.close();
      else if (requesting) lostRelay();
    }, 20000);
  }
  function lostRelay() {
    clearTimeout(ticketTimeout);
    clearTimeout(drain);
    requesting = bound = false;
    data = drain = null;
    queued = 0;
    queues.forEach(queue => { queue.length = 0; });
    for (const link of channels.values()) {
      link.bound = false;
      link.relayed(false);
    }
    if (!closed && !waiting && wantsRelay() && !retry) {
      const ms = Math.min(8000, 250 * 2 ** Math.min(failures++, 5));
      retry = setTimeout(() => { retry = null; requestRelay(); }, ms + Math.random() * ms / 2);
    }
  }
  function openRelay(ticket) {
    if (!requesting || data || closed) return;
    requesting = false;
    if (!wantsRelay()) { clearTimeout(ticketTimeout); return; }
    const relay = spare?.readyState < 2 ? spare : new WebSocket(info.relay);
    spare = null;
    follow(relay);
    const present = () => relay.send(JSON.stringify({ wire: 2, ticket }));
    if (relay.readyState) present();
    else relay.onopen = present;
  }
  function follow(relay) {
    data = relay;
    clearTimeout(ticketTimeout);
    ticketTimeout = setTimeout(() => relay.close(), 20000);
    relay.binaryType = "arraybuffer";
    relay.onclose = () => { if (data === relay) lostRelay(); };
    relay.onerror = () => relay.close();
    relay.onmessage = event => {
      if (data !== relay || closed) return;
      answered();
      if (!bound) {
        if (event.data !== '{"type":"ready"}') return relay.close();
        bound = true;
        failures = 0;
        clearTimeout(ticketTimeout);
        for (const link of channels.values()) if (link.bound) link.relayed(true);
        return;
      }
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < 5 || event.data.byteLength > 65536) {
        return relay.close();
      }
      const key = new DataView(event.data).getUint32(0);
      channels.get(key)?.receive(new Uint8Array(event.data));
    };
  }
  function flush() {
    drain = null;
    while (queued && bound && data?.readyState === 1) {
      if (data.bufferedAmount > 128 * 1024) {
        drain = setTimeout(flush, 4);
        return;
      }
      const priority = queues[0].length && (quick < 8 || !queues[1].length);
      quick = priority ? quick + 1 : 0;
      const { packet, link } = queues[priority ? 0 : 1].shift();
      queued -= packet.length;
      if (!link.alive() || !link.bound || link.live?.() === false) continue;
      try { data.send(packet); } catch { data.close(); return; }
    }
  }
  function forward(link, packet) {
    if (!link.bound || !bound || !data) return;
    if (queued + data.bufferedAmount + packet.length > capacity) return stop(link, 4008, "overloaded");
    queues[packet[4]].push({ link, packet });
    queued += packet.length;
    if (!drain) flush();
  }

  function open(route, options, offer) {
    if (closed || !started || canOpen?.() === false || route.origin !== origin || (route.side === "host") !== !!offer) {
      throw new Error("Connect endpoint unavailable.");
    }
    const link = {
      id: offer, nonce: nonce(), route: route.id, operator: !!offer, lease: clock(),
      alive: () => !closed && !link.closed && (!link.operator || socket.readyState === 1 && fresh(link.lease)),
      stop: (...args) => stop(link, ...args),
      signal: data => send({ type: "signal", channel: link.id, data }),
      forward: packet => forward(link, packet),
      useRelay(want) {
        if (link.closed) return;
        link.wants = want;
        if (want) {
          requestRelay();
          if (!link.bound) send({ type: "relay", channel: link.id });
        } else checkIdle();
      },
    };
    if (offer && !offers.delete(offer)) throw new Error("Expired channel request.");
    const channel = encryptedChannel(route, link, options);
    if (offer) {
      channels.set(offer, link);
      if (!leaseTimer) {
        previous = performance.now();
        leaseTimer = setInterval(renew, 250);
      }
    } else {
      pending.set(link.nonce, link);
      link.wants = true;
      if (route.session) {
        // A foreground open already counts. Background channels start counting
        // with their first content request, including over a direct connection.
        let nextUse = options.background ? 0 : performance.now() + useInterval;
        channel.recordUse = () => {
          const now = performance.now();
          if (!link.accepted || !channel.active || now < nextUse) return;
          send({ type: "use", channel: link.id });
          nextUse = now + useInterval;
        };
      }
    }
    link.hello = { type: offer ? "accept" : "open", wire: 2, required: ["binary"], id: route.id, token: route.token,
      nonce: link.nonce, channel: offer, ...(!offer && options.background && { background: true }) };
    send(link.hello);
    // Every channel starts on the relay, so connect it while the peers agree on their keys.
    if (!offer) requestRelay();
    return channel;
  }

  const control = {
    open, probe, close: cancel,
    get active() { return started && !closed; },
    // When the connection was lost, while its channels wait for the next one.
    get waiting() { return waiting; },
    get version() { return version; },
    hint: service => send({ type: "hint", service }),
    subscribe: ids => send(subscribed = { type: "subscribe", ids }),
    notify(event) {
      if (!control.active) return false;
      const { eventId, kind, conversation, recipients } = event ?? {};
      if (![eventId, kind, conversation].every(value => typeof value === "string" && value) ||
          !Array.isArray(recipients) || !recipients.length) return false;
      send({ type: "notify", eventId, kind, conversation, recipients });
      return control.active;
    },
  };
  function message(v) {
    if (!started) {
      if (v.type !== "ready" || v.wire !== 2 || v.leaseMs !== 15000 || v.maxFrame < 16384) return close(4000);
      clearTimeout(auth);
      started = true;
      version = v.version;
      resume = v.resume;
      resumeMs = v.resumeMs;
      ticket = v.relayTicket && { value: v.relayTicket, until: performance.now() + 25000 };
      ready.resolve(control);
      return;
    }
    if (v.type === "changed") {
      if (!Number.isSafeInteger(v.sequence) || v.sequence <= sequence) return;
      sequence = v.sequence;
      version = v.version;
      onchange?.(control);
      return;
    }
    if (v.type === "hint") return onhint?.(v.id, control);
    if (v.type === "watch") return onwatch?.(v.services, control);
    if (v.type === "ticket") return openRelay(v.ticket);
    if (v.type === "lease") {
      const challenge = challenges.get(v.challenge);
      if (!challenge) return;
      challenges.delete(v.challenge);
      const { sent, active } = challenge;
      if (!fresh(sent)) return;
      for (const key of v.channels) {
        const link = channels.get(key);
        if (link && active.get(key) === link.nonce && link.live() && link.lease.mono < sent.mono) link.lease = sent;
      }
      return;
    }
    if (v.type === "pending" || v.type === "refused") {
      const link = pending.get(v.request);
      if (!link || link.route !== v.id) {
        if (v.type === "pending" && id(v.channel) && !channels.has(v.channel)) send({ type: "close", channel: v.channel });
        return;
      }
      pending.delete(v.request);
      if (v.type === "refused") return stop(link, v.reason === "revoked" ? 4003 : 4000, v.reason);
      if (!id(v.channel) || channels.has(v.channel)) return close(4000);
      link.id = v.channel;
      channels.set(link.id, link);
      return;
    }
    if (!id(v.channel)) return close(4000);
    if (v.type === "open") {
      if (channels.has(v.channel) || offers.has(v.channel)) return;
      offers.add(v.channel);
      const refuse = () => {
        if (offers.delete(v.channel)) send({ type: "close", channel: v.channel });
      };
      Promise.resolve().then(() => onoffer?.(v.id, v.channel, control)).then(refuse, refuse);
      return;
    }
    if (v.type === "closed") offers.delete(v.channel);
    const link = channels.get(v.channel);
    if (!link) return;
    switch (v.type) {
      case "closed": stop(link, v.code, v.reason, undefined, false); break;
      case "connected":
        if (link.accepted || link.route !== v.id) return stop(link);
        link.accepted = true;
        link.resumes = v.resumes === true;
        link.connected(v.nonce);
        break;
      case "signal": link.signaled(v.data); break;
      case "relay": link.wants = true; requestRelay(); break;
      case "relayed":
        if (!link.bound) { link.bound = true; if (bound) link.relayed(true); }
        break;
      case "unrelayed":
        link.bound = false;
        link.relayed(false);
        break;
      case "relay_limited":
        link.wants = link.bound = false;
        link.limited(v.retryAt);
        checkIdle();
        break;
      default: stop(link);
    }
  }
  function bind(ws) {
    socket = ws;
    ws.onmessage = event => {
      if (closed) return;
      answered();
      try { message(JSON.parse(event.data)); } catch { close(4000); }
    };
    ws.onclose = event => lose(event.code);
    ws.onerror = () => lose(4000);
  }
  bind(new WebSocket(base + "/v2/control"));
  // A recipient will want the relay as soon as it opens a channel. Connect it meanwhile.
  if (!services.length) spare = new WebSocket(info.relay);
  socket.onopen = () => send({ ticket: info.ticket, wire: 2, services, sessionManage, browserSessions: 1, peer, resumes: 1,
    ...(!services.length && { relay: 1 }), ...(web === true && { web: true }) });
  return ready.promise;
}

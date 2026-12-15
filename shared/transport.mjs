// SPDX-License-Identifier: MPL-2.0
// Same implementation in a regular web page, the desktop broker and the operator.
const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const random = () => crypto.getRandomValues(new Uint8Array(32));
export const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const directChunk = 12 * 1024;
// WebSocket relays allow 64 KiB frames. Keep 32 outstanding frames below the 2 MiB relay limit.
const relayChunk = 32 * 1024;
const maxMessage = 75 * 1024 * 1024;

async function keys(route, local, remote) {
  const material = await crypto.subtle.importKey("raw", decode(route.secret), "HKDF", false, ["deriveKey"]);
  const derive = (sender, recipient) => crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: decode(route.id),
    info: utf8.encode(`nostreka/relay/1/${sender}/${recipient}`),
  }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return Promise.all([derive(local, remote), derive(remote, local)]);
}

// Both protocol versions exchange encrypted descriptions and use one reliable
// ordered data channel. Only the device offers, including after a path failure.
export function directPath(route, Peer, { signal, receive, up, down }) {
  const offerer = route.side === "device";
  let peer, data, attempt, negotiation, retry, disabled, closed, failures = 0;
  function drop() {
    clearTimeout(negotiation);
    clearTimeout(retry);
    const old = peer;
    peer = data = attempt = null;
    void old?.close();
    if (closed) return;
    if (old) down();
    if (offerer && Peer && !disabled) {
      const ms = Math.min(60000, 4000 * 2 ** Math.min(failures++, 4));
      retry = setTimeout(negotiate, ms * (0.75 + Math.random() / 2));
    }
  }
  async function negotiate(offer) {
    if (!Peer || disabled || closed || (offerer ? offer || peer : !offer)) return;
    if (peer) drop();
    const id = attempt = offer?.id ?? encode(random());
    try {
      const pc = peer = new Peer({ iceServers: route.stun ? [{ urls: route.stun }] : [], iceUseDefaultStunServer: false });
      negotiation = setTimeout(drop, 15000);
      const failed = () => { if (pc === peer) drop(); };
      pc.onconnectionstatechange = () => {
        if (["closed", "failed", "disconnected"].includes(pc.connectionState)) failed();
      };
      const dc = data = pc.createDataChannel("nostreka", { negotiated: true, id: 0 });
      dc.binaryType = "arraybuffer";
      dc.onmessage = event => { if (pc === peer) receive(event.data); };
      dc.onerror = dc.onclose = failed;
      dc.onopen = () => {
        if (pc !== peer) return;
        failures = 0;
        clearTimeout(negotiation);
        up();
      };
      if (offer) await pc.setRemoteDescription(offer.description);
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer());
      if (pc.iceGatheringState !== "complete") await new Promise(resolve => {
        const timer = setTimeout(resolve, 4000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
        };
      });
      if (pc !== peer) return;
      const { type, sdp } = pc.localDescription;
      await signal({ id, description: { type, sdp } });
    } catch { if (id === attempt) drop(); }
  }
  return {
    start: () => negotiate(),
    drop,
    close() { closed = true; drop(); },
    onlyRelay(value) { disabled = !!value; if (disabled) drop(); else void negotiate(); },
    description(message) {
      if (!offerer && message.description?.type === "offer") void negotiate(message);
      else if (offerer && peer && message.id === attempt && message.description?.type === "answer") {
        const pc = peer;
        pc.setRemoteDescription(message.description).catch(() => { if (pc === peer) drop(); });
      }
    },
    send(frame) {
      if (data?.readyState !== "open") return false;
      try { data.send(frame.buffer); return true; } catch { drop(); return false; }
    },
  };
}

// A grant binds one service on one host to one device. The relay can interrupt
// a session, but cannot open it, substitute SDP or replay a previous session.
export function connectRoute(route, options = {}) {
  const { Peer = globalThis.RTCPeerConnection, onopen, onclose, onpath, control, offer } = options;
  if (control && (offer || route.mode !== "legacy")) return control.open(route, options, offer);
  if (!control && route.mode && route.mode !== "legacy") throw new Error("Missing control channel.");
  const socket = new WebSocket(route.origin.replace(/^http/, "ws") + "/v1/relay");
  socket.binaryType = "arraybuffer";
  const nonce = encode(random());
  const offerer = route.side === "device";
  let encrypt, decrypt, ready = false, closed = false, stream = Promise.resolve(), queue = Promise.resolve();
  let sequence = 0, incoming = 0;
  const rtc = directPath(route, Peer, { signal, receive: raw => receive(raw, true),
    up: () => setPath("direct"), down: fallback });
  let parts = [], size = 0, path = "relay", last = Date.now();
  const window = new Map(), buffered = new Map();
  const channel = {
    onmessage: null, onclose: null,
    get path() { return path; },
    close: () => close(),
    relayOnly(value) { rtc.onlyRelay(value); },
    send(value) {
      const bytes = utf8.encode(JSON.stringify(value));
      if (bytes.length > maxMessage) return Promise.reject(new Error("Message too large."));
      const sent = queue.then(async () => {
        const chunk = route.web && path === "relay" ? relayChunk : directChunk;
        for (let i = 0; i < bytes.length; i += chunk) {
          while (!closed && window.size >= 32) await delay(5);
          if (closed || !ready) throw new Error("Disconnected.");
          if (sequence === 0xffffffff) throw new Error("Rekey required.");
          const n = ++sequence;
          const frame = await pack(i + chunk >= bytes.length ? 2 : 1, n, bytes.subarray(i, i + chunk));
          if (closed) throw new Error("Disconnected.");
          const direct = chunk === directChunk && rtc.send(frame);
          window.set(n, { frame, direct, at: Date.now() });
          if (!direct) socket.send(frame);
        }
      });
      queue = sent.catch(() => close());
      return sent;
    },
  };
  function close(code) {
    if (closed) return;
    closed = true;
    clearInterval(check);
    window.clear(); buffered.clear(); parts = [];
    rtc.close();
    socket.close();
    channel.onclose?.();
    onclose?.(code);
  }
  async function pack(type, number, bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const content = new Uint8Array(5 + bytes.length);
    content[0] = type;
    new DataView(content.buffer).setUint32(1, number);
    content.set(bytes, 5);
    const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, encrypt, content);
    const packet = new Uint8Array(12 + body.byteLength);
    packet.set(iv); packet.set(new Uint8Array(body), 12);
    return packet;
  }
  function signal(message) {
    return pack(0, 0, utf8.encode(JSON.stringify(message))).then(bytes => {
      if (!closed) socket.send(bytes);
    }).catch(() => close());
  }
  function setPath(next) {
    if (next !== path) { path = next; onpath?.(path); }
  }
  function fallback() {
    if (closed) return;
    setPath("relay");
    // Retry only already numbered fragments, inside this authenticated session.
    for (const item of window.values()) {
      if (!item.direct) continue;
      item.direct = false;
      socket.send(item.frame);
    }
  }
  async function signaling(message) {
    if (message.hello === (offerer ? "host" : "device") && !ready) {
      ready = true;
      void rtc.start();
      const opening = onopen?.(channel);
      if (!offerer) await opening; // The service binds handlers before its first request.
      else Promise.resolve(opening).catch(() => close());
    } else if (ready && message.description) rtc.description(message);
    else if (message.ping) void signal({ pong: message.ping });
  }
  async function accept(raw, direct) {
    if (!decrypt) {
      if (typeof raw !== "string" || !/^[\w-]{43}$/.test(raw) || raw === nonce) throw new Error();
      [encrypt, decrypt] = await keys(route, nonce, raw);
      last = Date.now();
      return signal({ hello: route.side });
    }
    const packet = new Uint8Array(raw);
    if (packet.length > 65536) throw new Error();
    const frame = new Uint8Array(await crypto.subtle.decrypt({
      name: "AES-GCM", iv: packet.subarray(0, 12),
    }, decrypt, packet.subarray(12)));
    if (closed) return;
    if (!direct) last = Date.now();
    const type = frame[0], n = new DataView(frame.buffer).getUint32(1);
    if (type === 0 && !direct) return signaling(JSON.parse(text.decode(frame.subarray(5))));
    if (!ready) throw new Error();
    if (type === 3) {
      if (n > sequence) throw new Error();
      for (const i of window.keys()) if (i <= n) window.delete(i);
      return;
    }
    if ((type !== 1 && type !== 2) || n > incoming + 32) throw new Error();
    if (n <= incoming) return socket.send(await pack(3, incoming, new Uint8Array()));
    buffered.set(n, frame);
    while (buffered.has(incoming + 1)) {
      const part = buffered.get(++incoming);
      buffered.delete(incoming);
      parts.push(part.subarray(5));
      size += part.length - 5;
      if (size > maxMessage) throw new Error();
      if (part[0] !== 2) continue;
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const piece of parts) { bytes.set(piece, offset); offset += piece.length; }
      parts = []; size = 0;
      channel.onmessage?.(JSON.parse(text.decode(bytes)));
    }
    socket.send(await pack(3, incoming, new Uint8Array()));
  }
  function receive(raw, direct) {
    stream = stream.then(() => accept(raw, direct)).catch(() => close());
  }
  socket.onmessage = event => receive(event.data, false);
  socket.onopen = () => socket.send(JSON.stringify({ id: route.id, token: route.token, nonce }));
  socket.onclose = event => close(event.code);
  socket.onerror = () => close();
  const check = setInterval(() => {
    const now = Date.now();
    if (now - last > 32_000 && (encrypt || socket.readyState !== 1)) return close();
    if (!ready) return;
    if (now - last > 10_000) void signal({ ping: now });
    const oldest = window.values().next().value;
    if (oldest?.direct && now - oldest.at > 2000) rtc.drop();
  }, 1000);
  return channel;
}

// Each tab generates its own non-persistent ECDH key. Bind this exchange to
// both endpoints and one web service, separately from the native key boxes.
export async function webSecret(privateKey, peer, { id, host, device, service }) {
  const other = await crypto.subtle.importKey("raw", decode(peer), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, privateKey, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveBits"]);
  const key = await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: decode(id),
    info: utf8.encode(`nostreka/web/1/${host}/${device}/${service}`),
  }, material, 256);
  return encode(new Uint8Array(key));
}

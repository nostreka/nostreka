// SPDX-License-Identifier: MPL-2.0
// Same implementation in a regular web page, the desktop broker and the operator.
const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const random = () => crypto.getRandomValues(new Uint8Array(32));
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
const directChunk = 12 * 1024;
// WebSocket relays allow 64 KiB frames. Keep 32 outstanding frames below the 2 MiB relay window.
const relayChunk = 48 * 1024;
const ackBatch = 16;
const maxMessage = 75 * 1024 * 1024;

async function keys(route, local, remote) {
  const material = await crypto.subtle.importKey("raw", decode(route.secret), "HKDF", false, ["deriveKey"]);
  const derive = (sender, recipient) => crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: decode(route.id),
    info: utf8.encode(`nostreka/relay/1/${sender}/${recipient}`),
  }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return Promise.all([derive(local, remote), derive(remote, local)]);
}

// A grant binds one service on one host to one device. The relay can interrupt
// a session, but cannot open it, substitute SDP or replay a previous session.
export function connectRoute(route, { Peer = globalThis.RTCPeerConnection, onopen, onclose, onpath } = {}) {
  const socket = new WebSocket(route.origin.replace(/^http/, "ws") + "/v1/relay");
  socket.binaryType = "arraybuffer";
  const nonce = encode(random());
  const offerer = route.side === "device";
  let encrypt, decrypt, ready = false, closed = false, stream = Promise.resolve(), queue = Promise.resolve();
  let peer, data, attempt, negotiation, retry, forceRelay = false, sequence = 0, incoming = 0;
  let parts = [], size = 0, path = "relay", last = Date.now();
  let windowWait = null, unacked = 0, ackTimer = null;
  const window = new Map(), buffered = new Map();
  function wakeWindow() {
    if (!windowWait) return;
    const resolve = windowWait;
    windowWait = null;
    resolve();
  }
  function flushAck() {
    clearTimeout(ackTimer);
    ackTimer = null;
    if (closed || !unacked) return;
    const n = incoming;
    unacked = 0;
    void pack(3, n, new Uint8Array()).then(frame => {
      if (closed) return;
      if (data?.readyState === "open") {
        try { data.send(frame.buffer); return; } catch { dropPeer(); }
      }
      socket.send(frame);
    }).catch(() => close());
  }
  const channel = {
    onmessage: null, onclose: null,
    get path() { return path; },
    close: () => close(),
    relayOnly(value) {
      forceRelay = !!value;
      if (forceRelay) dropPeer();
      else if (ready) void negotiate();
    },
    send(value) {
      const bytes = utf8.encode(JSON.stringify(value));
      if (bytes.length > maxMessage) return Promise.reject(new Error("Message too large."));
      const sent = queue.then(async () => {
        const chunk = path === "relay" ? relayChunk : directChunk;
        for (let i = 0; i < bytes.length; i += chunk) {
          while (!closed && window.size >= 32) await new Promise(resolve => { windowWait = resolve; });
          if (closed || !ready) throw new Error("Disconnected.");
          const n = ++sequence;
          const frame = await pack(i + chunk >= bytes.length ? 2 : 1, n, bytes.subarray(i, i + chunk));
          if (closed) throw new Error("Disconnected.");
          const direct = chunk === directChunk && data?.readyState === "open";
          window.set(n, { frame, direct, at: Date.now() });
          if (direct) {
            try { data.send(frame.buffer); } catch { dropPeer(); }
          } else socket.send(frame);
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
    clearTimeout(ackTimer);
    ackTimer = null;
    window.clear(); buffered.clear(); parts = [];
    wakeWindow();
    dropPeer();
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
  function dropPeer() {
    clearTimeout(negotiation); clearTimeout(retry);
    const old = peer;
    peer = data = attempt = null;
    void old?.close();
    if (closed) return;
    setPath("relay");
    // Retry only already numbered fragments, inside this authenticated session.
    for (const item of window.values()) {
      if (!item.direct) continue;
      item.direct = false;
      socket.send(item.frame);
    }
    if (unacked) flushAck();
    if (offerer && Peer && !forceRelay) retry = setTimeout(negotiate, 12_000);
  }
  async function negotiate(offer) {
    if (!Peer || forceRelay || closed || (offerer ? offer || peer : !offer)) return;
    if (peer) dropPeer();
    const id = attempt = offer?.id ?? encode(random());
    try {
      const pc = peer = new Peer({ iceServers: route.stun ? [{ urls: route.stun }] : [], iceUseDefaultStunServer: false });
      negotiation = setTimeout(dropPeer, 15_000);
      const failed = () => { if (pc === peer) dropPeer(); };
      pc.onconnectionstatechange = () => {
        if (["closed", "failed", "disconnected"].includes(pc.connectionState)) failed();
      };
      // A negotiated, reliable ordered channel avoids an extra DCEP exchange.
      const dc = data = pc.createDataChannel("nostreka", { negotiated: true, id: 0 });
      dc.binaryType = "arraybuffer";
      dc.onmessage = event => { if (pc === peer) receive(event.data, true); };
      dc.onerror = dc.onclose = failed;
      dc.onopen = () => {
        if (pc !== peer) return;
        clearTimeout(negotiation);
        setPath("direct");
      };
      // Exchange complete descriptions. The relay stays usable during gathering.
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
    } catch { if (id === attempt) dropPeer(); }
  }
  async function control(message) {
    if (message.hello === (offerer ? "host" : "device") && !ready) {
      ready = true;
      void negotiate();
      const opening = onopen?.(channel);
      if (!offerer) await opening; // The service binds handlers before its first request.
      else Promise.resolve(opening).catch(() => close());
    } else if (ready && message.description?.type === "offer" && !offerer) {
      void negotiate(message);
    } else if (ready && offerer && peer && message.id === attempt && message.description?.type === "answer") {
      const pc = peer;
      pc.setRemoteDescription(message.description).catch(() => { if (pc === peer) dropPeer(); });
    } else if (message.ping) void signal({ pong: message.ping });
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
    if (type === 0 && !direct) return control(JSON.parse(text.decode(frame.subarray(5))));
    if (!ready) throw new Error();
    if (type === 3) {
      if (n > sequence) throw new Error();
      for (const i of window.keys()) if (i <= n) window.delete(i);
      if (window.size < 32) wakeWindow();
      return;
    }
    if ((type !== 1 && type !== 2) || n > incoming + 32) throw new Error();
    if (n <= incoming) {
      // A dropped direct ACK can trigger a relay replay of an already-delivered frame.
      if (!direct) { unacked++; flushAck(); }
      return;
    }
    buffered.set(n, frame);
    let completed = false;
    while (buffered.has(incoming + 1)) {
      const part = buffered.get(++incoming);
      buffered.delete(incoming);
      unacked++;
      parts.push(part.subarray(5));
      size += part.length - 5;
      if (size > maxMessage) throw new Error();
      if (part[0] !== 2) continue;
      completed = true;
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const piece of parts) { bytes.set(piece, offset); offset += piece.length; }
      parts = []; size = 0;
      channel.onmessage?.(JSON.parse(text.decode(bytes)));
    }
    if (unacked >= ackBatch || (completed && unacked > 0)) flushAck();
    else if (unacked > 0 && !ackTimer) ackTimer = setTimeout(flushAck, 10);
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
    if (offerer && now - last > 15_000) void signal({ ping: now });
    const oldest = window.values().next().value;
    if (oldest?.direct && now - oldest.at > 2000) dropPeer();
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

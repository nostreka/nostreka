// SPDX-License-Identifier: MPL-2.0
// One authenticated Connect channel per grant. Bound the total outstanding
// media per peer. Await each chunk so feedback can interleave with a frame.
// A reply with pixels travels as one packet in the binary lane. Announcing it
// in the JSON lane first would cost a round trip: Connect holds an ID's next
// lane until the previous one is acknowledged.
// The web page runs this file too, so it uses no Node modules.
const utf8 = new TextEncoder(), text = new TextDecoder();
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const chunk = 48 * 1024;
const maximumPacket = 4 + 32 * 1024 * 1024; // length prefix + worker frame
// Broker ↔ Connect peer. The local worker and Seszat sockets have their
// own handshakes. Version 2 carries metadata and pixels in a single packet.
export const browserProtocol = 2;
export const validRequest = id => typeof id === "string" && /^[\da-f-]{36}$/i.test(id);

export function packet(meta, bytes = new Uint8Array()) {
  const json = utf8.encode(JSON.stringify(meta));
  const size = 4 + json.length + bytes.length;
  if (4 + size > maximumPacket) throw new Error("Browser response too large.");
  const output = new Uint8Array(4 + size);
  view(output).setUint32(0, size);
  view(output).setUint32(4, json.length);
  output.set(json, 8);
  output.set(bytes, 8 + json.length);
  return output;
}

// A piece of a file on its way up to a page. Its request travels in the binary
// lane like a reply with pixels, so it never holds up the input next to it.
export const uploadChunk = 64 * 1024;
const maximumRequest = 8 + 4096 + uploadChunk;

// Put the pieces of one packet together. Returns it once it is complete.
function collect(entry, bytes, limit) {
  if (!entry.bytes) {
    const size = bytes.length < 8 ? 0 : 4 + view(bytes).getUint32(0);
    if (size < 8 || size > limit) throw new Error("Invalid Browser packet.");
    entry.bytes = new Uint8Array(size);
    entry.offset = 0;
  }
  if (entry.offset + bytes.length > entry.bytes.length) throw new Error("Invalid Browser packet.");
  entry.bytes.set(bytes, entry.offset);
  entry.offset += bytes.length;
  if (entry.offset < entry.bytes.length) return;
  const end = 8 + view(entry.bytes).getUint32(4);
  if (end > entry.bytes.length) throw new Error("Invalid Browser packet.");
  const meta = JSON.parse(text.decode(entry.bytes.subarray(8, end)));
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid Browser packet.");
  return { meta, bytes: entry.bytes.subarray(end) };
}

export function browserClient(channel, current = () => channel.active) {
  const waiting = new Map(), listeners = new Set();
  let buffered = 0, closed = false;
  const previous = channel.onclose;
  channel.onclose = code => {
    closed = true;
    for (const entry of waiting.values()) entry.finish();
    listeners.clear();
    previous?.(code);
  };
  channel.onmessage = message => {
    if (!current() || !message) return;
    if (message.event === "changed") {
      for (const listener of listeners) listener(message);
      return;
    }
    // A refusal can also replace a packet that was revoked halfway through.
    const entry = waiting.get(message.id), { meta } = message;
    if (!entry || !meta || typeof meta !== "object" || Array.isArray(meta) || entry.bytes && !meta.refused) return channel.close();
    entry.finish({ meta, bytes: new Uint8Array() });
  };
  channel.onbinary = (id, bytes) => {
    const entry = waiting.get(id);
    if (!current() || !entry || !bytes.length || bytes.length > chunk) return channel.close();
    try {
      const first = !entry.bytes;
      const reply = collect(entry, bytes, maximumPacket - buffered);
      if (first) buffered += entry.bytes.length;
      if (reply) entry.finish(reply);
    } catch { channel.close(); }
  };
  // One whole packet after another. A short one must not overtake the end of
  // the previous one, because the worker takes a file strictly in order.
  let sending = Promise.resolve();
  function sendPacket(id, request) {
    const sent = sending.then(async () => {
      for (let at = 0; at < request.length; at += chunk) await channel.sendBinary(id, request.subarray(at, at + chunk));
    });
    sending = sent.catch(() => {});
    return sent;
  }
  // Send bytes only to a Browser that announced uploads. Earlier ones close the channel.
  function call(body, id = crypto.randomUUID(), bytes) {
    if (closed || !current() || !channel.active || waiting.size >= 24 || !validRequest(id) || waiting.has(id)) {
      return Promise.reject(new Error("Browser unavailable."));
    }
    return new Promise((resolve, reject) => {
      const timeout = body.op === "update" ? 610000 : 45000;
      const timer = setTimeout(() => { finish(); channel.close(); }, timeout);
      function finish(result) {
        const entry = waiting.get(id);
        if (!entry) return;
        waiting.delete(id);
        clearTimeout(timer);
        buffered -= entry.bytes?.length ?? 0;
        if (result && current() && !closed) resolve(result);
        else reject(new Error("Browser request outcome unknown."));
      }
      waiting.set(id, { finish });
      (bytes ? sendPacket(id, packet(body, bytes)) : channel.send({ id, body })).catch(() => { finish(); channel.close(); });
    });
  }
  return {
    call, close: () => channel.close(),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async hello(route) {
      const { meta } = await call({ op: "hello", protocol: browserProtocol, generation: route.browser.generation });
      if (meta.protocol !== browserProtocol || meta.browser !== route.host || meta.scope !== route.browser.scope ||
          meta.generation !== route.browser.generation || meta.placement !== route.browser.placement ||
          !meta.worker) throw new Error("Incompatible Browser.");
      return meta;
    },
  };
}

export function serveBrowser(channel, current, handle, disconnect) {
  const pending = new Set(), arriving = new Map();
  let buffered = 0, ended = false;
  const live = () => !ended && channel.active && current();
  const prior = channel.onclose;
  channel.onclose = code => {
    ended = true;
    disconnect();
    prior?.(code);
  };
  channel.onbinary = (id, piece) => {
    try {
      if (!live() || !arriving.has(id) && arriving.size >= 8) return channel.close();
      const entry = arriving.get(id) ?? {};
      arriving.set(id, entry);
      const request = collect(entry, piece, maximumRequest);
      if (!request) return;
      arriving.delete(id);
      accept(id, request.meta, request.bytes);
    } catch { channel.close(); }
  };
  channel.onmessage = message => accept(message?.id, message?.body);
  function accept(id, body, bytes) {
    if (!live() || !validRequest(id) || pending.has(id) || pending.size >= 32 ||
        !body || typeof body.op !== "string" || utf8.encode(JSON.stringify(body)).length > 120 * 1024)
      return channel.close();
    pending.add(id);
    void respond(id, body, bytes).catch(() => channel.close()).finally(() => pending.delete(id));
  }
  async function respond(id, body, bytes) {
    const result = await handle(body, id, bytes);
    if (!live()) return;
    if (result.valid && !result.valid()) result.meta = { refused: "revoked" };
    const { meta } = result;
    if (meta.refused || !result.bytes?.length) return channel.send({ id, meta });
    const reply = packet(meta, result.bytes), { length } = reply;
    if (length + buffered > maximumPacket) return channel.send({ id, meta: { refused: "busy" } });
    buffered += length;
    try {
      for (let offset = 0; offset < length; offset += chunk) {
        if (!live()) return channel.close();
        // Withdraw only this reply. The device may have just taken control of
        // the same tab, and its other tabs share the channel.
        if (result.valid && !result.valid()) return await channel.send({ id, meta: { refused: "revoked" } });
        await channel.sendBinary(id, reply.subarray(offset, offset + chunk));
      }
    } finally { buffered -= length; }
  }
  return () => {
    if (live()) void channel.send({ event: "changed" }).catch(() => channel.close());
  };
}

// SPDX-License-Identifier: MPL-2.0
// One authenticated Connect channel per grant. Bound the total outstanding
// media per peer. Await each chunk so feedback can interleave with a frame.
// A reply with pixels travels as one packet in the binary lane. Announcing it
// in the JSON lane first would cost a round trip: Connect holds an ID's next
// lane until the previous one is acknowledged.
import { randomUUID } from "node:crypto";

const chunk = 48 * 1024;
const maximumPacket = 4 + 32 * 1024 * 1024; // length prefix + worker frame
// Broker ↔ Connect peer. The local worker and Seszat sockets have their
// own handshakes. Version 2 carries metadata and pixels in a single packet.
export const browserProtocol = 2;
export const validRequest = id => typeof id === "string" && /^[\da-f-]{36}$/i.test(id);

export function packet(meta, bytes = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(meta));
  const size = 4 + json.length + bytes.length;
  if (4 + size > maximumPacket) throw new Error("Browser response too large.");
  const output = Buffer.allocUnsafe(4 + size);
  output.writeUInt32BE(size);
  output.writeUInt32BE(json.length, 4);
  output.set(json, 8);
  output.set(bytes, 8 + json.length);
  return output;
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
    entry.finish({ meta, bytes: Buffer.alloc(0) });
  };
  channel.onbinary = (id, bytes) => {
    const entry = waiting.get(id);
    if (!current() || !entry || !bytes.length || bytes.length > chunk) return channel.close();
    if (!entry.bytes) {
      const size = bytes.length < 8 ? 0 : 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
      if (size < 8 || size + buffered > maximumPacket) return channel.close();
      buffered += size;
      entry.bytes = Buffer.allocUnsafe(size);
    }
    if (entry.offset + bytes.length > entry.bytes.length) return channel.close();
    entry.bytes.set(bytes, entry.offset);
    entry.offset += bytes.length;
    if (entry.offset < entry.bytes.length) return;
    try {
      const end = 8 + entry.bytes.readUInt32BE(4);
      if (end > entry.bytes.length) return channel.close();
      const meta = JSON.parse(entry.bytes.toString("utf8", 8, end));
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) return channel.close();
      entry.finish({ meta, bytes: entry.bytes.subarray(end) });
    } catch { channel.close(); }
  };
  function call(body, id = randomUUID()) {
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
      waiting.set(id, { offset: 0, finish });
      channel.send({ id, body }).catch(() => { finish(); channel.close(); });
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
  const pending = new Set();
  let buffered = 0, ended = false;
  const live = () => !ended && channel.active && current();
  const prior = channel.onclose;
  channel.onclose = code => {
    ended = true;
    disconnect();
    prior?.(code);
  };
  channel.onbinary = () => channel.close();
  channel.onmessage = message => {
    const { id, body } = message ?? {};
    if (!live() || !validRequest(id) || pending.has(id) || pending.size >= 32 ||
        !body || typeof body.op !== "string" || Buffer.byteLength(JSON.stringify(body)) > 120 * 1024)
      return channel.close();
    pending.add(id);
    void respond(id, body).catch(() => channel.close()).finally(() => pending.delete(id));
  };
  async function respond(id, body) {
    const result = await handle(body, id);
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

// SPDX-License-Identifier: MPL-2.0
// One authenticated Connect channel per grant. Bound the total outstanding
// media per peer. Await each chunk so feedback can interleave with a frame.
import { randomUUID } from "node:crypto";

const chunk = 48 * 1024;
const maximum = 32 * 1024 * 1024;
export const validRequest = id => typeof id === "string" && /^[\da-f-]{36}$/i.test(id);

export function packet(meta, bytes = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(meta));
  const size = 4 + json.length + bytes.length;
  if (size > maximum) throw new Error("Browser response too large.");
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
    const entry = waiting.get(message.id);
    if (!entry || entry.bytes) return channel.close();
    const { meta, length } = message;
    if (!meta || typeof meta !== "object" || !Number.isSafeInteger(length) || length < 0 ||
        length + buffered > maximum) return channel.close();
    if (!length) return entry.finish({ meta, bytes: Buffer.alloc(0) });
    buffered += length;
    entry.bytes = Buffer.allocUnsafe(length);
    entry.meta = meta;
  };
  channel.onbinary = (id, bytes) => {
    const entry = waiting.get(id);
    if (!current() || !entry?.bytes || !bytes.length || bytes.length > chunk ||
        entry.offset + bytes.length > entry.bytes.length) return channel.close();
    entry.bytes.set(bytes, entry.offset);
    entry.offset += bytes.length;
    if (entry.offset === entry.bytes.length) entry.finish({ meta: entry.meta, bytes: entry.bytes });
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
      const { meta } = await call({ op: "hello", protocol: 1, generation: route.browser.generation });
      if (meta.protocol !== 1 || meta.browser !== route.host || meta.scope !== route.browser.scope ||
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
    const length = meta.refused ? 0 : result.bytes?.length ?? 0;
    if (length + buffered > maximum) return channel.send({ id, meta: { refused: "busy" }, length: 0 });
    buffered += length;
    try {
      await channel.send({ id, meta, length });
      for (let offset = 0; offset < length; offset += chunk) {
        if (!live() || result.valid && !result.valid()) return channel.close();
        await channel.sendBinary(id, result.bytes.subarray(offset, offset + chunk));
      }
    } finally { buffered -= length; }
  }
  return () => {
    if (live()) void channel.send({ event: "changed" }).catch(() => channel.close());
  };
}

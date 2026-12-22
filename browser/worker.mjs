// SPDX-License-Identifier: MPL-2.0
import { createConnection } from "node:net";
import { once } from "node:events";

// Exactly one broker connection. Never retransmit a line after a lost reply.
export async function connectWorker(path, onLost) {
  const socket = createConnection({ path });
  await once(socket, "connect");
  const pending = new Map();
  let sequence = 0, watchdog;
  // Firefox runs one operation at a time, so a request can wait behind slow
  // pages from another device. Only a worker that stops replying is lost.
  function watch() {
    clearTimeout(watchdog);
    if (pending.size) watchdog = setTimeout(() => socket.destroy(), 40000);
  }
  async function readFrames() {
    const input = socket.iterator();
    let part = Buffer.alloc(0);
    async function read(size) {
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        if (!part.length) {
          const next = await input.next();
          if (next.done) throw new Error("Worker disconnected.");
          part = next.value;
        }
        const copied = part.copy(buffer, offset, 0, Math.min(size - offset, part.length));
        part = part.subarray(copied);
        offset += copied;
      }
      return buffer;
    }
    for (;;) {
      const size = (await read(4)).readUInt32BE();
      if (size < 4 || size > 32 * 1024 * 1024) throw new Error("Invalid Browser frame.");
      const frame = await read(size);
      const end = 4 + frame.readUInt32BE();
      if (end > size) throw new Error("Invalid Browser metadata.");
      const { id, ...meta } = JSON.parse(frame.toString("utf8", 4, end));
      const entry = pending.get(id);
      if (!entry) throw new Error("Unknown Browser reply.");
      pending.delete(id);
      watch();
      entry.resolve({ meta, bytes: frame.subarray(end) });
    }
  }
  void readFrames().catch(() => {
    socket.destroy();
    clearTimeout(watchdog);
    for (const entry of pending.values()) entry.reject(new Error("Worker disconnected."));
    pending.clear();
    onLost?.();
  });
  async function call(message) {
    const priority = ["run", "control", "disconnect"].includes(message.op);
    if (socket.destroyed) throw new Error("Worker offline.");
    if (pending.size >= (priority ? 64 : 32)) {
      if (priority) socket.destroy();
      return { meta: { refused: "busy" } };
    }
    const id = sequence++;
    const line = JSON.stringify({ ...message, id }) + "\n";
    if (Buffer.byteLength(line) > 128 * 1024) return { meta: { refused: "request" } };
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      if (pending.size === 1) watch();
      socket.write(line);
    });
  }
  const { meta } = await call({ op: "hello", protocol: 1, role: "broker" });
  if (meta.protocol !== 1 || !meta.worker || !Number.isSafeInteger(meta.lastId) || meta.lastId < 0) {
    socket.destroy();
    throw new Error("Incompatible Browser worker.");
  }
  sequence = meta.lastId + 1;
  return { id: meta.worker, call, hello: meta, close: () => socket.destroy() };
}

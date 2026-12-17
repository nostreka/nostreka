// SPDX-License-Identifier: MPL-2.0
// Serves the channels the Rust listener hands over, with the same service code
// Tet uses. The listener owns the directory, the transport, every grant check
// and the sessions; this process starts with the first open channel and ends
// when the listener closes its input.
//
// Frames on stdin and stdout: a 4-byte little-endian length, then kind 0 with
// UTF-8 JSON, or kind 1 with a binary chunk: channel (u32 LE), sequence
// (u32 LE), ID length (u16 LE), the JSON ID and the bytes.
import { serveHost } from "./listener.mjs";

// Frames own stdout. Anything a library logs goes to stderr instead.
for (const name of ["log", "info", "debug"]) console[name] = console.error;

const utf8 = new TextEncoder();
const channels = new Map();
const pending = new Map();
let sequence = 0;
let receiver;
let init;

function write(kind, body) {
  const frame = Buffer.allocUnsafe(5 + body.length);
  frame.writeUInt32LE(1 + body.length);
  frame[4] = kind;
  frame.set(body, 5);
  process.stdout.write(frame);
}
const post = message => write(0, utf8.encode(JSON.stringify(message)));
const disconnected = () => new Error("Disconnected.");

function wait(seq) {
  const result = Promise.withResolvers();
  pending.set(seq, result);
  return result.promise;
}

function shim(ch) {
  let active = true;
  const channel = {
    binary: true, onmessage: null, onbinary: null, onclose: null,
    get active() { return active; },
    set expires(at) { if (active && Number.isFinite(at)) post({ t: "expires", ch, at }); },
    relayOnly() {},
    // Closing ends the session here at once, as on a local channel.
    close() {
      if (!finish()) return;
      post({ t: "close", ch });
    },
    send(value) {
      if (!active) return Promise.reject(disconnected());
      const seq = ++sequence;
      post({ t: "send", ch, seq, value });
      return wait(seq);
    },
    sendBinary(id, bytes) {
      if (!active) return Promise.reject(disconnected());
      const seq = ++sequence;
      const name = utf8.encode(JSON.stringify(id));
      const body = Buffer.allocUnsafe(10 + name.length + bytes.length);
      body.writeUInt32LE(ch, 0);
      body.writeUInt32LE(seq, 4);
      body.writeUInt16LE(name.length, 8);
      body.set(name, 10);
      body.set(bytes, 10 + name.length);
      write(1, body);
      return wait(seq);
    },
  };
  function finish() {
    if (!active) return false;
    active = false;
    channels.delete(ch);
    try { channel.onclose?.(); } catch { /* The session is gone either way. */ }
    return true;
  }
  channels.set(ch, { channel, finish });
  return channel;
}

async function open({ ch, route, host, tet }) {
  const channel = shim(ch);
  const current = () => channel.active;
  try {
    await serveHost({ home: init.home, saved: init.saved, route, channel, current, host, tet,
      external: init.external, receiver });
    post({ t: "opened", ch, ok: current() });
  } catch {
    // Clean up here (abort the session's requests, close its Seszat socket),
    // then let the listener release the session and close the channel.
    const entry = channels.get(ch);
    if (entry?.channel === channel) {
      entry.finish();
      post({ t: "failed", ch });
    }
  }
}

// Tet's guidance reaches a tools job only through the listener's own channel.
function guidanceGrant(route, grant) {
  return {
    ...grant,
    request(call, signal) {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const seq = ++sequence;
        const abort = () => {
          pending.delete(seq);
          post({ t: "guidance-abort", seq });
          reject(disconnected());
        };
        signal?.addEventListener("abort", abort, { once: true });
        post({ t: "guidance-request", seq, route, call });
        wait(seq).then(reply => {
          signal?.removeEventListener("abort", abort);
          if (reply) resolve(reply);
          else reject(disconnected());
        }, reject);
      });
    },
  };
}

async function handle(message) {
  switch (message.t) {
    case "init":
      init = message;
      if (!init.external && !init.saved.person) {
        receiver = (await import("../shared/guidance.mjs")).guidanceReceiver(init.saved.environmentId);
      }
      break;
    case "open": void open(message); break;
    case "message": {
      const { channel } = channels.get(message.ch) ?? {};
      if (channel?.active) channel.onmessage?.(message.value);
      break;
    }
    case "closed": channels.get(message.ch)?.finish(); break;
    case "sent": case "guidance-reply": {
      const result = pending.get(message.seq);
      pending.delete(message.seq);
      if (message.t === "guidance-reply") result?.resolve(message.reply);
      else if (message.ok) result?.resolve();
      else result?.reject(disconnected());
      break;
    }
    case "guidance":
      receiver?.setGuidance(message.route, message.grant ? guidanceGrant(message.route, message.grant) : null);
      break;
  }
}

async function binary(body) {
  const ch = body.readUInt32LE(0), seq = body.readUInt32LE(4), length = body.readUInt16LE(8);
  const id = JSON.parse(body.subarray(10, 10 + length).toString("utf8"));
  const { channel } = channels.get(ch) ?? {};
  try {
    if (channel?.active) await channel.onbinary?.(id, body.subarray(10 + length));
  } finally {
    post({ t: "consumed", ch, seq });
  }
}

process.umask(0o077);
let buffer = Buffer.alloc(0);
let queue = Promise.resolve();
process.stdin.on("data", chunk => {
  buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) break;
    const kind = buffer[4], body = buffer.subarray(5, 4 + length);
    buffer = buffer.subarray(4 + length);
    // Messages stay in order; an open runs on its own once its frame is handled.
    if (kind === 0) {
      const message = JSON.parse(body.toString("utf8"));
      queue = queue.then(() => handle(message)).catch(() => process.exit(1));
    }
    // A chunk starts in order after the request that announced it, but never
    // blocks later messages, such as that request's cancellation.
    else {
      const chunk = Buffer.from(body);
      queue = queue.then(() => { void binary(chunk).catch(() => {}); });
    }
  }
});
// Without the listener nothing here is authorized any more.
process.stdin.on("end", () => {
  for (const { finish } of [...channels.values()]) finish();
  process.exit(0);
});

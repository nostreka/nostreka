// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { encryptedChannel } from "../shared/channel.mjs";

const random = () => randomBytes(32).toString("base64url");

// Pair the real AES-GCM endpoints over controllable links, with no network or timers to mock.
async function pair(t, deviceOptions) {
  const grant = { id: random(), host: random(), device: random(), service: "host", secret: random() };
  const host = {}, device = {};
  function start(link, peer, side) {
    const ready = Promise.withResolvers();
    Object.assign(link, {
      id: 1, nonce: random(), alive: () => !link.closed, useRelay() {},
      signal: message => queueMicrotask(() => peer.signaled(message)),
      forward: packet => peer.receive(packet),
      stop() { link.closed = true; link.finish(); },
    });
    t.after(() => link.stop());
    link.channel = encryptedChannel({ ...grant, side }, link, {
      Peer: null, onopen: ready.resolve, ...(side === "device" && deviceOptions),
    });
    return ready.promise;
  }
  const both = Promise.all([start(host, device, "host"), start(device, host, "device")]);
  host.connected(device.nonce);
  device.connected(host.nonce);
  await both;
  host.relayed(true);
  device.relayed(true);
  return { host, device };
}

// Losing and regaining Fleet permission on a live channel must not revive an old read or preview.
test("thread reads stop at lock even if the same encrypted channel is reused", { timeout: 15000 }, async t => {
  const { bindThreadReads } = await import("../build/seszat/client/thread-read.mjs");
  const { remote, serveRemote } = await import("../build/seszat/shared/remote.mjs");
  const { host, device } = await pair(t);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const threadId = "one";
  const large = { text: "a".repeat(1024 * 1024) };
  serveRemote(host.channel, { current: () => true, host: {
    name: "Synthetic", environmentId: "test", url: "https://example.invalid",
    auth: { type: "bearer", token: random() },
    async readThreadResource(input, signal) {
      if (input.kind === "diff") {
        started.resolve(signal);
        return pending.promise;
      }
      return input.kind === "file" ? large : { changes: [] };
    },
  } });
  const peer = await remote(device.channel);
  const target = { controller: new AbortController(), ready: true, threads: new Map([[threadId, {}]]) };
  let unlocked = true;
  bindThreadReads(target, peer.host.readThreadResource, () => unlocked);
  const read = target.readThreadResource, preview = target.threadReadSignal;
  await assert.rejects(read({ threadId: "other", kind: "changes" }), { status: 403 });
  assert.deepEqual(await read({ threadId, kind: "file", path: "example" }), large);
  const late = read({ threadId, kind: "diff" });
  const signal = await started.promise;
  const stopped = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  unlocked = false;
  target.refreshThreadReads();
  assert.ok(preview.aborted);
  assert.equal(target.readThreadResource, undefined);
  unlocked = true;
  target.refreshThreadReads();
  await assert.rejects(late, { name: "AbortError" });
  await stopped;
  pending.resolve({ text: "stale" });
  await assert.rejects(read({ threadId, kind: "changes" }), { name: "AbortError" });
  assert.deepEqual(await target.readThreadResource({ threadId, kind: "changes" }), { changes: [] });
  const current = target.threadReadSignal;
  target.controller.abort();
  assert.ok(current.aborted);
  assert.ok(device.channel.active);
});

// Losing the relay after delivery could time out a short request without trying a direct path.
test("brief navigation tries WebRTC when its relay disappears", { timeout: 5000 }, async t => {
  const negotiation = Promise.withResolvers(), delivered = Promise.withResolvers();
  let attempts = 0;
  class Peer {
    constructor() {
      attempts++;
      negotiation.resolve();
      throw new Error("No ICE implementation in this test.");
    }
  }
  const { host, device } = await pair(t, { brief: true, Peer });
  host.channel.onmessage = delivered.resolve;
  await device.channel.send({ request: 1, action: "navigation" });
  await delivered.promise;
  assert.equal(attempts, 0);
  device.relayed(false);
  await negotiation.promise;
  assert.equal(attempts, 1);
});

// Losing the last ACK must neither dispatch the command twice nor block its next binary chunk.
test("relay rebind reuses ciphertext and acknowledges a duplicate", { timeout: 5000 }, async t => {
  const { host, device } = await pair(t);
  const lost = Promise.withResolvers(), received = Promise.withResolvers();
  const frames = [], commands = [];
  host.forward = packet => {
    host.forward = reply => device.receive(reply);
    lost.resolve(packet);
  };
  device.forward = packet => { frames.push(packet); host.receive(packet); };
  host.channel.onmessage = command => commands.push(command);
  host.channel.onbinary = (id, bytes) => received.resolve({ id, bytes });
  await device.channel.send({ request: 17, upload: true });
  await lost.promise;
  const bytes = Uint8Array.of(1, 2, 3);
  const next = device.channel.sendBinary(17, bytes);
  device.relayed(false);
  device.relayed(true);
  await next;
  assert.deepEqual(await received.promise, { id: 17, bytes });
  assert.deepEqual(commands, [{ request: 17, upload: true }]);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[0], frames[1]);
});

// A full file window used to make cancellation wait on the very reader it needed to release.
test("cancellation overtakes a stalled upload without dropping the channel", { timeout: 5000 }, async t => {
  const { host, device } = await pair(t);
  const blocked = Promise.withResolvers(), aborted = Promise.withResolvers();
  host.channel.onbinary = () => { blocked.resolve(); return aborted.promise; };
  host.channel.onmessage = message => aborted.resolve(message);
  const chunk = new Uint8Array(48 * 1024);
  await device.channel.sendBinary(7, chunk);
  await blocked.promise;
  await device.channel.sendBinary(7, chunk);
  const pending = device.channel.sendBinary(7, chunk);
  await device.channel.send({ id: 7, abort: true });
  assert.deepEqual(await aborted.promise, { id: 7, abort: true });
  await pending;
  assert.ok(device.channel.active);
});

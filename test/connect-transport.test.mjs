// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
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
      stop(code, reason) { link.closed = true; link.finish(code, reason); },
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

function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  t.mock.method(performance, "now", Date.now);
  return ms => t.mock.timers.tick(ms);
}

// A deep queue used to retransmit each successive head even while ACKs were advancing.
test("relay waits for progress, retries a lost frame and still expires a dead link", { timeout: 5000 }, async t => {
  const tick = clock(t);
  const closed = Promise.withResolvers();
  const { host, device } = await pair(t, { onclose: (...args) => closed.resolve(args) });
  const frames = [], received = [];
  device.forward = packet => packet[4] ? host.receive(packet) : frames.push(packet);
  host.channel.onmessage = ({ id }) => received.push(id);
  host.channel.onbinary = () => {};
  for (let id = 1; id <= 8; id++) await device.channel.send({ id, text: "x".repeat(12000) });
  for (let id = 1; id <= 6; id++) {
    tick(500);
    host.receive(frames[id - 1]);
    // Switching lanes for this id waits for its real cumulative ACK.
    await device.channel.sendBinary(id, Uint8Array.of(1));
  }
  assert.equal(frames.length, 8);
  host.receive(frames[7]);
  tick(1000);
  assert.equal(frames.length, 8);
  tick(3000);
  assert.equal(frames.length, 9);
  assert.deepEqual(frames[8], frames[6]);
  host.receive(frames[8]);
  await device.channel.sendBinary(8, Uint8Array.of(1));
  assert.deepEqual(received, [1, 2, 3, 4, 5, 6, 7, 8]);
  await device.channel.send({ id: 9 });
  for (let i = 0; i < 29; i++) tick(500);
  assert.ok(device.channel.active);
  tick(500);
  assert.deepEqual((await closed.promise).slice(0, 2), [4008, "stalled"]);
});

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

// An unread attachment must fail its own request and release the binary window without taking down RPC.
test("a stalled HTTP reader releases the direct path for other requests", { timeout: 10000 }, async t => {
  const { remote, serveRemote } = await import("../build/seszat/shared/remote.mjs");
  const tick = clock(t);
  let data;
  class Peer {
    iceGatheringState = "complete";
    createDataChannel() {
      return data = { readyState: "open", send: buffer => host.receive(new Uint8Array(buffer)) };
    }
    createOffer() { return { type: "offer" }; }
    setLocalDescription(value) { this.localDescription = value; }
    close() {}
  }
  const { host, device } = await pair(t, { Peer });
  data.onopen();
  const blocked = Promise.withResolvers();
  let stall = true;
  t.mock.method(globalThis, "fetch", async (_, { body, signal }) => {
    if (body && stall) {
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    return new Response(body ? String((await new Response(body).arrayBuffer()).byteLength) : "ok");
  });
  serveRemote(host.channel, { host: { name: "Test", environmentId: "test", url: "https://example.invalid",
    auth: { type: "bearer", token: random() } } });
  const write = host.channel.onbinary;
  host.channel.onbinary = (...args) => { blocked.resolve(); return write(...args); };
  const { host: peer } = await remote(device.channel);
  const body = new Uint8Array(192 * 1024);
  const ticket = Buffer.from(JSON.stringify({ kind: "attachment-upload", sizeBytes: body.length })).toString("base64url");
  const upload = () => peer.fetch(peer.url + "/api/attachments/upload/" + ticket + ".sig", { method: "POST", body });
  const read = async () => (await peer.fetch(peer.url + "/api/auth/session")).text();
  const failed = assert.rejects(upload(), /fetch failed/);
  await blocked.promise;
  tick(3000);
  assert.equal(await read(), "ok");
  tick(5500);
  await failed;
  stall = false;
  assert.equal(await (await upload()).text(), String(body.length));
  tick(8000);
  assert.equal(device.channel.path, "direct");
  assert.equal(await read(), "ok");
});

// A broader relay must preserve signed byte ranges without forwarding credentials or unbounded mutations.
test("remote scopes signed assets, uploads and bounded project and diff requests", async t => {
  const { remote, serveRemote } = await import("../build/seszat/shared/remote.mjs");
  const { host, device } = await pair(t);
  const token = random(), key = randomBytes(32);
  const sign = claims => {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return payload + "." + createHmac("sha256", key).update(payload).digest("base64url");
  };
  const target = "https://example.invalid";
  serveRemote(host.channel, { host: { name: "One", environmentId: "one", url: target, auth: { type: "bearer", token } } });
  const { host: peer } = await remote(device.channel);
  const request = (path, init) => peer.fetch(peer.url + path, init);
  const calls = [];
  const responseHeaders = { "content-type": "video/mp4", "content-length": "2", "content-range": "bytes 1-2/4",
    "accept-ranges": "bytes", etag: '"v1"', "content-disposition": "inline" };
  const upstream = t.mock.method(globalThis, "fetch", async (url, { method, headers, body, redirect }) => {
    calls.push({ url: url.href, method, headers: new Headers(headers), body: body && await new Response(body).text(), redirect });
    if (method === "HEAD") return new Response(null, { headers: responseHeaders });
    if (headers["if-none-match"]) return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    if (headers.range) return new Response(Uint8Array.of(0, 255), { status: 206,
      headers: { ...responseHeaders, "set-cookie": "private" } });
    return new Response(null, { status: 204 });
  });
  const asset = kind => `/api/assets/${sign({ kind })}/clip.mp4`;
  const path = asset("media-file-exact") + "?fullscreen=1&v=abc-2";
  const partial = await request(path, { headers: { range: "bytes=1-2", "if-range": '"v1"', authorization: "untrusted" } });
  assert.equal(partial.status, 206);
  assert.deepEqual(Object.fromEntries(partial.headers), responseHeaders);
  assert.deepEqual(await partial.bytes(), Uint8Array.of(0, 255));
  assert.equal(calls[0].url, target + path);
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.get("range"), "bytes=1-2");
  assert.equal(calls[0].headers.get("if-range"), '"v1"');
  assert.ok(!calls[0].headers.has("authorization"));
  const head = await request(asset("workspace-file-exact"), { method: "HEAD" });
  assert.equal(head.body, null);
  assert.equal(head.headers.get("content-length"), "2");
  const cached = await request(asset("github-media"), { headers: { "if-none-match": '"v1"' } });
  assert.equal(cached.status, 304);
  assert.equal(cached.body, null);
  const upload = "/api/attachments/upload/" + sign({ kind: "attachment-upload", sizeBytes: 2 });
  for (const type of ["image/png", "audio/webm;codecs=opus", 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
    "text/plain; charset=iso-8859-1", ""]) {
    await request(upload, { method: "POST", headers: { "content-type": type }, body: "ok" });
    assert.equal(calls.at(-1).headers.get("content-type"), type || null);
    assert.ok(!calls.at(-1).headers.has("authorization"));
  }
  await request("/api/projects");
  assert.equal(calls.at(-1).headers.get("authorization"), "Bearer " + token);
  const post = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Żółć" }) };
  for (const route of ["/api/projects/mutate", "/api/pull-requests/diff"]) {
    await request(route, post);
    const call = calls.at(-1);
    assert.equal(call.url, target + route);
    assert.equal(call.headers.get("authorization"), "Bearer " + token);
    assert.equal(call.headers.get("content-type"), "application/json");
    assert.equal(call.body, post.body);
  }
  const count = calls.length;
  for (const bad of [asset("unknown"), asset(undefined), path + "&url=other", asset("attachment") + "%2Fextra"]) {
    await assert.rejects(request(bad), /fetch failed/);
  }
  const oversized = { ...post, path: "/api/projects/mutate", body: JSON.stringify("ą".repeat(1024 * 1024)) };
  await assert.rejects(request(oversized.path, oversized), /fetch failed/);
  // A raw peer can bypass Request's header validation and the client-side byte limit.
  let id = 100;
  async function rejectRaw(fetch) {
    const reply = Promise.withResolvers();
    device.channel.onmessage = reply.resolve;
    await device.channel.send({ id, fetch });
    assert.deepEqual(await reply.promise, { id, error: true });
    id++;
  }
  await rejectRaw(oversized);
  for (const type of ["audio/webm;codecs", 'audio/webm;codecs="a\r\nb"', "text/plain;v=".padEnd(257, "x")]) {
    await rejectRaw({ method: "POST", path: upload, headers: { "content-type": type } });
  }
  assert.equal(upstream.mock.callCount(), count);
});

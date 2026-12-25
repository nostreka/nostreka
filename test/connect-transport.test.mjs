// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { encryptedChannel, guidanceSession } from "../shared/channel.mjs";

const random = () => randomBytes(32).toString("base64url");

// Pair the real AES-GCM endpoints over controllable links, with no network or timers to mock.
async function pair(t, deviceOptions, service = "host") {
  const grant = { id: random(), host: random(), device: random(), service, secret: random() };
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

// Frames and ACKs cross WebCrypto in real time. Move the clock only once none is
// in flight, or a delivered frame looks stalled and drops the direct path.
function settledClock(t) {
  const tick = clock(t);
  let pending = 0;
  for (const name of ["encrypt", "decrypt"]) {
    const run = crypto.subtle[name].bind(crypto.subtle);
    t.mock.method(crypto.subtle, name, (...args) => {
      pending++;
      return run(...args).finally(() => { pending--; });
    });
  }
  return async ms => {
    do await new Promise(setImmediate); while (pending);
    tick(ms);
  };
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
  tick(4000);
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
  const tick = settledClock(t);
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
  await tick(3000);
  assert.equal(await read(), "ok");
  await tick(5500);
  await failed;
  stall = false;
  assert.equal(await (await upload()).text(), String(body.length));
  await tick(8000);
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

// The bridge registers its window listener once at module load.
const browserWindow = new EventTarget();
async function guidanceBrowser(t) {
  globalThis.window = browserWindow;
  globalThis.document = { documentElement: { dataset: {} } };
  const storage = globalThis.sessionStorage = {
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.sessionStorage; });
  const { createGuidance } = await import("../client/view/guidance-session.js");
  const state = { spaceId: "personal", environmentId: "office", guidanceHome: { remote: true },
    guidanceAccess: { grant: "editor" } };
  return { createGuidance, state, storage };
}

function guidanceAccess(access, revoked) {
  window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: {
    id: "nostreka", message: { event: { type: "guidanceAccess", access, revoked } },
  } }));
}

// Zen must keep drafts across a broker detach and clear only the confirmed revoked editor until lock.
test("Zen distinguishes a missing editor from revocation and lock", async t => {
  const { createGuidance, state } = await guidanceBrowser(t);
  const other = { ...state, guidanceAccess: { grant: "other" } };
  const local = { ...state, guidanceHome: { remote: false }, guidanceAccess: undefined };
  for (const owner of [state, other, local]) {
    const session = createGuidance({ ...owner, offline: true }, {});
    try {
      await session.edit({ action: "save", name: "Dates", kind: "instruction", instructions: "ISO", baseRevision: 3 });
      guidanceAccess(undefined);
    } finally { session.close(); }
  }
  const drafts = owner => createGuidance(owner, {}).snapshot().drafts.length;
  guidanceAccess(state.guidanceAccess);
  assert.equal(drafts(state), 1);
  guidanceAccess(undefined);
  guidanceAccess(undefined, "editor");
  assert.deepEqual([state, other, local].map(drafts), [0, 1, 1]);
  guidanceAccess(undefined, null);
  assert.deepEqual([state, other, local].map(drafts), [0, 0, 1]);
});

// A dropped edit must survive as a local draft, while a revoked connection must clear it.
test("guidance queues an interrupted save only on transient channel loss", { timeout: 5000 }, async t => {
  const { createGuidance, state, storage } = await guidanceBrowser(t);
  const draft = { action: "save", kind: "instruction", name: "test", instructions: "Run tests.", baseRevision: 3 };
  for (const code of [1006, 4003]) {
    const { host, device } = await pair(t);
    const grant = guidanceSession(device.channel, {}, () => true);
    host.channel.onmessage = () => device.stop(code);
    window.addEventListener("WebChannelMessageToChrome", event => {
      const { requestId, method, params } = JSON.parse(event.detail).message;
      grant.request({ method, params }).catch(error => {
        window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: {
          id: "nostreka", message: { requestId, error: error.message, status: error.status },
        } }));
      });
    }, { once: true });
    const session = createGuidance(state, {});
    try {
      if (code === 1006) {
        assert.equal(await session.edit(draft), false);
        assert.equal(session.snapshot().drafts[0].baseRevision, 3);
      } else {
        assert.equal(session.snapshot().drafts.length, 1);
        await assert.rejects(session.edit(draft), { status: 403 });
        assert.equal(session.snapshot().drafts.length, 0);
        guidanceAccess(undefined, "editor");
        assert.equal(Object.keys(storage).some(key => key.startsWith("nostreka.guidance.")), false);
        await assert.rejects(grant.request({ method: "getGuidance" }), { status: 403 });
      }
    } finally { session.close(); }
  }
});

// Denial for one work thread must not erase a queued Tet draft in the same Space.
test("thread-scoped 403 hides the denied view but keeps the owner's drafts", { timeout: 5000 }, async t => {
  const { createGuidance, state } = await guidanceBrowser(t);
  const tet = createGuidance({ ...state, mode: "tet", offline: true }, {});
  try {
    await tet.edit({ action: "save", kind: "instruction", name: "language", instructions: "Use Polish.", baseRevision: 3 });
  } finally { tet.close(); }
  window.addEventListener("WebChannelMessageToChrome", event => {
    const { requestId } = JSON.parse(event.detail).message;
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: {
      id: "nostreka", message: { requestId, status: 403, error: "Work unavailable here." },
    } }));
  }, { once: true });
  const denied = createGuidance({ ...state, mode: "thread", threadId: "unassigned" }, {});
  await assert.rejects(denied.refresh(), { status: 403 });
  assert.equal(denied.snapshot().denied, true);
  denied.close();
  const reopened = createGuidance({ ...state, mode: "tet" }, {});
  assert.equal(reopened.snapshot().drafts[0].name, "language");
  reopened.close();
});

// Opening Settings before any Tet post must actually request the owner's existing list.
test("a contact without a thread still loads read-only Settings", { timeout: 5000 }, async t => {
  const { createGuidance, state } = await guidanceBrowser(t);
  window.addEventListener("WebChannelMessageToChrome", event => {
    const { method, requestId, params } = JSON.parse(event.detail).message;
    assert.equal(method, "contactMemory");
    assert.equal(params.targetThreadId, undefined);
    const value = { entries: [{ kind: "skill", name: "plan", active: false, enabled: false }],
      revision: 3, preview: '{"instructions":[],"skills":[]}' };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: {
      id: "nostreka", message: { requestId, value },
    } }));
  }, { once: true });
  const session = createGuidance({ ...state, mode: "tet" });
  const data = await session.refresh();
  assert.equal(data.limited, true);
  assert.equal(data.entries[0].name, "plan");
  session.close();
});

// Catches a Fleet update overwriting a local policy or a stale reset replacing a newer local edit.
test("encrypted tools sync follows Tet revisions until a work host overrides the policy", { timeout: 15000 }, async t => {
  const { serveWork, workClient } = await import("../build/seszat/connect/work.mjs");
  const { host, device } = await pair(t, {}, "tools");
  let local = null;
  const client = {
    async getConfig() { return { environment: { capabilities: { threadModelRouting: true } }, providers: [] }; },
    async rpc(method, input) {
      if (method === "server.getModelRouting") return { document: local };
      assert.equal(method, "server.updateModelRouting");
      assert.equal(input.expectedRevision, local?.revision ?? null);
      local = { policy: input.policy, revision: input.policy.boostedFamilies.join("-") || "none" };
      return { document: local };
    },
  };
  host.channel.onclose = () => {};
  serveWork(host.channel, ":memory:", "tools", { client, name: "Work", environmentId: "work", personal: true });
  const call = workClient(device.channel);
  assert.equal((await call("hello")).modelRouting, true);
  const classes = Object.fromEntries(["routine", "standard", "complex", "all_in"].map(tier =>
    [tier, { enabled: true, targets: [{ harness: "codex", model: "astra", options: [] }] }]));
  const sync = (revision, resetRevision) => call("syncRouting", { resetRevision, document: {
    revision, policy: { schemaVersion: 2, classes, ...(revision !== "none" && { boostedFamilies: [revision] }) },
  } });
  await sync("openai");
  assert.deepEqual(local.policy.classes, classes);
  assert.equal((await sync("none")).revision, "none");
  assert.deepEqual(local.policy.boostedFamilies, []);
  local = { ...local, revision: "manual" };
  assert.equal((await sync("google")).override, true);
  const own = await call("routingCatalog");
  assert.equal(own.revision, "manual");
  assert.deepEqual(own.policy, local.policy);
  await assert.rejects(sync("google", "old"), { status: 409 });
  assert.equal(local.revision, "manual");
  assert.deepEqual(await sync("google", "manual"), { revision: "google", override: false });
  assert.equal("policy" in await call("routingCatalog"), false);
});

// A dropout used to close every channel, and a socket that died silently kept them hanging. The first
// connection to answer wins, a frame sent meanwhile arrives once, and only Connect's refusal ends the channels.
test("channels wait out a silent connection and move to the first one that answers", { timeout: 10_000 }, async t => {
  const { attachControl } = await import("../shared/control.mjs");
  const tick = clock(t), sockets = [];
  // Pages load the same file, and there a timer is a number.
  const { setTimeout, clearTimeout } = globalThis, timers = [];
  t.mock.property(globalThis, "setTimeout", (...args) => timers.push(setTimeout(...args)));
  t.mock.property(globalThis, "clearTimeout", id => clearTimeout(timers[id - 1]));
  t.mock.property(globalThis, "WebSocket", function (url) {
    const socket = Object.assign(this, { url, readyState: 1, bufferedAmount: 0, sent: [],
      send: data => socket.sent.push(typeof data === "string" ? JSON.parse(data) : data),
      close(code) { socket.readyState = 3; socket.closed = code; } });
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
  });
  const settle = () => new Promise(setImmediate);
  const say = (socket, message) => socket.onmessage({ data: JSON.stringify(message) });
  const of = path => sockets.filter(s => s.url.endsWith(path));
  const ready = { type: "ready", wire: 2, leaseMs: 15000, maxFrame: 65536, resumeMs: 180_000 };
  const states = [], lost = [], hints = [];
  const attaching = attachControl("https://example.org", { wire: 2, ticket: random(), relay: "wss://example.org/v2/relay" },
    { onwaiting: value => states.push(value), onlost: code => lost.push(code), onhint: id => hints.push(id) });
  await settle();
  say(sockets[0], { ...ready, resume: "secret", relayTicket: "early" });
  const control = await attaching;
  t.after(() => control.close());
  const grant = { id: random(), host: random(), device: random(), service: "host", secret: random() };
  control.subscribe([grant.id]);
  let opened;
  const channel = control.open({ ...grant, side: "device", origin: "https://example.org", token: random() },
    { Peer: null, onopen: () => { opened = true; } });
  await settle();
  const [first] = of("/v2/relay"), { nonce } = sockets[0].sent.find(m => m.type === "open");
  assert.deepEqual(first.sent, [{ wire: 2, ticket: "early" }]);
  say(sockets[0], { type: "pending", id: grant.id, request: nonce, channel: 1 });

  // The other end of the channel, without a server between them.
  const host = { id: 1, nonce: random(), alive: () => !host.closed, useRelay() {},
    signal: data => queueMicrotask(() => say(sockets[0], { type: "signal", channel: 1, data })),
    forward: packet => of("/v2/relay").findLast(s => s.readyState === 1).onmessage({ data: packet.buffer }),
    stop(code, reason) { host.closed = true; host.finish(code, reason); } };
  const received = [];
  host.channel = encryptedChannel({ ...grant, side: "host" }, host, { Peer: null, onopen() {} });
  t.after(() => host.stop());
  host.channel.onmessage = ({ id }) => received.push(id);
  say(sockets[0], { type: "connected", id: grant.id, channel: 1, nonce: host.nonce, resumes: true });
  host.resumes = true;
  host.connected(nonce);
  for (let i = 0; i < 50 && !opened; i++) {
    await settle();
    for (const message of sockets[0].sent.splice(0)) if (message.type === "signal") host.signaled(message.data);
  }
  assert.ok(opened);
  first.onmessage({ data: '{"type":"ready"}' });
  say(sockets[0], { type: "relayed", channel: 1 });
  host.relayed(true);

  await channel.send({ id: 1 });
  tick(3000);
  tick(10_000);
  assert.deepEqual(states, [true]);
  assert.ok(channel.active && control.active);
  tick(2000);
  await settle();
  const [, one, two] = of("/v2/control");
  assert.deepEqual([one, two].map(s => s.sent[0].resume), ["secret", "secret"]);
  host.relayed(false);
  // Both greetings arrived. Connect follows the later one, so the first answer is closed again, and
  // its relay was already replaced.
  const [, replaced, relay] = of("/v2/relay");
  replaced.onmessage({ data: '{"type":"ready"}' });
  replaced.readyState = 3;
  say(one, { ...ready, channels: [1] });
  assert.deepEqual([sockets[0].closed, two.closed, states.at(-1)], [4001, undefined, false]);
  one.onclose({ code: 4000 });
  assert.deepEqual([of("/v2/control").length, channel.active], [3, true]);
  // The relay can be back before Connect confirms the channels.
  assert.deepEqual(relay.sent, [{ wire: 2, resume: "secret" }]);
  relay.onmessage({ data: '{"type":"ready"}' });
  say(two, { ...ready, channels: [1] });
  assert.deepEqual([one.closed, two.closed, states.at(-1)], [4001, undefined, false]);
  // A hint sent during the gap is lost, so the subscriber looks for itself.
  assert.deepEqual([...new Set(hints)], [grant.id]);
  say(two, { type: "relayed", channel: 1 });
  host.relayed(true);
  for (const frame of [...first.sent, ...relay.sent]) if (frame instanceof Uint8Array) host.receive(new Uint8Array(frame));
  for (let i = 0; i < 50 && !received.length; i++) await settle();
  assert.deepEqual(received, [1]);

  // A relay that works stays, however long ago it was opened.
  for (let i = 0; i < 25; i++) { tick(1000); say(two, { type: "lease", channels: [], challenge: "" }); }
  assert.equal(relay.closed, undefined);

  // Connect restarted and knows nothing about the channels.
  two.onclose({ code: 1006 });
  await settle();
  of("/v2/control").at(-1).onclose({ code: 4003 });
  assert.equal(channel.active, false);
  assert.deepEqual(lost, [4000]);
});

// The engine sends the next part of a stream only after an acknowledgement. When neither end gave one, a
// conversation stopped after its first part. An engine with another frame format must still get the client's own.
test("a stream goes on without a round trip for each part", { timeout: 10_000 }, async t => {
  const { remote, serveRemote } = await import("../build/seszat/shared/remote.mjs");
  const { host, device } = await pair(t);
  let engine;
  t.mock.property(globalThis, "WebSocket", Object.assign(class extends EventTarget {
    readyState = 1;
    acks = [];
    constructor() { super(); engine = this; queueMicrotask(() => this.onopen()); }
    send(data) { this.acks.push(data); this.wake?.(); }
    close() {}
    async part(data) {
      const acknowledged = new Promise(resolve => { this.wake = resolve; });
      this.onmessage({ data });
      await acknowledged;
    }
  }, { CONNECTING: 0, OPEN: 1 }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "real" }));
  serveRemote(host.channel, { current: () => true, host: { name: "Synthetic", environmentId: "test",
    url: "https://example.invalid", auth: { type: "bearer", token: random() } } });
  const { host: peer } = await remote(device.channel);
  const { ticket } = await (await peer.fetch(peer.url + "/api/auth/websocket-ticket/rpc", { method: "POST" })).json();
  assert.notEqual(ticket, "real");
  const socket = peer.webSocketConstructor("wss://remote.invalid/ws?wsTicket=" + ticket), received = [];
  socket.addEventListener("message", ({ data }) => {
    received.push(data);
    // The host answers for the parts it knows, so nothing here may be needed for them.
    if (data.includes("other")) socket.send('{"_tag":"Ack","requestId":"other"}');
  });
  while (!engine?.onmessage) await new Promise(setImmediate);
  const parts = Array.from({ length: 20 }, (_, i) => JSON.stringify({ _tag: "Chunk", requestId: 14, values: [{ text: "word ".repeat(i) }] }));
  for (const part of parts) await engine.part(part);
  assert.equal(engine.acks.length, parts.length);
  socket.send('{"_tag":"Ack","requestId":14}');
  await engine.part('{"requestId":"other","_tag":"Chunk"}');
  while (received.length <= parts.length) await new Promise(setImmediate);
  assert.deepEqual(received.slice(0, -1), parts);
  assert.deepEqual(engine.acks.slice(parts.length), ['{"_tag":"Ack","requestId":"other"}']);
});

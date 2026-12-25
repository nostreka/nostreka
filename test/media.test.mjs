// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { browserBroker } from "../build/seszat/browser/broker.mjs";
import { browserClient } from "../build/seszat/shared/browser-protocol.mjs";
import { remoteViewer } from "../build/seszat/client/browser-service.mjs";
import { executorBridge, forgetBrowser, moveBrowser } from "../build/seszat/connect/gecko.mjs";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";
import { openMedia } from "../build/seszat/shared/media.mjs";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";

const random = () => randomBytes(32).toString("base64url");
const image = randomBytes(200_000);

function frame(opcode, payload) {
  const head = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (payload.length < 126) head[1] = payload.length;
  else if (payload.length < 65536) { head[1] = 126; head.writeUInt16BE(payload.length, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, payload]);
}

function unmask(buffer) {
  let length = buffer[1] & 127, offset = 2;
  if (length === 126) [length, offset] = [buffer.readUInt16BE(2), 4];
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = buffer.subarray(offset + 4, offset + 4 + length).map((byte, i) => byte ^ mask[i % 4]);
  return { opcode: buffer[0] & 15, payload, rest: buffer.subarray(offset + 4 + length) };
}

// A Seszat host stand-in: bearer HTTP, one-use media tickets and a socket that,
// like the preview stream, sends its first frames in the same write as the upgrade.
async function fakeHost(t) {
  const token = random(), tickets = new Set(), log = [], sockets = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://host");
    log.push([req.method, url.pathname + url.search]);
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    if (req.method === "POST" && url.pathname === "/api/auth/websocket-ticket/media") {
      const ticket = random();
      tickets.add(ticket);
      return res.end(JSON.stringify({ ticket, expiresAt: new Date(Date.now() + 60000).toISOString() }));
    }
    if (url.pathname.endsWith("/stream.mjpeg") && url.searchParams.get("hostId") !== "simlock") {
      res.on("close", () => log.push(["primed"]));
      return res.write("--frame\r\n");
    }
    if (url.pathname === "/api/device-hub/vendor/serve-emu/api/screenshot") return res.end(image);
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://host");
    log.push(["WS", url.pathname, Object.fromEntries(url.searchParams), req.headers.authorization]);
    if (!tickets.delete(url.searchParams.get("wsTicket"))) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const peer = { socket, received: [], closed: Promise.withResolvers() };
    sockets.push(peer);
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      frame(2, Buffer.alloc(0)), frame(2, image), frame(1, Buffer.from('{"type":"viewport"}')),
    ]));
    let pending = Buffer.alloc(0);
    socket.on("data", data => {
      pending = Buffer.concat([pending, data]);
      for (let next; pending.length >= 2 && (next = unmask(pending));) {
        pending = next.rest;
        if (next.opcode === 8) return socket.end(frame(8, Buffer.from([3, 232])));
        const text = next.opcode === 1 ? next.payload.toString() : null;
        peer.received.push(text ?? next.payload);
        if (text === "bye") socket.write(frame(8, Buffer.concat([Buffer.from([17, 52]), Buffer.from("tab closed")])));
        else if (text) socket.write(frame(1, next.payload));
      }
    });
    socket.on("close", () => peer.closed.resolve());
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  // Upgraded sockets leave the server's connection list.
  t.after(() => { sockets.forEach(peer => peer.socket.destroy()); server.closeAllConnections(); server.close(); });
  const spec = { name: "Test", environmentId: "test", url: `http://127.0.0.1:${server.address().port}`,
    auth: { type: "bearer", token } };
  return { spec, token, log, sockets };
}

function collect(socket) {
  const events = [];
  for (const type of ["message", "error", "close"]) socket.addEventListener(type, event => events.push(event));
  return events;
}

async function until(check) {
  for (const deadline = Date.now() + 5000; !check();) {
    assert.ok(Date.now() < deadline, "Timed out.");
    await delay(5);
  }
}

function assertOpening(events) {
  assert.deepEqual(events.slice(0, 3).map(e => e.data instanceof ArrayBuffer ? e.data.byteLength : e.data),
    [0, image.length, '{"type":"viewport"}']);
  assert.deepEqual(Buffer.from(events[1].data), image);
}

// Pair the real AES-GCM endpoints over in-memory links, as in connect-transport.test.mjs.
async function pair(t, service = "host", operator = random()) {
  const grant = { id: random(), host: operator, device: random(), service, secret: random() };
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
    link.channel = encryptedChannel({ ...grant, side }, link, { Peer: null, onopen: ready.resolve });
    return ready.promise;
  }
  const both = Promise.all([start(host, device, "host"), start(device, host, "device")]);
  host.connected(device.nonce);
  device.connected(host.nonce);
  await both;
  host.relayed(true);
  device.relayed(true);
  return { host, device, route: { id: grant.id, host: grant.host, device: grant.device, service, mode: "control", side: "device" } };
}

async function browserRoute(t, connect, operator, scope) {
  const { host, device, route } = await pair(t, "browser", operator);
  route.browser = { host: operator, device: route.device, scope, placement: "open", route: route.id, generation: 1 };
  connect({ ...route, side: "host" }, host.channel, () => !host.closed);
  return { route, channel: device.channel };
}

// A viewer must receive lossless patches on its own grant and wait for an acknowledged handoff.
test("Browser delivers Gecko frames directly and fences the previous controller", { timeout: 10000 }, async t => {
  const operator = random(), worker = "boot", environment = "work", thread = "thread", tab = randomUUID();
  const settings = { scope: "thread", revision: 0 };
  const record = { tab, environment, thread, version: 1, generation: 1, partition: "thread", controller: "executor", private: false };
  const connect = browserBroker({ id: worker, hello: { settings, describe: true }, async call(q) {
    if (q.op === "catalog") return { meta: { catalog: { tabs: [record] } } };
    if (q.op === "control") {
      Object.assign(record, { owner: q.as.peer, controller: q.controller, generation: 2, version: 2 });
      return { meta: { record } };
    }
    if (q.op === "command") {
      assert.equal(q.as.role, "owner");
      assert.equal(q.command.op, "attach");
      return { meta: { record, rev: 1 }, bytes: image };
    }
    return { meta: {} };
  } });
  const { channel, route } = await browserRoute(t, connect, operator, "owner");
  const client = browserClient(channel), info = await client.hello(route);
  const signal = new AbortController().signal;
  const viewer = await remoteViewer({ channel, route, info, client, signal },
    { browser: operator, worker, tab, thread }, environment, signal);
  t.after(() => viewer.close());
  const before = await viewer.read();
  assert.equal(before.controller, "agent");
  assert.equal(before.describe, undefined);
  await viewer.send({ type: "gecko", epoch: before.epoch, id: 1, command: { op: "attach" } });
  const frame = await viewer.read(undefined, true);
  assert.equal(frame.gecko, 1);
  assert.deepEqual(Buffer.from(frame.bytes.subarray(4 + new DataView(frame.bytes.buffer, frame.bytes.byteOffset).getUint32(0))), image);
  assert.deepEqual(await viewer.change({ take: true, epoch: before.epoch }), { changed: true });
  const after = await viewer.read();
  assert.equal(after.controller, "you");
  assert.equal(after.describe, true);
  assert.notEqual(after.epoch, before.epoch);
  await viewer.send({ type: "gecko", epoch: before.epoch, id: 2, command: { op: "point" } });
  assert.equal((await client.call({ op: "run", run: "x", thread, environment })).meta.refused, "request");
});

// An executor must never receive viewport data or act for a replaced run.
test("the private Seszat bridge pins the environment and rejects stale input", { timeout: 10000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "browser-"));
  const environment = "work", thread = "one", operator = random();
  const calls = [];
  const connect = browserBroker({ id: "boot", hello: {}, async call(q) {
    calls.push(q);
    return { meta: { generation: calls.length } };
  } });
  const bridge = executorBridge(home, environment, async () => true);
  t.after(async () => { bridge.close(); await rm(home, { recursive: true, force: true }); });
  const { route, channel } = await browserRoute(t, connect, operator, "executor");
  await bridge.open(route, channel, () => channel.active);
  const socket = createConnection(join(home, "userdata/browser/agent.sock"));
  t.after(() => socket.destroy());
  await once(socket, "connect");
  async function request(body) {
    const id = randomUUID();
    socket.write(JSON.stringify({ id, environment, thread, ...body }) + "\n");
    const [frame] = await once(socket, "data");
    const reply = JSON.parse(frame.toString("utf8", 8));
    assert.equal(reply.id, id);
    return reply;
  }
  assert.equal((await request({ op: "run", run: "first" })).ok, true);
  assert.equal((await request({ op: "run", run: "next" })).ok, true);
  assert.equal((await request({ op: "open", run: "first" })).refused, "revoked");
  assert.equal((await request({ op: "open", run: "next", environment: "other" })).refused, "request");
  await request({ op: "open", run: "next", url: "https://example.org/" });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.at(-1).as, { role: "executor", peer: route.device, environment, thread, generation: 2 });
});

// Seszat falls back to Chromium without this directory, so only the end of this device's own grant may remove it.
test("the Browser directory follows its own device's grant and nothing else", { timeout: 10000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "browser-")), dir = join(home, "userdata/browser");
  const operator = random(), other = random();
  const connect = browserBroker({ id: "boot", hello: {}, async call() { return { meta: {} }; } });
  const bridge = executorBridge(home, "work", async () => true);
  t.after(async () => { bridge.close(); await rm(home, { recursive: true, force: true }); });
  const first = await browserRoute(t, connect, operator, "executor"), { device } = first.route;
  await bridge.open(first.route, first.channel, () => first.channel.active);
  first.channel.close();
  forgetBrowser(home, other, true);
  assert.ok(existsSync(join(dir, "agent.sock")));
  forgetBrowser(home, device, false);
  assert.ok(!existsSync(dir));
  const again = await browserRoute(t, connect, operator, "executor");
  await bridge.open(again.route, again.channel, () => again.channel.active);
  const socket = createConnection(join(dir, "agent.sock"));
  t.after(() => socket.destroy());
  await once(socket, "connect");

  // AI .59 left either an empty directory or saved tabs that name the device.
  bridge.close();
  await rm(dir, { recursive: true });
  await mkdir(dir);
  forgetBrowser(home, device, false);
  assert.ok(existsSync(dir));
  forgetBrowser(home, device, true);
  assert.ok(!existsSync(dir));
  await mkdir(dir);
  await writeFile(join(dir, "tabs.json"), JSON.stringify({ tabs: [{ peer: device }] }));
  await writeFile(join(dir, "tabs.json.backup"), "");
  forgetBrowser(home, other, true);
  assert.ok(existsSync(join(dir, "tabs.json")));
  moveBrowser(home, device, other);
  forgetBrowser(home, device, true);
  assert.ok(existsSync(join(dir, "tabs.json")));
  forgetBrowser(home, other, false);
  assert.deepEqual(await readdir(dir), ["tabs.json.backup"]);
});

// The preview host waits for an ack of each frame, so a frame lost before the caller listens stalls the view.
test("a preview keeps the frames sent with its upgrade and never puts the bearer in a URL", { timeout: 10000 }, async t => {
  const host = await fakeHost(t);
  const socket = await openMedia(host.spec, { threadId: "thread:delegated-task:a%3Ab", tabId: "tab", interactive: true,
    maxWidth: 2240, maxHeight: 1400 });
  await delay(50);
  const events = collect(socket);
  await until(() => events.length >= 3);
  assertOpening(events);
  socket.send('{"type":"ack"}');
  await until(() => events.length >= 4);
  assert.equal(events[3].data, '{"type":"ack"}');
  socket.send("bye");
  await until(() => events.at(-1).type === "close");
  assert.deepEqual([events.at(-1).code, events.at(-1).reason, socket.readyState], [4404, "tab closed", 3]);
  const [, path, query, authorization] = host.log.find(([kind]) => kind === "WS");
  assert.equal(path, "/api/preview-stream/ws");
  assert.deepEqual({ ...query, wsTicket: typeof query.wsTicket },
    { threadId: "thread:delegated-task:a%3Ab", tabId: "tab", interactive: "true",
      maxWidth: "2240", maxHeight: "1400", quality: "80", wsTicket: "string" });
  assert.equal(authorization, undefined);
  assert.ok(!JSON.stringify(host.log).includes(host.token));
});

// The peer must get the host's frames whole and in order, and a revoked view must not leave the host socket open.
test("Connect relays media in host order and closes the host socket on abort", { timeout: 15000 }, async t => {
  const host = await fakeHost(t);
  const { host: server, device } = await pair(t);
  let allowed = true;
  serveRemote(server.channel, { host: host.spec, current: () => allowed });
  const { host: peer } = await remote(device.channel);
  const control = new AbortController();
  const socket = await peer.openMedia({ threadId: "thread", tabId: "tab", interactive: true,
    maxWidth: 2560, maxHeight: 1600, quality: 100, render: "gecko-v1" }, control.signal);
  const [, , query] = host.log.find(([kind]) => kind === "WS");
  assert.equal(query.render, "gecko-v1");
  assert.deepEqual([query.maxWidth, query.maxHeight, query.quality], ["1280", "800", "72"]);
  const events = collect(socket);
  await until(() => events.length >= 3);
  assertOpening(events);
  socket.send('{"type":"ack"}');
  socket.send(Uint8Array.of(1, 2, 3));
  await until(() => events.length >= 4 && host.sockets[0].received.length >= 2);
  assert.equal(events[3].data, '{"type":"ack"}');
  assert.deepEqual([...host.sockets[0].received[1]], [1, 2, 3]);
  // Revoking control must reach the viewer while an earlier image is blocked on binary credit.
  const gate = Promise.withResolvers(), reading = Promise.withResolvers();
  const deliver = device.channel.onbinary;
  device.channel.onbinary = async (...args) => {
    reading.resolve();
    await gate.promise;
    return deliver(...args);
  };
  const change = '{"type":"control","renderer":"gecko-v1","generation":2,"controller":"agent"}';
  host.sockets[0].socket.write(frame(2, image));
  await reading.promise;
  host.sockets[0].socket.write(frame(1, Buffer.from(change)));
  try {
    await until(() => events.length >= 5);
    assert.equal(events[4].data, change);
  } finally { gate.resolve(); }
  await until(() => events.length >= 6);
  assert.deepEqual(Buffer.from(events[5].data), image);
  control.abort();
  await host.sockets[0].closed.promise;
  assert.deepEqual([events.at(-1).type, events.at(-1).code], ["close", 1000]);

  // The iOS input socket starts only after its helper produced a frame.
  host.log.length = 0;
  const ios = await peer.openMedia({ hostId: "mac", deviceId: "SIM 1", platform: "ios" }, new AbortController().signal);
  const order = host.log.map(([kind, path]) => kind + " " + path);
  assert.deepEqual(order.filter(line => !line.startsWith("primed")), [
    "GET /api/device-hub/vendor/serve-sim/helper/SIM%201/stream.mjpeg?hostId=mac",
    "POST /api/auth/websocket-ticket/media",
    "WS /api/device-hub/vendor/serve-sim/helper/ws",
  ]);
  await until(() => host.log.some(([kind]) => kind === "primed"));
  assert.deepEqual(host.log.find(([kind]) => kind === "WS")[2].device, "SIM 1");

  // A Simlock host has no MJPEG stream, but its input socket works.
  const leased = await openMedia(host.spec, { hostId: "simlock", deviceId: "lease-1", platform: "ios" });
  const leasedEvents = collect(leased);
  leased.send("ping");
  await until(() => leasedEvents.some(event => event.data === "ping"));
  leased.close();
  await host.sockets.pop().closed.promise;

  // Revocation must block the next input even if the host sends no more frames.
  const iosEvents = collect(ios);
  await until(() => iosEvents.length >= 3);
  allowed = false;
  ios.send("ping");
  await until(() => iosEvents.at(-1).type === "close");
  assert.equal(iosEvents.at(-1).code, 1008);
  await host.sockets[1].closed.promise;
  assert.deepEqual(host.sockets[1].received, []);
  await assert.rejects(peer.openMedia({ hostId: "mac", deviceId: "emulator-5554", platform: "android" }), { status: 503 });

  allowed = true;
  const png = await peer.deviceScreenshot({ hostId: "mac", deviceId: "emulator-5554", platform: "android" });
  assert.deepEqual(Buffer.from(png), image);
  await assert.rejects(peer.openMedia({ deviceId: "x", platform: "../api" }), { status: 503 });
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";
import { serveStorage } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { serveDevice } from "../build/seszat/web/channel.mjs";
import * as exchanges from "../build/seszat/web/page/exchange.js";

const token = () => randomBytes(32).toString("base64url");
const space = { id: "shots", name: "Shots", folderName: "Shots", storageHostId: "demeter", storageRootId: "bulk" };

function storage(t) {
  const dir = mkdtempSync(join(tmpdir(), "portal-storage-"));
  const path = join(dir, "bulk");
  mkdirSync(path);
  const store = createStorageStore({ home: join(dir, "home"), hostId: "demeter", name: "Demeter",
    storageRoots: [{ id: "bulk", path }] });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.spaceFiles.ensureSpaceFolder(space);
  store.registerSpace(space);
  return channel => serveStorage(channel, store, { hostId: store.hostId, name: store.name });
}

// Only the relay and signaling network are in memory. Both ends use real Connect framing and credit.
function relay(t, serve, options, service = "storage") {
  const grant = { id: token(), host: token(), device: token(), secret: token(), service };
  const host = {}, device = {};
  function start(link, peer, side, callbacks) {
    Object.assign(link, {
      id: 1, nonce: token(), alive: () => !link.closed, useRelay() {},
      signal: message => queueMicrotask(() => peer.signaled(message)),
      forward: packet => peer.receive(packet),
      stop(code) {
        if (link.closed) return;
        link.closed = true;
        link.finish(code);
        peer.stop(code);
      },
    });
    t.after(() => link.stop());
    link.channel = encryptedChannel({ ...grant, side }, link, { ...callbacks, Peer: null });
    link.relayed(true);
  }
  start(host, device, "host", { onopen: serve });
  start(device, host, "device", options);
  host.connected(device.nonce);
  device.connected(host.nonce);
  return device;
}

// Detects lost resume offsets, early rejection leaks and downloads that monopolize a relay channel.
test("browser storage resumes a >50 MiB upload, verifies a Range and isolates stalled and revoked streams",
  { timeout: 60_000 }, async t => {
    const serve = storage(t);
    async function dial() {
      const ready = Promise.withResolvers();
      const link = relay(t, serve, { onopen: ready.resolve });
      const exchange = exchanges.storageExchange(await ready.promise, { writeTimeoutMs: 300 });
      assert.equal(exchange.transport().mode, "relay");
      return { link, exchange };
    }
    const first = await dial();
    const chunk = 8 * 1024 * 1024;
    const bytes = new Uint8Array(52 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const path = "movie.bin";
    const { uploadId } = await first.exchange.uploadStart(space, { path, size: bytes.length, sha256 });
    await first.exchange.uploadChunk(space, uploadId, 0, bytes.subarray(0, chunk));
    first.link.stop(4000);
    await assert.rejects(first.exchange.hello(), { status: 503, message: "Storage host is offline." });

    const { link, exchange } = await dial();
    let { offset } = await exchange.uploadStatus(space, uploadId);
    assert.equal(offset, chunk);
    const unhandled = [];
    const capture = error => unhandled.push(error);
    process.on("unhandledRejection", capture);
    try {
      await assert.rejects(exchange.uploadChunk(space, uploadId, 0, bytes.subarray(0, 1)), { status: 409, offset });
      await setImmediate();
      assert.deepEqual(unhandled, []);
    } finally { process.off("unhandledRejection", capture); }
    while (offset < bytes.length) {
      ({ offset } = await exchange.uploadChunk(space, uploadId, offset, bytes.subarray(offset, offset + chunk)));
    }
    const committed = await exchange.uploadCommit(space, uploadId, sha256);
    assert.equal(committed.sha256, sha256);
    assert.equal(committed.size, bytes.length);
    assert.equal((await exchange.uploadCommit(space, uploadId, sha256)).revisionId, committed.revisionId);
    const start = 3 * chunk - 57, length = 256 * 1024;
    const range = await exchange.readStream(space, path, { offset: start, length });
    assert.equal(range.status, 206);
    assert.deepEqual(await new Response(range.stream).bytes(), bytes.subarray(start, start + length));

    const paused = await exchange.readStream(space, path);
    const reader = paused.stream.getReader();
    let stalled = false;
    const closed = assert.rejects(reader.closed, { status: 503, message: "Storage reader stalled." }).then(() => { stalled = true; });
    assert.equal((await exchange.hello()).hostId, space.storageHostId);
    assert.equal(stalled, false);
    await closed;
    const revoked = await exchange.readStream(space, path);
    const active = revoked.stream.getReader();
    assert.ok((await active.read()).value.length);
    link.stop(4003);
    await assert.rejects(active.read(), { status: 401, message: "Storage access ended." });
    await assert.rejects(exchange.hello(), { status: 401 });
  });

// Catches accidental file RPCs to Tet, stale bindings and storage failures that tear down the home view.
test("portal resolves the view binding on Tet and uses only the granted storage channel for files",
  { timeout: 15_000 }, async t => {
    const serve = storage(t);
    const methods = [];
    let binding = space;
    const tet = { homeEnvironmentId: "athena", async request({ method, spaceId }) {
      if (method === "changes") return new Promise(() => {});
      const ok = value => ({ status: 200, data: { value } });
      if (method === "catalog") return ok({ homeEnvironmentId: "athena", available: true, assignments: [],
        spaces: [{ id: "personal" }, space] });
      if (method === "panel") return ok({ notifications: [] });
      if (method === "spaceStorageBindings") {
        assert.equal(spaceId, space.id);
        return ok({ space: binding });
      }
      if (method === "spaceStorageStatus") return ok({ remoteHosts: [{ hostId: "demeter", online: false }],
        spaces: [{ ...binding, spaceId: binding.id }] });
      throw new Error(method);
    } };
    const routes = ["tet", "storage"].map(service =>
      ({ id: service, host: service, service, web: true, expires: Date.now() + 60_000, mode: "control" }));
    const client = { id: "browser", unlocked: true, status: async () => ({}), routes: async () => routes, attach() {} };
    const window = new EventTarget();
    t.after(() => window.dispatchEvent(new Event("pagehide")));
    let storageLink, subscriptions, changes, synced, duplicateDials = 0;
    const control = { close() {}, subscribe(ids) { subscriptions = Array.from(ids); synced?.resolve(); } };
    async function sync() {
      synced = Promise.withResolvers();
      changes();
      await synced.promise;
    }
    function connectRoute(route, options) {
      if (route.service === "tet") return relay(t, channel => {
        serveDevice(channel, "browser", { tet, web: true }, () => true);
        const receive = channel.onmessage;
        // serveDevice replaces onmessage after the first packet.
        channel.onmessage = message => {
          receive(message);
          const dispatch = channel.onmessage;
          channel.onmessage = msg => {
            if (msg.action === "call") methods.push(msg.data.method);
            dispatch(msg);
          };
        };
      }, options, "tet").channel;
      if (route.id === "duplicate") {
        duplicateDials++;
        return relay(t, serve, options).channel;
      }
      storageLink = relay(t, serve, options);
      return storageLink.channel;
    }
    // Browser imports are served by Connect at runtime. Supply just the page and control endpoint here.
    const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
    const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function") +
      "\nconnectPortal", { ...exchanges, connectRoute, AbortController, AbortSignal, ReadableStream, BroadcastChannel,
      crypto, isSecureContext: true, location: {}, window, document: Object.assign(new EventTarget(), { documentElement: {} }),
      setTimeout, clearTimeout, t: en => en, button() {}, device: async () => ({ client, names: new Map() }),
      attachControl(origin, info, options) { changes = () => options.onchange(control); return control; } });
    const ready = Promise.withResolvers();
    const portal = connectPortal({ gate() {}, resetView() {}, renderNav: nav => nav.home && ready.resolve(), active: () => ({}),
      guidanceChanged() {}, forget() {}, restore: () => ({}) });
    await portal.start();
    await ready.promise;
    assert.deepEqual(subscriptions, ["tet"]);
    assert.equal(storageLink, undefined);
    const route = { mode: "spaces", spaceId: space.id };
    portal.target(route);
    const { value: { id } } = await portal.post("open", route);
    const call = async (method, params) => (await portal.post("call", { id, method, params })).value;
    const path = "note.txt", bytes = new TextEncoder().encode("one hop");
    const { uploadId } = await call("spaceFilesUploadStart", { path, size: bytes.length });
    await portal.uploadSpaceFileChunk(id, { uploadId, offset: 0, bytes });
    const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    await call("spaceFilesUploadCommit", { uploadId, sha256 });
    assert.equal((await call("spaceFilesRead", { path })).text, "one hop");
    const { stream } = await portal.readSpaceFileStream(id, { path });
    assert.deepEqual(await new Response(stream).bytes(), bytes);
    assert.deepEqual(methods, ["spaceStorageBindings"]);
    routes.push({ ...routes[1], id: "duplicate", host: "other" });
    await sync();
    const status = await call("spaceStorageStatus", {});
    assert.equal(status.remoteHosts[0].online, true);
    assert.equal(status.remoteHosts[0].transport.mode, "relay");
    binding = { ...space, storageHostId: "another" };
    await call("spaceStorageStatus", {});
    await assert.rejects(call("spaceFilesList"), { status: 503, message: "another is offline" });
    binding = space;
    await call("spaceStorageStatus", {});
    assert.equal(duplicateDials, 1);
    routes[1].mode = "offline";
    await sync();
    await assert.rejects(call("spaceFilesList"), { status: 503, message: "Demeter is offline" });
    routes[1].mode = "control";
    await sync();
    const pending = await portal.readSpaceFileStream(id, { path });
    storageLink.stop(4003);
    await assert.rejects(pending.stream.getReader().read(), { status: 401 });
    await assert.rejects(call("spaceFilesList"), { status: 401, message: "Storage access ended." });
    assert.equal((await call("spaceStorageStatus", {})).remoteHosts[0].revoked, true);
    assert.ok(portal.navigation().home);
    assert.equal(methods.some(method => method.startsWith("spaceFiles")), false);
  });

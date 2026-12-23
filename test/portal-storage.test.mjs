// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";
import { serveStorage } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { serveDevice } from "../build/seszat/web/channel.mjs";
import { storageRoute } from "../build/seszat/shared/transport.mjs";
import * as exchanges from "../build/seszat/web/page/exchange.js";

const token = () => randomBytes(32).toString("base64url");
const space = { id: "shots", name: "Shots", folderName: "Shots", storageHostId: "demeter", storageRootId: "bulk" };

function storage(t, ref = space) {
  const dir = mkdtempSync(join(tmpdir(), "portal-storage-"));
  const path = join(dir, "bulk");
  mkdirSync(path);
  const store = createStorageStore({ home: join(dir, "home"), hostId: "demeter", name: "Demeter",
    storageRoots: [{ id: "bulk", path }] });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.spaceFiles.ensureSpaceFolder(ref);
  store.registerSpace(ref);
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
      const exchange = exchanges.storageExchange(await ready.promise, { writeTimeoutMs: 700 });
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
    await assert.rejects(first.exchange.hello(), { status: 503, message: "The computer with these files is offline." });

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

    // A stalled reader must leave lane 0 responsive and never abort a slow but healthy download.
    const firstFrame = Promise.withResolvers();
    const write = link.channel.onbinary;
    link.channel.onbinary = (id, bytes) => {
      firstFrame.resolve();
      return write(id, bytes);
    };
    const paused = await exchange.readStream(space, path, { length: 128 * 1024 });
    const reader = paused.stream.getReader();
    const closed = assert.rejects(reader.closed, { status: 503, message: "Storage reader stalled." });
    await firstFrame.promise;
    link.channel.onbinary = write;
    const began = performance.now();
    assert.equal((await exchange.hello()).hostId, space.storageHostId);
    const elapsed = performance.now() - began;
    t.diagnostic(`hello() during a stalled download took ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 50);
    const slowSize = 2 * 1024 * 1024;
    const slow = await exchange.readStream(space, path, { offset: 71, length: slowSize });
    const digest = createHash("sha256");
    let received = 0;
    await Promise.all([closed, slow.stream.pipeTo(new WritableStream({
      async write(frame) {
        await delay(5);
        digest.update(frame);
        received += frame.length;
      },
    }))]);
    assert.equal(received, slowSize);
    assert.equal(digest.digest("hex"), createHash("sha256").update(bytes.subarray(71, 71 + slowSize)).digest("hex"));
    const revoked = await exchange.readStream(space, path);
    const active = revoked.stream.getReader();
    assert.ok((await active.read()).value.length);
    link.stop(4003);
    await assert.rejects(active.read(), { status: 401, message: "Storage access ended." });
    await assert.rejects(exchange.hello(), { status: 401 });
  });

// Catches accidental file RPCs to Tet, stale bindings and storage failures that tear down the home view.
test("portal serves local files on Tet and follows another session’s rebind without forwarding remote files",
  { timeout: 15_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "portal-home-"));
    const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "athena", storageDir: dir,
      hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: token() } }] });
    t.after(async () => { await home.close(); rmSync(dir, { recursive: true, force: true }); });
    const shots = await home.call("createSpace", "personal", { name: "Shots" }, t.signal, true);
    const other = await home.call("createSpace", "personal", { name: "Offline" }, t.signal, true);
    home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=? WHERE id=?").run("other", "bulk", other.id);
    let serve;
    Object.assign(home.workHosts.storage, {
      has: id => id === "demeter",
      hasRoot: (id, root) => id === "demeter" && root === "bulk",
      ensureSpace(hostId, ref) { serve = storage(t, { ...ref, storageHostId: hostId }); },
    });
    const methods = [];
    const tet = { owner: "owner", homeEnvironmentId: "athena", async request({ method, spaceId, params }, signal) {
      if (method === "changes") return new Promise(() => {});
      return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
    } };
    const routes = ["tet", "storage"].map(service =>
      ({ id: service, host: service, service, web: true, session: true, mode: "control" }));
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
    // A visible tab refreshing navigation and storage status must still expire without content use.
    const uses = [];
    function connectRoute(route, options) {
      assert.equal(options.background, true);
      const channel = dial(route, options);
      channel.recordUse = () => uses.push(route.service);
      return channel;
    }
    function dial(route, options) {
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
      if (route.id === "unknown") {
        const link = relay(t, channel => {
          channel.onmessage = msg => { if (msg.action === "hello") link.stop(4003); };
        }, options);
        return link.channel;
      }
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
      "\nconnectPortal", { ...exchanges, storageRoute, connectRoute, AbortController, AbortSignal, ReadableStream, Uint8Array, BroadcastChannel,
      crypto, isSecureContext: true, location: {}, window, document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }),
      setTimeout, clearTimeout, setInterval, clearInterval, t: en => en, button() {}, device: async () => ({ client, names: new Map() }),
      attachControl(origin, info, options) { changes = () => options.onchange(control); return control; } });
    const ready = Promise.withResolvers();
    const portal = connectPortal({ gate() {}, resetView() {}, renderNav: nav => nav.home && ready.resolve(), active: () => ({}),
      guidanceChanged() {}, forget() {}, restore: () => ({}) });
    // A missing grant must explain access even before the first Tet connection.
    assert.throws(() => portal.target({ mode: "space" }), { status: 403, message: /Unlock Fleet/ });
    await portal.start();
    await ready.promise;
    assert.deepEqual(subscriptions, ["tet"]);
    assert.deepEqual(uses, []);
    assert.equal(storageLink, undefined);
    const route = { mode: "space", spaceId: shots.id };
    portal.target(route);
    const restored = await portal.post("open", { ...route, background: true });
    await portal.post("close", { id: restored.value.id });
    assert.deepEqual(uses, []);
    const { value: { id } } = await portal.post("open", route);
    assert.deepEqual(uses, ["tet"]);
    const call = async (method, params) => (await portal.post("call", { id, method, params })).value;
    const local = { ...route, spaceId: "personal" };
    const { value: personal } = await portal.post("open", local);
    const onAthena = async (method, params) => (await portal.post("call", { id: personal.id, method, params })).value;
    await onAthena("spaceFilesWrite", { path: "local.txt", text: "Athena" });
    assert.ok((await onAthena("spaceFilesList")).entries.some(e => e.path === "local.txt"));
    assert.equal((await call("spaceFilesList")).storageHostId, "athena");
    assert.equal(storageLink, undefined);
    methods.length = 0;
    // Another session changes the binding without a poll, navigation or status refresh in this tab.
    await home.call("setSpaceStorage", shots.id, { storageHostId: "demeter", storageRootId: "bulk" }, t.signal, true);
    await call("spaceFilesWrite", { path: "remote.txt", text: "Demeter" });
    assert.equal((await call("spaceFilesRead", { path: "remote.txt" })).text, "Demeter");
    assert.deepEqual(methods, ["spaceStorageBindings", "spaceStorageBindings"]);
    assert.deepEqual(uses.slice(-2), ["storage", "storage"]);
    const path = "note.txt", bytes = new TextEncoder().encode("one hop");
    const { uploadId } = await call("spaceFilesUploadStart", { path, size: bytes.length });
    await call("spaceFilesUploadChunk", { uploadId, offset: 0, files: [{ file: new Blob([bytes]) }] });
    const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    await call("spaceFilesUploadCommit", { uploadId, sha256 });
    assert.equal((await call("spaceFilesRead", { path })).text, "one hop");
    const chunk = await call("spaceFilesDownloadChunk", { path, offset: 1, length: 3 });
    assert.deepEqual(chunk.bytes, bytes.slice(1, 4));
    assert.equal(chunk.etag, JSON.stringify((await call("spaceFilesStat", { path })).revisionId));
    const original = await call("spaceFilesRead", { path });
    const staleFolder = { expectedKind: "folder", baseRevisionId: original.revisionId };
    await assert.rejects(call("spaceFilesMove", { ...staleFolder, from: path, to: "other.txt" }), { status: 409 });
    await assert.rejects(call("spaceFilesRemove", { ...staleFolder, path, recursive: true }), { status: 409 });
    const edited = await call("spaceFilesWrite", { path, text: "edited", baseRevisionId: original.revisionId });
    await assert.rejects(call("spaceFilesWrite", { path, text: "stale", baseRevisionId: original.revisionId }), { status: 409 });
    const { revisionId } = (await call("spaceFilesUndoList", { path })).find(row => row.revisionId === original.revisionId);
    assert.equal((await call("spaceFilesUndoRead", { path, revisionId })).text, "one hop");
    await call("spaceFilesUndoRestore", { path, revisionId, baseRevisionId: edited.revisionId });
    const { stream } = await portal.readSpaceFileStream(id, { path });
    assert.deepEqual(await new Response(stream).bytes(), bytes);
    assert.equal(methods.some(method => method.startsWith("spaceFiles")), false);
    routes.push({ ...routes[1], id: "duplicate", host: "other" });
    await sync();
    uses.length = 0;
    const status = await call("spaceStorageStatus", {});
    // This browser has a direct storage grant even though its home has no live storage channel.
    assert.equal(status.spaces.find(row => row.spaceId === shots.id).online, true);
    assert.equal(status.spaces.find(row => row.spaceId === shots.id).error, undefined);
    assert.equal(status.remoteHosts[0].online, true);
    assert.equal(status.remoteHosts[0].transport.mode, "relay");
    await call("spaceStorageStatus", {});
    assert.equal(duplicateDials, 1);
    assert.deepEqual(uses, []);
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
    // Revocation before hello identifies the operator only, never an unrelated offline Space.
    routes.push({ ...routes[1], id: "unknown", host: "unknown" });
    await sync();
    const { value: offline } = await portal.post("open", { ...route, spaceId: other.id });
    await assert.rejects(portal.post("call", { id: offline.id, method: "spaceFilesList" }),
      { status: 503, message: "other is offline" });
    assert.equal((await onAthena("spaceFilesRead", { path: "local.txt" })).text, "Athena");
  });

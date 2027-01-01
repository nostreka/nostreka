// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { connectedServices } from "../build/seszat/client/routes.mjs";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { serveDocuments } from "../build/seszat/tet/documents.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient } from "../build/seszat/tet/tasks.mjs";
import { connect } from "../build/seszat/web/host.mjs";

const randomToken = () => randomBytes(32).toString("base64url");

// `t.after` hooks run in the order they were added, so a test's own hook would delete the folder before its home closes.
const tempRoot = fs.mkdtempSync(join(tmpdir(), "nostreka-storage-dataplane-"));
after(() => fs.rmSync(tempRoot, { recursive: true }));
const makeTempDir = () => fs.mkdtempSync(join(tempRoot, "test-"));

// A started home indexes its files. Answer for OpenAI here, so that no test downloads and runs the local model.
function mockEmbeddings(t) {
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "https://api.openai.com/v1/embeddings") return fetch(url, init);
    return Response.json({ data: JSON.parse(init.body).input.map((_, index) => ({ index, embedding: Array(1024).fill(1) })) });
  });
  return { provider: "openai", apiKey: "test" };
}

// Pair two real AES-GCM Connect channels over a controllable forced-relay link for service="storage".
async function pairStorageChannel(t, store, clientOpts = {}, backupWriter = false) {
  const grant = { id: randomToken(), host: randomToken(), device: randomToken(), service: "storage", secret: randomToken() };
  const host = {}, device = {};
  function start(link, peer, side) {
    const ready = Promise.withResolvers();
    Object.assign(link, {
      id: 1, nonce: randomToken(), alive: () => !link.closed, useRelay() {},
      signal: message => queueMicrotask(() => peer.signaled(message)),
      forward: packet => peer.receive(packet),
      stop(code, reason) {
        if (link.closed) return;
        link.closed = true;
        link.finish(code, reason);
      },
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
  serveStorage(host.channel, store, { hostId: store.hostId, name: store.name, backupWriter });
  const client = storageClient(device.channel, clientOpts);
  return { host, device, client };
}

// A request in flight when the computer goes offline must fail at once instead of never settling.
test("a pending storage request fails when its channel closes", async () => {
  const channel = { active: true, send: async () => {} };
  const pending = storageClient(channel).hello();
  channel.active = false;
  channel.onclose(1006);
  await assert.rejects(Promise.race([pending, delay(1000, null, { ref: false })]), { status: 503 });
});

// A broken backup transfer must never replace a good snapshot or expose staging through a Space.
// The refusal was thrown outside the request's own error handling, which ended the whole storage host.
test("a storage host refuses requests over its limit and keeps serving", async () => {
  const replies = [], load = Promise.withResolvers();
  const channel = { active: true, send: async message => { replies.push(message); } };
  serveStorage(channel, { enabled: true }, { hostId: "nas", readHostLoad: () => load.promise });
  for (let id = 1; id <= 17; id++) channel.onmessage({ id, action: "hostLoad" });
  await setImmediate();
  assert.deepEqual(replies, [{ id: 17, status: 429, error: "Too many concurrent storage requests." }]);
  load.reject(new Error("unavailable"));
  await setImmediate();
  assert.equal(replies.length, 17);
  channel.onmessage({ id: 18, action: "unknown" });
  await setImmediate();
  assert.deepEqual(replies.at(-1), { id: 18, status: 400, error: "Unsupported storage action." });
});

test("only a home can atomically replace a backup over Connect", async t => {
  const dir = makeTempDir();
  const root = join(dir, "Backup"), stagingDir = join(dir, "staging");
  fs.mkdirSync(root);
  const store = createStorageStore({ home: join(dir, "host"), storageRoots: [], backupRoots: [
    { id: "vault", path: root, stagingDir },
  ] });
  t.after(() => store.close());
  const ordinary = await pairStorageChannel(t, store);
  const path = "home/tet.sqlite";
  const bytes = randomBytes(130000);
  await assert.rejects(ordinary.client.writeBackup("vault", path, [bytes], { size: bytes.length }), { status: 403 });
  await assert.rejects(ordinary.client.pruneBackup("vault"), { status: 403 });
  const { client } = await pairStorageChannel(t, store, {}, true);
  await assert.rejects(client.backupRoot("absent"), { status: 404 });
  await assert.rejects(client.pruneBackup("absent"), { status: 404 });
  const orphan = randomBytes(64);
  const orphanSha = createHash("sha256").update(orphan).digest("hex");
  await client.writeBackup("vault", "files/" + orphanSha, [orphan], { size: orphan.length });
  // Without home/tet.sqlite on disk, pruning must leave staged files alone.
  assert.deepEqual(await client.pruneBackup("vault"), []);
  assert.equal(fs.existsSync(join(root, "files", orphanSha)), true);
  await client.writeBackup("vault", path, [bytes], { size: bytes.length });
  await assert.rejects(client.writeBackup("vault", path, [bytes], { size: bytes.length + 1 }), { status: 400 });
  const stop = new AbortController();
  async function* interrupted() {
    yield bytes;
    assert.deepEqual(fs.readdirSync(join(root, "home")), ["tet.sqlite"]);
    assert.equal(fs.readdirSync(stagingDir).length, 1);
    stop.abort();
    yield bytes;
  }
  await assert.rejects(client.writeBackup("vault", path, interrupted(), { size: 2 * bytes.length, signal: stop.signal }));
  assert.deepEqual(fs.readFileSync(join(root, path)), bytes);
  // With a valid home snapshot that does not reference the file, only the unreferenced 64-hex file is removed.
  const emptyDbPath = join(dir, "empty.sqlite");
  { using emptyDb = new DatabaseSync(emptyDbPath); emptyDb.exec("CREATE TABLE t(x)"); }
  const emptyDbBytes = fs.readFileSync(emptyDbPath);
  await client.writeBackup("vault", path, [emptyDbBytes], { size: emptyDbBytes.length });
  // A malformed thread record must abort pruning before deleting anything.
  const badThread = join(root, "threads", `${"a".repeat(64)}.json`);
  fs.mkdirSync(join(root, "threads"), { recursive: true });
  fs.writeFileSync(badThread, JSON.stringify({ messages: [{ text: "missing files array" }] }));
  await assert.rejects(client.pruneBackup("vault"), { status: 409 });
  assert.equal(fs.existsSync(join(root, "files", orphanSha)), true);
  fs.writeFileSync(badThread, JSON.stringify({ messages: [{ files: [{ sha256: "not-a-hash" }] }] }));
  await assert.rejects(client.pruneBackup("vault"), { status: 409 });
  assert.equal(fs.existsSync(join(root, "files", orphanSha)), true);
  fs.unlinkSync(badThread);
  // A concurrent backup write blocks pruning with 409 instead of racing with it.
  const holdWrite = Promise.withResolvers();
  const writeStarted = Promise.withResolvers();
  async function* slowWrite() {
    writeStarted.resolve();
    await holdWrite.promise;
    yield emptyDbBytes;
  }
  const writing = client.writeBackup("vault", path, slowWrite(), { size: emptyDbBytes.length });
  await writeStarted.promise;
  await assert.rejects(client.pruneBackup("vault"), { status: 409 });
  assert.equal(fs.existsSync(join(root, "files", orphanSha)), true);
  holdWrite.resolve();
  await writing;
  fs.writeFileSync(join(root, "files", "note.txt"), "keep");
  assert.deepEqual(await client.pruneBackup("vault"), [orphanSha]);
  assert.equal(fs.existsSync(join(root, "files", orphanSha)), false);
  assert.equal(fs.existsSync(join(root, "files", "note.txt")), true);
});

// Catches regressions in 1-hop forced-relay >50 MiB chunked transfer, uploadId resume across disconnects, idempotent SHA-256 commit, Range reads, mid-transfer revocation, and zero Tet-home byte proxying.
test("1-hop storage channel transfers >50 MiB over forced relay with interruption, resume, Range reads and revocation without proxying through Tet home", { timeout: 30000 }, async t => {
  const rootTmp = makeTempDir();
  const storageHome = join(rootTmp, "demeter-home");
  const bulkRoot = join(rootTmp, "demeter-bulk");
  const bulkStaging = join(rootTmp, "demeter-staging");
  const tetDir = join(rootTmp, "athena-tet");
  fs.mkdirSync(storageHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkStaging, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });

  // Standalone storage-only host with zero Seszat or AI providers.
  const store = createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "bulk", label: "Demeter Bulk", path: bulkRoot, stagingDir: bulkStaging }],
  });
  t.after(() => store.close());

  // 1st forced-relay E2EE channel between client and Demeter storage host.
  const ch1 = await pairStorageChannel(t, store);
  const hello = await ch1.client.hello();
  assert.equal(hello.storage, 1);
  assert.equal(hello.hostId, "demeter");
  assert.equal(hello.roots.length, 1);
  assert.equal(hello.roots[0].id, "bulk");
  assert.equal(ch1.client.transport().mode, "relay");

  // Tet home tracks the Space's binding (control plane), while client streams file bytes 1-hop to Demeter.
  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  });
  t.after(() => home.close());
  // Storage-only host must never appear as a coding execution host in workHosts.
  assert.equal(home.workHosts.list().some(h => h.environmentId === "demeter"), false);

  // Create a Space on Athena, then bind it to Demeter bulk in Tet home's control plane.
  const bulkSpace = await home.call("createSpace", "personal", { name: "Shoots" }, t.signal, true);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=?, folderCreated=1 WHERE id=?")
    .run("demeter", "bulk", bulkSpace.id);
  const remoteSpaceRef = { id: bulkSpace.id, name: bulkSpace.name, folderName: bulkSpace.folderName, storageRootId: "bulk" };
  await ch1.client.ensureSpace(remoteSpaceRef);

  // Track every RPC hitting Tet home to prove zero file bytes or file upload/read calls ever cross Tet home.
  const tetMethods = [];
  const tet = homeGrant({
    owner: "owner",
    homeEnvironmentId: "athena",
    async request({ method, spaceId, params }, signal) {
      if (method === "changes") return new Promise(() => {});
      tetMethods.push(method);
      return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
    },
  });

  const web = connect({ hosts: [], tet, storageHosts: new Map([["demeter", ch1.client]]) }, () => true);
  t.after(() => web.dispose());
  const browser = { id: "browser" };
  const view = await web.open(browser, { mode: "spaces", spaceId: bulkSpace.id });

  // Prepare a real 52 MiB payload (>50 MiB) with distinct marker bytes across chunks.
  const TOTAL = 52 * 1024 * 1024;
  const payload = Buffer.allocUnsafe(TOTAL);
  for (let off = 0; off < TOTAL; off += 1024 * 1024) {
    payload.fill((off / (1024 * 1024)) & 0xff, off, Math.min(TOTAL, off + 1024 * 1024));
  }
  const expectedSha = createHash("sha256").update(payload).digest("hex");

  // Start resumable upload via client 1-hop data plane and send first 24 MiB (3 x 8 MiB chunks).
  const started = await web.request(browser, "call", {
    id: view.id,
    method: "spaceFilesUploadStart",
    params: { path: "clip.bin", size: TOTAL, sha256: expectedSha, baseRevisionId: null },
  }, t.signal);
  const uploadId = started.uploadId;
  const CHUNK = 8 * 1024 * 1024;
  let offset = 0;
  for (let i = 0; i < 3; i++) {
    const res = await web.uploadSpaceFileChunk(browser, view.id, {
      uploadId, offset, bytes: payload.subarray(offset, offset + CHUNK),
    }, t.signal);
    offset = res.offset;
  }
  assert.equal(offset, 24 * 1024 * 1024);

  // Binary chunk streaming is kept strictly off the JSON RPC dispatcher.
  await assert.rejects(
    web.request(browser, "call", { id: view.id, method: "spaceFilesReadStream", params: { path: "clip.bin" } }, t.signal),
    { status: 400 },
  );

  // Interrupt the forced-relay channel mid-transfer (simulating network drop), then reconnect a fresh channel and resume via uploadId!
  ch1.host.stop(4000, "offline");
  ch1.device.stop(4000, "offline");
  web.suspendStorageHost("demeter", { name: "Demeter" });
  await assert.rejects(
    web.request(browser, "call", { id: view.id, method: "spaceFilesList", params: {} }, t.signal),
    err => err.status === 503 && /Demeter is offline/i.test(err.message),
  );

  // Reconnect a brand-new E2EE channel and resume from exact server offset.
  const ch2 = await pairStorageChannel(t, store);
  web.setStorageHost("demeter", ch2.client);
  const resumed = await web.request(browser, "call", {
    id: view.id,
    method: "spaceFilesUploadStatus",
    params: { uploadId },
  }, t.signal);
  assert.equal(resumed.offset, 24 * 1024 * 1024);

  while (offset < TOTAL) {
    const end = Math.min(TOTAL, offset + CHUNK);
    const res = await web.uploadSpaceFileChunk(browser, view.id, {
      uploadId, offset, bytes: payload.subarray(offset, end),
    }, t.signal);
    offset = res.offset;
  }
  const committed = await web.request(browser, "call", {
    id: view.id,
    method: "spaceFilesUploadCommit",
    params: { uploadId, sha256: expectedSha },
  }, t.signal);
  assert.equal(committed.sha256, expectedSha);
  assert.equal(committed.size, TOTAL);
  // Idempotent commit returns the same committed revision without re-writing.
  const committedAgain = await web.request(browser, "call", {
    id: view.id,
    method: "spaceFilesUploadCommit",
    params: { uploadId, sha256: expectedSha },
  }, t.signal);
  assert.equal(committedAgain.revisionId, committed.revisionId);

  // Verify exact byte-slice Range read over lane-1 binary stream.
  const rangeStart = 30 * 1024 * 1024 + 123;
  const rangeLen = 256 * 1024;
  const ranged = await web.readSpaceFileStream(browser, view.id, {
    path: "clip.bin", offset: rangeStart, length: rangeLen,
  }, t.signal);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.length, rangeLen);
  const receivedParts = [];
  for await (const part of ranged.stream) receivedParts.push(Buffer.from(part));
  const receivedSlice = Buffer.concat(receivedParts);
  assert.equal(receivedSlice.length, rangeLen);
  assert.ok(receivedSlice.equals(payload.subarray(rangeStart, rangeStart + rangeLen)));

  // Confirm Tet home NEVER proxied a single upload/read/write call.
  assert.equal(tetMethods.some(m => m.startsWith("spaceFiles")), false);

  // Mid-transfer revocation (code 4003) aborts an in-flight download and subsequent requests fail closed with 401.
  const fullStream = await ch2.client.readStream(remoteSpaceRef, "clip.bin");
  ch2.device.stop(4003, "revoked");
  web.setStorageHost("demeter", null, { revoked: true, name: "Demeter" });
  await assert.rejects(async () => {
    for await (const _ of fullStream.stream) { /* drain until revoked */ }
  });
  await assert.rejects(
    web.request(browser, "call", { id: view.id, method: "spaceFilesStat", params: { path: "clip.bin" } }, t.signal),
    { status: 401 },
  );
});

// Catches regressions in remote change-feed propagation to Tet search/embeddings, isolated offline failure, and path/symlink/root security boundaries over 1-hop storage.
test("disk edits propagate through change feed to Tet search/embeddings and storage host enforces root, traversal and symlink boundaries", async t => {
  const rootTmp = makeTempDir();
  const storageHome = join(rootTmp, "demeter-home");
  const bulkRoot = join(rootTmp, "demeter-bulk");
  const outsideFile = join(rootTmp, "secret.txt");
  const tetDir = join(rootTmp, "athena-tet");
  fs.mkdirSync(storageHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(outsideFile, "TOP SECRET");

  // Storage root overlapping NOSTREKA_HOME must be rejected.
  assert.throws(() => createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "bad", path: join(storageHome, "userdata") }],
  }), { status: 403 });

  const store = createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "bulk", label: "Demeter Bulk", path: bulkRoot }],
    isDataless: p => p.endsWith("cloud-only.md"),
  });
  t.after(() => store.close());

  const { client } = await pairStorageChannel(t, store);
  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  });
  t.after(() => home.close());

  // Local Athena Space keeps working even when Demeter is offline.
  await home.call("spaceFilesWrite", "personal", { path: "local.md", text: "Athena note", baseRevisionId: null }, t.signal, true);

  const remoteSpace = await home.call("createSpace", "personal", { name: "Archive" }, t.signal, true);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=?, folderCreated=1 WHERE id=?")
    .run("demeter", "bulk", remoteSpace.id);
  const spRef = { id: remoteSpace.id, name: remoteSpace.name, folderName: remoteSpace.folderName, storageRootId: "bulk" };
  await client.ensureSpace(spRef);

  // Security checks over 1-hop storage channel: traversal, symlink escape, unapproved rootId.
  await assert.rejects(client.read(spRef, "../secret.txt"), { status: 400 });
  await assert.rejects(client.list({ ...spRef, storageRootId: "unapproved" }), { status: 404 });
  await assert.rejects(client.list({ ...spRef, folderName: "../demeter-home" }), { status: 400 });
  const spaceDir = join(bulkRoot, remoteSpace.folderName);
  fs.symlinkSync(outsideFile, join(spaceDir, "escape.txt"));
  await assert.rejects(client.read(spRef, "escape.txt"), { status: 403 });
  fs.unlinkSync(join(spaceDir, "escape.txt"));

  // Direct disk edits on storage host: normal Markdown file + cloud-only dataless + safeBackup conflict copy.
  fs.writeFileSync(join(spaceDir, "decisions.md"), "# Architecture\nQuasar telemetry baseline.");
  fs.writeFileSync(join(spaceDir, "cloud-only.md"), "should never enter change feed");
  fs.writeFileSync(join(spaceDir, "decisions-demeter-safeBackup-0001.md"), "conflict backup ignored");

  // Pull small-text change feed and apply on Tet home -> updates search words and embedding reader.
  const since0 = home.spaceFiles.getRemoteCursor("demeter");
  const feed1 = await client.changes({ since: since0, spaces: [spRef], includeText: true });
  assert.equal(feed1.changes.some(c => c.path === "decisions.md" && c.text.includes("Quasar")), true);
  assert.equal(feed1.changes.some(c => c.path === "cloud-only.md" && c.text), false);
  assert.equal(feed1.changes.some(c => c.path.includes("safeBackup")), false);

  home.spaceFiles.applyRemoteChanges("demeter", feed1);
  assert.ok(home.spaceFiles.getRemoteCursor("demeter") > since0);

  // Verify Tet search index and embedding text reader reflect the direct disk edit.
  const indexed = home.db.prepare("SELECT * FROM lib_space_files WHERE spaceId=? AND relPath='decisions.md'").get(remoteSpace.id);
  assert.ok(indexed && indexed.words.includes("quasar"));
  assert.match(home.spaceFiles.readTextForEmbedding(home.getSpace(remoteSpace.id), indexed), /Quasar telemetry baseline/);

  // Verify private after-image text undo lives strictly inside storageHome (NOT inside bulkRoot).
  const written = await client.write(spRef, "decisions.md", { text: "Updated over 1-hop", baseRevisionId: indexed.revisionId });
  assert.ok(written.revisionId);
  assert.equal(fs.readdirSync(bulkRoot).some(n => n.includes("undo") || n.includes("sqlite")), false);
  assert.ok(fs.existsSync(join(storageHome, "userdata/secrets/storage/space-undo")));
  const undoList = await client.undoList(spRef, "decisions.md");
  assert.ok(undoList.length >= 1);

  // Offline status on Demeter leaves Personal on Athena completely unaffected.
  const status = await home.call("spaceStorageStatus", "personal", {}, t.signal, true);
  assert.equal(status.spaces.find(s => s.spaceId === "personal").online, true);
  assert.equal(status.spaces.find(s => s.spaceId === remoteSpace.id).online, false);
  assert.match(status.spaces.find(s => s.spaceId === remoteSpace.id).error, /offline/i);

  // A live remote measurement must replace the offline placeholder, including its error.
  home.workHosts.storage.list = () => [{ hostId: "demeter", name: "Demeter", transport: { mode: "relay" } }];
  home.workHosts.storage.call = (id, run) => run(client);
  const live = await home.call("spaceStorageStatus", "personal", {}, t.signal, true);
  const archive = live.spaces.find(s => s.spaceId === remoteSpace.id);
  assert.equal(archive.online, true);
  assert.equal(archive.error, undefined);
  assert.equal(archive.isOverride, true);
  assert.ok(live.remoteHosts[0].roots.find(root => root.id === "bulk").totalBytes > 0);

  // Remote change feed must ignore Spaces not bound to that storage host (host isolation).
  const bogusFeed = {
    cursor: home.spaceFiles.getRemoteCursor("demeter") + 1,
    hasMore: false,
    changes: [{
      itemId: "spoofed-item",
      spaceId: "personal",
      path: "local.md",
      revisionId: "spoofed-rev",
      size: 12,
      mime: "text/markdown",
      kind: "file",
      updatedAt: Date.now(),
      deleted: false,
      text: "SPOOFED BY DEMETER",
    }],
  };
  const appliedBogus = home.spaceFiles.applyRemoteChanges("demeter", bogusFeed, { allowedSpaceIds: new Set([remoteSpace.id]) });
  assert.equal(appliedBogus, 0);
  const localRow = home.db.prepare("SELECT * FROM lib_space_files WHERE spaceId='personal' AND relPath='local.md'").get();
  assert.ok(localRow && !localRow.words.includes("spoofed"));
});

// Catches regressions in uploadChunk rejection handling, paused-download stream stall isolation, and lazy-route readStream lifetime holds.
test("storage protocol isolates stalled downloads, avoids unhandled uploadChunk rejections, and holds lazy routes during readStream", { timeout: 15000 }, async t => {
  const rootTmp = makeTempDir();
  const storageHome = join(rootTmp, "demeter-home");
  const bulkRoot = join(rootTmp, "demeter-bulk");
  fs.mkdirSync(storageHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkRoot, { recursive: true, mode: 0o700 });

  const store = createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "bulk", label: "Demeter Bulk", path: bulkRoot }],
  });
  t.after(() => store.close());

  const sp = { id: "sp-1", name: "Shoots", folderName: "Shoots", storageRootId: "bulk" };
  const ch = await pairStorageChannel(t, store, { writeTimeoutMs: 120 });
  await ch.client.ensureSpace(sp);

  // 1) uploadChunk 409 offset mismatch must reject cleanly with zero unhandledRejection events.
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const started = await ch.client.uploadStart(sp, { path: "big.bin", size: 1024 * 1024 });
  await assert.rejects(
    ch.client.uploadChunk(sp, started.uploadId, 4096, Buffer.alloc(64 * 1024, 7)),
    err => err.status === 409 && err.offset === 0,
  );
  await setImmediate();
  assert.equal(unhandled.length, 0);

  // Upload a 1 MiB file so the download exceeds the 4-frame TransformStream highWaterMark.
  const data = Buffer.alloc(1024 * 1024, 0x5a);
  const dataSha = createHash("sha256").update(data).digest("hex");
  await ch.client.uploadChunk(sp, started.uploadId, 0, data.subarray(0, 512 * 1024));
  await ch.client.uploadChunk(sp, started.uploadId, 512 * 1024, data.subarray(512 * 1024));
  await ch.client.uploadCommit(sp, started.uploadId, dataSha);

  // 2) Paused consumer fails only that download stream at writeTimeoutMs without stalling hello() on the same channel.
  const stalled = await ch.client.readStream(sp, "big.bin");
  await assert.rejects(stalled.stream.getReader().closed, { status: 503, message: "Storage reader stalled." });
  assert.equal((await ch.client.hello()).hostId, "demeter");

  // 3) Lazy ("control") route in connectedServices stays open for the entire readStream lifetime past idleMs.
  let activePair = null;
  let parkedCount = 0;
  let openedCount = 0;
  const registered = new Map();
  const app = {
    setStorageHost(hostId, handle) { registered.set(hostId, handle); },
    suspendStorageHost() {},
  };
  let openCb;
  const fakeRoutes = (onOpen) => {
    openCb = onOpen;
    const entries = new Map();
    const fn = (list) => {
      for (const r of list) {
        if (!entries.has(r.id)) {
          entries.set(r.id, { route: r, parked: false });
          void dialRoute(r);
        }
      }
    };
    async function dialRoute(r) {
      openedCount++;
      const pair = await pairStorageChannel(t, store, { writeTimeoutMs: 150 });
      activePair = pair;
      await openCb(r, pair.device.channel, () => pair.device.channel.active);
    }
    fn.prune = () => {};
    fn.pause = () => {};
    fn.canPark = () => true;
    fn.park = id => {
      const e = entries.get(id);
      if (!e || e.parked) return false;
      e.parked = true;
      parkedCount++;
      activePair?.device.stop(4000, "parked");
      return true;
    };
    fn.acquire = async id => {
      const e = entries.get(id);
      if (e.parked || !activePair?.device.channel.active) {
        e.parked = false;
        await dialRoute(e.route);
      }
    };
    return fn;
  };
  const apply = runInNewContext("(" + connectedServices + ")", {
    routes: fakeRoutes,
    storageClient: channel => storageClient(channel, { writeTimeoutMs: 150 }),
    ReadableStream,
    setTimeout,
    clearTimeout,
    attachControl: async () => ({ active: true, version: 1, subscribe() {}, close() {} }),
  })({ hosts: new Map() }, app, () => false, () => {}, { idleMs: 40 });

  await apply(
    [{ id: "r-storage", side: "device", service: "storage", mode: "control" }],
    null, null,
    { origin: "https://connect.example", instance: "i1", device: "d1", version: 1, info: {} },
  );
  await t.waitFor(() => assert.equal(parkedCount, 1));
  assert.ok(registered.has("demeter"));

  const handle = registered.get("demeter");
  const dl = await handle.readStream(sp, "big.bin");
  assert.equal(openedCount, 2);
  // Hold the open stream longer than idleMs (40ms) — route must NOT park mid-download!
  await delay(80);
  assert.equal(parkedCount, 1);
  let totalRead = 0;
  for await (const chunk of dl.stream) totalRead += chunk.length;
  assert.equal(totalRead, data.length);
  // Once the download finishes, idle timer parks the lazy route cleanly.
  await t.waitFor(() => assert.equal(parkedCount, 2));

  // 4) Abandoned stalled download on lazy route releases its hold via reader.closed without another pull().
  const dlStalled = await handle.readStream(sp, "big.bin");
  assert.equal(openedCount, 3);
  const stallReader = dlStalled.stream.getReader();
  await stallReader.read(); // read first chunk, then abandon without cancel()
  await t.waitFor(() => assert.equal(parkedCount, 3));

  // 5) Rebinding a remote Space (even with zero text rows / binary-only files) must fail with 409,
  //    while an empty local Space (even containing .DS_Store) rebinds to a remote host and an unindexed local binary fails with 409.
  const tetDir = join(rootTmp, "athena-tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  });
  t.after(() => home.close());
  const remoteBridge = {
    listHosts: () => [{ hostId: "demeter", name: "Demeter", online: true, roots: [{ id: "bulk", label: "Demeter Bulk" }] }],
    has: id => id === "demeter",
    hasRoot: (hostId, rootId) => hostId === "demeter" && rootId === "bulk",
    ensureSpace: (_hostId, spaceRef, opts) => ch.client.ensureSpace(spaceRef, opts),
  };
  const spaceFilesWithRemote = home.spaceFiles;
  const nasSpace = await home.call("createSpace", "personal", { name: "Photos" }, t.signal, true);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=?, folderCreated=1 WHERE id=?")
    .run("demeter", "bulk", nasSpace.id);
  await assert.rejects(
    spaceFilesWithRemote.moveSpaceToBinding(home.getSpace(nasSpace.id), { storageHostId: "athena", storageRootId: "spaces" }),
    { status: 409 },
  );

  // Use a SpaceFiles instance wired with remoteBridge to test local -> remote rebind end-to-end.
  const { createSpaceFiles } = await import("../build/seszat/tet/space-files.mjs");
  const sfRemote = createSpaceFiles(home.db, {
    tetDir,
    localHostId: "athena",
    remoteHosts: remoteBridge,
  });
  t.after(() => sfRemote.close());

  const emptyLocal = await home.call("createSpace", "personal", { name: "EmptyMove" }, t.signal, true);
  const emptyDir = sfRemote.resolveSpaceDir(home.getSpace(emptyLocal.id), { requireWritable: false }).spaceDir;
  fs.writeFileSync(join(emptyDir, ".DS_Store"), "finder");
  const movedRemote = await sfRemote.moveSpaceToBinding(home.getSpace(emptyLocal.id), { storageHostId: "demeter", storageRootId: "bulk" });
  assert.equal(movedRemote.remote, true);
  assert.equal(movedRemote.storageHostId, "demeter");
  assert.ok(fs.existsSync(join(bulkRoot, emptyLocal.folderName)));

  const binaryLocal = await home.call("createSpace", "personal", { name: "HasBinary" }, t.signal, true);
  const binaryDir = sfRemote.resolveSpaceDir(home.getSpace(binaryLocal.id), { requireWritable: false }).spaceDir;
  fs.writeFileSync(join(binaryDir, "scan.pdf"), "%PDF-1.4");
  await assert.rejects(
    sfRemote.moveSpaceToBinding(home.getSpace(binaryLocal.id), { storageHostId: "demeter", storageRootId: "bulk" }),
    { status: 409 },
  );
});

// Catches regressions where switching default storage from local (hostId NULL) to a remote storage host orphans existing materialized local Spaces onto the remote host, or fails to mark newly created remote Spaces as materialized.
test("changing default storage from local to remote pins existing local Spaces and preserves new remote Spaces", async t => {
  const rootTmp = makeTempDir();
  const tetDir = join(rootTmp, "athena-tet");
  const storageHome = join(rootTmp, "demeter-home");
  const onedriveRoot = join(rootTmp, "demeter-onedrive");
  const onedriveStaging = join(rootTmp, "demeter-staging");
  for (const dir of [tetDir, storageHome, onedriveRoot, onedriveStaging]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const store = createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "onedrive", label: "OneDrive", path: onedriveRoot, stagingDir: onedriveStaging }],
  });
  t.after(() => store.close());
  const ch = await pairStorageChannel(t, store);

  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  });
  t.after(() => home.close());

  Object.assign(home.workHosts.storage, {
    has: id => id === "demeter",
    name: id => (id === "demeter" ? "Demeter" : id),
    hasRoot: (hostId, rootId) => hostId === "demeter" && rootId === "onedrive",
    list: () => [{ hostId: "demeter", name: "Demeter", ready: true, roots: [{ id: "onedrive", label: "OneDrive" }] }],
    call: (hostId, fn) => {
      assert.equal(hostId, "demeter");
      return fn(ch.client);
    },
    ensureSpace: (hostId, spaceRef, opts) => {
      assert.equal(hostId, "demeter");
      return ch.client.ensureSpace(spaceRef, opts);
    },
  });

  const localSpace = await home.call("createSpace", "personal", { name: "ExistingLocal" }, t.signal, true);
  await home.call("spaceFilesWrite", localSpace.id, { path: "keep.md", text: "Local file", baseRevisionId: null }, t.signal, true);

  // Switch global default from local (hostId=NULL) to Demeter.
  const afterRemoteDefault = await home.call("setSpaceStorage", "personal", {
    scope: "default", storageHostId: "demeter", storageRootId: "onedrive",
  }, t.signal, true);
  assert.deepEqual(afterRemoteDefault.defaults, { storageHostId: "demeter", storageRootId: "onedrive" });
  const localBinding = await home.call("spaceStorageBindings", localSpace.id, {}, t.signal, true);
  assert.equal(localBinding.space.storageHostId, "athena");
  assert.equal(localBinding.space.storageRootId, "spaces");
  assert.equal((await home.call("spaceFilesRead", localSpace.id, { path: "keep.md" }, t.signal, true)).text, "Local file");

  // New Space inherits Demeter and is marked materialized (folderCreated=1).
  const remoteSpace = await home.call("createSpace", "personal", { name: "FreshRemote" }, t.signal, true);
  assert.ok(fs.existsSync(join(onedriveRoot, remoteSpace.folderName)));
  assert.equal(home.db.prepare("SELECT folderCreated FROM lib_spaces WHERE id=?").get(remoteSpace.id).folderCreated, 1);

  // Switching default back to Athena must keep FreshRemote pinned on Demeter.
  await home.call("setSpaceStorage", "personal", {
    scope: "default", storageHostId: "athena", storageRootId: "spaces",
  }, t.signal, true);
  const remoteBinding = await home.call("spaceStorageBindings", remoteSpace.id, {}, t.signal, true);
  assert.equal(remoteBinding.space.storageHostId, "demeter");
  assert.equal(remoteBinding.space.storageRootId, "onedrive");
});

// Catches regressions where /mcp (nostreka-documents), projectDocuments RPC, or full-text search fail for a project Space stored on a remote storage host.
test("remote project Space serves /mcp documents, projectDocuments RPC and search over Connect", async t => {
  const rootTmp = makeTempDir();
  const tetDir = join(rootTmp, "athena-tet");
  const storageHome = join(rootTmp, "demeter-home");
  const onedriveRoot = join(rootTmp, "demeter-onedrive");
  const onedriveStaging = join(rootTmp, "demeter-staging");
  for (const dir of [tetDir, storageHome, onedriveRoot, onedriveStaging]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const store = createStorageStore({
    home: storageHome,
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "onedrive", label: "OneDrive", path: onedriveRoot, stagingDir: onedriveStaging }],
  });
  t.after(() => store.close());
  const ch = await pairStorageChannel(t, store);

  const project = { id: 1, uid: "01H00000000000000000000099", name: "studio" };
  const tasksServer = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify(url.pathname === "/api/v1/projects" ? { projects: [project] } : { issues: [] }),
    );
  });
  tasksServer.listen(0, "127.0.0.1");
  await once(tasksServer, "listening");
  t.after(() => tasksServer.close());

  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${tasksServer.address().port}`, token: "" }));
  const discovered = Promise.withResolvers();
  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    embeddings: mockEmbeddings(t),
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  }, () => {
    if (home?.getSpace("kata-" + project.uid.toLowerCase())) discovered.resolve();
  }, tasks);
  t.after(() => home.close());

  Object.assign(home.workHosts.storage, {
    has: id => id === "demeter",
    name: id => (id === "demeter" ? "Demeter" : id),
    hasRoot: (hostId, rootId) => hostId === "demeter" && rootId === "onedrive",
    list: () => [{ hostId: "demeter", name: "Demeter", ready: true, roots: [{ id: "onedrive", label: "OneDrive" }] }],
    call: (hostId, fn) => {
      assert.equal(hostId, "demeter");
      return fn(ch.client);
    },
    ensureSpace: (hostId, spaceRef, opts) => {
      assert.equal(hostId, "demeter");
      return ch.client.ensureSpace(spaceRef, opts);
    },
  });

  // Set default storage to Demeter BEFORE project discovery so the newly discovered project Space
  // must materialize its folder on Demeter automatically without a manual recreate/rebind.
  await home.call("setSpaceStorage", "personal", {
    scope: "default", storageHostId: "demeter", storageRootId: "onedrive",
  }, t.signal, true);

  home.start();
  await discovered.promise;
  const spaceId = "kata-" + project.uid.toLowerCase();
  await t.waitFor(() => {
    assert.equal(home.db.prepare("SELECT folderCreated FROM lib_spaces WHERE id=?").get(spaceId).folderCreated, 1);
  });

  // Exercise /mcp (serveDocuments) over HTTP against the remote project Space.
  const mcpServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await serveDocuments(req, res, JSON.parse(Buffer.concat(chunks).toString("utf8")), home, t.signal);
  });
  mcpServer.listen(0, "127.0.0.1");
  await once(mcpServer, "listening");
  t.after(() => mcpServer.close());
  const mcpUrl = `http://127.0.0.1:${mcpServer.address().port}/mcp`;

  async function mcpCall(name, args) {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const text = body.result.content[0].text;
    return { isError: Boolean(body.result.isError), data: body.result.isError ? text : JSON.parse(text) };
  }

  const created = await mcpCall("write_document", {
    space: "studio", name: "decisions.md", text: "# Decisions\n\nWybierz piaskowiec — Zażółć gęślą jaźń.", baseRevisionId: null,
  });
  assert.equal(created.isError, false);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const img = await mcpCall("write_document", {
    space: "studio", name: "plan.png", base64: pngBytes, baseRevisionId: null,
  });
  assert.equal(img.isError, false);
  const stale = await mcpCall("write_document", {
    space: "studio", name: "decisions.md", text: "Stale", baseRevisionId: null,
  });
  assert.equal(stale.isError, true);
  assert.match(stale.data, /already exists/i);
  const createdStringNull = await mcpCall("write_document", {
    space: "studio", name: "notes.md", text: "# Notes\n", baseRevisionId: "null",
  });
  assert.equal(createdStringNull.isError, false);
  const duplicateStringNull = await mcpCall("write_document", {
    space: "studio", name: "notes.md", text: "Duplicate", baseRevisionId: "null",
  });
  assert.equal(duplicateStringNull.isError, true);
  assert.match(duplicateStringNull.data, /already exists/i);
  const updatedNotes = await mcpCall("write_document", {
    space: "studio", name: "notes.md", text: "# Notes\n\nUpdated", baseRevisionId: createdStringNull.data.revisionId,
  });
  assert.equal(updatedNotes.isError, false);

  const listed = await mcpCall("list_documents", { space: "studio" });
  assert.deepEqual(listed.data.map(d => d.name), ["decisions.md", "notes.md", "plan.png"]);
  const readDoc = await mcpCall("read_document", { space: "studio", name: "decisions.md" });
  assert.equal(readDoc.data.text, "# Decisions\n\nWybierz piaskowiec — Zażółć gęślą jaźń.");
  const readNotes = await mcpCall("read_document", { space: "studio", name: "notes.md" });
  assert.equal(readNotes.data.text, "# Notes\n\nUpdated");
  const readImg = await mcpCall("read_document", { space: "studio", name: "plan.png" });
  assert.equal(readImg.data.mime, "image/png");
  assert.equal(readImg.data.base64, pngBytes);

  // Confirm the file lives on Demeter (not Athena's local spaces dir) and projectDocuments RPC works too.
  const sp = home.getSpace(spaceId);
  assert.ok(fs.existsSync(join(onedriveRoot, sp.folderName, "decisions.md")));
  assert.deepEqual((await home.call("projectDocuments", spaceId, {}, t.signal)).map(d => d.name), ["decisions.md", "notes.md", "plan.png"]);
  assert.equal((await home.call("projectDocuments", spaceId, { name: "decisions.md" }, t.signal)).text,
    "# Decisions\n\nWybierz piaskowiec — Zażółć gęślą jaźń.");

  // Confirm synced remote text is searchable via Tet search (searchSpaceFileRow) preserving Polish UTF-8 text.
  home.syncStorageHost("demeter", { reconcile: true });
  await t.waitFor(async () => {
    const res = await home.call("search", "personal", { query: "piaskowiec", visibleThreads: [] }, t.signal);
    assert.ok(res.hits.some(hit => hit.title.startsWith("decisions.md:") && hit.text.includes("Zażółć")));
  });
});

// Catches regressions where storage changes reconciliation runs reconcileSpace before registerSpace and hits the lib_space_files FK on pre-existing non-empty Space folders.
test("storage changes registers pre-existing non-empty Space folders before reconciling files", async t => {
  const dir = makeTempDir();
  const root = join(dir, "Spaces");
  const stagingDir = join(dir, "staging");
  fs.mkdirSync(join(root, "Migrated"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(root, "Migrated", "notes.md"), "# Migrated\n\nExisting note on disk.\n", { mode: 0o600 });

  const store = createStorageStore({
    home: join(dir, "host"),
    hostId: "demeter",
    name: "Demeter",
    storageRoots: [{ id: "onedrive", label: "OneDrive", path: root, stagingDir }],
  });
  t.after(() => store.close());

  const { client } = await pairStorageChannel(t, store);
  const spRef = { id: "space-migrated", name: "Migrated", folderName: "Migrated", storageRootId: "onedrive" };
  const feed = await client.changes({ since: 0, reconcile: true, spaces: [spRef], includeText: true });

  assert.ok(feed.cursor > 0);
  assert.equal(feed.changes.length, 1);
  assert.equal(feed.changes[0].spaceId, spRef.id);
  assert.equal(feed.changes[0].path, "notes.md");
  assert.equal(feed.changes[0].text, "# Migrated\n\nExisting note on disk.\n");
  assert.equal(store.isWatched(spRef.id), true);
  assert.ok(store.db.prepare("SELECT id FROM lib_spaces WHERE id=?").get(spRef.id));
});

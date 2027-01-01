// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { createAgentFilesBackend, handleAgentFilesHttp } from "../build/seszat/shared/agent-files.mjs";
import { createDeliveryOutbox } from "../build/seszat/shared/delivery-outbox.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { retryJobDelivery } from "../build/seszat/tet/retry-delivery.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createHistoryBackfill } from "../build/seszat/tet/history-backfill.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const tempRoot = fs.mkdtempSync(join(tmpdir(), "nostreka-deliveries-"));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const offline = () => { throw Object.assign(new Error("Offline."), { status: 503 }); };
const thread = "thread-1", me = { threadId: thread };
const rootKey = (environmentId, threadId) => JSON.stringify({ source: "seszat", environmentId, threadId });
const conversation = { environmentId: "laptop", threadId: thread };

function channels() {
  const [a, b] = [0, 1].map(() => ({ active: true, binary: true, path: "direct", limitedUntil: 0 }));
  for (const [from, to] of [[a, b], [b, a]]) {
    from.send = async msg => {
      if (!from.active) throw new Error("Disconnected.");
      const copy = JSON.parse(JSON.stringify(msg));
      setImmediate(() => to.onmessage?.(copy));
    };
    from.sendBinary = async (id, bytes) => {
      if (!from.active) throw new Error("Disconnected.");
      await to.onbinary?.(id, Buffer.from(bytes));
    };
    from.close = code => {
      if (!from.active) return;
      a.active = b.active = false;
      a.onclose?.(code);
      b.onclose?.(code);
    };
  }
  return [a, b];
}

// A home, a storage host "nas" and a work host "laptop", with every link between them breakable.
function world(t, { fs: fsImpl, local = false } = {}) {
  const dir = fs.mkdtempSync(join(tempRoot, "world-"));
  for (const name of ["Spaces", "Library", "HomeLibrary", "tet"]) fs.mkdirSync(join(dir, name));
  const root = name => ({ id: "library", path: join(dir, name), stagingDir: join(dir, name + "-staging") });
  const w = { dir, library: join(dir, local ? "HomeLibrary" : "Library", "files"), staging: join(dir, (local ? "HomeLibrary" : "Library") + "-staging"), calls: [], parents: {}, gone: new Set() };
  const store = createStorageStore({ home: join(dir, "nas"), hostId: "nas", name: "NAS",
    storageRoots: [{ id: "bulk", path: join(dir, "Spaces"), stagingDir: join(dir, "Spaces-staging") }], libraryRoots: [root("Library")], ...(fsImpl && { fs: fsImpl }) });
  t.after(() => store.close());
  const link = home => {
    const [client, server] = channels();
    serveStorage(server, store, { hostId: "nas", backupWriter: home });
    return storageClient(client);
  };
  w.store = store;
  w.link = link;
  const fromHome = link(true);
  w.fromLaptop = link(false);
  let db, deliveries;
  w.startHome = () => {
    db?.close();
    db = new DatabaseSync(join(dir, "tet/tet.sqlite"));
    w.db = db;
    w.hidden = false;
    w.lib = createLibrary(db, undefined, { storage: { tetDir: join(dir, "tet"), localHostId: "home", nostrekaHome: null, seszatHome: null, libraryRoots: [root("HomeLibrary")] } });
    if (!local) db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='bulk' WHERE id='personal'").run();
    deliveries = w.deliveries = createDeliveries(db, { rootId: "library", lib: w.lib, changed: () => w.changed?.(),
      storage: { call: (_, run) => w.storageAway ? offline() : run(fromHome) },
      resolve: (caller, space) => {
        if (w.hidden) throw Object.assign(new Error("Not visible."), { status: 403 });
        return w.lib.space(space ?? "personal");
      },
      rootOf: ({ environmentId, threadId }) => rootKey(environmentId, w.parents[threadId] ?? threadId),
      gone: ({ threadId }) => w.gone.has(threadId) });
  };
  w.startHome();
  t.after(() => { w.lib.spaceFiles.close(); db.close(); });
  w.home = async params => {
    if (w.homeAway) offline();
    if (params.op === "support") return { enabled: true };
    w.calls.push(params.op);
    await w.before?.(params);
    const answer = await deliveries.call({ ...params, environmentId: "laptop" });
    await w.after?.(params, answer);
    return answer;
  };
  w.toStorage = async (hostId, run) => {
    assert.equal(hostId, "nas");
    if (w.storageAway) offline();
    return run(w.sender?.(w.fromLaptop) ?? w.fromLaptop);
  };
  w.startOutbox = () => {
    w.outbox?.close();
    w.outbox = createDeliveryOutbox({ dir: join(dir, "outbox"), home: w.home, storage: w.toStorage, firstRetryMs: 5 });
    return w.outbox;
  };
  w.startOutbox();
  t.after(() => w.outbox.close());
  w.capture = (id, bytes, input = {}) => w.outbox.capture(id, { name: "Quote.pdf", mime: "application/pdf", ...input }, { threadId: thread },
    (async function* () { yield* Array.isArray(bytes) ? bytes : [bytes]; })());
  w.settled = async (id, state = "confirmed") => {
    for (let i = 0; i < 1000; i++) {
      const status = await w.outbox.status(id, me);
      if (status.state !== "pending") return assert.equal(status.state, state, JSON.stringify(status)), status;
      await delay(5);
    }
    assert.fail("Still pending.");
  };
  w.rows = () => db.prepare("SELECT id, revisionId, data->>'version' version FROM lib_revisions ORDER BY seq").all();
  w.kept = () => fs.readdirSync(join(dir, "outbox")).filter(name => name.endsWith(".bin")).length;
  return w;
}

const bytesOf = async (w, { fileRef }) => w.deliveries.bytes(w.lib.item("personal", fileRef.itemId, fileRef.revisionId));

function workerHistory(w) {
  const conversation = createConversations(w.db, { lib: w.lib, home: { environmentId: "home" } });
  const worker = { source: "seszat", environmentId: "laptop", threadId: thread };
  w.lib.assign(worker, "personal");
  w.db.exec("CREATE TABLE tet_matters(id TEXT PRIMARY KEY, spaceId TEXT, data TEXT)");
  w.db.prepare("INSERT INTO tet_matters VALUES ('task','personal',?)").run(JSON.stringify({ work: { ref: worker } }));
  const history = createHistoryBackfill(w.db, { homeEnvironmentId: "home", lib: w.lib, deliveries: w.deliveries });
  return { conversation, worker, history };
}

for (const format of ["HTML", "legacy HTML", "PDF", "legacy PDF"]) for (const first of ["Tet", "worker"])
test(`${format} history stays one document when ${first} gets there first`, async t => {
  const w = world(t, { local: true });
  const { conversation, worker, history } = workerHistory(w);
  const ext = format.endsWith("PDF") ? "pdf" : "html";
  const mime = ext === "pdf" ? "application/pdf" : "text/html";
  const numbered = !format.startsWith("legacy");
  const documentId = thread + "-11111111-2222-3333-4444-555555555551-" + ext;
  const pages = [1, 2].map(version => {
    const id = thread + "-11111111-2222-3333-4444-55555555555" + version + "-" + ext;
    const bytes = Buffer.from("body-" + version);
    const name = "page-" + version + "." + ext;
    conversation.storeFile("contact", "matter/task/" + version, {
      id, name, mime, base64: bytes.toString("base64"),
      ...(format === "HTML" && { publishedHeight: 300, version }),
      ...(format === "PDF" && { documentId, version, ...(version === 2 && { revisionOf: documentId }) }),
    }, worker);
    return { bytes, input: { history: "1", attachmentId: id, name, mime } };
  });
  if (first === "Tet") {
    const { counts } = await history.runOnce();
    assert.equal(counts.pending, numbered ? 1 : 2);
    assert.equal(w.rows().length, numbered ? 1 : 0);
  }
  await w.capture("worker-1", pages[0].bytes, pages[0].input);
  await w.settled("worker-1");
  w.startOutbox();
  const base = (await w.outbox.status("worker-1", me)).fileRef;
  await w.capture("worker-2", pages[1].bytes, { ...pages[1].input, itemId: base.itemId, baseRevisionId: base.revisionId });
  const updated = await w.settled("worker-2");
  assert.equal((await history.runOnce()).counts.imported, 2);
  assert.deepEqual(w.rows().map(row => [row.id, row.version]), [[base.itemId, 1], [base.itemId, 2]]);
  w.hidden = true;
  assert.equal((await w.outbox.status("worker-1", me)).reason, "access");
  w.hidden = false;
  w.deliveries.trash.remove("personal", { id: base.itemId, revisionId: updated.fileRef.revisionId });
  assert.equal((await w.outbox.status("worker-1", me)).reason, "deleted");
});

test("forgetting a pending Tet copy lets keep finish when storage returns", async t => {
  const w = world(t);
  const { conversation, worker, history } = workerHistory(w);
  const id = thread + "-11111111-2222-3333-4444-555555555551-html";
  const bytes = Buffer.from("body");
  const file = { name: "page.html", mime: "text/html" };
  conversation.storeFile("contact", "matter/task/1", {
    ...file, id, publishedHeight: 300, version: 1, base64: bytes.toString("base64"),
  }, worker);
  w.storageAway = true;
  assert.equal((await history.runOnce()).deliveries.pending, 1);
  await w.outbox.keep(id, file, me, [bytes]);
  conversation.forgetFiles("matter/task/");
  w.gone.add(thread);
  w.storageAway = false;
  assert.equal((await history.runOnce()).counts.deleted, 1);
  await w.outbox.wake();
  await until(() => w.kept() === 0);
  assert.equal(w.rows().length, 1);
  assert.equal(history.status().deliveries.pending, 0);
  assert.equal(w.lib.fileHidden("laptop", id), false);
});

test("a computer corrects the day and the missing title of an imported page once", async t => {
  const w = world(t);
  const input = { history: "1", attachmentId: "old-page", name: "HTML.html", mime: "text/html" };
  const describe = (name, createdAt, as = me) => w.outbox.describe("history-1", { name, createdAt }, as);
  await w.capture("history-1", Buffer.from("page"), input);
  const { fileRef, sha256 } = await w.settled("history-1");
  const day = "2026-10-03T08:00:00.000Z";
  await assert.rejects(describe("Foreign.html", day, { threadId: "other" }), { status: 404 });
  const changed = await describe("Wiata.html", day);
  assert.deepEqual([changed.name, changed.createdAt, changed.fileRef, changed.sha256], ["Wiata.html", day, fileRef, sha256]);
  // Neither a later day, a broken one nor another title changes what is known.
  for (const [name, at] of [["Other.html", "2026-12-01T00:00:00.000Z"], ["a/b.html", "never"], [undefined, undefined]]) {
    const { name: kept, createdAt } = await describe(name, at);
    assert.deepEqual([kept, createdAt], ["Wiata.html", day]);
  }
  const [item] = w.lib.items("personal").filter(row => row.stored);
  assert.deepEqual([item.name, item.createdAt, item.id, item.revisionId], ["Wiata.html", day, fileRef.itemId, fileRef.revisionId]);
  w.hidden = true;
  assert.equal((await describe("Wiata.html", "2026-10-01T00:00:00.000Z")).reason, "access");
});

test("history keeps the source on restart and checks again after storage accepts the bytes", async t => {
  const w = world(t);
  const input = { history: "1", attachmentId: "old-pdf", messageId: "async-answer:question" };
  const id = "history-1";
  w.storageAway = true;
  await w.capture(id, Buffer.from("data"), input);
  await w.outbox.close();
  w.startOutbox();
  w.storageAway = false;
  const checks = [];
  w.before = p => { if (p.op === "commit") checks.push([p.historyId, p.messageId]); };
  await w.outbox.wake();
  await w.settled(id);
  await w.outbox.status(id, me);
  assert.ok(checks.length >= 2);
  for (const pair of checks) assert.deepEqual(pair, [input.attachmentId, input.messageId]);
  assert.equal(w.rows().length, 1);
  w.hidden = true;
  assert.equal((await w.outbox.status(id, me)).reason, "access");
});

test("a confirmed version is readable after its computer is gone, and old versions stay as they were", async t => {
  const w = world(t);
  const first = randomBytes(5 * 1024 * 1024 + 7), second = randomBytes(1000);
  assert.equal((await w.capture("operation-1", first)).state, "pending");
  const one = await w.settled("operation-1");
  assert.deepEqual([one.version, one.fileRef.delivery, one.fileRef.currentRevisionId], [1, "confirmed", one.fileRef.revisionId]);
  await w.capture("operation-2", second, { name: "Quote, 3 racks.pdf", itemId: one.fileRef.itemId, baseRevisionId: one.fileRef.revisionId });
  const two = await w.settled("operation-2");
  assert.deepEqual([two.version, two.fileRef.itemId === one.fileRef.itemId], [2, true]);
  assert.equal(w.kept(), 0);
  w.outbox.close();
  fs.rmSync(join(w.dir, "outbox"), { recursive: true });
  w.fromLaptop = null;
  assert.deepEqual(await bytesOf(w, one), first);
  assert.deepEqual(await bytesOf(w, two), second);
  assert.deepEqual(fs.readdirSync(w.library).sort(), [sha(first), sha(second)].sort());
  assert.deepEqual(fs.readdirSync(w.staging), []);
  // Neither the browsable folder nor a restart's migration sees them.
  assert.deepEqual(fs.readdirSync(join(w.dir, "Spaces")), []);
  assert.deepEqual(w.lib.items("personal").map(row => [row.name, row.revisionId]), [["Quote, 3 racks.pdf", two.fileRef.revisionId]]);
});

test("sent revisions reuse the exact verified bytes, including after a worker report and a retry", async t => {
  const w = world(t);
  const bytes = Buffer.from("first");
  await w.capture("first-file", bytes);
  const one = await w.settled("first-file");
  const { itemId, revisionId } = one.fileRef;
  await w.capture("edit-file", Buffer.from("next"), { itemId, baseRevisionId: revisionId });
  const two = await w.settled("edit-file");
  const selected = { reuseItemId: itemId, reuseRevisionId: revisionId };
  await w.capture("resend-file", bytes, selected);
  const resent = await w.settled("resend-file");
  assert.deepEqual(resent.fileRef, { ...one.fileRef, currentRevisionId: two.fileRef.revisionId });
  assert.equal(resent.version, 1);
  assert.deepEqual((await w.capture("resend-file", bytes, selected)).fileRef, resent.fileRef);
  const cached = { delivery: { operationId: "resend-file", state: "pending" } };
  const worker = { ...me, environmentId: "laptop" };
  assert.deepEqual(w.deliveries.receipt(worker, "personal", cached).fileRef, resent.fileRef);
  assert.equal(w.deliveries.receipt({ ...worker, threadId: "other" }, "personal", cached), cached);
  await w.capture("wrong-file", Buffer.from("wrong"), selected);
  assert.equal((await w.settled("wrong-file", "failed")).reason, "missing");
  w.hidden = true;
  assert.equal((await w.outbox.status("resend-file", me)).state, "failed");
  assert.equal(w.rows().length, 2);
});

for (const op of ["begin", "commit"]) for (const when of ["before", "after"]) {
  test(`a connection lost ${when} ${op}, with a restart of both sides, gives one version`, async t => {
    const w = world(t);
    const bytes = randomBytes(3 * 1024 * 1024);
    let lost = false;
    w[when] = params => { if (params.op === op && !lost) { lost = w.homeAway = true; offline(); } };
    await w.capture("operation-1", bytes);
    while (!lost) await delay(2);
    assert.equal((await w.outbox.status("operation-1", me)).state, "pending");
    assert.equal(w.rows().length, op === "commit" && when === "after" ? 1 : 0);
    assert.equal(w.kept(), 1);
    w.startOutbox();
    w.lib.spaceFiles.close();
    w.startHome();
    w.homeAway = false;
    await w.outbox.wake();
    const status = await w.settled("operation-1");
    assert.deepEqual(w.rows().map(row => row.version), [1]);
    assert.deepEqual(await bytesOf(w, status), bytes);
    // Handing the same thing over again is the same delivery.
    assert.deepEqual(await w.capture("operation-1", bytes), status);
    await assert.rejects(w.capture("operation-1", randomBytes(5)), { status: 409 });
    assert.equal(w.rows().length, 1);
  });
}

test("a result over the attachment limit is read from storage on a second device", async t => {
  const w = world(t);
  const chunk = randomBytes(1024 * 1024);
  const chunks = Array(51).fill(chunk);
  const hash = createHash("sha256");
  for (const part of chunks) hash.update(part);
  await w.capture("large-result", chunks, { name: "tables.xlsx", mime: "application/vnd.ms-excel" });
  const result = await w.settled("large-result");
  assert.equal(result.size, 51 * chunk.length);
  assert.equal(w.kept(), 0);
  const { itemId, revisionId } = result.fileRef;
  const { ticket } = await w.deliveries.call({ op: "read", itemId, revisionId, environmentId: "phone", threadId: "different" });
  const { stream } = await w.link(false).libraryRead(ticket, {});
  const read = createHash("sha256");
  for await (const part of stream) read.update(part);
  const expected = hash.digest("hex");
  assert.equal(read.digest("hex"), expected);
  w.outbox.close();
  // Node 24 in CI lacks the browser's base64 decoder.
  Uint8Array.fromBase64 ??= data => new Uint8Array(Buffer.from(data, "base64"));
  const { savedDownload } = await import("../client/view/saved-download.js");
  const download = offset => w.deliveries.savedChunk("personal", { id: itemId, versionId: revisionId, offset });
  const blob = await savedDownload(download);
  assert.equal(blob.size, result.size);
  assert.equal(sha(Buffer.from(await blob.arrayBuffer())), expected);
  await assert.rejects(savedDownload(async () => ({ ...await download(0), size: 512 * 1024 })), /verification/);
});

test("Tet can retry a correction again after the worker still lacked its base", async t => {
  const w = world(t);
  const home = { environmentId: "home" };
  const report = createConversations(w.db, { home });
  const operationId = "correction";
  const ref = { threadId: "tet", messageId: "report", fileId: "job-edit" };
  const matter = { spaceId: "personal", thread: conversation, result: ref.messageId };
  const failure = { operationId, state: "failed", reason: "missing_base" };
  report.storeFile(ref.threadId, ref.messageId, { id: "edit", name: "Quote.pdf", mime: "application/pdf",
    base64: "dHdv", delivery: failure }, conversation);
  const shown = () => w.deliveries.receipt(conversation, matter.spaceId, report.jobFiles(ref.threadId, [ref.messageId])[0]);
  let base, calls = 0;
  const work = {
    canRetryDelivery: () => true,
    async call(_, action, params) {
      assert.equal(action, "retryFileDelivery");
      assert.equal(params.operationId, operationId);
      calls++;
      // Until v1 arrives the worker accepts the request, then fails without calling the home.
      if (base) await w.capture(operationId, Buffer.from("two"), { itemId: base.itemId, baseRevisionId: base.revisionId });
      return { ok: true };
    },
  };
  const retry = () => retryJobDelivery({ home, work, conversation: report, deliveries: w.deliveries },
    [matter], { ref, operationId }, t.signal);
  assert.deepEqual(await retry(), { ok: true });
  assert.deepEqual(shown().delivery, failure);
  await w.capture("first-doc", Buffer.from("one"));
  base = (await w.settled("first-doc")).fileRef;
  assert.deepEqual(await retry(), { ok: true });
  assert.equal(calls, 2);
  const saved = await w.settled(operationId);
  assert.equal(saved.version, 2);
  assert.deepEqual(shown().fileRef, saved.fileRef);
  assert.equal(await retry(), undefined);
  assert.equal(calls, 2);
});

test("a cached group learns about a late conflict and keeps the other confirmed result", async t => {
  const w = world(t);
  const worker = { ...me, environmentId: "laptop" };
  const cache = () => createConversations(w.db, { home: { environmentId: "home" } });
  const group = () => cache().jobFiles("tet", ["report"]).map(file => w.deliveries.receipt(worker, "personal", file));
  await w.capture("first-doc", Buffer.from("one"));
  const one = await w.settled("first-doc");
  const base = { itemId: one.fileRef.itemId, baseRevisionId: one.fileRef.revisionId };
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  w.before = async p => {
    if (p.op === "commit" && p.operationId === "late-edit") {
      started.resolve();
      await resume.promise;
    }
  };
  await w.capture("late-edit", Buffer.from("edit"), base);
  await started.promise;
  const report = cache();
  report.storeFile("tet", "report", { id: "original", name: "Original.pdf", mime: "application/pdf",
    base64: "b25l", fileRef: one.fileRef, delivery: { operationId: "first-doc", state: "confirmed" } }, worker);
  report.storeFile("tet", "report", { id: "result", name: "Correction.pdf", mime: "application/pdf",
    fullSizeBytes: 60 * 1024 * 1024, delivery: { operationId: "late-edit", state: "pending" } }, worker);
  assert.deepEqual(group().map(f => f.delivery.state), ["confirmed", "pending"]);
  await w.capture("wins-race", Buffer.from("newer"), base);
  const newest = await w.settled("wins-race");
  let refreshed = false;
  w.changed = () => { refreshed = true; };
  resume.resolve();
  assert.equal((await w.settled("late-edit", "failed")).reason, "conflict");
  assert.equal(refreshed, true);
  const [first, late] = group();
  assert.deepEqual(late.delivery, { operationId: "late-edit", state: "failed", reason: "conflict" });
  assert.equal(late.fileRef, undefined);
  assert.equal(first.delivery.state, "confirmed");
  assert.deepEqual(first.fileRef, { ...one.fileRef, currentRevisionId: newest.fileRef.revisionId });
  w.startHome();
  assert.deepEqual(group()[1].delivery, late.delivery);
  assert.equal(w.kept(), 1);
  // Undo the concurrent edit, then retry with the original operation and base.
  w.lib.undo("personal", base.itemId, newest.fileRef.revisionId);
  await w.outbox.retry("late-edit", me);
  const retried = await w.settled("late-edit");
  assert.equal(retried.version, 3);
  assert.deepEqual(group()[1].fileRef, retried.fileRef);
  assert.equal(group()[0].fileRef.revisionId, one.fileRef.revisionId);
});

test("an interrupted upload continues where storage stopped", async t => {
  const w = world(t);
  const bytes = randomBytes(9 * 1024 * 1024);
  const offsets = [];
  w.sender = client => ({ libraryChunk(id, offset, part, signal) {
    offsets.push(offset);
    if (offsets.length === 3) { w.fromLaptop = w.link(false); offline(); }
    return client.libraryChunk(id, offset, part, signal);
  } });
  await w.capture("operation-1", [bytes.subarray(0, 100), bytes.subarray(100)]);
  const status = await w.settled("operation-1");
  const chunk = 2 * 1024 * 1024;
  assert.deepEqual(offsets, [0, chunk, 2 * chunk, 2 * chunk, 3 * chunk, 4 * chunk]);
  assert.deepEqual(await bytesOf(w, status), bytes);
});

test("a repeated older request answers with its own version and never undoes a newer or deleted one", async t => {
  const w = world(t);
  await w.capture("operation-1", Buffer.from("one"));
  const one = await w.settled("operation-1");
  const base = { itemId: one.fileRef.itemId, baseRevisionId: one.fileRef.revisionId };
  let lost = false;
  w.after = params => { if (params.op === "commit" && !lost) { lost = w.homeAway = true; offline(); } };
  await w.capture("operation-2", Buffer.from("two"), base);
  while (!lost) await delay(2);
  const current = w.rows().at(-1).revisionId;
  // Another conversation adds version 3 before the first computer hears about its version 2.
  const other = { environmentId: "phone", threadId: "other", operationId: "operation-9" };
  const three = { name: "Quote.pdf", mime: "application/pdf", size: 5, sha256: sha("three"), itemId: base.itemId, baseRevisionId: current };
  const { upload } = await w.deliveries.call({ op: "begin", ...other, ...three });
  await w.link(false).libraryChunk(upload.uploadId, 0, Buffer.from("three"));
  const newest = await w.deliveries.call({ op: "commit", ...other });
  assert.equal(newest.version, 3);
  w.homeAway = false;
  await w.outbox.wake();
  const two = await w.settled("operation-2");
  assert.deepEqual([two.version, two.fileRef.revisionId, two.fileRef.currentRevisionId], [2, current, newest.fileRef.revisionId]);
  assert.deepEqual(w.rows().map(row => row.version), [1, 2, 3]);
  // A stale base is a conflict. Its bytes stay on the computer and nothing changes here.
  await w.capture("operation-3", Buffer.from("stale"), base);
  const conflict = await w.settled("operation-3", "failed");
  const cached = { delivery: { operationId: "operation-3", state: "pending" } };
  const worker = { ...me, environmentId: "laptop" };
  assert.equal(w.deliveries.receipt(worker, "personal", cached).delivery.reason, "conflict");
  assert.equal(w.deliveries.receipt({ ...worker, threadId: "other" }, "personal", cached), cached);
  assert.equal(w.deliveries.receipt(worker, "other-space", cached), cached);
  assert.deepEqual([conflict.reason, conflict.currentRevisionId], ["conflict", newest.fileRef.revisionId]);
  assert.deepEqual([w.rows().length, w.kept()], [3, 1]);
  // The same content again adds nothing.
  await w.capture("operation-4", Buffer.from("three"), { itemId: base.itemId, baseRevisionId: newest.fileRef.revisionId });
  assert.equal((await w.settled("operation-4")).fileRef.revisionId, newest.fileRef.revisionId);
  // A removed version stays removed, and its number is not given out again.
  w.lib.undo("personal", base.itemId, newest.fileRef.revisionId);
  assert.equal((await w.deliveries.call({ op: "commit", ...other })).reason, "deleted");
  await w.capture("operation-5", Buffer.from("four"), { itemId: base.itemId, baseRevisionId: current });
  assert.equal((await w.settled("operation-5")).version, 4);
});

test("after restart retry only one failed file and read its exact version without the producer", async t => {
  const w = world(t);
  const first = Buffer.from("already saved");
  await w.capture("operation-a", first);
  const kept = await w.settled("operation-a");
  w.before = p => { if (p.op === "commit") w.hidden = true; };
  const content = Buffer.alloc(512 * 1024 + 17, 81);
  await w.capture("operation-b", content);
  assert.equal((await w.settled("operation-b", "failed")).reason, "access");
  w.before = null;
  await w.capture("operation-c", Buffer.from("leave me"));
  await w.settled("operation-c", "failed");
  w.lib.spaceFiles.close();
  w.startHome();
  w.startOutbox();
  await w.outbox.retry("operation-b", me);
  const { fileRef: { itemId: id, revisionId: versionId } } = await w.settled("operation-b");
  assert.equal((await w.outbox.status("operation-c", me)).state, "failed");
  w.outbox.close();
  assert.equal(w.rows().length, 2);
  assert.deepEqual(await bytesOf(w, kept), first);
  const read = offset => w.deliveries.savedChunk("personal", { id, versionId, offset });
  const a = await read(0), b = await read(512 * 1024);
  assert.equal(a.sha256, sha(content));
  assert.deepEqual(Buffer.concat([a, b].map(part => Buffer.from(part.base64, "base64"))), content);
  await assert.rejects(read(-1), { status: 400 });
  await assert.rejects(w.deliveries.savedChunk("other", { id, versionId, offset: 0 }), { status: 404 });
});

test("access lost during the transfer or the last check leaves only the sender's copy", async t => {
  const w = world(t);
  w.before = params => { if (params.op === "commit") w.hidden = true; };
  await w.capture("operation-1", Buffer.from("private"));
  assert.equal((await w.settled("operation-1", "failed")).reason, "access");
  // Taken away while storage verified the bytes, after the first check had passed.
  w.before = null;
  w.hidden = false;
  const { store } = w.store.spaceFiles.library;
  w.store.spaceFiles.library.store = async id => { const answer = await store(id); w.hidden = true; return answer; };
  await w.capture("operation-2", Buffer.from("also private"));
  assert.equal((await w.settled("operation-2", "failed")).reason, "access");
  assert.deepEqual([w.rows().length, w.kept()], [0, 2]);
  assert.deepEqual(await w.deliveries.call({ op: "begin", environmentId: "laptop", threadId: thread, operationId: "operation-3", name: "a", mime: "b/c", size: 1, sha256: sha("a") })
    .then(answer => answer.reason), "access");
  w.store.spaceFiles.library.store = store;
  w.hidden = false;
  await w.outbox.retry("operation-1", me);
  await w.outbox.retry("operation-2", me);
  const status = await w.settled("operation-1");
  await w.settled("operation-2");
  await assert.doesNotReject(w.deliveries.call({ op: "read", environmentId: "laptop", threadId: thread, ...status.fileRef }));
  const { ticket } = w.store.spaceFiles.library;
  w.store.spaceFiles.library.ticket = async (...args) => {
    const issued = await ticket(...args);
    w.hidden = true;
    return issued;
  };
  await assert.rejects(w.deliveries.call({ op: "read", environmentId: "laptop", threadId: thread, ...status.fileRef }), { status: 404 });
  assert.equal(w.hidden, true);
  await assert.rejects(w.deliveries.call({ op: "read", environmentId: "laptop", threadId: thread, ...status.fileRef }), { status: 404 });
});

test("a document deleted during the transfer does not come back", async t => {
  const w = world(t);
  await w.capture("operation-1", Buffer.from("one"));
  const { fileRef: { itemId, revisionId } } = await w.settled("operation-1");
  w.before = params => { if (params.op === "commit") w.lib.undo("personal", itemId, revisionId); };
  await w.capture("operation-2", Buffer.from("two"), { itemId, baseRevisionId: revisionId });
  assert.equal((await w.settled("operation-2", "failed")).reason, "missing");
  assert.equal(w.rows().length, 0);
});

test("a full disk on either side is never reported as saved, and the transfer goes on once there is room", async t => {
  let full = false, room = 1e12;
  const promises = { ...fs.promises,
    statfs: async () => ({ bavail: room, bsize: 1 }),
    async open(path, ...rest) {
      const file = await fs.promises.open(path, ...rest);
      if (path.endsWith(".part")) {
        const append = file.appendFile.bind(file);
        // A real disk fills up in the middle of a write.
        file.appendFile = async bytes => {
          if (!full) return append(bytes);
          await append(bytes.subarray(0, 100));
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        };
      }
      return file;
    } };
  const w = world(t, { fs: { ...fs, promises } });
  const bytes = randomBytes(3 * 1024 * 1024);
  full = true;
  await w.capture("operation-1", bytes);
  while (w.calls.length < 3) await delay(2);
  // The sender sees why it waits, in the status and in the list.
  for (const seen of [await w.outbox.status("operation-1", me), ...await w.outbox.list(me)]) assert.deepEqual([seen.state, seen.reason], ["pending", "storage_full"]);
  assert.deepEqual([w.rows().length, w.kept()], [0, 1]);
  // The disk stays full until the next attempt is refused, or one already on its way would still get through.
  room = 1000;
  const calls = w.calls.length;
  while (w.calls.length < calls + 2) await delay(2);
  full = false;
  assert.equal(w.rows().length, 0);
  assert.equal((await w.outbox.status("operation-1", me)).reason, "storage_full");
  // Once there is room the reason goes, even while the transfer is held up by something else.
  room = 1e12;
  w.before = params => { if (params.op === "commit") offline(); };
  const more = w.calls.length;
  while (!w.calls.slice(more).includes("commit")) await delay(2);
  await delay(5);
  assert.deepEqual(await w.outbox.status("operation-1", me).then(({ state, reason }) => [state, reason]), ["pending", undefined]);
  w.before = null;
  assert.deepEqual(await bytesOf(w, await w.settled("operation-1")), bytes);
  // The sender's own disk: nothing was accepted, so nothing is left behind.
  t.mock.method(fs.promises, "statfs", async () => ({ bavail: 10, bsize: 1 }));
  await assert.rejects(w.capture("operation-2", bytes), { status: 503, code: "storage_full" });
  await assert.rejects(w.outbox.status("operation-2", me), { status: 404 });
  assert.equal(fs.readdirSync(join(w.dir, "outbox")).some(name => name.startsWith("operation-2")), false);
});

test("content damaged on the way is sent again, and a damaged copy is never confirmed", async t => {
  const w = world(t);
  let spoil = true;
  w.sender = client => ({ libraryChunk(id, offset, part, signal) {
    if (!spoil) return client.libraryChunk(id, offset, part, signal);
    spoil = false;
    return client.libraryChunk(id, offset, Buffer.alloc(part.length), signal);
  } });
  await w.capture("operation-1", Buffer.from("right content"));
  assert.equal((await bytesOf(w, await w.settled("operation-1"))).toString(), "right content");
  w.homeAway = true;
  await w.capture("operation-2", Buffer.from("second"));
  fs.writeFileSync(join(w.dir, "outbox/operation-2.bin"), "sXcond");
  w.homeAway = false;
  assert.equal((await w.settled("operation-2", "failed")).reason, "damaged");
  assert.equal(w.rows().length, 1);
  // A file changed or lost in storage later is reported, never handed out as the version.
  const [version] = w.lib.items("personal");
  fs.writeFileSync(join(w.library, version.sha256), "wrong content");
  await assert.rejects(w.deliveries.bytes(version), { status: 502 });
  fs.rmSync(join(w.library, version.sha256));
  await assert.rejects(w.deliveries.bytes(version), { status: 404 });
});

test("a change in storage before the version is confirmed is found, also when the size stays the same", async t => {
  const w = world(t);
  const file = join(w.library, sha("right"));
  let answers = 0;
  const { library } = w.store.spaceFiles, { store } = library;
  // The first answer is lost, and the stored file changes before the next question.
  library.store = async id => {
    const answer = await store(id);
    if (answers++ === 0) { fs.writeFileSync(file, "wrong"); offline(); }
    return answer;
  };
  await w.capture("operation-1", Buffer.from("right"));
  assert.equal((await bytesOf(w, await w.settled("operation-1"))).toString(), "right");
  assert.ok(answers > 2);
  // An empty file has a digest too.
  const empty = { environmentId: "laptop", threadId: thread, operationId: "operation-2", name: "a", mime: "b/c", size: 0 };
  await assert.rejects(w.deliveries.call({ op: "begin", ...empty, sha256: sha("x") }), { status: 400 });
  await assert.rejects(w.link(true).libraryExpect({ rootId: "library", uploadId: "e".repeat(43), sha256: sha("x"), size: 0 }), { status: 400 });
  await w.capture("operation-3", Buffer.alloc(0));
  assert.equal((await bytesOf(w, await w.settled("operation-3"))).length, 0);
});

test("a delivery belongs to its conversation, here and at the home", async t => {
  const w = world(t);
  const other = { threadId: "thread-2" };
  w.sender = () => ({ libraryChunk: offline });
  await w.capture("operation-1", Buffer.from("mine"));
  while (!w.calls.includes("begin")) await delay(2);
  assert.deepEqual(await w.outbox.list(other), []);
  for (const op of ["status", "retry", "cancel"]) await assert.rejects(w.outbox[op]("operation-1", other), { status: 404 });
  for (const op of ["chunk", "commit", "cancel"]) {
    await assert.rejects(w.deliveries.call({ op, environmentId: "laptop", ...other, operationId: "operation-1", offset: 0, base64: "YQ==" }), { status: 404 });
  }
  assert.equal(w.kept(), 1);
  w.sender = null;
  await w.settled("operation-1");
  await assert.rejects(w.outbox.status("operation-1", other), { status: 404 });
});

test("a storage host without the library, or one that lost the upload, only delays the delivery", async t => {
  const w = world(t);
  const { library } = w.store.spaceFiles;
  w.store.spaceFiles.library = null;
  await w.capture("operation-1", Buffer.from("early"));
  while (w.calls.length < 3) await delay(2);
  assert.equal((await w.outbox.status("operation-1", me)).state, "pending");
  w.before = params => { if (params.op === "commit") { w.before = null; w.store.db.exec("DELETE FROM lib_library_uploads"); fs.rmSync(w.staging, { recursive: true }); } };
  w.store.spaceFiles.library = library;
  assert.equal((await bytesOf(w, await w.settled("operation-1"))).toString(), "early");
});

test("a cancelled delivery never becomes a file, and only the catalog lets its upload go", async t => {
  const w = world(t);
  w.sender = () => ({ libraryChunk: offline });
  await w.capture("operation-1", Buffer.from("draft"));
  while (!w.calls.includes("begin")) await delay(2);
  w.db.prepare("UPDATE lib_deliveries SET createdAt='2001-01-01T00:00:00.000Z'").run();
  const { uploadId } = w.db.prepare("SELECT uploadId FROM lib_deliveries").get();
  await w.link(false).libraryChunk(uploadId, 0, Buffer.from("dra"));
  const old = new Date(0);
  fs.utimesSync(join(w.staging, `library-${uploadId}.part`), old, old);
  await w.deliveries.sweep();
  assert.equal(fs.readdirSync(w.staging).length, 1);
  w.storageAway = true;
  assert.equal((await w.outbox.cancel("operation-1", me)).reason, "cancelled");
  assert.deepEqual([w.kept(), fs.readdirSync(w.staging).length], [0, 1]);
  w.storageAway = false;
  await w.deliveries.sweep();
  assert.deepEqual([fs.readdirSync(w.staging).length, w.rows().length], [0, 0]);
  assert.equal((await w.deliveries.call({ op: "commit", environmentId: "laptop", threadId: thread, operationId: "operation-1" })).reason, "cancelled");
  // The cancellation can overtake the first request.
  const call = op => w.deliveries.call({ op, environmentId: "laptop", threadId: thread, operationId: "operation-2", name: "a", mime: "b/c", size: 1, sha256: sha("a") });
  await call("cancel");
  assert.equal((await call("begin")).reason, "cancelled");
});

test("a copy without its record is dropped at start, an acknowledged one waits for a home that is away", async t => {
  const w = world(t);
  await w.outbox.support();
  w.homeAway = true;
  await w.capture("operation-1", Buffer.from("kept"));
  w.outbox.close();
  for (const name of ["operation-2.bin", "operation-3.x.tmp"]) fs.writeFileSync(join(w.dir, "outbox", name), "half");
  w.startOutbox();
  assert.deepEqual((await w.outbox.list(me)).map(row => [row.operationId, row.state]), [["operation-1", "pending"]]);
  assert.equal(w.kept(), 1);
  await w.capture("operation-4", Buffer.from("while away"));
  w.homeAway = false;
  await w.outbox.wake();
  await w.settled("operation-1");
  await w.settled("operation-4");
  await assert.rejects(w.outbox.capture("operation-5", { name: "a", mime: "b/c" }, {}, [Buffer.from("cut")], { size: 9 }), { status: 400 });
});

test("only the home opens, confirms and reads the library, and one upload ID reaches one file", async t => {
  const w = world(t);
  const file = { rootId: "library", uploadId: "u".repeat(43), sha256: sha("abc"), size: 3 };
  for (const run of [c => c.libraryExpect(file), c => c.libraryStore(file.uploadId), c => c.libraryForget(file.uploadId), c => c.libraryTicket("library", file.sha256)]) {
    await assert.rejects(run(w.fromLaptop), { status: 403 });
  }
  await assert.rejects(w.fromLaptop.libraryChunk(file.uploadId, 0, Buffer.from("abc")), { status: 404 });
  const home = w.link(true);
  await home.libraryExpect(file);
  await assert.rejects(home.libraryExpect({ ...file, sha256: sha("other") }), { status: 409 });
  await assert.rejects(w.fromLaptop.libraryChunk(file.uploadId, 0, Buffer.from("abcd")), { status: 413 });
  await assert.rejects(w.fromLaptop.libraryRead("guess"), { status: 404 });
  assert.deepEqual(w.store.spaceFiles.storageStatusSnapshot([]).roots.map(root => root.id), ["bulk"]);
  const nested = path => () => createStorageStore({ home: join(w.dir, "other"), hostId: "x", storageRoots: [{ id: "a", path: join(w.dir, "Spaces") }],
    libraryRoots: [{ id: "library", path, stagingDir: join(w.dir, "s") }] });
  fs.mkdirSync(join(w.dir, "Spaces/inside"));
  const inside = nested(join(w.dir, "Spaces/inside"))();
  await assert.rejects(inside.spaceFiles.library.expect(file), { status: 403 });
  inside.close();
});

test("without a library root nothing is created and hosts are told that files are not kept", async t => {
  const dir = fs.mkdtempSync(join(tempRoot, "off-"));
  const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home",
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x" } }] }, () => {});
  t.after(() => home.close());
  const call = params => home.call("spaceFilesDelivery", "personal", { environmentId: "laptop", threadId: thread, ...params }, t.signal, true);
  assert.deepEqual(await call({ op: "support" }), { enabled: false });
  await assert.rejects(call({ op: "begin" }), { status: 503 });
  assert.deepEqual(home.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'lib_deliver%' OR name LIKE 'lib_library%'").all(), []);
  const outbox = createDeliveryOutbox({ dir: join(dir, "outbox"), home: call, storage: offline });
  await assert.rejects(outbox.capture("operation-1", { name: "a", mime: "b/c" }, {}, [Buffer.from("a")]), { status: 404 });
  assert.equal(fs.existsSync(join(dir, "outbox")), false);
});

// The real home behind the grant of a paired computer, storing the files itself.
test("a paired computer hands a file over and another conversation reads that version over HTTP", async t => {
  const dir = fs.mkdtempSync(join(tempRoot, "http-"));
  for (const name of ["Library", "tet"]) fs.mkdirSync(join(dir, name));
  const start = () => createHome(join(dir, "tet/tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", library: { rootId: "library" },
    libraryRoots: [{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }],
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x" } }] }, () => {});
  let home = start();
  t.after(() => home.close());
  const grant = guidanceGrant({ homeEnvironmentId: "home", async guidance({ method, spaceId, params }, signal) {
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; } catch (error) {
      return { status: error.status ?? 502, data: { error: error.message } };
    }
  } }, { device: "laptop", guidance: { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" }, current: () => true, signal: t.signal });
  let away = false;
  const callHome = async (method, params, signal) => {
    if (away) offline();
    const { status, data } = await grant({ method, spaceId: "personal", params }, signal);
    if (status !== 200) throw Object.assign(new Error(data.error), { status });
    return data.value;
  };
  const outbox = createDeliveryOutbox({ dir: join(dir, "outbox"), storage: offline, home: (params, signal) => callHome("spaceFilesDelivery", params, signal) });
  t.after(() => outbox.close());
  const backend = createAgentFilesBackend({ callHome, deliveries: outbox, storage: offline });
  const server = createServer((request, response) => void handleAgentFilesHttp(request, response, backend, {})).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = (path, init, as = thread) => fetch(`http://127.0.0.1:${server.address().port}/files/${path}`, { ...init, headers: { "x-seszat-thread-id": as } });
  const bytes = randomBytes(5 * 1024 * 1024 + 3);
  assert.deepEqual(await (await ask("deliveries?history=1")).json(), { enabled: true, history: true, describes: true });
  assert.deepEqual(await (await ask("deliveries")).json(), { enabled: true, deliveries: [] });
  const query = new URLSearchParams({ name: "Zażółć.xlsx", mime: "application/vnd.ms-excel" });
  assert.equal((await (await ask(`deliveries/operation-1?${query}`, { method: "PUT", body: bytes })).json()).state, "pending");
  let status;
  do { await delay(10); status = await (await ask("deliveries/operation-1")).json(); } while (status.state === "pending");
  assert.deepEqual([status.state, status.version], ["confirmed", 1]);
  const { itemId, revisionId } = status.fileRef;
  // The next start runs the old migration into Space folders. The version has to stay out of it.
  await home.close();
  home = start();
  // This paired computer has no live thread list. Its saved assignment establishes the reader after restart.
  assert.equal((await ask(`content?${new URLSearchParams({ itemId, revisionId })}`)).status, 503);
  home.db.prepare("INSERT INTO lib_threads(key, spaceId) VALUES (?, 'personal')").run(rootKey("laptop", thread));
  const response = await ask(`content?${new URLSearchParams({ itemId, revisionId })}`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const opened = await home.call("openSaved", "personal", { id: itemId, versionId: revisionId }, t.signal, true);
  assert.deepEqual([opened.name, opened.fileRef.delivery, sha(Buffer.from(opened.base64, "base64"))], ["Zażółć.xlsx", "confirmed", sha(bytes)]);
  // Damaged without a change of size: the reader gets an error, never a complete wrong file.
  const file = join(dir, "Library/files", sha(bytes));
  const spoiled = Buffer.from(bytes);
  spoiled[0] ^= 1;
  const versionPath = `content?${new URLSearchParams({ itemId, revisionId })}`;
  fs.writeFileSync(file, spoiled);
  await assert.rejects(ask(versionPath).then(answer => answer.arrayBuffer()));
  fs.writeFileSync(file, bytes);
  // Another conversation, in a Space that this one cannot see and the other way round.
  const secret = await home.call("createSpace", "personal", { name: "Secret" }, t.signal, true);
  await home.call("editSpace", secret.id, { ...secret, seesOthers: false, visibleToOthers: false }, t.signal, true);
  home.db.prepare("INSERT INTO lib_threads(key, spaceId) VALUES (?, ?)").run(JSON.stringify({ source: "seszat", environmentId: "laptop", threadId: "secret" }), secret.id);
  // One Tet conversation can receive uploads for two different Spaces.
  home.db.exec("INSERT INTO tet_contact VALUES (1,'tet-thread')");
  home.db.prepare("INSERT INTO tet_posts VALUES ('cmd',?,'tet','tet-thread','person-message',1)").run(secret.id);
  const inTet = params => home.call("spaceFilesDelivery", "personal", {
    environmentId: "home", threadId: "tet-thread", operationId: "selected-from-tet", ...params,
  }, t.signal, true);
  const put = (id, as, body) => ask(`deliveries/${id}?${query}`, { method: "PUT", body }, as);
  const settle = async (id, as) => {
    for (let i = 0; i < 500; i++) { const answer = await (await ask(`deliveries/${id}`, {}, as)).json(); if (answer.state !== "pending") return answer; await delay(10); }
  };
  await put("operation-2", "secret", "hidden");
  const hidden = await settle("operation-2", "secret");
  assert.deepEqual([hidden.state, hidden.fileRef.spaceId], ["confirmed", secret.id]);
  const reuse = { op: "reuse", reuseItemId: hidden.fileRef.itemId, reuseRevisionId: hidden.fileRef.revisionId,
    sha256: sha("hidden"), size: 6 };
  assert.equal((await inTet({ ...reuse, messageId: "unknown" })).state, "failed");
  assert.deepEqual((await inTet({ ...reuse, messageId: "person-message" })).fileRef, hidden.fileRef);
  for (const init of [{}, { method: "DELETE" }]) assert.equal((await ask("deliveries/operation-2", init)).status, 404);
  assert.equal((await ask("deliveries/operation-2/retry", { method: "POST" })).status, 404);
  const hiddenPath = `content?${new URLSearchParams({ itemId: hidden.fileRef.itemId, revisionId: hidden.fileRef.revisionId })}`;
  assert.equal(await (await ask(hiddenPath, {}, "secret")).text(), "hidden");
  assert.equal((await ask(hiddenPath)).status, 404);
  // A visible Space named like the hidden one's ID opens nothing.
  await home.call("createSpace", "personal", { name: secret.id }, t.signal, true);
  assert.equal((await ask(hiddenPath)).status, 404);
  // Asking or handing over again tells what is true now, not what was true when the file was saved.
  home.db.prepare("UPDATE lib_revisions SET spaceId=? WHERE id=?").run(secret.id, itemId);
  for (const again of [await ask("deliveries/operation-1"), await put("operation-1", thread, bytes)]) {
    assert.deepEqual(await again.json().then(({ state, reason, fileRef }) => [state, reason, fileRef]), ["failed", "access", undefined]);
  }
  home.db.prepare("UPDATE lib_revisions SET spaceId='personal' WHERE id=?").run(itemId);
  assert.equal((await settle("operation-1")).state, "confirmed");
  home.db.prepare("DELETE FROM lib_revisions WHERE id=?").run(itemId);
  for (const again of [await ask("deliveries/operation-1"), await put("operation-1", thread, bytes)]) {
    assert.deepEqual(await again.json().then(({ state, reason }) => [state, reason]), ["failed", "deleted"]);
  }
  assert.equal(home.db.prepare("SELECT count(*) n FROM lib_revisions WHERE id=?").get(itemId).n, 0);
  away = true;
  assert.equal((await ask("deliveries/operation-1")).status, 503);
  away = false;
  assert.equal(fs.existsSync(join(dir, "tet/spaces/Personal/Zażółć.xlsx")), false);
  assert.equal(home.db.prepare("SELECT count(*) n FROM lib_file_migrations").get().n, 0);
});

// The process people run, killed while it holds a file and started again.
for (const tetOnly of [false, true]) test(`Tet finishes a delivery after it was killed (dedicated home: ${tetOnly})`, async t => {
  const descriptor = tetOnly ? "deliveries-local.json" : "tasks-local.json";
  const dir = fs.mkdtempSync(join(tempRoot, "main-"));
  const tet = join(dir, "home/userdata/secrets/tet");
  fs.mkdirSync(tet, { recursive: true, mode: 0o700 });
  fs.mkdirSync(join(dir, "Library"));
  const config = { owner: "local:home", homeEnvironmentId: "home", socket: join(dir, "s"), devices: [randomBytes(32).toString("base64url")], library: { rootId: "library" },
    hosts: [{ environmentId: "home", name: "Desk", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomBytes(32).toString("base64url") } }] };
  const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;
  let child;
  async function start(libraryRoots) {
    fs.writeFileSync(join(tet, "config.json"), JSON.stringify({ ...config, tetOnly, libraryRoots }), { mode: 0o600 });
    fs.rmSync(join(tet, descriptor), { force: true });
    fs.rmSync(config.socket, { force: true });
    child = spawn(process.execPath, [main, join(tet, "config.json")], { env: { PATH: process.env.PATH, HOME: join(dir, "home"), NOSTREKA_HOME: join(dir, "home") }, stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", data => { errors += data; });
    for (let i = 0; !fs.existsSync(join(tet, descriptor)); i++) {
      assert.ok(i < 1000 && child.exitCode === null, errors || "Tet did not start.");
      await delay(10);
    }
    const { url, token } = JSON.parse(fs.readFileSync(join(tet, descriptor), "utf8"));
    return async (path, init) => (await fetch(url.replace(/tasks$/, "files/") + path, { ...init, headers: { authorization: `Bearer ${token}`, "x-seszat-thread-id": thread } }));
  }
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } };
  t.after(kill);
  // Without its root the file is accepted on this computer and has to wait.
  let ask = await start([]);
  // The test engine is offline. Keep the conversation's assignment through the restart.
  {
    using db = new DatabaseSync(join(tet, "tet.sqlite"));
    db.prepare("INSERT INTO lib_threads(key, spaceId) VALUES (?, 'personal')").run(rootKey("home", thread));
  }
  const bytes = randomBytes(3 * 1024 * 1024);
  const query = new URLSearchParams({ name: "Quote.pdf", mime: "application/pdf" });
  assert.equal((await (await ask(`deliveries/operation-1?${query}`, { method: "PUT", body: bytes })).json()).state, "pending");
  await kill();
  ask = await start([{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }]);
  let status;
  for (let i = 0; i < 500 && status?.state !== "confirmed"; i++) { await delay(10); status = await (await ask("deliveries/operation-1")).json(); }
  assert.deepEqual([status.state, status.version], ["confirmed", 1]);
  const response = await ask(`content?${new URLSearchParams({ itemId: status.fileRef.itemId, revisionId: status.fileRef.revisionId })}`);
  if (tetOnly) {
    assert.equal(response.status, 404);
    assert.equal(fs.existsSync(join(tet, "tasks-local.json")), false);
  } else assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.deepEqual(fs.readdirSync(join(tet, "deliveries")).sort(), ["done", "enabled"]);
  // Seszat's own token hands over attachments. The one that agents carry does not.
  const { url, token, preferencesToken } = JSON.parse(fs.readFileSync(join(tet, descriptor), "utf8"));
  const keep = as => fetch(url.replace(/tasks$/, "v1/attachments/thread-1-photo?name=a.jpg&mime=image/jpeg"), { method: "PUT", body: "photo", headers: { authorization: `Bearer ${as}`, "x-seszat-thread-id": thread } });
  assert.equal((await keep(token)).status, 401);
  assert.deepEqual(await (await keep(preferencesToken)).json(), { kept: true });
});

const until = async check => { for (let i = 0; i < 1000; i++) { if (await check()) return; await delay(5); } assert.fail("Timed out."); };
const put = async (w, id, body, input, from = thread) => {
  const bytes = Buffer.from(body), who = { environmentId: "phone", threadId: from, operationId: id };
  const started = await w.deliveries.call({ op: "begin", ...who, name: "Quote.pdf", mime: "application/pdf", size: bytes.length, sha256: sha(bytes), ...input });
  if (started.state !== "pending") return started;
  if (started.upload.offset < bytes.length) await w.link(false).libraryChunk(started.upload.uploadId, 0, bytes);
  return w.deliveries.call({ op: "commit", ...who });
};

test("a deleted document leaves every read, comes back whole from the trash and frees its content only for good", async t => {
  const w = world(t);
  await w.capture("operation-1", "one", { attachmentId: "thread-1-a" });
  const one = await w.settled("operation-1"), { itemId, revisionId } = one.fileRef;
  await w.capture("operation-2", "two", { itemId, baseRevisionId: revisionId });
  const two = await w.settled("operation-2");
  await w.capture("operation-3", "two", { name: "Copy.pdf" });
  const copy = await w.settled("operation-3");
  const { trash } = w.deliveries, message = { source: "seszat", ...conversation, messageId: "m", fileId: "thread-1-a" };
  w.lib.assign(message, "personal");
  assert.equal(w.lib.canRead("personal", message), true);
  assert.throws(() => trash.remove("personal", { id: itemId, revisionId }), { status: 409 });
  trash.remove("personal", { id: itemId, revisionId: two.fileRef.revisionId });
  const absent = () => {
    assert.deepEqual([w.lib.item("*", itemId, revisionId), w.lib.versions("*", itemId), w.lib.versionHistory("*").has(itemId), w.lib.search("personal", "Quote")], [null, [], false, []]);
    assert.deepEqual(w.lib.items("*").map(row => row.id), [copy.fileRef.itemId]);
    assert.equal(w.lib.canRead("personal", message), false);
    assert.equal(w.lib.canRead("personal", { ...message, threadId: "a-fork" }), false);
    assert.equal(w.lib.canRead("personal", { ...message, fileId: "thread-1-b" }), true);
  };
  absent();
  // Repeats, a change that waited elsewhere and the old attachment itself bring nothing back, also after a restart.
  w.startHome();
  absent();
  assert.equal((await w.outbox.status("operation-1", me)).reason, "deleted");
  assert.equal((await put(w, "operation-4", "three", { itemId, baseRevisionId: two.fileRef.revisionId })).reason, "missing");
  assert.deepEqual(await w.outbox.keep("thread-1-a", { name: "Quote.pdf", mime: "application/pdf" }, me, [Buffer.from("one")]), { kept: true });
  await until(() => w.kept() === 0);
  absent();
  assert.deepEqual(w.deliveries.trash.list("personal").map(row => [row.id, row.name]), [[itemId, "Quote.pdf"]]);
  w.deliveries.trash.restore("personal", { id: itemId });
  assert.deepEqual([await bytesOf(w, one), await bytesOf(w, two)].map(String), ["one", "two"]);
  assert.equal(w.lib.canRead("personal", message), true);
  assert.equal((await w.outbox.status("operation-1", me)).state, "confirmed");
  // For good. Storage is away at first, and the other document shares the content of version 2.
  assert.throws(() => w.deliveries.trash.purge("personal", { id: itemId }), { status: 404 });
  w.deliveries.trash.remove("personal", { id: itemId, revisionId: two.fileRef.revisionId });
  w.storageAway = true;
  w.deliveries.trash.purge("personal", { id: itemId });
  await delay(20);
  assert.equal(fs.readdirSync(w.library).length, 2);
  w.storageAway = false;
  await w.deliveries.sweep();
  assert.deepEqual(fs.readdirSync(w.library), [sha("two")]);
  assert.equal(String(await bytesOf(w, copy)), "two");
  assert.throws(() => w.deliveries.trash.restore("personal", { id: itemId }), { status: 404 });
  absent();
  assert.equal((await w.outbox.status("operation-2", me)).reason, "deleted");
});

test("content that a new upload names stays when the last document with it is deleted for good", async t => {
  const w = world(t);
  await w.capture("operation-1", "same");
  const { fileRef: { itemId, revisionId } } = await w.settled("operation-1");
  // Storage already has the content, so this upload sends nothing and relies on it.
  await w.deliveries.call({ op: "begin", environmentId: "phone", threadId: "other", operationId: "operation-2", name: "b.pdf", mime: "a/b", size: 4, sha256: sha("same") });
  w.deliveries.trash.remove("personal", { id: itemId, revisionId });
  w.deliveries.trash.purge("personal", { id: itemId });
  await w.deliveries.sweep();
  assert.deepEqual(fs.readdirSync(w.library), [sha("same")]);
  // The storage host refuses by itself too.
  assert.equal(await w.link(true).libraryRemove("library", sha("same")), false);
  await assert.rejects(w.link(false).libraryRemove("library", sha("same")), { status: 403 });
});

test("deleting a conversation keeps its files, and takes along only reviewed ones that nothing else uses", async t => {
  const w = world(t);
  w.db.exec("INSERT INTO lib_spaces(id, name, parentId) VALUES ('kata-roof', 'Roof', 'personal')");
  const ids = {};
  for (const [name, body] of Object.entries({ only: "1", newer: "2", opened: "3", changed: "4", moved: "5", late: "6" })) {
    await w.capture("operation-" + name, body, { name: name + ".pdf" });
    ids[name] = (await w.settled("operation-" + name)).fileRef;
  }
  // A subagent's file belongs to the conversation too.
  w.parents.child = thread;
  await w.outbox.capture("operation-child", { name: "child.pdf", mime: "a/b" }, { threadId: "child", parentThreadId: thread }, [Buffer.from("7")]);
  await until(async () => (await w.outbox.status("operation-child", { threadId: "child" })).state === "confirmed");
  const base = ({ itemId, revisionId }) => ({ itemId, baseRevisionId: revisionId });
  await w.deliveries.call({ op: "read", environmentId: "laptop", threadId: "child", ...ids.only });
  // Filed elsewhere before the review.
  w.lib.move(ids.moved.itemId, "kata-roof", { commit: true });
  const { trash } = w.deliveries;
  assert.deepEqual(trash.threadFiles({ ...conversation, threadId: "child" }, "personal", false).files, []);
  assert.deepEqual(trash.threadFiles(conversation, "personal", true), { files: [], pending: [], kept: 7 });
  const review = trash.threadFiles(conversation, "personal", false);
  assert.deepEqual([review.files.map(file => file.name).sort(), review.kept], [["changed.pdf", "child.pdf", "late.pdf", "newer.pdf", "only.pdf", "opened.pdf"], 1]);
  // Meanwhile somebody adds a version, opens one from another conversation, changes one there and files one away.
  assert.equal((await put(w, "operation-9", "2b", base(ids.newer), "other")).version, 2);
  await w.deliveries.call({ op: "read", environmentId: "phone", threadId: "other", ...ids.opened });
  await w.deliveries.call({ op: "begin", environmentId: "phone", threadId: "other", operationId: "operation-10", name: "x", mime: "a/b", size: 1, sha256: sha("x"), ...base(ids.changed) });
  w.lib.move(ids.late.itemId, "kata-roof", { commit: true });
  // One more change of its own is still on its way when the person confirms.
  w.storageAway = true;
  await w.capture("operation-own", "1b", { name: "only.pdf", ...base(ids.only) });
  await until(() => w.db.prepare("SELECT 1 FROM lib_deliveries WHERE state='pending' AND threadId=?").get(thread));
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", review, true), { deleted: 0, kept: 6 });
  assert.deepEqual(trash.deleteThreadFiles({ ...conversation, threadId: "other" }, "personal", review, false), { deleted: 0, kept: 6 });
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", review, false), { deleted: 2, kept: 4 });
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", review, false), { deleted: 2, kept: 4 });
  assert.deepEqual(w.lib.items("*").map(row => row.name).sort(), ["changed.pdf", "late.pdf", "moved.pdf", "newer.pdf", "opened.pdf"].map(name => name === "newer.pdf" ? "Quote.pdf" : name).sort());
  assert.deepEqual(trash.list("personal").map(row => row.name).sort(), ["child.pdf", "only.pdf"]);
  w.storageAway = false;
  await w.outbox.wake();
  await until(() => w.kept() === 0);
});

test("a waiting file of a deleted conversation arrives in the library or directly in the trash", async t => {
  const w = world(t);
  w.storageAway = true;
  await w.capture("operation-1", "kept", { name: "kept.pdf" });
  await w.capture("operation-2", "dropped", { name: "dropped.pdf" });
  await w.capture("operation-3", "raced", { name: "raced.pdf" });
  await until(() => w.db.prepare("SELECT count(*) n FROM lib_deliveries WHERE state='pending'").get().n === 3);
  const { trash } = w.deliveries;
  const { pending } = trash.threadFiles(conversation, "personal", false);
  assert.deepEqual(pending.map(file => file.name).sort(), ["dropped.pdf", "kept.pdf", "raced.pdf"]);
  w.gone.add(thread);
  const chosen = name => pending.filter(file => file.name === name);
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", { pending: chosen("dropped.pdf") }, false), { deleted: 1, kept: 0 });
  w.storageAway = false;
  w.startOutbox();
  await w.outbox.wake();
  await until(() => w.kept() === 0);
  assert.deepEqual(w.lib.items("*").map(row => row.name).sort(), ["kept.pdf", "raced.pdf"]);
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", { pending: chosen("raced.pdf") }, false), { deleted: 1, kept: 0 });
  assert.deepEqual(w.lib.items("*").map(row => row.name), ["kept.pdf"]);
  assert.deepEqual(trash.list("personal").map(row => row.name).sort(), ["dropped.pdf", "raced.pdf"]);
  // A change that never reached the home before its document went away has nobody left to decide about it.
  const [{ id, revisionId }] = w.lib.items("*");
  w.homeAway = true;
  w.outbox.close();
  w.startOutbox();
  await w.capture("operation-4", "later", { itemId: id, baseRevisionId: revisionId });
  trash.remove("personal", { id, revisionId });
  w.homeAway = false;
  await w.outbox.wake();
  await until(() => w.kept() === 0);
  assert.deepEqual(w.lib.items("*"), []);
});

test("keeping a reused attachment preserves the selected version and deletion covers both copies", async t => {
  const w = world(t);
  await w.capture("first-doc", "one", { attachmentId: "original" });
  const { itemId, revisionId } = (await w.settled("first-doc")).fileRef;
  await w.capture("next-doc", "two", { itemId, baseRevisionId: revisionId });
  const latest = await w.settled("next-doc");
  const selected = { reuseItemId: itemId, reuseRevisionId: revisionId, attachmentId: "selected" };
  await w.capture("sent-again", "one", selected);
  const resent = await w.settled("sent-again");
  assert.equal(resent.fileRef.revisionId, revisionId);
  await w.capture("another-handoff", "one", { attachmentId: "selected" });
  assert.deepEqual((await w.settled("another-handoff")).fileRef, resent.fileRef);
  await w.outbox.keep("selected", { name: "Quote.pdf", mime: "application/pdf" }, me, ["one"]);
  await until(() => w.kept() === 0);
  assert.equal(w.rows().length, 2);
  assert.equal(w.deliveries.trash.threadFiles(conversation, "personal", false).files.length, 1);
  await w.capture("wrong-revision", "two", { ...selected, reuseRevisionId: latest.fileRef.revisionId });
  assert.equal((await w.settled("wrong-revision", "failed")).reason, "reused");
  w.deliveries.trash.remove("personal", { id: itemId, revisionId: latest.fileRef.revisionId });
  for (const id of ["original", "selected"]) assert.ok(w.lib.fileHidden("laptop", id));
});

test("an attachment handed over twice is one document", async t => {
  const w = world(t);
  await w.capture("operation-1", "photo", { name: "IMG.jpg", mime: "image/jpeg", attachmentId: "thread-1-photo" });
  await w.settled("operation-1");
  const keep = body => w.outbox.keep("thread-1-photo", { name: "IMG.jpg", mime: "image/jpeg" }, me, (function* () { if (!body) throw new Error("Read again."); yield Buffer.from(body); })());
  await keep("photo");
  await until(() => w.kept() === 0);
  assert.equal(w.rows().length, 1);
  await keep();
  await assert.rejects(w.outbox.keep("../x", { name: "a", mime: "b/c" }, me, []), { status: 400 });
});

test("a waiting file for another Space stays, before and after it arrives", async t => {
  const w = world(t);
  w.db.exec("INSERT INTO lib_spaces(id, name, parentId, storageHostId, storageRootId) VALUES ('kata-roof', 'Roof', 'personal', 'nas', 'bulk')");
  w.storageAway = true;
  await w.capture("operation-roof", "roof", { name: "roof.pdf", space: "kata-roof" });
  await w.capture("operation-here", "here", { name: "here.pdf" });
  const rows = () => w.db.prepare("SELECT key, state, input->>'name' name FROM lib_deliveries ORDER BY name").all();
  await until(() => rows().length === 2);
  const { trash } = w.deliveries, [here, roof] = rows();
  assert.deepEqual(trash.threadFiles(conversation, "personal", false), { files: [], pending: [{ delivery: here.key, name: "here.pdf" }], kept: 1 });
  // A client that names it anyway changes nothing, while it waits and once it is there.
  const forced = { pending: [{ delivery: roof.key }] };
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", forced, false), { deleted: 0, kept: 1 });
  assert.deepEqual(rows().map(row => row.state), ["pending", "pending"]);
  w.storageAway = false;
  await w.outbox.wake();
  await until(() => w.kept() === 0);
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", forced, false), { deleted: 0, kept: 1 });
  const [item] = w.lib.items("*").filter(row => row.name === "roof.pdf");
  const { id, revisionId, spaceId } = item;
  assert.equal(spaceId, "kata-roof");
  assert.deepEqual(trash.deleteThreadFiles(conversation, "personal", { files: [{ id, revisionId, spaceId }] }, false), { deleted: 0, kept: 1 });
  assert.deepEqual(trash.list("*"), []);
});

test("an attachment deleted while it waited does not come back under another operation", async t => {
  const w = world(t);
  await w.capture("operation-1", "one", { name: "doc.pdf" });
  const { fileRef: { itemId, revisionId } } = await w.settled("operation-1");
  w.storageAway = true;
  await w.capture("operation-new", "photo", { name: "IMG.jpg", attachmentId: "thread-1-photo" });
  await w.capture("operation-change", "two", { name: "doc.pdf", itemId, baseRevisionId: revisionId, attachmentId: "thread-1-change" });
  await until(() => w.db.prepare("SELECT count(*) n FROM lib_deliveries WHERE state='pending'").get().n === 2);
  const review = w.deliveries.trash.threadFiles(conversation, "personal", false);
  assert.deepEqual([review.files.length, review.pending.map(file => file.name)], [1, ["IMG.jpg"]]);
  assert.deepEqual(w.deliveries.trash.deleteThreadFiles(conversation, "personal", review, false), { deleted: 2, kept: 0 });
  w.storageAway = false;
  w.startHome();
  for (const [operationId, attachmentId, body] of [["import-photo", "thread-1-photo", "photo"], ["import-change", "thread-1-change", "two"]]) {
    const again = await w.deliveries.call({ op: "begin", environmentId: "laptop", threadId: "other", operationId, attachmentId, name: "x", mime: "a/b", size: body.length, sha256: sha(body) });
    assert.deepEqual([again.state, again.reason], ["failed", "deleted"]);
  }
  await w.outbox.wake();
  await until(() => w.kept() === 0);
  assert.deepEqual(w.lib.items("*"), []);
  const [photo] = w.deliveries.trash.list("personal").filter(row => row.name === "IMG.jpg");
  w.deliveries.trash.restore("personal", { id: photo.id });
  assert.deepEqual(await w.deliveries.bytes(w.lib.item("personal", photo.id)), Buffer.from("photo"));
});

// The folder can be on the home itself or on another computer.
for (const local of [true, false]) test(`a copy in a folder and its original keep their own content (${local ? "home" : "storage host"})`, async t => {
  const w = world(t, { local }), { copies, history } = w.deliveries;
  const space = w.lib.space("personal"), ref = { id: space.id, name: space.name, folderName: space.folderName, storageRootId: "bulk" };
  const folder = local ? w.lib.spaceFiles : w.fromLaptop, at = local ? space : ref;
  const sent = Buffer.concat([randomBytes(2 * 1024 * 1024), Buffer.from("sent")]), edited = Buffer.from("edited in Word");
  const docx = { name: "Umowa.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  await w.capture("message-1", sent, docx);
  const original = await w.settled("message-1"), { itemId: id, revisionId } = original.fileRef;
  if (!local) await folder.ensureSpace(ref);
  await folder.mkdir(at, "Dom");
  const save = (operationId, more) => copies.copy("personal", { operationId, id, revisionId, folder: "Dom", ...more });

  const [first, again] = await Promise.all([save("copy-0001"), save("copy-0001")]);
  assert.deepEqual(again, first);
  assert.deepEqual(await save("copy-0001"), first);
  assert.equal(first.path, "Dom/Umowa.docx");
  // A taken name is never replaced, whatever its case.
  await folder.write(at, "Dom/UMOWA (2).docx", { text: "somebody else's" });
  const second = await save("copy-0002");
  assert.equal(second.path, "Dom/Umowa (3).docx");
  await assert.rejects(save("copy-0003", { folder: "../Dom" }), { status: 400 });
  await assert.rejects(save("copy-0003", { folder: "Nowhere" }), { status: 404 });

  // Word writes straight to the disk.
  const disk = path => join(local ? w.lib.spaceFiles.resolveSpaceDir(space).spaceDir : join(w.dir, "Spaces", fs.readdirSync(join(w.dir, "Spaces"))[0]), path);
  assert.ok(fs.readFileSync(disk(first.path)).equals(sent));
  fs.writeFileSync(disk(first.path), edited);
  assert.ok((await bytesOf(w, original)).equals(sent));
  const now = await folder.stat(at, first.path), row = (await copies.list("personal")).find(copy => copy.itemId === first.itemId);
  assert.equal(now.itemId, first.itemId);
  assert.notEqual(now.revisionId, row.revisionId);
  assert.deepEqual(row.source, { id, revisionId, version: 1, name: "Umowa.docx", currentRevisionId: revisionId });

  const use = { operationId: "use-00001", itemId: first.itemId, revisionId: now.revisionId, baseRevisionId: revisionId };
  await assert.rejects(copies.use("personal", { ...use, revisionId: row.revisionId }), { status: 409 });
  await assert.rejects(copies.use("personal", { ...use, baseRevisionId: first.revisionId }), { status: 409 });
  const answer = await copies.use("personal", use), [added] = answer.files;
  assert.deepEqual(await copies.use("personal", use), answer);
  assert.deepEqual([added.itemId, added.version, added.name], [id, 2, "Umowa.docx"]);
  assert.ok((await bytesOf(w, added)).equals(edited));
  // The message still opens what was sent, and the copy stays.
  assert.ok((await bytesOf(w, original)).equals(sent));
  assert.ok(fs.readFileSync(disk(first.path)).equals(edited));

  const known = async () => (await copies.list("personal")).find(copy => copy.itemId === first.itemId);
  // Opening a copy gives the same bytes a new revision in the folder.
  const readAgain = async () => { await folder.read(at, first.path); return (await folder.stat(at, first.path)).revisionId; };
  const opened = await readAgain(), same2 = await known();
  assert.deepEqual([same2.revisionId, same2.source.version], [opened, 2]);

  history.undo("personal", { id: answer.correction.id });
  // It is a changed copy of what was sent again, and can be added once more.
  const again2 = await known();
  assert.notEqual(again2.revisionId, opened);
  assert.equal(again2.source.revisionId, revisionId);
  const later = await copies.use("personal", { ...use, operationId: "use-00003", revisionId: opened });
  assert.ok((await bytesOf(w, later.files[0])).equals(edited));
  history.undo("personal", { id: later.correction.id });
  assert.equal(w.lib.item("personal", id).revisionId, revisionId);
  assert.ok((await bytesOf(w, added)).equals(edited));

  // The person lists an edited copy, opens it to check it, and only then adds it.
  fs.writeFileSync(disk(first.path), "edited again!!");
  const listed = (await folder.stat(at, first.path)).revisionId;
  assert.notEqual(listed, (await known()).revisionId);
  assert.notEqual(await readAgain(), listed);
  const checked = await copies.use("personal", { ...use, operationId: "use-00004", revisionId: listed });
  assert.equal(String(await bytesOf(w, checked.files[0])), "edited again!!");
  history.undo("personal", { id: checked.correction.id });
  // Content that nobody saw is still refused, also with the same size.
  fs.writeFileSync(disk(first.path), "edited unseen!");
  await assert.rejects(copies.use("personal", { ...use, operationId: "use-00005", revisionId: listed }), { status: 409 });
  fs.writeFileSync(disk(first.path), edited);

  // A sync client can touch a file without changing it.
  const touched = new Date(Date.now() - 60_000);
  fs.utimesSync(disk(second.path), touched, touched);
  // An unchanged copy has nothing to add.
  const same = (await copies.list("personal")).find(copy => copy.itemId === second.itemId);
  assert.equal(same.revisionId, (await folder.stat(at, second.path)).revisionId);
  const none = await copies.use("personal", { operationId: "use-00002", itemId: second.itemId, revisionId: same.revisionId, baseRevisionId: revisionId });
  assert.equal(none.correction, undefined);

  w.deliveries.trash.remove("personal", { id, revisionId });
  assert.ok((await copies.list("personal")).every(copy => !copy.source));
  assert.ok(fs.readFileSync(disk(first.path)).equals(edited));
  await assert.rejects(save("copy-0004"), { status: 404 });
});

test("a version is never copied into the folder of a Space with other readers", async t => {
  const w = world(t, { local: true });
  await w.capture("message-1", Buffer.from("private"));
  const { fileRef } = await w.settled("message-1");
  const other = w.lib.createSpace({ name: "Club" });
  assert.ok(w.lib.version(other.id, fileRef.itemId, fileRef.revisionId), "the other Space can read it");
  await assert.rejects(w.deliveries.copies.copy(other.id, { operationId: "copy-0001", id: fileRef.itemId, revisionId: fileRef.revisionId }), { status: 404 });
});

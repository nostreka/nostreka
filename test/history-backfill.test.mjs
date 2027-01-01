// SPDX-License-Identifier: MPL-2.0
// Tet-side historical backfill: active non-backup archived/imported conversations,
// Tet job/notice copies, explicit HTML chains, interruption/restart idempotency,
// offline storage recovery, blocked->unblocked rerun, mid-commit revocation,
// deduplication with Seszat deliveries, and privacy-safe aggregate counts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const rows = globalThis.backfillThreads = {};
registerHooks({
  resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
    ? {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(`
          export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
            const state = { phase: "connected", environmentId, generation: 1, serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
            return {
              async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
              async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
              async rpc() { throw new Error("Not in this test."); },
              threads: { async list() { return structuredClone(globalThis.backfillThreads[environmentId] ?? []); }, async *subscribeList() {}, async *subscribe() {} },
            };
          }`),
      }
    : next(name, context),
});

const { serveStorage, storageClient } = await import("../build/seszat/shared/storage-protocol.mjs");
const { createStorageStore } = await import("../build/seszat/storage/store.mjs");
const { createConversations } = await import("../build/seszat/tet/conversations.mjs");
const { eventTimes } = await import("../build/seszat/tet/backup-read.mjs");
const { createDeliveries } = await import("../build/seszat/tet/deliveries.mjs");
const { createHistoryBackfill } = await import("../build/seszat/tet/history-backfill.mjs");
const { createFileSearch } = await import("../build/seszat/tet/file-search.mjs");
const { createLibrary } = await import("../build/seszat/tet/library.mjs");
const { createMatters } = await import("../build/seszat/tet/matters.mjs");
const { createHome } = await import("../build/seszat/tet/service.mjs");

const tempRoot = fs.mkdtempSync(join(tmpdir(), "nostreka-backfill-"));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

const sha = data => createHash("sha256").update(data).digest("hex");
const b64 = data => Buffer.from(data).toString("base64");
const offline = () => { throw Object.assign(new Error("Offline."), { status: 503 }); };
const until = async check => {
  for (let i = 0; i < 600; i++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out.");
};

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

function world(t, { remoteNas = false, batchSize = 2 } = {}) {
  const dir = fs.mkdtempSync(join(tempRoot, "world-"));
  for (const name of ["Spaces", "Library", "HomeLibrary", "tet"]) fs.mkdirSync(join(dir, name));
  const root = name => ({ id: "library", path: join(dir, name), stagingDir: join(dir, name + "-staging") });
  const w = { dir, storageAway: false, beforeStore: null };

  const store = createStorageStore({
    home: join(dir, "nas"),
    hostId: "nas",
    name: "NAS",
    storageRoots: [{ id: "bulk", path: join(dir, "Spaces"), stagingDir: join(dir, "Spaces-staging") }],
    libraryRoots: [root("Library")],
  });
  t.after(() => store.close());

  const [clientChan, serverChan] = channels();
  serveStorage(serverChan, store, { hostId: "nas", backupWriter: true });
  const nasClient = storageClient(clientChan);
  w.store = store;

  let db;
  w.open = () => {
    w.backfill?.interrupt();
    w.lib?.spaceFiles?.close();
    db?.close();
    db = new DatabaseSync(join(dir, "tet/tet.sqlite"));
    w.db = db;
    w.lib = createLibrary(db, undefined, {
      storage: {
        tetDir: join(dir, "tet"),
        localHostId: "home",
        nostrekaHome: null,
        seszatHome: null,
        libraryRoots: [root("HomeLibrary")],
      },
    });
    if (remoteNas) {
      db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='bulk' WHERE id='personal'").run();
    }
    const homeStub = { environmentId: "home" };
    w.conversations = createConversations(db, {
      lib: w.lib, catalog: {}, hosts: new Map(), home: homeStub, memory: {}, changed: () => {},
    });
    w.matters = createMatters(db, {
      home: homeStub, quietHours: {}, backgroundWork: () => false, integrations: { list: () => [] },
      updateWake: () => {}, changed: () => {}, lookup: () => {}, taskReviews: {}, recent: () => [],
      settings: {}, jobResult: async () => ({ status: "unknown" }), respondJob: async () => {},
      jobInSpace: () => null, recoverJob: async () => {}, taskHost: () => null, taskBrief: () => "",
      startTask: async () => {}, control: () => {}, deliver: async () => {}, storeFiles: async () => {},
      forgetFiles: () => {}, startEvent: async () => {}, eventResult: async () => {}, allowed: () => true,
      readable: () => true, contact: () => null,
    });
    const storage = {
      call: (hostId, run) => {
        if (w.storageAway) offline();
        return run({
          ...nasClient,
          libraryStore: async uploadId => {
            const res = await nasClient.libraryStore(uploadId);
            await w.beforeStore?.(uploadId);
            return res;
          },
        });
      },
    };
    if (!remoteNas) {
      const origStore = w.lib.spaceFiles.library.store;
      w.lib.spaceFiles.library.store = async uploadId => {
        const res = await origStore(uploadId);
        await w.beforeStore?.(uploadId);
        return res;
      };
    }
    w.deliveries = createDeliveries(db, {
      rootId: "library",
      lib: w.lib,
      storage,
      resolve: (caller, space) => w.lib.space(space ?? "personal"),
      rootOf: ({ environmentId, threadId }) => JSON.stringify({ source: "seszat", environmentId, threadId }),
    });
    w.backfill = createHistoryBackfill(db, {
      homeEnvironmentId: "home",
      lib: w.lib,
      deliveries: w.deliveries,
      storage,
      batchSize,
      retryMs: 60_000,
      eventTimes: async threadId => w.eventTimes?.(threadId),
    });
    const search = createFileSearch(db, { lib: w.lib, storage, deliveries: w.deliveries, readers: new Map() });
    w.search = (query, thread) => search(() => ({ reader: "personal", spaces: [w.lib.space("personal")], visible: () => true }),
      { query, thread }, t.signal);
  };
  w.open();
  t.after(async () => {
    await w.backfill?.close();
    w.lib?.spaceFiles?.close();
    db?.close();
  });

  w.deliveredItems = (space = "personal") => w.lib.items(space, space).filter(row => row.stored);
  return w;
}

test("excludes backup sources, preserves explicit HTML chains, no name guessing, untouched messages and saved statements", async t => {
  const w = world(t);
  const archivedSpace = w.lib.createSpace({ name: "Old Project" });
  w.lib.updateSpace(archivedSpace.id, { archived: true });

  // Backup source MUST be excluded completely in SQL.
  w.lib.importConversation({
    source: "backup",
    environmentId: "laptop",
    threadId: "backup-ignored",
    title: "Backup thread",
    messages: [{
      id: "b1",
      role: "user",
      author: "Kacper",
      createdAt: "2026-09-01T10:00:00Z",
      text: "From backup",
      files: [{ id: "bf1", name: "backup.pdf", mime: "application/pdf", base64: b64("never-import") }],
    }],
  }, { spaceId: "personal" });

  // Archived chat with: PDF attachment, plain URL in text, missing attachment, and two separate files with the same name.
  const chatRef = { source: "chatgpt", environmentId: "export", threadId: "chat-1" };
  w.lib.importConversation({
    ...chatRef,
    title: "Shelter notes",
    archived: true,
    messages: [
      {
        id: "m1",
        role: "user",
        author: "Kacper",
        createdAt: "2026-10-01T10:00:00Z",
        text: "Check https://example.com/plain.pdf and ~/keep/secret.txt",
        files: [
          { id: "f-pdf", name: "Quote.pdf", mime: "application/pdf", base64: b64("pdf-v1") },
          { id: "f-missing", name: "Gone.pdf", mime: "application/pdf", missing: true },
        ],
      },
      {
        id: "m2",
        role: "assistant",
        author: "Assistant",
        createdAt: "2026-10-01T10:05:00Z",
        text: "Here is another file with the same name.",
        files: [
          { id: "f-same-name", name: "Quote.pdf", mime: "application/pdf", base64: b64("pdf-unrelated") },
        ],
      },
    ],
  }, { spaceId: archivedSpace.id });

  // Save a proof + statement separately before backfill; it must keep its exact ID, revisionId and statement.
  const savedProof = w.lib.save(archivedSpace.id, {
    fileRef: { ...chatRef, messageId: "m1", fileId: "f-pdf" },
    statementRef: { ...chatRef, messageId: "m1" },
  });

  // Tet archive conversation with explicit HTML version chain (v1 -> v2).
  const htmlRef = { source: "tet", environmentId: "home", threadId: "html-thread" };
  w.lib.importConversation({
    ...htmlRef,
    title: "Vallejo HTML",
    messages: [
      {
        id: "h1",
        role: "assistant",
        author: "Assistant",
        createdAt: "2026-11-01T10:00:00Z",
        text: "Version 1",
        files: [{ id: "html-a1", name: "Compare.html", mime: "text/html", base64: b64("<h1>v1</h1>") }],
      },
      {
        id: "h2",
        role: "assistant",
        author: "Assistant",
        createdAt: "2026-11-01T10:05:00Z",
        text: "Version 2",
        files: [{ id: "html-a2", name: "Compare.html", mime: "text/html", base64: b64("<h1>v2</h1>") }],
      },
    ],
  }, { spaceId: "personal" });

  const setChain = (msgId, fileId, version) => {
    const row = w.db.prepare("SELECT seq, body FROM lib_messages WHERE thread=? AND id=?").get(JSON.stringify(htmlRef), msgId);
    const body = JSON.parse(row.body);
    body.files[0].fileId = fileId;
    body.files[0].version = version;
    w.db.prepare("UPDATE lib_messages SET body=? WHERE seq=?").run(JSON.stringify(body), row.seq);
  };
  setChain("h1", "doc-vallejo", 1);
  setChain("h2", "doc-vallejo", 2);

  const beforeBodies = w.db.prepare("SELECT seq, body FROM lib_messages ORDER BY seq").all();

  const st = await w.backfill.runOnce();
  assert.equal(st.state, "complete");
  // Backup file is excluded completely -> total is 5 (not 6).
  assert.deepEqual(st.counts, { total: 5, imported: 4, pending: 0, unavailable: 1, denied: 0, deleted: 0 });

  // Historical messages were not rewritten.
  const afterBodies = w.db.prepare("SELECT seq, body FROM lib_messages ORDER BY seq").all();
  assert.deepEqual(afterBodies, beforeBodies);

  // Saved proof + statement remain intact with identical ID and revisionId.
  const proofAfter = w.lib.item(archivedSpace.id, savedProof.id, savedProof.revisionId);
  assert.equal(proofAfter.statement.text, "Check https://example.com/plain.pdf and ~/keep/secret.txt");

  // Same-name files in archivedSpace stayed two separate documents (no guessing by name).
  const archivedDelivered = w.deliveredItems(archivedSpace.id);
  assert.equal(archivedDelivered.length, 2);
  assert.notEqual(archivedDelivered[0].id, archivedDelivered[1].id);

  // Explicit HTML chain created ONE document with 2 versions (v1 -> v2); backup file was not imported.
  const personalDelivered = w.deliveredItems("personal");
  assert.equal(personalDelivered.length, 1);
  const versions = w.lib.versions("personal", personalDelivered[0].id);
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map(v => v.version), [2, 1]);
  assert.equal((await w.deliveries.bytes(versions[1])).toString(), "<h1>v1</h1>");
  assert.equal((await w.deliveries.bytes(versions[0])).toString(), "<h1>v2</h1>");

  const again = async () => {
    const { imported, deleted } = (await w.backfill.runOnce()).counts;
    assert.deepEqual({ imported, deleted }, { imported: 4, deleted: 0 });
  };
  const { id, revisionId } = versions[0];
  const history = w.deliveries.history;
  const split = history.separate("personal", { id, revisionId, operationId: "split-html" });
  await again();
  history.undo("personal", { id: split.correction.id });
  await again();
  assert.deepEqual(w.lib.versions("personal", id).map(row => row.revisionId), versions.map(row => row.revisionId));
  const [from, into] = archivedDelivered;
  const merge = history.merge(archivedSpace.id, { id: from.id, revisionId: from.revisionId,
    intoId: into.id, intoRevisionId: into.revisionId, operationId: "merge-photos" });
  await again();
  history.undo(archivedSpace.id, { id: merge.correction.id });
  await again();
  assert.equal(w.deliveredItems(archivedSpace.id).length, 2);

  // An arriving third version follows the second into its new document.
  const moved = history.separate("personal", { id, revisionId, operationId: "split-again" });
  w.lib.importConversation({ ...htmlRef, title: "Vallejo HTML", messages: [{
    id: "h3", role: "assistant", author: "Assistant", createdAt: "2026-11-01T10:10:00Z", text: "Version 3",
    files: [{ id: "html-a3", name: "Compare.html", mime: "text/html", base64: b64("<h1>v3</h1>") }],
  }] }, { reconcile: false });
  setChain("h3", "doc-vallejo", 3);
  assert.equal((await w.backfill.runOnce()).counts.imported, 5);
  assert.equal(w.lib.versions("personal", id).length, 1);
  const continued = w.lib.versions("personal", moved.files[0].itemId);
  assert.equal(continued.length, 2);
  assert.equal(continued[1].revisionId, revisionId);
  assert.equal(String(await w.deliveries.bytes(continued[0])), "<h1>v3</h1>");
});

test("imported files have the day of their message, also those imported before, and keep their identity", async t => {
  const w = world(t);
  w.lib.importConversation({ source: "chatgpt", environmentId: "export", threadId: "days", title: "Days", messages: [3, 1].map(day => ({
    id: "m" + day, role: "user", author: "You", createdAt: `2026-10-0${day}T10:00:00Z`, text: "",
    files: [{ id: "f" + day, name: `day-${day}.pdf`, mime: "application/pdf", base64: b64("day " + day) }],
  })) });
  const listed = async () => (await w.search("")).items.map(row => [row.name, row.updatedAt]);
  const expected = [["day-3.pdf", "2026-10-03T10:00:00.000Z"], ["day-1.pdf", "2026-10-01T10:00:00.000Z"]];
  await w.backfill.runOnce();
  assert.deepEqual(await listed(), expected);

  // What the earlier import left: the day it ran.
  const before = w.deliveredItems();
  w.db.exec("UPDATE lib_revisions SET data=json_set(data, '$.createdAt', '2027-01-01T11:20:00.000Z')");
  w.open();
  await w.backfill.runOnce();
  assert.deepEqual(await listed(), expected);
  assert.deepEqual(w.deliveredItems(), before);
});

test("archive deliveries find the exact message even when file IDs repeat and forget deleted sources", async t => {
  const w = world(t);
  const ref = { source: "chatgpt", environmentId: "export:1", threadId: "rain" };
  w.lib.importConversation({ ...ref, title: "Weather", messages: ["ulewa", "sun"].map((text, i) => ({
    id: "m" + i, role: "user", author: "You", createdAt: "2026-10-01T10:00:00Z", text,
    files: [{ id: "same", name: i ? "other.jpg" : "IMG_4821.jpg", mime: "image/jpeg", base64: b64(text) }],
  })) });
  await w.backfill.runOnce();
  w.open();
  const message = { ...ref, messageId: "m0" };
  const page = await w.search("ulewa");
  assert.equal(page.incomplete, false);
  assert.deepEqual(page.items.map(row => [row.name, row.match.ref]), [["IMG_4821.jpg", message]]);
  assert.deepEqual((await w.search("ulewa", ref)).items, page.items);
  assert.equal((await w.search("", ref)).items.length, 2);
  w.lib.remove(message);
  assert.deepEqual((await w.search("ulewa")).items, []);
  assert.deepEqual((await w.search("IMG", ref)).items, []);
  assert.equal((await w.search("IMG")).items[0].revisionId, page.items[0].revisionId);
});

test("a Tet archive post can lose access while the imported file stays in Personal", async t => {
  const w = world(t);
  const ref = { source: "tet", environmentId: "home", threadId: "tet-archive" };
  const hidden = w.lib.createSpace({ name: "Secret", seesOthers: false, visibleToOthers: false });
  const post = spaceId => w.lib.importConversation({ ...ref, title: "Tet", messages: [{
    id: "question", role: "user", author: "You", createdAt: "2026-10-01T10:00:00Z", text: "ulewa", post: { spaceId },
    files: [{ id: "photo", name: "IMG_4821.jpg", mime: "image/jpeg", base64: b64("photo") }],
  }] });
  post("personal");
  await w.backfill.runOnce();
  assert.equal((await w.search("ulewa", ref)).items.length, 1);
  w.lib.setLookupOff(null, true);
  assert.deepEqual((await w.search("ulewa")).items, []);
  assert.deepEqual((await w.search("", ref)).items, []);
  w.lib.setLookupOff(null, false);
  post(hidden.id);
  assert.deepEqual((await w.search("ulewa")).items, []);
  assert.deepEqual((await w.search("", ref)).items, []);
  assert.equal((await w.search("IMG")).items.length, 1);
});

test("interrupting twice and repeating after app restart imports every permitted file exactly once", async t => {
  const w = world(t, { batchSize: 1 });
  const ref = { source: "chatgpt", environmentId: "export", threadId: "multi" };
  w.lib.importConversation({
    ...ref,
    title: "Five files",
    messages: [1, 2, 3, 4, 5].map(n => ({
      id: `m-${n}`,
      role: "user",
      author: "Kacper",
      createdAt: `2026-10-0${n}T10:00:00Z`,
      text: `File ${n}`,
      files: [{ id: `f-${n}`, name: `doc-${n}.txt`, mime: "text/plain", base64: b64(`body-${n}`) }],
    })),
  }, { spaceId: "personal" });

  const s1 = await w.backfill.runOnce({ maxItems: 2 });
  assert.equal(s1.state, "paused");
  assert.deepEqual(s1.counts, { total: 5, imported: 2, pending: 3, unavailable: 0, denied: 0, deleted: 0 });
  assert.equal(w.deliveredItems().length, 2);

  w.open();
  const s2 = await w.backfill.runOnce({ maxItems: 2 });
  assert.equal(s2.state, "paused");
  assert.deepEqual(s2.counts, { total: 5, imported: 4, pending: 1, unavailable: 0, denied: 0, deleted: 0 });
  assert.equal(w.deliveredItems().length, 4);

  w.open();
  const s3 = await w.backfill.runOnce();
  assert.equal(s3.state, "complete");
  assert.deepEqual(s3.counts, { total: 5, imported: 5, pending: 0, unavailable: 0, denied: 0, deleted: 0 });
  assert.equal(w.deliveredItems().length, 5);

  // App upgrade clearing backfill progress table: lib_deliveries guarantees zero duplicates.
  w.db.exec("DELETE FROM lib_backfill_items");
  w.open();
  const s4 = await w.backfill.runOnce();
  assert.equal(s4.state, "complete");
  assert.deepEqual(s4.counts, { total: 5, imported: 5, pending: 0, unavailable: 0, denied: 0, deleted: 0 });
  assert.equal(w.deliveredItems().length, 5);
});

test("offline storage host stays pending and finishes automatically when it returns", async t => {
  const w = world(t, { remoteNas: true });
  w.lib.importConversation({
    source: "chatgpt",
    environmentId: "export",
    threadId: "nas-chat",
    title: "Remote storage",
    messages: [{
      id: "m1",
      role: "user",
      author: "Kacper",
      createdAt: "2026-10-01T10:00:00Z",
      text: "Stored on NAS",
      files: [{ id: "f1", name: "nas.pdf", mime: "application/pdf", base64: b64("nas-bytes") }],
    }],
  }, { spaceId: "personal" });

  w.storageAway = true;
  const paused = await w.backfill.runOnce();
  assert.equal(paused.state, "paused");
  assert.deepEqual(paused.counts, { total: 1, imported: 0, pending: 1, unavailable: 0, denied: 0, deleted: 0 });
  assert.deepEqual(paused.waitingHosts, ["nas"]);
  assert.equal(w.deliveredItems().length, 0);

  w.storageAway = false;
  w.backfill.wake();
  await until(() => w.backfill.status("*").state === "complete");
  const done = w.backfill.status("*");
  assert.deepEqual(done.counts, { total: 1, imported: 1, pending: 0, unavailable: 0, denied: 0, deleted: 0 });
  assert.deepEqual(done.waitingHosts, []);
  assert.equal(w.deliveredItems().length, 1);
});

test("permissions, hidden Spaces, restored Tet posts, deletion and privacy-safe counts", async t => {
  const w = world(t);
  const secret = w.lib.createSpace({ name: "Secret", seesOthers: false, visibleToOthers: false });

  // Active Tet archive with signed Secret post, unsigned message (denied while Secret is hidden), and deleted file.
  const tetRef = { source: "tet", environmentId: "home", threadId: "tet-archive-1" };
  w.lib.importConversation({
    ...tetRef,
    title: "Tet",
    messages: [
      {
        id: "p1",
        role: "user",
        author: "Kacper",
        createdAt: "2026-10-01T10:00:00Z",
        text: "Secret doc",
        post: { spaceId: secret.id },
        files: [{ id: "att-secret", name: "secret.pdf", mime: "application/pdf", base64: b64("top-secret") }],
      },
      {
        id: "p2",
        role: "assistant",
        author: "Tet",
        createdAt: "2026-10-01T10:01:00Z",
        text: "Unsigned reply",
        files: [{ id: "att-unsigned", name: "ambiguous.pdf", mime: "application/pdf", base64: b64("ambiguous") }],
      },
      {
        id: "p3",
        role: "user",
        author: "Kacper",
        createdAt: "2026-10-01T10:02:00Z",
        text: "Deleted earlier",
        post: { spaceId: "personal" },
        files: [{ id: "att-deleted", name: "removed.pdf", mime: "application/pdf", base64: b64("gone") }],
      },
    ],
  }, { spaceId: "personal" });

  // Mark att-deleted as removed via real lib API.
  w.lib.remove({ ...tetRef, messageId: "p3", fileId: "att-deleted" });

  const st = await w.backfill.runOnce();
  assert.deepEqual(st.counts, { total: 2, imported: 1, pending: 0, unavailable: 0, denied: 1, deleted: 0 });
  assert.equal(w.deliveredItems(secret.id).length, 1);
  assert.equal(w.deliveredItems("personal").length, 0);

  // Privacy: Space-scoped status for Personal never leaks Secret's counts, and status never logs names or bodies.
  assert.equal(w.backfill.status("personal").counts.imported, 0);
  const serialized = JSON.stringify(st);
  assert.ok(!serialized.includes("secret.pdf") && !serialized.includes("top-secret") && !serialized.includes("Secret doc"));

  // Delete the imported file and re-run backfill: it must never be resurrected.
  const [importedSecret] = w.deliveredItems(secret.id);
  w.deliveries.trash.remove(secret.id, { id: importedSecret.id, revisionId: importedSecret.revisionId });
  w.db.exec("DELETE FROM lib_backfill_items");
  const afterDelete = await w.backfill.runOnce();
  assert.equal(w.deliveredItems(secret.id).length, 0);
  assert.equal(afterDelete.counts.deleted, 1);
  assert.equal(afterDelete.counts.imported, 0);
});

test("mid-commit permission revocation blocks commit, and restoring access allows rerun to succeed", async t => {
  const w = world(t);
  const secret = w.lib.createSpace({ name: "Secret", seesOthers: false, visibleToOthers: false });

  const workerRef = { source: "seszat", environmentId: "laptop", threadId: "worker-1" };
  w.lib.assign(workerRef, "personal");
  w.db.prepare("INSERT INTO tet_matters(id, spaceId, kind, origin, data, status) VALUES ('m1','personal','job','{}',?,'delivered')")
    .run(JSON.stringify({ work: { ref: workerRef } }));
  w.conversations.storeFile("contact-1", "matter/m1/run1", {
    id: "worker-1-11111111-2222-3333-4444-555555555551-html", name: "report.html", mime: "text/html",
    version: 1, publishedHeight: 300, base64: b64("report-bytes"),
  }, workerRef);

  // Move worker thread to hidden Secret right after bytes are stored, before atomic commit.
  w.beforeStore = () => {
    w.db.prepare("UPDATE lib_threads SET spaceId=? WHERE key=?").run(secret.id, JSON.stringify(workerRef));
  };

  const blocked = await w.backfill.runOnce();
  assert.equal(blocked.counts.denied, 1);
  assert.equal(blocked.deliveries.pending, 0);
  assert.equal(blocked.counts.imported, 0);
  assert.equal(w.deliveredItems("personal").length, 0);
  assert.equal(w.deliveredItems(secret.id).length, 0);

  // Unblock access (move worker thread back to Personal) and rerun: must now succeed once.
  w.beforeStore = null;
  w.db.prepare("UPDATE lib_threads SET spaceId='personal' WHERE key=?").run(JSON.stringify(workerRef));
  const unblocked = await w.backfill.runOnce();
  assert.equal(unblocked.state, "complete");
  assert.equal(unblocked.counts.imported, 1);
  assert.equal(unblocked.counts.denied, 0);
  assert.equal(w.deliveredItems("personal").length, 1);
});

test("tet_job_files deduplicates with Seszat deliveries in both orders and keeps integration notices distinct", async t => {
  const w = world(t);
  const workerRef = { source: "seszat", environmentId: "laptop", threadId: "worker-dup" };
  w.lib.assign(workerRef, "personal");
  w.db.prepare("INSERT INTO tet_matters(id, spaceId, kind, origin, data, status) VALUES ('m-dup','personal','job','{}',?,'delivered')")
    .run(JSON.stringify({ work: { ref: workerRef } }));

  // File A: only a verified first version can be imported from the cached copy.
  const firstId = "worker-dup-11111111-2222-3333-4444-555555555551-html";
  w.conversations.storeFile("contact-1", "matter/m-dup/r1", {
    id: firstId, name: "a.html", mime: "text/html", publishedHeight: 300, version: 1, base64: b64("bytes-A"),
  }, workerRef);

  // File B: Seszat delivers first, then Tet scans tet_job_files with the same attachmentId.
  const bBytes = Buffer.from("bytes-B");
  await w.deliveries.call({
    op: "begin", environmentId: "laptop", threadId: "worker-dup", operationId: "seszat-op-B",
    attachmentId: "att-B", name: "b.pdf", mime: "application/pdf", size: bBytes.length, sha256: sha(bBytes),
  });
  await w.deliveries.call({
    op: "chunk", environmentId: "laptop", threadId: "worker-dup", operationId: "seszat-op-B",
    offset: 0, base64: bBytes.toString("base64"),
  });
  const committedB = await w.deliveries.call({
    op: "commit", environmentId: "laptop", threadId: "worker-dup", operationId: "seszat-op-B",
  });
  assert.equal(committedB.state, "confirmed");
  w.conversations.storeFile("contact-1", "matter/m-dup/r2", {
    id: "att-B", name: "b.pdf", mime: "application/pdf", base64: bBytes.toString("base64"),
  }, workerRef);

  // Two integration notices that both use job-image-1: must stay two separate documents.
  w.conversations.storeNotice("personal", "contact-1", "integration/n1");
  w.conversations.storeNotice("personal", "contact-1", "integration/n2");
  w.conversations.storeFile("contact-1", "integration/n1", { id: "image-1", name: "cam-1.png", mime: "image/png", base64: b64("img-1") });
  w.conversations.storeFile("contact-1", "integration/n2", { id: "image-1", name: "cam-1.png", mime: "image/png", base64: b64("img-2") });

  const st = await w.backfill.runOnce();
  assert.equal(st.state, "complete");
  assert.equal(st.sources.job.imported, 2);
  assert.equal(st.sources.notice.imported, 2);
  assert.equal(w.deliveredItems("personal").length, 4);

  // Seszat sends att-A after Tet backfilled it: returns the exact same confirmed item, zero duplicate.
  const aBytes = Buffer.from("bytes-A");
  const replayA = await w.deliveries.call({
    op: "begin", environmentId: "laptop", threadId: "worker-dup", operationId: "seszat-op-A",
    attachmentId: firstId, name: "a.html", mime: "text/html", size: aBytes.length, sha256: sha(aBytes),
  });
  assert.equal(replayA.state, "confirmed");
  assert.equal(w.deliveredItems("personal").length, 4);
});

test("deleting, restoring and purging an imported file applies to its archived message", async t => {
  const w = world(t);
  const ref = { source: "chatgpt", environmentId: "export", threadId: "trash-chat" };
  // Both messages use the same file ID.
  w.lib.importConversation({
    ...ref, title: "Photos",
    messages: ["m1", "m2"].map((id, n) => ({
      id, role: "user", author: "Kacper", createdAt: `2026-10-0${n + 1}T10:00:00Z`, text: "Photo " + id,
      files: [{ id: "same", name: id + ".png", mime: "image/png", base64: b64("bytes-" + id) }],
    })),
  }, { spaceId: "personal" });
  assert.equal((await w.backfill.runOnce()).counts.imported, 2);

  const at = messageId => ({ ...ref, messageId, fileId: "same" });
  const shows = (m1, m2) => {
    for (const [id, shown] of [["m1", m1], ["m2", m2]]) {
      assert.equal(w.lib.spaceOf(at(id)), shown ? "personal" : null);
      assert.equal(w.lib.file("personal", at(id))?.base64 ?? null, shown ? b64("bytes-" + id) : null);
    }
    const names = [...m1 ? ["m1.png"] : [], ...m2 ? ["m2.png"] : []];
    const listed = messages => messages.flatMap(message => message.files.map(file => file.name));
    assert.deepEqual(listed(w.lib.page("personal", ref).messages), names);
    assert.deepEqual(listed(w.lib.open("personal", ref).messages), names);
    assert.equal(w.lib.search("personal", "m1.png", { thread: ref }).length, m1 ? 1 : 0);
    const [hit] = w.lib.search("personal", "Photo m1", { thread: ref });
    assert.deepEqual(listed([hit.message, ...hit.after]), names);
  };
  shows(true, true);

  const item = w.deliveredItems().find(row => row.name === "m1.png");
  const { trash } = w.deliveries;
  trash.remove("personal", { id: item.id, revisionId: item.revisionId });
  shows(false, true);
  trash.restore("personal", { id: item.id });
  shows(true, true);
  trash.remove("personal", { id: item.id, revisionId: item.revisionId });
  trash.purge("personal", { id: item.id });
  shows(false, true);
  await trash.sweep();
  w.open();
  shows(false, true);
});

test("an older notice image gets the time of its message after a repeated import", async t => {
  const w = world(t);
  for (const n of [1, 2]) {
    w.conversations.storeNotice("personal", "contact-1", "integration/n" + n);
    w.conversations.storeFile("contact-1", "integration/n" + n, { id: "image-1", name: `cam-${n}.png`, mime: "image/png", base64: b64("img-" + n) });
  }
  // The conversation cannot be read yet, as in an import by an earlier version.
  await w.backfill.runOnce();
  const before = w.deliveredItems();
  assert.ok(before.every(row => row.createdAt > "2026-12-31"));
  const day = "2026-10-03T08:00:00.000Z";
  let reads = 0;
  w.eventTimes = threadId => {
    assert.equal(threadId, "contact-1");
    reads++;
    return new Map([["integration/n1", day]]);
  };
  w.open();
  for (let i = 0; i < 2; i++) await w.backfill.runOnce();
  const after = w.deliveredItems();
  assert.deepEqual(after, before.map(row => row.name === "cam-1.png" ? { ...row, createdAt: day } : row));
  assert.equal(reads, 1);
  w.open();
  await w.backfill.runOnce();
  assert.deepEqual(w.deliveredItems(), after);

  // A conversation that stays unreadable is not asked forever.
  w.eventTimes = () => { reads++; throw new Error("gone"); };
  w.open();
  reads = 0;
  for (let i = 0; i < 5; i++) await w.backfill.runOnce();
  assert.equal(reads, 3);
});

test("a job result imported earlier gets the time its run was published", async t => {
  const w = world(t);
  const ref = { source: "seszat", environmentId: "laptop", threadId: "worker" };
  w.lib.assign(ref, "personal");
  const day = "2026-10-03T08:00:00.000Z";
  w.db.prepare("INSERT INTO tet_matters(id, spaceId, kind, origin, data, status) VALUES ('m1','personal','job','{}',?,'delivered')")
    .run(JSON.stringify({ work: { ref }, runs: [{ runId: "run0", delivered: true }, { runId: "run1", delivered: true, publishedAt: Date.parse(day) }] }));
  for (const run of ["run0", "run1"]) w.conversations.storeFile("contact-1", "matter/m1/" + run, {
    id: `worker-11111111-2222-3333-4444-55555555555${run.at(-1)}-html`, name: run + ".html", mime: "text/html", publishedHeight: 300, version: 1, base64: b64(run),
  }, ref);
  w.eventTimes = () => assert.fail("Only notices need the conversation.");
  await w.backfill.runOnce();
  const imported = "2027-01-01T11:20:00.000Z";
  w.db.prepare("UPDATE lib_revisions SET data=json_set(data, '$.createdAt', ?)").run(imported);
  const before = w.deliveredItems();
  assert.equal(before.length, 2);
  for (let i = 0; i < 2; i++) {
    w.open();
    await w.backfill.runOnce();
    assert.deepEqual(w.deliveredItems(), before.map(row => row.name === "run1.html" ? { ...row, createdAt: day } : row));
  }
});

test("the time of a notice is found on an older page of Tet's own conversation only", async t => {
  const notice = (eventId, createdAt, agentId = "tet") => ({ id: eventId, role: "system", text: "Camera", createdAt, attachments: [], applicationEvent: { agentId, eventId } });
  const thread = { id: "tet" };
  const host = { environmentId: "home", ready: true, client: {
    getState: () => ({ phase: "connected", environmentId: "home", generation: 1 }),
    getSessionState: () => ({ authenticated: true, scopes: ["orchestration:read"] }), getDescriptor: () => ({ environmentId: "home" }),
    threads: {
      getSnapshot: () => ({ projection: { thread, turnItems: [], visibleTurnItems: [], runs: [], messages: [notice("integration/new", "2026-12-02T08:00:00.000Z")] },
        historyCursor: "older", hasMoreHistory: true }),
      getHistoryPage: () => ({ items: [], hasMoreHistory: false,
        messages: [notice("integration/old", new Date("2026-10-03T08:00:00.000Z")), notice("integration/other", "2026-10-01T08:00:00.000Z", "other")] }),
    } } };
  assert.deepEqual([...await eventTimes(host, "tet", t.signal)].sort(),
    [["integration/new", "2026-12-02T08:00:00.000Z"], ["integration/old", "2026-10-03T08:00:00.000Z"]]);
  thread.ownerSubject = "someone-else";
  await assert.rejects(eventTimes(host, "tet", t.signal), { status: 403 });
});

test("deleting, restoring and purging one notice image leaves another notice with the same ID", async t => {
  const w = world(t);
  for (const n of [1, 2]) {
    w.conversations.storeNotice("personal", "contact-1", "integration/n" + n);
    w.conversations.storeFile("contact-1", "integration/n" + n, { id: "image-1", name: `cam-${n}.png`, mime: "image/png", base64: b64("img-" + n) });
  }
  w.lib.assign({ source: "seszat", environmentId: "home", threadId: "contact-1" }, "personal");
  assert.equal((await w.backfill.runOnce()).sources.notice.imported, 2);

  const events = ["integration/n1", "integration/n2"];
  const shows = (...expected) => {
    for (const s of ["personal", undefined]) {
      assert.deepEqual(w.conversations.jobFiles("contact-1", events, s).map(file => file.eventId), expected);
      for (const [n, eventId] of events.entries()) {
        const read = () => w.conversations.jobFile("contact-1", eventId, "job-image-1", s);
        if (expected.includes(eventId)) assert.equal(read().base64, b64("img-" + (n + 1)));
        else assert.throws(read, { status: 404 });
      }
    }
  };
  shows(...events);

  const item = w.deliveredItems().find(row => row.name === "cam-1.png");
  const { trash } = w.deliveries;
  trash.remove("personal", { id: item.id, revisionId: item.revisionId });
  shows(events[1]);
  trash.restore("personal", { id: item.id });
  shows(...events);
  trash.remove("personal", { id: item.id, revisionId: item.revisionId });
  trash.purge("personal", { id: item.id });
  shows(events[1]);
  await trash.sweep();
  w.open();
  shows(events[1]);
});

test("createHome keeps backfill off when library is unconfigured, enforces Tet contact post Spaces, and exposes status", async t => {
  const dir = fs.mkdtempSync(join(tempRoot, "home-"));
  for (const name of ["Library", "tet-off", "tet-on"]) fs.mkdirSync(join(dir, name));
  rows.home = [{ id: "tet-thread", title: "Tet", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", modelSelection: {}, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "tet-thread" } }];
  rows.home.push({ ...rows.home[0], id: "archive", archivedAt: rows.home[0].createdAt },
    { ...rows.home[0], id: "foreign", ownerSubject: "someone-else" });
  const hostSpec = { environmentId: "home", name: "home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x" } };

  // 1. Disabled by default without config.library.
  const homeOff = createHome(join(dir, "tet-off/tet.sqlite"), { owner: "local:home", homeEnvironmentId: "home", hosts: [hostSpec] }, () => {});
  t.after(() => homeOff.close());
  assert.deepEqual(await homeOff.call("libraryBackfillStatus", "personal", {}, t.signal, true), { enabled: false });
  assert.equal(homeOff.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lib_backfill_items'").get(), undefined);

  // 2. Enabled with config.library.
  const homeOn = createHome(join(dir, "tet-on/tet.sqlite"), {
    owner: "local:home",
    homeEnvironmentId: "home",
    library: { rootId: "library" },
    libraryRoots: [{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }],
    hosts: [hostSpec],
  }, () => {});
  t.after(() => homeOn.close());

  const secret = await homeOn.call("createSpace", "personal", { name: "Secret" }, t.signal, true);
  await homeOn.call("editSpace", secret.id, { ...secret, seesOthers: false, visibleToOthers: false }, t.signal, true);

  homeOn.db.prepare("INSERT OR REPLACE INTO tet_contact(id, threadId) VALUES (1, 'tet-thread')").run();
  homeOn.db.prepare("INSERT INTO tet_posts(commandId, spaceId, kind, threadId, messageId, delivered) VALUES ('cmd-1', ?, 'tet', 'tet-thread', 'msg-secret', 1)").run(secret.id);

  // Delivery on Tet contact thread WITHOUT messageId must be refused (never widen to Personal).
  const body = Buffer.from("contact-secret");
  const deniedNoMsg = await homeOn.call("spaceFilesDelivery", "personal", {
    op: "begin", environmentId: "home", threadId: "tet-thread", operationId: "op-contact-1", historyId: "old-id", attachmentId: "old-id",
    name: "note.pdf", mime: "application/pdf", size: body.length, sha256: sha(body),
  }, t.signal, true);
  assert.equal(deniedNoMsg.state, "failed");
  assert.equal(deniedNoMsg.reason, "access");

  // Delivery WITH messageId resolves to Secret (and refuses if caller asks for Personal).
  const wrongSpace = await homeOn.call("spaceFilesDelivery", "personal", {
    op: "begin", environmentId: "home", threadId: "tet-thread", messageId: "msg-secret", space: "personal",
    operationId: "op-contact-2", name: "note.pdf", mime: "application/pdf", size: body.length, sha256: sha(body),
  }, t.signal, true);
  assert.equal(wrongSpace.state, "failed");
  assert.equal(wrongSpace.reason, "access");

  const okBegin = await homeOn.call("spaceFilesDelivery", "personal", {
    op: "begin", environmentId: "home", threadId: "tet-thread", messageId: "msg-secret",
    operationId: "op-contact-3", attachmentId: "att-contact-1", name: "note.pdf", mime: "application/pdf", size: body.length, sha256: sha(body),
  }, t.signal, true);
  assert.equal(okBegin.state, "pending");
  await homeOn.call("spaceFilesDelivery", "personal", {
    op: "chunk", environmentId: "home", threadId: "tet-thread", operationId: "op-contact-3",
    offset: 0, base64: body.toString("base64"),
  }, t.signal, true);
  const okCommit = await homeOn.call("spaceFilesDelivery", "personal", {
    op: "commit", environmentId: "home", threadId: "tet-thread", messageId: "msg-secret", operationId: "op-contact-3",
  }, t.signal, true);
  assert.equal(okCommit.state, "confirmed");
  assert.equal(okCommit.fileRef.spaceId, secret.id);

  // Backfill requires an owned source, even if a stale Space assignment exists.
  const source = { environmentId: "home", messageId: "old", attachmentId: "old-id", historyId: "old-id",
    name: "photo.jpg", mime: "image/jpeg", size: body.length, sha256: sha(body) };
  const upload = (threadId, op, extra = {}) => homeOn.call("spaceFilesDelivery", "personal", {
    ...source, op, threadId, operationId: "history-" + threadId, ...extra,
  }, t.signal, true);
  assert.equal((await upload("foreign", "begin")).reason, "access");
  assert.equal((await upload("archive", "begin")).state, "pending");
  await upload("archive", "chunk", { offset: 0, base64: body.toString("base64") });
  const removed = { source: "seszat", environmentId: "home", threadId: "archive", messageId: "old", fileId: "old-id" };
  homeOn.db.prepare("INSERT INTO lib_removed VALUES (?)").run(JSON.stringify(removed));
  assert.equal((await upload("archive", "commit")).reason, "access");

  // Owner status works; non-owner is refused.
  const status = await homeOn.call("libraryBackfillStatus", "personal", {}, t.signal, true);
  assert.equal(status.enabled, true);
  assert.equal(status.deliveries.confirmed, 1);
  await assert.rejects(homeOn.call("libraryBackfillStatus", "personal", {}, t.signal, false), { status: 403 });
});

async function pendingWorkerTrash(t) {
  const w = world(t, { remoteNas: true });
  const ref = { source: "seszat", environmentId: "laptop", threadId: "worker" };
  w.lib.assign(ref, "personal");
  w.db.prepare("INSERT INTO tet_matters(id, spaceId, kind, origin, data, status) VALUES ('m1','personal','job','{}',?,'delivered')")
    .run(JSON.stringify({ work: { ref } }));
  const file = { id: "worker-11111111-2222-3333-4444-555555555551-html", name: "report.html", mime: "text/html", publishedHeight: 300, version: 1, base64: b64("original") };
  w.conversations.storeFile("contact-1", "matter/m1/run1", file, ref);
  w.storageAway = true;
  await w.backfill.runOnce();
  const { trash } = w.deliveries;
  const { pending } = trash.threadFiles(ref, "personal", false);
  assert.deepEqual(pending.map(row => row.name), ["report.html"]);
  assert.deepEqual(trash.deleteThreadFiles(ref, "personal", { pending }, false), { deleted: 1, kept: 0 });
  return { w, ref, file, trash };
}

test("a worker copy selected during an outage finishes only into the trash and can be restored", async t => {
  const { w, ref, file, trash } = await pendingWorkerTrash(t);
  // A second source for the same attachment must not inherit the original operation's exception.
  w.conversations.storeFile("contact-1", "matter/m1/run2", file, ref);
  const waiting = await w.backfill.runOnce();
  assert.equal(waiting.counts.pending, 1);
  assert.equal(waiting.counts.deleted, 1);
  w.storageAway = false;
  const result = await w.backfill.runOnce();
  assert.equal(result.counts.deleted, 2);
  assert.deepEqual(w.deliveredItems(), []);
  const rows = trash.list("personal");
  assert.deepEqual(rows.map(row => row.name), ["report.html"]);
  trash.restore("personal", { id: rows[0].id });
  await w.backfill.runOnce();
  assert.equal(w.deliveredItems().length, 1);
  assert.deepEqual(await w.deliveries.bytes(w.lib.item("personal", rows[0].id)), Buffer.from("original"));
});

test("moving the worker out of reach still blocks an upload bound for the trash", async t => {
  const { w, ref, trash } = await pendingWorkerTrash(t);
  const secret = w.lib.createSpace({ name: "Secret", seesOthers: false, visibleToOthers: false });
  w.beforeStore = () => w.db.prepare("UPDATE lib_threads SET spaceId=? WHERE key=?").run(secret.id, JSON.stringify(ref));
  w.storageAway = false;
  const result = await w.backfill.runOnce();
  assert.equal(result.counts.denied, 1);
  assert.deepEqual(trash.list("*"), []);
  assert.deepEqual(w.deliveredItems("*"), []);
});

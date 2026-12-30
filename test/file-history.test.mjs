// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";

const sha = text => createHash("sha256").update(text).digest("hex");
const rootKey = threadId => JSON.stringify({ source: "seszat", environmentId: "laptop", threadId });
const ref = threadId => ({ environmentId: "laptop", threadId });

// A home that stores its files itself.
function world(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-file-history-"));
  fs.mkdirSync(join(dir, "Library"));
  fs.mkdirSync(join(dir, "tet"));
  const db = new DatabaseSync(join(dir, "tet/tet.sqlite"));
  const w = { db, hidden: new Set() };
  w.start = () => {
    w.lib?.spaceFiles.close();
    w.lib = createLibrary(db, undefined, { storage: { tetDir: join(dir, "tet"), localHostId: "home", nostrekaHome: null, seszatHome: null,
      libraryRoots: [{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }] } });
    w.deliveries = createDeliveries(db, { rootId: "library", lib: w.lib, storage: {}, rootOf: ({ threadId }) => rootKey(threadId),
      resolve: (_, space) => w.hidden.has(space ?? "personal") ? null : w.lib.space(space ?? "personal") });
    w.history = w.deliveries.history;
  };
  w.start();
  t.after(() => { w.lib.spaceFiles.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  w.call = (op, operationId, p = {}, threadId = "thread-1") => w.deliveries.call({ op, environmentId: "laptop", threadId, operationId, ...p });
  w.begin = (operationId, body, p = {}, threadId) => w.call("begin", operationId, { name: "Quote.pdf", mime: "application/pdf", size: body.length, sha256: sha(body), ...p }, threadId);
  w.finish = async (operationId, body, threadId) => {
    await w.call("chunk", operationId, { offset: 0, base64: Buffer.from(body).toString("base64") }, threadId);
    return w.call("commit", operationId, {}, threadId);
  };
  w.put = async (operationId, body, p, threadId) => {
    const answer = await w.begin(operationId, body, p, threadId);
    if (answer.state !== "pending") return answer;
    return answer.upload.offset < body.length ? w.finish(operationId, body, threadId) : w.call("commit", operationId, {}, threadId);
  };
  // What a message opens: the address it was sent with, and nothing else.
  w.opens = async ({ fileRef: { itemId, revisionId } }) => {
    const { fileRef } = await w.call("read", undefined, { itemId, revisionId }, "reader");
    assert.equal(fileRef.revisionId, revisionId);
    assert.equal(w.lib.version("personal", itemId, revisionId).revisionId, revisionId);
    assert.equal(w.lib.readHit("personal", { source: "library", environmentId: "home", threadId: itemId, messageId: revisionId }, {}).item.revisionId, revisionId);
    return String(await w.deliveries.bytes(w.lib.item("personal", itemId, revisionId)));
  };
  w.versions = id => w.history.list("personal", { id }).versions.map(row => [row.version, row.current]);
  w.stored = () => fs.readdirSync(join(dir, "Library/files")).sort();
  return w;
}
const base = ({ fileRef }) => ({ itemId: fileRef.itemId, baseRevisionId: fileRef.revisionId });
const state = w => w.db.prepare("SELECT seq, id, revisionId, spaceId, data, words, saveKey FROM lib_revisions ORDER BY seq").all();

async function series(w) {
  const one = await w.put("deliver-1", "one", { attachmentId: "photo-1" });
  const two = await w.put("deliver-2", "two", base(one));
  const three = await w.put("deliver-3", "three", base(two));
  return [one, two, three];
}

test("a separated version keeps every old address, and undo puts all back exactly", async t => {
  const w = world(t);
  const sent = await series(w), [one, two, three] = sent, id = one.fileRef.itemId, before = state(w);
  const opens = async () => assert.deepEqual(await Promise.all(sent.map(w.opens)), ["one", "two", "three"]);
  const request = { operationId: "separate-1", id, revisionId: three.fileRef.revisionId };
  const answer = w.history.separate("personal", request);
  const own = answer.files[0].itemId;
  assert.deepEqual(answer.files.map(file => [file.itemId === id, file.version, file.fileRef.revisionId]), [[false, 1, three.fileRef.revisionId], [true, 2, two.fileRef.revisionId]]);
  assert.deepEqual(w.lib.items("personal").map(row => row.id).sort(), [id, own].sort());
  await opens();
  w.start();
  await opens();
  // A lost answer asked for again, and the first delivery repeated by its computer, change nothing.
  assert.deepEqual(w.history.separate("personal", request), answer);
  assert.throws(() => w.history.separate("personal", { ...request, revisionId: two.fileRef.revisionId }), { status: 409 });
  assert.throws(() => w.history.separate("personal", { ...request, operationId: "separate-2" }), { status: 409 });
  assert.throws(() => w.history.separate("personal", { operationId: "separate-3", id: own, revisionId: three.fileRef.revisionId }), { status: 409 });
  const again = await w.put("deliver-3", "three", base(two));
  assert.deepEqual([again.fileRef.itemId, again.version], [own, 1]);
  assert.deepEqual(w.history.list("personal", { id, revisionId: three.fileRef.revisionId }).itemId, own);
  const selected = { reuseItemId: id, reuseRevisionId: three.fileRef.revisionId, sha256: sha("three"), size: 5, attachmentId: "selected" };
  assert.equal((await w.call("reuse", "select-old", selected)).fileRef.itemId, own);
  assert.equal((await w.call("reuse", "select-again", selected)).fileRef.itemId, own);
  const [{ canUndo }] = w.history.list("personal", { id }).corrections;
  assert.equal(canUndo, true);
  const undone = w.history.undo("personal", { id: "separate-1" });
  assert.equal(undone.correction.undone, true);
  assert.deepEqual(w.history.undo("personal", { id: "separate-1" }), undone);
  assert.deepEqual(state(w), before);
  await opens();
  // An address handed out in the meantime opens the same version too.
  assert.equal(await w.opens({ fileRef: { ...three.fileRef, itemId: own } }), "three");
  assert.equal(w.lib.item("personal", own), null);
  assert.deepEqual(w.history.list("personal", { id }).corrections, []);
});

test("a change follows the version it started from, and a number is never given out twice", async t => {
  const w = world(t);
  const [one, two, three] = await series(w), id = one.fileRef.itemId;
  // It is on its way while the person separates the version it started from.
  await w.begin("deliver-4", "three b", base(three));
  const own = w.history.separate("personal", { operationId: "separate-1", id, revisionId: three.fileRef.revisionId }).files[0].itemId;
  const four = await w.finish("deliver-4", "three b");
  assert.deepEqual([four.fileRef.itemId, four.version], [own, 2]);
  assert.equal((await w.put("deliver-5", "two b", base(two))).version, 4);
  // The separated document has a later version, so the person decides again instead of an undo that would guess.
  assert.throws(() => w.history.undo("personal", { id: "separate-1" }), { status: 409 });
  assert.equal(w.history.list("personal", { id }).corrections[0].canUndo, false);
  const stale = await w.put("deliver-6", "three c", base(three));
  assert.deepEqual([stale.reason, stale.itemId, stale.currentRevisionId], ["conflict", own, four.fileRef.revisionId]);
});

test("merged documents share one history, old addresses lead there, and undo parts them", async t => {
  const w = world(t);
  const [one, two, three] = await series(w), into = one.fileRef.itemId;
  const x = await w.put("deliver-x", "x", { name: "Quote (1).pdf" }), y = await w.put("deliver-y", "y", base(x)), id = x.fileRef.itemId;
  const sent = [one, two, three, x, y], before = state(w);
  const request = { operationId: "merge-one", id, revisionId: y.fileRef.revisionId, intoId: into, intoRevisionId: three.fileRef.revisionId };
  assert.throws(() => w.history.merge("personal", { ...request, revisionId: x.fileRef.revisionId }), { status: 409 });
  assert.throws(() => w.history.merge("personal", { ...request, intoRevisionId: two.fileRef.revisionId }), { status: 409 });
  assert.throws(() => w.history.merge("personal", { ...request, intoId: id }), { status: 409 });
  assert.deepEqual(state(w), before);
  const { files } = w.history.merge("personal", request);
  assert.deepEqual(files.map(file => [file.itemId, file.version, file.name, file.fileRef.revisionId]), [[into, 5, "Quote.pdf", y.fileRef.revisionId]]);
  assert.deepEqual(w.versions(into), [[5, true], [4, false], [3, false], [2, false], [1, false]]);
  assert.deepEqual(await Promise.all(sent.map(w.opens)), ["one", "two", "three", "x", "y"]);
  // Somebody who only knows the merged document gets the one it is part of now.
  assert.equal(w.lib.item("personal", id).id, into);
  assert.equal(w.history.list("personal", { id }).itemId, into);
  w.history.undo("personal", { id: "merge-one" });
  assert.deepEqual(state(w), before);
  assert.equal(w.lib.item("personal", id).id, id);
  assert.deepEqual(await Promise.all(sent.map(w.opens)), ["one", "two", "three", "x", "y"]);
  // The person can keep the other one current. The versions get the numbers they had there before.
  w.history.merge("personal", { ...request, operationId: "merge-two", currentRevisionId: three.fileRef.revisionId });
  assert.deepEqual(w.versions(into), [[5, false], [4, false], [3, true], [2, false], [1, false]]);
  assert.equal((await w.put("deliver-4", "four", base(three))).version, 6);
  assert.throws(() => w.history.undo("personal", { id: "merge-two" }), { status: 409 });
});

test("choosing the current version adds none, restoring adds one, and both can be taken back in turn", async t => {
  const w = world(t);
  const sent = await series(w), [one, two, three] = sent, id = one.fileRef.itemId, before = state(w);
  // The search index refers to rows like this in the real home.
  w.db.exec("CREATE TABLE vectors(revision INTEGER UNIQUE REFERENCES lib_revisions(seq) ON DELETE CASCADE)");
  w.db.exec("INSERT INTO vectors SELECT seq FROM lib_revisions");
  const [first, , last] = sent.map(answer => answer.fileRef.revisionId);
  const choice = { operationId: "choose-one", id, revisionId: first, baseRevisionId: last };
  assert.equal(w.history.choose("personal", choice).files[0].fileRef.revisionId, first);
  assert.deepEqual(w.versions(id), [[3, false], [2, false], [1, true]]);
  assert.equal((await w.opens(three)), "three");
  assert.throws(() => w.history.choose("personal", { ...choice, operationId: "choose-two" }), { status: 409 });
  // An agent that still has version 3 in hand learns about the choice.
  assert.equal((await w.put("deliver-9", "new", base(three))).currentRevisionId, first);
  const request = { operationId: "restore-one", id, revisionId: two.fileRef.revisionId, baseRevisionId: first };
  const answer = w.history.restore("personal", request), [restored] = answer.files;
  assert.equal(restored.version, 4);
  assert.deepEqual(w.history.restore("personal", request), answer);
  assert.equal(await w.opens(restored), "two");
  assert.deepEqual(w.versions(id), [[4, true], [3, false], [2, false], [1, false]]);
  // The same content again is not a new version.
  assert.deepEqual(w.history.restore("personal", { ...request, operationId: "restore-two", baseRevisionId: restored.fileRef.revisionId }).files[0], restored);
  assert.throws(() => w.history.undo("personal", { id: "choose-one" }), { status: 409 });
  w.history.undo("personal", { id: "restore-one" });
  assert.deepEqual(w.versions(id), [[4, false], [3, false], [2, false], [1, true]]);
  assert.equal(await w.opens(restored), "two");
  w.history.undo("personal", { id: "choose-one" });
  assert.deepEqual(state(w).filter(row => row.revisionId !== restored.fileRef.revisionId), before);
  assert.equal(w.lib.items("personal")[0].revisionId, last);
  assert.equal((await w.put("deliver-5", "five", base(three))).version, 5);
});

test("the trash takes the document as corrected, and content goes only with its last version", async t => {
  const w = world(t);
  const [one, two, three] = await series(w), id = one.fileRef.itemId;
  const hidden = () => w.lib.fileHidden("laptop", "photo-1");
  const own = w.history.separate("personal", { operationId: "separate-1", id, revisionId: one.fileRef.revisionId }).files[0].itemId;
  w.deliveries.trash.remove("personal", { id, revisionId: three.fileRef.revisionId });
  assert.equal(hidden(), false);
  assert.throws(() => w.history.undo("personal", { id: "separate-1" }), { status: 409 });
  await assert.rejects(w.opens(two), { status: 404 });
  assert.equal(await w.opens(one), "one");
  w.deliveries.trash.restore("personal", { id });
  w.deliveries.trash.remove("personal", { id: own, revisionId: one.fileRef.revisionId });
  assert.equal(hidden(), true);
  await assert.rejects(w.opens(one), { status: 404 });
  assert.equal((await w.put("deliver-1", "one", { attachmentId: "photo-1" })).reason, "deleted");
  assert.throws(() => w.history.list("personal", { id: own }), { status: 404 });
  w.deliveries.trash.purge("personal", { id: own });
  await w.deliveries.sweep();
  assert.deepEqual(w.stored(), [sha("two"), sha("three")].sort());
  assert.equal((await w.put("deliver-1", "one", { attachmentId: "photo-1" })).reason, "deleted");
  // A restored version alone keeps the content of the one it came from, and frees it in the end.
  const [restored] = w.history.restore("personal", { operationId: "restore-one", id, revisionId: two.fileRef.revisionId, baseRevisionId: three.fileRef.revisionId }).files;
  const [apart] = w.history.separate("personal", { operationId: "separate-2", id, revisionId: restored.fileRef.revisionId }).files;
  w.deliveries.trash.remove("personal", { id, revisionId: three.fileRef.revisionId });
  w.deliveries.trash.purge("personal", { id });
  await w.deliveries.sweep();
  assert.deepEqual(w.stored(), [sha("two")]);
  assert.equal(await w.opens(restored), "two");
  // A document deleted for good leads nowhere, although one of its versions lives on elsewhere.
  assert.equal(w.lib.item("personal", id), null);
  w.deliveries.trash.remove("personal", { id: apart.itemId, revisionId: restored.fileRef.revisionId });
  w.deliveries.trash.purge("personal", { id: apart.itemId });
  await w.deliveries.sweep();
  assert.deepEqual(w.stored(), []);
});

test("deleting a conversation counts deliveries and readers where the correction put them", async t => {
  const w = world(t);
  const mine = await w.put("deliver-1", "mine"), other = await w.put("deliver-2", "other", {}, "thread-2");
  const listed = threadId => w.deliveries.trash.threadFiles(ref(threadId), "personal", false).files.map(file => file.id);
  const [a, b] = [mine, other].map(answer => answer.fileRef.itemId);
  assert.deepEqual([listed("thread-1"), listed("thread-2")], [[a], [b]]);
  w.history.merge("personal", { operationId: "merge-one", id: b, revisionId: other.fileRef.revisionId, intoId: a, intoRevisionId: mine.fileRef.revisionId });
  assert.deepEqual([listed("thread-1"), listed("thread-2")], [[], []]);
  w.history.undo("personal", { id: "merge-one" });
  assert.deepEqual([listed("thread-1"), listed("thread-2")], [[a], [b]]);
  // A change that another conversation began under the old address still counts for the document it will reach.
  w.history.merge("personal", { operationId: "merge-two", id: b, revisionId: other.fileRef.revisionId, intoId: a, intoRevisionId: mine.fileRef.revisionId });
  const [{ itemId: own }] = w.history.separate("personal", { operationId: "separate-1", id: a, revisionId: mine.fileRef.revisionId }).files;
  assert.deepEqual(listed("thread-1"), [own]);
  await w.begin("deliver-3", "changed", base(mine), "thread-3");
  assert.deepEqual(listed("thread-1"), []);
  assert.deepEqual(listed("thread-2"), [a]);
});

test("a correction stays within one Space and shows nothing of a hidden one", async t => {
  const w = world(t);
  const [one, two, three] = await series(w), id = one.fileRef.itemId;
  const secret = w.lib.createSpace({ name: "Secret", visibleToOthers: false }).id;
  const own = w.history.separate("personal", { operationId: "separate-1", id, revisionId: one.fileRef.revisionId }).files[0].itemId;
  w.lib.move(own, secret, { commit: true });
  w.hidden.add(secret);
  // The old address follows the access of the Space where the version is now.
  await assert.rejects(w.opens(one), { status: 404 });
  assert.equal(w.lib.item("personal", id, one.fileRef.revisionId), null);
  assert.equal(w.lib.version("personal", id, one.fileRef.revisionId), undefined);
  assert.throws(() => w.history.list("personal", { id: own }), { status: 404 });
  assert.throws(() => w.history.list("personal", { id, revisionId: one.fileRef.revisionId }), { status: 404 });
  assert.equal(JSON.stringify(w.history.separate("personal", { operationId: "separate-1", id, revisionId: one.fileRef.revisionId })).includes(own), false);
  assert.equal(JSON.stringify(w.history.list("personal", { id })).includes(own), false);
  for (const reader of ["personal", "*"]) assert.throws(() => w.history.undo(reader, { id: "separate-1" }), { status: 409 });
  const request = { operationId: "merge-one", id: own, revisionId: one.fileRef.revisionId, intoId: id, intoRevisionId: three.fileRef.revisionId };
  assert.throws(() => w.history.merge("personal", request), { status: 404 });
  assert.throws(() => w.history.merge("*", request), { status: 409 });
  // An agent that names a Space gets only what is there.
  const read = space => w.call("read", undefined, { ...two.fileRef, space });
  assert.equal((await read("personal")).fileRef.itemId, id);
  await assert.rejects(read(secret), { status: 404 });
});

// SPDX-License-Identifier: MPL-2.0
// Deleting conversations on the real Tet home, with a stand-in for the computers that hold them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pdf } from "./fixtures/pdf.mjs";

const rows = globalThis.threadFilesRows = {};
registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
  ? { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
    export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
      const state = { phase: "connected", environmentId, generation: 1, serverConfig: { environment: { capabilities: { scopedThreadSearch: true } }, providers: [], settings: {} } };
      return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
        async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
        async rpc() { throw new Error("Not in this test."); },
        threads: {
          async search({ threadIds, query }) {
            if (globalThis.searchUnavailable) throw new Error("Offline");
            return { matches: (globalThis.searchMessages ?? []).filter(row => threadIds.includes(row.threadId) && row.text.includes(query)) };
          },
          async readMessageContext({ threadId, messageId }) {
            await globalThis.beforeFileContext?.();
            const target = globalThis.searchMessages.find(row => row.messageId === messageId);
            return { thread: { id: threadId }, target, before: target.before };
          },
          async list() { return structuredClone(globalThis.threadFilesRows[environmentId]); }, async *subscribeList() {}, async *subscribe() {} } };
    }`) } : next(name, context) });
const { createHome } = await import("../build/seszat/tet/service.mjs");
const { createAgentFilesBackend, handleAgentFilesHttp } = await import("../build/seszat/shared/agent-files.mjs");
const { createDeliveryOutbox } = await import("../build/seszat/shared/delivery-outbox.mjs");

const thread = (id, lineage = {}) => ({ id, title: id, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", modelSelection: {},
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id, ...lineage } });
const until = async check => { for (let i = 0; i < 800; i++) { const value = await check(); if (value) return value; await delay(10); } assert.fail("Timed out."); };

async function world(t, deliveryHost = "laptop", config = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-thread-files-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["Library", "tet"]) fs.mkdirSync(join(dir, name));
  rows.home = [];
  rows.laptop = [thread("talk"), thread("child", { parentThreadId: "talk", relationshipToParent: "subagent", rootThreadId: "talk" }),
    thread("grandchild", { parentThreadId: "child", relationshipToParent: "subagent", rootThreadId: "talk" }), thread("other"),
    { ...thread("delegated"), delegatedFrom: { environmentId: "home", threadId: "parent" } }];
  const host = environmentId => ({ environmentId, name: environmentId, url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x" } });
  const home = createHome(join(dir, "tet/tet.sqlite"), { owner: "local:home", homeEnvironmentId: "home", library: { rootId: "library" }, ...config,
    libraryRoots: [{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }], hosts: [host("home"), host("laptop")] }, () => {});
  t.after(() => home.close());
  const call = (method, params = {}, space = "personal") => home.call(method, space, params, t.signal, true);
  const link = { away: false };
  const openOutbox = () => {
    const outbox = createDeliveryOutbox({ dir: join(dir, "outbox"), storage: async () => assert.fail("The home stores these files."), firstRetryMs: 5,
      home: (params, signal) => {
        if (link.away || (link.storageAway && params.op === "chunk")) throw Object.assign(new Error("Offline."), { status: 503 });
        return link.intercept?.(params) ?? home.call("spaceFilesDelivery", "personal", { ...params, environmentId: deliveryHost }, signal ?? t.signal, true);
      } });
    t.after(() => outbox.close());
    return outbox;
  };
  const outbox = openOutbox();
  const deliver = async (id, threadId, body, input = {}, parentThreadId) => {
    const caller = { threadId, parentThreadId };
    await outbox.capture("operation-" + id, { name: id + ".pdf", mime: "application/pdf", ...input }, caller, [Buffer.from(body)]);
    return until(async () => { const status = await outbox.status("operation-" + id, caller); return status.state !== "pending" && status; });
  };
  const ref = threadId => ({ source: "seszat", environmentId: "laptop", threadId });
  await until(() => call("threadFiles", { ref: ref("talk") }).then(() => true, error => { if (error.status !== 503) throw error; }));
  const remove = (...ids) => { rows.laptop = rows.laptop.filter(row => !ids.includes(row.id)); };
  const names = async (space = "personal") => (await call("library", {}, space)).map(row => row.title).sort();
  return { dir, home, call, link, outbox, openOutbox, deliver, ref, remove, names };
}
const secret = async w => {
  const space = await w.call("createSpace", { name: "Secret" });
  await w.call("editSpace", { ...space, seesOthers: false, visibleToOthers: false }, space.id);
  w.home.db.prepare("INSERT OR REPLACE INTO lib_threads(key, spaceId, placedBy) VALUES (?, ?, 'person')").run(JSON.stringify(w.ref("talk")), space.id);
  return space.id;
};

test("the person reviews a conversation's files, deletes it and takes along only those files", async t => {
  const w = await world(t);
  await w.deliver("one", "talk", "1");
  await w.deliver("sub", "child", "2", {}, "talk");
  await w.deliver("elsewhere", "other", "3");
  const review = await w.call("threadFiles", { ref: w.ref("talk") });
  assert.deepEqual([review.files.map(file => file.name).sort(), review.kept], [["one.pdf", "sub.pdf"], 0]);
  // Nothing goes while the conversation is there, and a subagent is no conversation of its own.
  await assert.rejects(w.call("deleteThreadFiles", { ref: w.ref("talk"), ...review }), { status: 409 });
  await assert.rejects(w.call("threadFiles", { ref: w.ref("child") }), { status: 404 });
  await assert.rejects(w.home.call("threadFiles", "personal", { ref: w.ref("talk") }, t.signal, false), { status: 403 });
  // A client without this step only deletes the conversation.
  w.remove("talk", "child", "grandchild");
  assert.deepEqual(await w.names(), ["elsewhere.pdf", "one.pdf", "sub.pdf"]);
  assert.deepEqual(await w.call("deleteThreadFiles", { ref: w.ref("talk"), ...review }), { deleted: 2, kept: 0 });
  assert.deepEqual(await w.names(), ["elsewhere.pdf"]);
  const trash = await w.call("deletedFiles");
  assert.deepEqual(trash.map(file => file.name).sort(), ["one.pdf", "sub.pdf"]);
  await w.call("restoreFile", { id: trash.find(file => file.name === "one.pdf").id });
  await w.call("purgeFile", { id: trash.find(file => file.name === "sub.pdf").id });
  assert.deepEqual(await w.names(), ["elsewhere.pdf", "one.pdf"]);
  await until(() => fs.readdirSync(join(w.dir, "Library/files")).length === 2);
});

test("a live fork, also of a deleted fork, keeps the files of the conversation it came from", async t => {
  const w = await world(t);
  await w.deliver("one", "talk", "1");
  const fork = (id, parentThreadId) => thread(id, { parentThreadId, relationshipToParent: "fork", rootThreadId: "talk" });
  const review = await w.call("threadFiles", { ref: w.ref("talk") });
  rows.laptop.push(fork("fork", "talk"), fork("fork-2", "fork"));
  assert.deepEqual(await w.call("threadFiles", { ref: w.ref("talk") }), { files: [], pending: [], kept: 1 });
  w.remove("talk", "child", "grandchild", "fork");
  assert.deepEqual(await w.call("deleteThreadFiles", { ref: w.ref("talk"), ...review }), { deleted: 0, kept: 1 });
  w.remove("fork-2");
  assert.deepEqual(await w.call("deleteThreadFiles", { ref: w.ref("talk"), ...review }), { deleted: 1, kept: 0 });
});

test("files of a conversation deleted before they arrived stay in its Space and out of the others", async t => {
  const w = await world(t), space = await secret(w);
  // Handed over while the home could still tell the Space, and once more while it could not.
  await w.deliver("first", "talk", "1");
  const review = await w.call("threadFiles", { ref: w.ref("talk") });
  w.link.away = true;
  await w.outbox.capture("operation-late", { name: "late.pdf", mime: "a/b" }, { threadId: "talk" }, [Buffer.from("2")]);
  await w.outbox.capture("operation-nested", { name: "nested.pdf", mime: "a/b" }, { threadId: "grandchild", parentThreadId: "child" }, [Buffer.from("3")]);
  w.remove("talk", "child", "grandchild");
  await w.call("threadFiles", { ref: w.ref("other") });
  w.link.away = false;
  await w.outbox.wake();
  await until(async () => (await w.names(space)).length === 2);
  assert.deepEqual([await w.names(space), await w.names()], [["first.pdf", "late.pdf"], []]);
  assert.deepEqual(await w.call("deleteThreadFiles", { ref: w.ref("talk"), ...review }), { deleted: 1, kept: 0 });
  assert.deepEqual(await w.names(space), ["late.pdf"]);
  // Nothing says any more which conversation the nested subagent worked for, so its file waits instead of leaking.
  const nested = await until(async () => { const [entry] = await w.outbox.list({ threadId: "grandchild" }); return !entry || entry.state !== "pending" ? { entry } : null; });
  assert.ok(!nested.entry || nested.entry.reason === "access", JSON.stringify(nested));
  assert.deepEqual(await w.names(), []);
});

test("a deletion handover resumes after restart and puts selected files in the original Space’s trash", async t => {
  const w = await world(t), space = await secret(w), caller = { threadId: "talk" };
  const ref = w.ref("talk"), files = ["stay", "gone"].map(id => ({ name: id + ".pdf", mime: "application/pdf", attachmentId: id }));
  w.link.storageAway = true;
  for (const file of files) {
    await w.outbox.capture("history-" + file.attachmentId, { ...file, history: "1" }, caller, [Buffer.from(file.name)]);
  }
  const review = await until(async () => {
    const result = await w.call("threadFiles", { ref });
    return result.pending.length === 2 && result;
  });
  w.link.away = true;
  for (const file of files) await w.outbox.keep(file.attachmentId, file, caller, [Buffer.from(file.name)]);
  w.outbox.close();
  w.remove("talk", "child", "grandchild");
  const pending = review.pending.filter(row => row.name === "gone.pdf");
  assert.deepEqual(await w.call("deleteThreadFiles", { ref, pending }), { deleted: 1, kept: 0 });
  w.link.away = w.link.storageAway = false;
  const destinations = new Map();
  w.link.intercept = p => { if (p.op === "begin") destinations.set(p.attachmentId, p.spaceId); };
  const resumed = w.openOutbox();
  await resumed.wake();
  await until(async () => !(await resumed.list(caller)).length);
  assert.equal(destinations.get("stay"), space);
  assert.deepEqual([await w.names(space), await w.names()], [["stay.pdf"], []]);
  assert.equal((await resumed.status("history-gone", caller)).reason, "deleted");
  const [trashed] = await w.call("deletedFiles", {}, space);
  assert.equal(trashed.name, "gone.pdf");
  await w.call("restoreFile", { id: trashed.id }, space);
  assert.deepEqual(await w.names(space), ["gone.pdf", "stay.pdf"]);
});

test("a keep retries a failed history scan and ignores a late refusal from a running scan", async t => {
  const w = await world(t), caller = { threadId: "talk" };
  const late = Promise.withResolvers(), started = Promise.withResolvers();
  const refusal = { state: "failed", reason: "access" };
  w.link.intercept = p => {
    if (p.op !== "begin" || !p.historyId) return;
    if (p.historyId === "failed") return refusal;
    started.resolve();
    return late.promise;
  };
  for (const attachmentId of ["failed", "running"]) {
    const file = { attachmentId, name: attachmentId + ".pdf", mime: "application/pdf" };
    const id = "history-" + attachmentId;
    await w.outbox.capture(id, { ...file, history: "1" }, caller, [Buffer.from(attachmentId)]);
    if (attachmentId === "failed") await until(async () => (await w.outbox.status(id, caller)).state === "failed");
    else await started.promise;
    await w.outbox.keep(attachmentId, file, caller, [Buffer.from(attachmentId)]);
  }
  late.resolve(refusal);
  await until(async () => !(await w.outbox.list(caller)).length);
  assert.deepEqual(await w.names(), ["failed.pdf", "running.pdf"]);
});

test("Seszat hands over an attachment before deleting it and learns which ones the person deleted", async t => {
  const w = await world(t);
  const backend = createAgentFilesBackend({ deliveries: w.outbox, storage: async () => {}, callHome: async () => {} });
  const server = createServer((request, response) => void handleAgentFilesHttp(request, response, backend, {})).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = (path, init) => fetch(`http://127.0.0.1:${server.address().port}/v1/attachments${path}`, { ...init, headers: { "x-seszat-thread-id": "talk" } });
  const query = new URLSearchParams({ name: "Zażółć.pdf", mime: "application/pdf" });
  const put = () => ask(`/talk-1-pdf?${query}`, { method: "PUT", body: "photo" });
  w.link.away = true;
  assert.equal((await put()).status, 404);
  w.link.away = false;
  w.remove("talk", "child", "grandchild");
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await put()).json(), { kept: true });
  await until(async () => (await w.names()).length);
  const [{ id, revisionId }] = await w.call("library");
  assert.deepEqual(await (await ask("")).json(), { removed: [] });
  await w.call("deleteFile", { id, revisionId });
  assert.deepEqual(await (await ask("")).json(), { removed: ["talk-1-pdf"] });
  assert.equal((await ask("", { method: "PUT", body: "x" })).status, 405);
  assert.equal(createHash("sha256").update("photo").digest("hex"), fs.readdirSync(join(w.dir, "Library/files"))[0]);
});

test("OCR is identified in the search, Tet and agent reads and disappears with the original", async t => {
  const { createCanvas } = createRequire(new URL("../build/seszat/tet/", import.meta.url))("@napi-rs/canvas");
  const w = await world(t, "laptop", { documentSearch: true });
  const image = createCanvas(1200, 240), ctx = image.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, image.width, image.height);
  ctx.fillStyle = "black";
  ctx.font = "52px sans-serif";
  ctx.fillText("Termin rozprawy 15.03.2027", 45, 122);
  const bytes = image.toBuffer("image/png");
  const { fileRef } = await w.deliver("scan", "talk", bytes, { name: "scan.png", mime: "image/png" });
  const find = space => w.call("fileSearch", { query: "rozprawy", everywhere: true }, space);
  const result = await until(async () => { const page = await find(); return !page.content.pending && page; });
  assert.equal(result.content.ocrPages, 1);
  const [item] = result.items;
  assert.equal(item.revisionId, fileRef.revisionId);
  assert.deepEqual([item.match.page, item.match.ocr], [1, "uncertain"]);
  const address = { space: item.spaceId, collection: item.collection, itemId: item.itemId, revisionId: item.revisionId };
  const backend = createAgentFilesBackend({ callHome: (method, params, signal) =>
    w.home.call(method, "personal", { ...params, environmentId: "laptop" }, signal ?? t.signal, true) });
  const input = { ...address, ctx: { threadId: "other" }, signal: t.signal };
  assert.equal((await backend.readDocument(input)).base64, bytes.toString("base64"));
  const read = await backend.readDocument({ ...input, from: item.match.from });
  assert.match(read.text, /\[page 1, OCR uncertain\]\s+Termin rozprawy/);
  assert.match(read.note, /legal deadline/);
  const tet = { ...address, name: item.name, from: item.match.from };
  assert.equal((await w.call("agentReadFoundDocument", tet)).text, read.text);
  const hidden = await w.call("createSpace", { name: "Alone" });
  await w.call("editSpace", { ...hidden, seesOthers: false }, hidden.id);
  assert.deepEqual((await find(hidden.id)).content, { files: 0, searched: 0 });
  await assert.rejects(w.call("agentReadFoundDocument", tet, hidden.id), error => [403, 404].includes(error.status));
  await w.call("deleteFile", { id: item.itemId, revisionId: item.revisionId });
  assert.deepEqual((await find()).items, []);
  await assert.rejects(w.call("agentReadFoundDocument", tet), { status: 404 });
  await assert.rejects(backend.readDocument(input));
});

test("people, agents and Tet find a quotation and read its page, and another Space learns nothing", async t => {
  const w = await world(t, "laptop", { documentSearch: true });
  const { fileRef } = await w.deliver("quote", "talk", pdf("Intro", "Rafters cost 95"));
  const find = (space, everywhere) => w.call("fileSearch", { query: "cost 95", everywhere }, space);
  const page = await until(async () => { const found = await find(); return !found.content.pending && found; });
  const [{ match, ...item }] = page.items;
  assert.deepEqual([item.revisionId, match], [fileRef.revisionId, { kind: "content", text: "Rafters cost 95", page: 2, from: 2 }]);
  assert.deepEqual(await w.call("spaceFilesDelivery", { environmentId: "laptop", threadId: "other", op: "search", query: "cost 95" }), page);

  const backend = createAgentFilesBackend({ callHome: (method, params, signal) =>
    w.home.call(method, "personal", { ...params, environmentId: "laptop" }, signal ?? t.signal, true) });
  const address = { space: item.spaceId, collection: item.collection, itemId: item.itemId, revisionId: item.revisionId };
  const read = await backend.readDocument({ ...address, from: match.from, ctx: { threadId: "other" }, signal: t.signal });
  assert.deepEqual([read.text, read.pages, read.revisionId, read.isCurrent, read.base64], ["[page 2]\nRafters cost 95", 2, item.revisionId, true, undefined]);
  const tet = { ...address, name: item.name, from: match.from };
  assert.equal((await w.call("agentReadFoundDocument", tet)).text, read.text);
  await assert.rejects(w.home.call("agentReadFoundDocument", "personal", tet, t.signal, false), { status: 403 });

  const hidden = await w.call("createSpace", { name: "Alone" });
  await w.call("editSpace", { ...hidden, seesOthers: false }, hidden.id);
  assert.deepEqual((({ items, content }) => [items, content])(await find(hidden.id, true)), [[], { files: 0, searched: 0 }]);
  await assert.rejects(w.call("agentReadFoundDocument", tet, hidden.id), error => [403, 404].includes(error.status));
  // A document answers only under the Space that holds it, also when it moves while its bytes are read.
  const other = await w.call("createSpace", { name: "Other" });
  await assert.rejects(w.call("agentReadFoundDocument", { ...tet, space: other.id }), { status: 404 });
  const reading = w.call("agentReadFoundDocument", tet);
  const place = id => w.home.db.prepare("UPDATE lib_revisions SET spaceId=? WHERE id=?").run(id, item.itemId);
  place(other.id);
  await assert.rejects(reading, { status: 404 });
  place("personal");
  await w.call("deleteFile", { id: item.itemId, revisionId: item.revisionId });
  assert.deepEqual((await find()).items, []);
  await assert.rejects(w.call("agentReadFoundDocument", tet), { status: 404 });
  // Its text leaves the index without anybody searching again.
  const texts = () => { using index = new DatabaseSync(join(w.dir, "tet/document-text.sqlite"), { readOnly: true }); return index.prepare("SELECT count(*) n FROM parts").get().n; };
  await until(() => texts() === 0);
});

test("people and agents find the same exact photo by a live message, until the source disappears", async t => {
  const w = await world(t);
  const { fileRef } = await w.deliver("photo", "talk", "wet", { name: "IMG_4821.jpg", mime: "image/jpeg", attachmentId: "photo" });
  const { itemId: id, revisionId } = fileRef;
  globalThis.searchMessages = [
    { threadId: "talk", messageId: "wrong", text: "ulewa nie ta", attachments: [{ id: "another" }] },
    { threadId: "talk", messageId: "right", text: "Ale ulewa! ![IMG_4821.jpg](t3-context://v1/image/e40285db-be62-4a7d-8fa9-29e452857c3d) [map](https://example.org)", attachments: [{ id: "photo" }] },
  ];
  t.after(() => { delete globalThis.searchMessages; delete globalThis.beforeFileContext; delete globalThis.searchUnavailable; });
  const search = (query, params) => w.call("fileSearch", { query, ...params });
  const expected = await search("ulewa");
  assert.equal(expected.items.length, 1);
  assert.deepEqual((await search("e40285db")).items, []);
  assert.deepEqual(expected.items[0].match, { kind: "message", text: "Ale ulewa! IMG_4821.jpg [map](https://example.org)", ref: { ...w.ref("talk"), messageId: "right" } });
  assert.deepEqual(expected.items[0].fileRef, fileRef);
  assert.deepEqual(await w.call("spaceFilesDelivery", { environmentId: "laptop", threadId: "other", op: "search", query: "ulewa" }), expected);
  assert.deepEqual(await w.call("agentSearchDocuments", { query: "ulewa" }), expected);
  await assert.rejects(w.home.call("agentSearchDocuments", "personal", {}, t.signal, false), { status: 403 });
  assert.deepEqual((await search("ulewa", { visibleThreads: [] })).items, []);
  assert.deepEqual((await search("ulewa", { thread: w.ref("other") })).items, []);
  assert.deepEqual((await search("ulewa", { thread: w.ref("talk") })).items, expected.items);
  globalThis.searchUnavailable = true;
  const partial = await search("IMG");
  assert.equal(partial.items[0].revisionId, revisionId);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.gaps, [{ spaceId: "personal", source: "messages" }]);
  assert.deepEqual((await search("IMG", { visibleThreads: [] })).gaps, []);
  delete globalThis.searchUnavailable;
  globalThis.beforeFileContext = async () => w.call("conversationLookup", { ref: w.ref("talk"), off: true });
  assert.deepEqual((await search("ulewa")).items, []);
  delete globalThis.beforeFileContext;
  assert.deepEqual((await search("ulewa")).items, []);
  await w.call("conversationLookup", { ref: w.ref("talk"), off: false });
  globalThis.searchMessages.pop();
  assert.deepEqual((await search("ulewa")).items, []);
  assert.equal((await search("IMG")).items[0].revisionId, revisionId);
  const next = await w.deliver("photo2", "talk", "dry", { itemId: id, baseRevisionId: revisionId, name: "dom.jpg" });
  const previous = (await search("IMG")).items[0];
  assert.equal(previous.match.kind, "previousName");
  assert.equal(previous.fileRef.currentRevisionId, next.fileRef.revisionId);
  assert.equal(previous.revisionId, revisionId);
  // A device that found the message on a computer of its own only learns which versions it may see.
  const known = params => w.call("fileSearch", { visibleThreads: [], ...params }).then(page => page.items.map(item => item.revisionId));
  assert.deepEqual(await known({ revisionIds: [revisionId, "unknown"] }), [revisionId]);
  assert.deepEqual((await known({ revisionIds: [revisionId, next.fileRef.revisionId] })).sort(), [revisionId, next.fileRef.revisionId].sort());
  assert.deepEqual(await known({ revisionIds: [revisionId], query: "dom" }), []);
  await assert.rejects(known({ revisionIds: [revisionId], path: "" }), { status: 400 });
  const split = await w.call("separateFile", { id, revisionId, operationId: "correction-1" });
  const page = await search("", { limit: 1 });
  assert.equal(page.nextOffset, 1);
  const last = await search("", { limit: 1, offset: page.nextOffset });
  assert.equal(last.nextOffset, null);
  assert.notEqual(last.items[0].itemId, page.items[0].itemId);
  assert.equal((await w.call("fileHistory", { id, revisionId })).itemId, split.files[0].itemId);
  const read = () => w.call("openSaved", { id, versionId: revisionId });
  assert.equal((await read()).base64, Buffer.from("wet").toString("base64"));
  await w.call("undoFileCorrection", { id: split.correction.id });
  assert.equal((await read()).base64, Buffer.from("wet").toString("base64"));
  assert.equal((await w.call("fileHistory", { id })).versions.length, 2);
  await assert.rejects(w.home.call("chooseFileVersion", "personal", {}, t.signal, false), { status: 403 });
});

test("a new subagent never inherits Personal while its parent is unknown", async t => {
  const w = await world(t);
  const hidden = await secret(w);
  await w.deliver("private", "talk", "in the isolated Space");
  const { fileRef: { itemId, revisionId } } = await w.deliver("personal", "other", "not for the child");
  const read = (op, threadId = "new") => w.call("spaceFilesDelivery", {
    op, environmentId: "laptop", threadId, space: "personal", itemId, revisionId, offset: 0, length: 3,
  });
  assert.equal((await read("read", "other")).home, true);
  assert.equal((await read("readChunk", "other")).base64, Buffer.from("not").toString("base64"));
  const search = () => w.call("spaceFilesDelivery", { op: "search", environmentId: "laptop", threadId: "new", everywhere: true });
  const open = () => w.call("spaceFilesDelivery", { op: "openSaved", environmentId: "laptop", threadId: "new",
    space: "personal", itemId: "note", revisionId: "first" });
  await assert.rejects(search(), { status: 503 });
  await assert.rejects(open(), { status: 503 });
  await assert.rejects(read("read"), { status: 503 });
  await assert.rejects(read("readChunk"), { status: 503 });
  rows.laptop.push(thread("new", { parentThreadId: "talk", relationshipToParent: "subagent", rootThreadId: "talk" }));
  assert.deepEqual((await search()).items.map(row => [row.spaceId, row.name]), [[hidden, "private.pdf"]]);
  await assert.rejects(open(), { status: 403 });
  await assert.rejects(read("read"), { status: 404 });
  await assert.rejects(read("readChunk"), { status: 404 });

  // A known reader can also change Space while the home reads a chunk.
  const library = w.home.spaceFiles.library;
  const openFile = library.openFile;
  t.mock.method(library, "openFile", async (...args) => {
    const result = await openFile(...args);
    w.home.db.prepare("INSERT OR REPLACE INTO lib_threads(key, spaceId) VALUES (?, ?)").run(JSON.stringify(w.ref("other")), hidden);
    return result;
  });
  await assert.rejects(read("readChunk", "other"), { status: 404 });
  assert.equal(library.openFile.mock.callCount(), 1);
});

test("a Tet thread filter scopes the files independently of words in messages", async t => {
  const w = await world(t, "home");
  rows.home.push(thread("tet"), thread("elsewhere"));
  w.home.db.exec("INSERT INTO tet_contact VALUES (1,'tet')");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const first = await w.deliver("old", "tet", "one", { attachmentId: "first" });
  await w.deliver("new", "tet", "two", { attachmentId: "second", itemId: first.fileRef.itemId, baseRevisionId: first.fileRef.revisionId });
  await w.deliver("other", "elsewhere", "three");
  const names = async query => (await w.call("fileSearch", { thread: ref, query })).items.map(item => item.name);
  assert.deepEqual(await names(""), ["new.pdf"]);
  assert.deepEqual(await names("new"), ["new.pdf"]);
  assert.deepEqual(await names("old"), ["old.pdf"]);
  const saved = { id: "proof", revisionId: "proof-1", kind: "document", name: "proof.pdf", createdAt: new Date().toISOString(),
    fileRef: { ...ref, messageId: "reply", fileId: "receipt" }, statement: { text: "separately saved" } };
  w.home.db.prepare("INSERT INTO lib_revisions(id,revisionId,spaceId,data) VALUES (?,?,'personal',?)")
    .run(saved.id, saved.revisionId, JSON.stringify(saved));
  w.home.db.exec("INSERT INTO tet_posts VALUES ('cmd','personal','tet','tet','question',1)");
  globalThis.searchMessages = [{ threadId: "tet", messageId: "reply", role: "assistant", runId: "run", text: "Here it is",
    attachments: [{ id: "receipt" }], before: [{ role: "user", messageId: "question", runId: "run" }] }];
  t.after(() => { delete globalThis.searchMessages; });
  assert.deepEqual(await names("separately"), ["proof.pdf"]);
  assert.deepEqual(await names("proof"), ["proof.pdf"]);
  assert.deepEqual(await names("unrelated"), []);
  w.home.db.prepare("UPDATE tet_posts SET spaceId=? WHERE commandId='cmd'").run(await secret(w));
  assert.deepEqual(await names("proof"), []);
  await w.call("conversationLookup", { off: true });
  assert.deepEqual(await names(""), []);
  assert.deepEqual(await names("old"), []);
});

test("hidden Spaces supply neither results nor gaps, even for an agent asking for all files", async t => {
  const w = await world(t);
  const hidden = await secret(w);
  await w.deliver("private", "talk", "only here", { attachmentId: "secret" });
  const input = { environmentId: "laptop", threadId: "other", op: "search", query: "private", everywhere: true };
  const page = await w.call("spaceFilesDelivery", input);
  assert.deepEqual(page.items, []);
  assert.equal(page.nextOffset, null);
  assert.ok(page.gaps.every(row => row.spaceId !== hidden));
  const { items: [item] } = await w.call("fileSearch", { query: "private" }, hidden);
  assert.ok(item);
  assert.deepEqual((await w.call("spaceFilesDelivery", { ...input, query: "", revisionIds: [item.revisionId] })).items, []);
});

test("history waits for a remote parent at begin and commit and follows its Space", async t => {
  const w = await world(t);
  const space = await secret(w);
  const parent = { ...w.ref("parent"), environmentId: "home" };
  w.home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)").run(JSON.stringify(parent), space);
  const bytes = Buffer.from("data");
  const upload = (op, extra = {}) => w.call("spaceFilesDelivery", {
    op, environmentId: "laptop", threadId: "delegated", operationId: "remote-parent",
    historyId: "old-file", attachmentId: "old-file", name: "history.pdf", mime: "application/pdf",
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...extra,
  });
  await assert.rejects(upload("begin"), { status: 503 });
  rows.home = [thread("parent")];
  assert.equal((await upload("begin")).state, "pending");
  await upload("chunk", { offset: 0, base64: bytes.toString("base64") });
  rows.home = [];
  await assert.rejects(w.call("threadFiles", { ref: parent }), { status: 404 });
  await assert.rejects(upload("commit"), { status: 503 });
  rows.home = [thread("parent")];
  const receipt = await upload("commit");
  assert.equal(receipt.fileRef.spaceId, space);
  assert.deepEqual(await w.names(), []);
  rows.home = [{ ...thread("parent"), ownerSubject: "another" }];
  await assert.rejects(w.call("threadFiles", { ref: parent }), { status: 404 });
  assert.equal((await upload("commit")).reason, "access");
});

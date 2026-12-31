// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentLink, documentImage } from "../client/view/space-path.js";
import { downloadStream } from "../client/space-download.mjs";
import { uploadFile } from "../client/view/space-upload.js";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant, remote } from "../build/seszat/shared/remote.mjs";
import { createPages } from "../build/seszat/tet/pages.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createIdeas } from "../build/seszat/tet/ideas.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { connect, threadNavigation } from "../build/seszat/web/host.mjs";
import { serveContact, serveDevice } from "../build/seszat/web/channel.mjs";
import { applyViewDelta, forgetGuidance, publish, subscribe } from "../build/seszat/web/page/bridge.js";
import { describeAction, waitingAction } from "../client/view/integration.js";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { binaryExchange, waitingRows, guidanceSpace, jobPages, portalNavigation, searchResults } from "../build/seszat/web/page/exchange.js";

const wire = message => JSON.parse(JSON.stringify(message));

function webContact(t, tet) {
  const server = { binary: true, sendBinary: (id, bytes) => browser.onbinary(id, bytes),
    async send(message) { browser.onmessage(wire(message)); } };
  const browser = { async send(message) { server.onmessage(wire(message)); },
    sendBinary: (id, bytes) => server.onbinary(id, bytes) };
  serveDevice(server, "device", { tet, web: true }, () => true);
  t.after(() => server.onclose());
  return binaryExchange(browser);
}

// A fresh Tet channel can receive navigation and History opens before either catalog read finishes.
test("reopening History waits for the current Tet catalog", async t => {
  const reads = [];
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") {
      const read = Promise.withResolvers();
      reads.push(read);
      await read.promise;
      return { status: 200, data: { value: { homeEnvironmentId: "home", assignments: [], spaces: [{ id: "personal" }] } } };
    }
    if (method === "panel") return { status: 200, data: { value: { notifications: [] } } };
    throw new Error(method);
  } });
  const history = request("open", { mode: "spaces" });
  const navigation = request("navigation", {});
  await setImmediate();
  reads[0].resolve();
  await setImmediate();
  reads[1].resolve();
  assert.equal((await history).state.mode, "spaces");
  assert.equal((await navigation).home, true);
});

// A table exported from NostrekaWork must only open files in its own project.
test("project document links resolve exported siblings inside the Space", () => {
  const link = "/home/user/NostrekaWork/demo/screen%201.png";
  assert.equal(documentImage(link, "index.md", "demo").name, "screen 1.png");
  assert.equal(documentLink(link, "index.md", "other"), undefined);
  assert.equal(documentLink(link + "%2fother.md", "index.md", "demo"), undefined);
});

// Nested HTML and Markdown must resolve from the containing folder without escaping the Space.
test("Space links allow siblings, parents and anchors but reject encoded traversal", () => {
  const page = "docs/index.md";
  assert.deepEqual(documentLink("sub/spec%20A.md#part%202", page), { name: "docs/sub/spec A.md", anchor: "part 2" });
  assert.equal(documentImage("../diagram.png", page).name, "diagram.png");
  assert.equal(documentImage("./img.svg", page).name, "docs/img.svg");
  for (const path of ["../../outside.md", "%2e%2e/../x", "..%2fother.md", "/root", "%5cname", "https://x", "file:x", "%zz"])
    assert.equal(documentLink(path, page), undefined, path);
});

// A sync copy must offer Compare and Delete without showing up as an ordinary file or causing a content read.
test("Space conflict banner keeps cloud placeholders and backup copies unopened", async t => {
  function node() {
    return { className: "", children: [], dataset: {}, isConnected: true, setAttribute() {}, addEventListener() {},
      classList: { toggle() {} }, contains: () => false, querySelectorAll: () => [],
      get firstChild() { return this.children[0]; }, get lastChild() { return this.children.at(-1); },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      toString() { return this.children.join(" "); } };
  }
  globalThis.document = { createElement: node, createElementNS: node, documentElement: { dataset: {} } };
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const calls = [];
  window.addEventListener("WebChannelMessageToChrome", event => {
    const { message: { requestId, method } } = JSON.parse(event.detail);
    calls.push(method);
    const value = method === "library" ? [] : method === "spaceDocuments" ? { documents: [] } : { conflicts: [{ name: "note-safeBackup-1.md" }],
      entries: [{ kind: "file", name: "note.md", path: "note.md", dataless: true, size: 10, mtimeMs: 1 }] };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", {
      detail: { id: "nostreka", message: { requestId, value } },
    }));
  });
  const { spaceFiles } = await import("../client/view/space-files.js");
  const container = node();
  await spaceFiles(container, { id: "personal", name: "Personal" }).load();
  const children = container.children[0].children;
  const banner = children.find(child => child.className.includes("file-conflicts"));
  const list = children.find(child => child.className === "file-list");
  assert.match(String(banner), /note-safeBackup-1.md.*(Compare|Porównaj).*(Delete|Usuń)/);
  assert.doesNotMatch(String(list), /safeBackup/);
  assert.match(String(list), /note.md.*(Cloud only|Tylko w chmurze)/);
  assert.deepEqual(calls, ["spaceFilesList", "library", "spaceDocuments"]);
});

// The portal must keep large transfers binary and confined to the open Space, including when a client supplies another ID.
test("ordinary Spaces transfer large files, separate sync copies and undo externally edited text", async t => {
  const storageDir = mkdtempSync(join(tmpdir(), "space-view-"));
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home", storageDir,
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }] });
  t.after(async () => { await home.close(); rmSync(storageDir, { recursive: true, force: true }); });
  const local = (method, params) => home.call(method, "personal", params, t.signal);
  const space = await local("createSpace", { name: "Custom" });
  const archived = await local("createSpace", { name: "Archived" });
  await local("editSpace", { ...archived, archived: true });
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const open = async spaceId => {
    const { id, state } = await request("open", { mode: "space", spaceId });
    // Marking a Space read-only would hide the editor even when the host accepts writes, also in an archived one.
    assert.equal(state.readOnly, false);
    return (method, params) => request("call", { id, method, params });
  };
  const call = await open(space.id);
  for (const method of ["projectTasks", "resolveTaskProposal", "spaceFilesChanges", "localSpaceFile", "send", "openFile"])
    await assert.rejects(call(method, {}), { status: 403 });
  const filed = await open(archived.id);
  await filed("spaceFilesMkdir", { path: "plans" });
  await filed("spaceFilesWrite", { path: "plans/cost.md", text: "12 000 zł" });
  assert.deepEqual((await filed("spaceFilesList")).entries.map(entry => entry.name), ["plans"]);
  const whole = await filed("spaceFilesList", { recursive: true });
  assert.deepEqual([whole.entries.length, whole.nested.map(entry => entry.path)], [1, ["plans/cost.md"]]);
  const [listed] = await filed("library");
  const kept = await filed("previewSaved", { id: listed.id, versionId: listed.revisionId });
  assert.equal(Buffer.from(kept.base64, "base64").toString(), "12 000 zł");
  assert.equal(home.getSpace(archived.id).archived, true);
  // A stale confirmation must never delete a replacement, even when it is also a folder.
  await call("spaceFilesMkdir", { path: "swap" });
  const [folder] = (await call("spaceFilesList")).entries;
  const deletion = { path: folder.path, expectedKind: "folder", baseRevisionId: folder.revisionId, recursive: true };
  const move = { from: "swap", to: "original", expectedKind: "folder", baseRevisionId: folder.revisionId };
  await call("spaceFilesMove", move);
  await call("spaceFilesMkdir", { path: "swap" });
  await assert.rejects(call("spaceFilesMove", { ...move, to: "moved" }), { status: 409 });
  await assert.rejects(call("spaceFilesRemove", deletion), { status: 409 });
  const replacement = await call("spaceFilesStat", { path: "swap" });
  await call("spaceFilesRemove", { ...deletion, baseRevisionId: replacement.revisionId });
  await call("spaceFilesWrite", { path: "swap", text: "replacement" });
  await assert.rejects(call("spaceFilesMove", { ...move, to: "moved" }), { status: 409 });
  await assert.rejects(call("spaceFilesRemove", deletion), { status: 409 });
  assert.equal((await call("spaceFilesRead", { path: "swap" })).size, 11);
  const path = "nested/large #1.bin";
  const bytes = randomBytes(17 * 1024 * 1024 + 1);
  await call("spaceFilesMkdir", { path: "nested", spaceId: "personal" });
  const send = (method, { file, ...params }) => call(method, file ? { ...params, files: [{ file }] } : params);
  // Aborting after an acknowledged part must release staging, including when the view disappears.
  let interrupted;
  await assert.rejects(uploadFile(async (method, params) => {
    const reply = await send(method, params);
    if (method === "spaceFilesUploadStart") interrupted = reply.uploadId;
    return reply;
  }, path, new Blob(["part"]), () => { throw new DOMException("Cancelled", "AbortError"); }), { name: "AbortError" });
  await assert.rejects(call("spaceFilesUploadStatus", { uploadId: interrupted }), { status: 404 });
  const { id } = await request("open", { mode: "space", spaceId: space.id });
  const { uploadId } = await request("call", { id, method: "spaceFilesUploadStart", params: { path, size: 12 } });
  await request("close", { id });
  await assert.rejects(call("spaceFilesUploadStatus", { uploadId }), { status: 404 });
  await uploadFile(send, path, new Blob([bytes]), () => {});
  await assert.rejects(call("spaceFilesUploadStart", { path, size: 10 }), { status: 409 });
  let offset = 0;
  const stat = await call("spaceFilesStat", { path });
  await assert.rejects(downloadStream(call, { ...stat, revisionId: "old" }).getReader().read(), /File changed/);
  for await (const chunk of downloadStream(call, stat)) {
    assert.ok(chunk.length <= 2 * 1024 * 1024);
    assert.ok(bytes.subarray(offset, offset + chunk.length).equals(chunk));
    offset += chunk.length;
  }
  assert.equal(offset, bytes.length);
  assert.deepEqual((await (await open("personal"))("spaceFilesList")).entries, []);
  const dir = join(storageDir, "spaces", space.folderName, "nested");
  writeFileSync(join(dir, "note.md"), "edited on disk");
  writeFileSync(join(dir, "note-safeBackup-1.md"), "other");
  const { entries, conflicts } = await call("spaceFilesList", { path: "nested" });
  assert.deepEqual(entries.map(row => row.name), ["large #1.bin", "note.md"]);
  assert.deepEqual(conflicts.map(row => row.name), ["note-safeBackup-1.md"]);
  writeFileSync(join(dir, "special?.md"), "not writable");
  const invalid = await call("spaceFilesStat", { path: "nested/special?.md" });
  assert.equal((await call("spaceFilesRemove", { path: invalid.path, expectedKind: "file",
    baseRevisionId: invalid.revisionId })).undoRevisionId, undefined);
  const note = entries[1];
  const result = await call("spaceFilesRemove", { path: note.path, baseRevisionId: note.revisionId });
  await call("spaceFilesUndoRestore", { path: note.path, revisionId: result.undoRevisionId, baseRevisionId: null });
  assert.equal((await call("spaceFilesRead", { path: note.path })).text, "edited on disk");
  // An accepted overwrite must keep the external text, even when a second upload in the batch goes stale.
  const original = await call("spaceFilesRead", { path: note.path });
  writeFileSync(join(dir, "note.md"), "synced");
  const save = baseRevisionId => call("spaceFilesWrite", { path: note.path, baseRevisionId, text: "my edits" });
  await assert.rejects(save(original.revisionId), { status: 409 });
  const latest = await call("spaceFilesRead", { path: note.path });
  const saved = await save(latest.revisionId);
  await call("spaceFilesUndoRestore", { path: note.path, revisionId: latest.revisionId, baseRevisionId: saved.revisionId });
  assert.equal((await call("spaceFilesRead", { path: note.path })).text, "synced");
  // A change during the last range must abort the destination before it closes.
  const stored = await call("spaceFilesStat", { path: note.path });
  const stream = downloadStream(async (method, params) => {
    const result = await call(method, params);
    if (method === "spaceFilesDownloadChunk") writeFileSync(join(dir, "note.md"), "newest");
    return result;
  }, stored);
  await assert.rejects(new Response(stream).text(), /File changed/);
  const upload = (path, base) => uploadFile(send, path, new Blob(["uploaded"]), () => {}, base);
  writeFileSync(join(dir, "other.md"), "outside");
  const other = await upload("nested/other.md");
  const stale = await upload(note.path);
  writeFileSync(join(dir, "note.md"), "changed again");
  await assert.rejects(upload(note.path, stale.revisionId), { status: 409 });
  await upload(other.path, other.revisionId);
  assert.equal((await call("spaceFilesRead", { path: note.path })).text, "changed again");
  const history = await call("spaceFilesUndoList", { path: other.path });
  assert.equal(history.length, 2);
  assert.equal((await call("spaceFilesUndoRead", { path: other.path, revisionId: history[1].revisionId })).text, "outside");
  assert.equal((await call("spaceFilesRead", { path: other.path })).text, "uploaded");
  // A text extension must not turn invalid UTF-8 or NUL bytes into a lossy editable draft.
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0])]) {
    writeFileSync(join(dir, "note.md"), bytes);
    const binary = await call("spaceFilesRead", { path: note.path });
    assert.equal(binary.text, undefined);
    assert.equal(binary.base64, bytes.toString("base64"));
  }
});

// A home grant must expose the full library without letting a device use the home's work session.
test("a Tet channel opens Spaces, history and saved revisions but cannot dispatch to a host", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const space = lib.createSpace({ name: "Work", seesOthers: false, visibleToOthers: false });
  const ref = { source: "seszat", environmentId: "home", threadId: "work" };
  lib.assign(ref, space.id);
  const archive = { source: "chatgpt", environmentId: "import", threadId: "old" };
  const item = { id: "note", versions: [{ id: "first" }] };
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") return ok({ homeEnvironmentId: "home", available: true,
      spaces: lib.spaces(), assignments: lib.assignments(), history: [{ ref: archive, title: "Archive", spaceId: "personal" }], files: [item] });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "library") return ok([item]);
    if (method === "openSaved" && params.versionId === "first") return ok({ base64: "YQ==" });
    if (method === "history") return ok({ messages: [{ id: "old", text: "Earlier" }], live: ref });
    if (method === "search") return ok({ hits: [{ ref: { ...archive, messageId: "old" }, text: "Earlier" }], gaps: [] });
    if (method === "contactSearch") return ok({ hits: [] });
    throw new Error(method);
  } });
  const nav = await request("navigation", {});
  const { hue, open, ...details } = nav.spaces[1];
  assert.deepEqual(details, space);
  assert.equal(open, false);
  assert.ok(Number.isInteger(hue));
  assert.deepEqual(nav.assignments, [{ ref, spaceId: space.id }]);
  assert.deepEqual(nav.threads, []);
  const host = { route: {}, nav: { environments: [], threads: [
    { ...ref, running: true, title: "Hidden" }, { ...ref, environmentId: "other", title: "Visible" },
  ] } };
  const joined = portalNavigation([host], [{ nav, route: {} }], new Map());
  assert.deepEqual(joined.threads.map(row => [row.spaceId, row.title, row.running]),
    [[space.id, "Hidden", true], ["personal", "Visible", undefined], ["personal", "Archive", undefined]]);
  assert.deepEqual(joined.spaces, nav.spaces);
  assert.deepEqual(portalNavigation([], [{ nav, route: {} }], new Map()).threads.map(t => t.originRef), [archive]);
  await assert.rejects(request("stopListedThread", { threadId: ref.threadId }));
  const { id, state } = await request("open", { mode: "spaces" });
  assert.equal(state.libraryAvailable, true);
  assert.deepEqual(await request("call", { id, method: "library" }), [item]);
  const saved = await request("call", { id, method: "openSaved", params: { id: item.id, versionId: "first" } });
  assert.deepEqual([...saved.bytes], [97]);
  const { hits } = await request("search", { query: "Earlier" });
  const record = await request("open", { originRef: hits[0].ref });
  assert.equal(record.state.messages[0].text, "Earlier");
  assert.equal(record.state.readOnly, true);
  await assert.rejects(request("open", ref), { status: 403 });
  for (const method of ["send", "startWork"]) {
    await assert.rejects(request("call", { id: record.id, method, params: { text: "Go" } }), { status: 403 });
  }
});

// Reusing a host listing after revocation must not retain Space labels, assignments or home records.
test("refresh without the Tet grant removes home data and keeps independently granted threads", () => {
  const ref = { environmentId: "one", threadId: "same" };
  const hosts = [{ route: {}, nav: { environments: [], threads: [ref, { ...ref, environmentId: "two" }] } }];
  const home = { route: { host: "one" }, nav: { home: true, homeId: "one", spaces: [{ id: "personal" }, { id: "work" }],
    assignments: [{ ref, spaceId: "work" }], files: [{ id: "note" }], history: [{ title: "Past" }] } };
  const before = portalNavigation(hosts, [home], new Map());
  assert.deepEqual(before.threads.map(row => row.spaceId), ["work", "personal"]);
  const after = portalNavigation(hosts, [], new Map());
  assert.equal(after.home, false);
  assert.deepEqual(after.threads, [ref, { environmentId: "two", threadId: "same" }]);
  assert.deepEqual([after.spaces, after.assignments, after.files, after.history], [[], [], [], []]);
});

// Streaming must not resend history, lose a coalesced focus or apply edits to a missed version.
test("portal polls replay changed fields and recover a lost reply", { timeout: 5000 }, async t => {
  const ref = { environmentId: "home", threadId: "conversation" };
  let messages = Array.from({ length: 40 }, (_, i) => ({ id: String(i), ref, text: "a".repeat(1024) }));
  let next, version = 0;
  const ok = value => ({ status: 200, data: { value } });
  const tet = { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "panel") return ok({ notifications: [], watches: [], jobs: [], helpers: [] });
    if (method === "catalog") return ok({ assignments: [], homeEnvironmentId: "home", available: true, spaces: [{ id: "personal" }] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact") {
      if (params.after) await new Promise(resolve => { next = resolve; });
      return ok({ ref, version: ++version, messages, requests: [] });
    }
    throw new Error(method);
  } };
  const request = webContact(t, tet);
  const { revision: seen } = await request("navigation", {});
  const opened = await request("open", { mode: "tet", seen });
  const { id } = opened;
  let { state, version: after } = opened;
  const poll = () => request("poll", { id, after, seen, delta: true });
  const push = async rows => {
    messages = rows;
    next();
    await setImmediate();
  };
  assert.deepEqual(state.messages, messages);
  assert.equal(opened.revision, seen);
  assert.equal(opened.navigation, undefined);
  await request("call", { id, method: "focusMessage", params: { messageId: "1" } });
  for (let i = 0; i < 3; i++) {
    const last = messages.at(-1);
    await push([...messages.slice(0, -1), { ...last, text: last.text + "b".repeat(128), streaming: i < 2 }]);
    const reply = await poll();
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 512);
    assert.equal(reply.navigation, undefined);
    assert.equal(applyViewDelta(state, after - 1, reply.delta), undefined);
    state = applyViewDelta(state, after, reply.delta);
    after = reply.version;
    assert.deepEqual(state.messages, messages);
    assert.equal(state.focusId, i === 0 ? "1" : undefined);
  }
  await push([{ id: "new", text: "first" }, { ...messages.at(-1), text: "edited", streaming: undefined }, messages[1]]);
  const lost = await poll();
  assert.deepEqual(applyViewDelta(state, after, lost.delta).messages, wire(messages));
  const recovered = await poll();
  assert.deepEqual(recovered.state.messages, wire(messages));
  assert.equal(recovered.delta, undefined);
  await push([]);
  const legacy = await request("poll", { id, after: recovered.version, seen });
  assert.deepEqual(legacy.state.messages, []);
});

// A late host must not revive another channel's replies, while idle parking preserves a successful search.
test("portal search discards disconnected and replaced sessions", () => {
  const threads = ["closed", "replaced", "parked"].map(environmentId => ({ environmentId, threadId: "thread" }));
  const values = threads.map(ref => {
    const host = { request() {}, session: Symbol(), route: { service: "host" }, nav: { threads: [ref] } };
    return { host, request: host.request, session: host.session, value: { hits: [{ ref: { ...ref, source: "seszat" } }] } };
  });
  values[0].host.session = null;
  values[1].host.session = Symbol();
  values[2].host.channel = null;
  const collect = values => searchResults({ values, partial: false }, { threads }, false);
  assert.deepEqual(collect(values), { hits: values[2].value.hits, partial: true });
  assert.equal(collect(values.slice(2)).partial, false);
});

// A contact grant alone must never expose or keep control of a work host's page.
test("Tet forwards browser input only through the current job's work-host view", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const job = { environmentId: "work", threadId: "job" };
  const tab = { kind: "preview", tabId: "form" };
  let granted = false, pages, closed;
  const calls = [];
  const views = jobPages(async (action, data) => {
    if (action === "open") {
      assert.equal(data.grant, "worker");
      assert.ok(data.pagesOnly);
      return { value: { id: "worker-view", state: { ...job, threadTabs: [tab, { kind: "device" }] } } };
    }
    if (action === "close") { closed = data.id; return; }
    if (action === "poll") return new Promise(() => {});
    calls.push(data);
    return { value: { id: "viewer" } };
  }, route => {
    if (!granted) throw new Error();
    route.grant = "worker";
  }, controller.signal, next => { pages = next; });
  assert.deepEqual(views.sync([job]), []);
  await assert.rejects(views.call("threadMediaOpen", { tab }), { status: 403 });
  granted = true;
  views.sync([job]);
  await setImmediate();
  assert.deepEqual(pages, [{ ...tab, job }]);
  const viewer = await views.call("threadMediaOpen", { threadId: "tet", tab });
  await views.call("threadMediaSend", { ...viewer, data: { type: "control" } });
  assert.ok(calls.every(call => call.id === "worker-view" && call.params.threadId === "job"));
  granted = false;
  assert.deepEqual(views.sync([job]), []);
  assert.equal(closed, "worker-view");
  await assert.rejects(views.call("threadMediaRead", viewer), { status: 403 });
});

// Tet's own request is one row that opens Tet, once and apart from Tet's other questions. A Connect view routes only the bound ID and decision to the home.
test("integration confirmations follow their origin and use the home grant", async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  // Tet was asked from a Space that Personal cannot see. Its request still waits in Tet and in the list.
  const action = { id: "gate", spaceId: "case", status: "pending", origin: { threadId: "tet" },
    summary: "Home Assistant · Open gate {…", args: { entity_id: "cover.gate" }, integration: "ha", tool: "open_cover",
    expiresAt: "2000-01-01T00:00:00Z" };
  const other = { ...action, id: "job", spaceId: "personal", expiresAt: new Date(Date.now() + 60_000).toISOString(), origin: { threadId: "child" } };
  const hidden = { id: "hidden", spaceId: "private", status: "pending" };
  const calls = [];
  const ok = value => ({ status: 200, data: { value } });
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "catalog") return ok({ assignments: [], homeEnvironmentId: "home", available: true,
      spaces: [{ id: "personal", seesOthers: false }, { id: "case", visibleToOthers: false }], contact: ref, integrationActions: [action, other, hidden],
      integrationSignIns: [{ id: "i-mail", spaceId: "personal", name: "Mail" }] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "contactWork") return ok({ files: [] });
    if (method === "contact" && !params.after) return ok({ ref, version: 1, requests: [], messages: [
      { id: "ask", ref: { ...ref, messageId: "ask" }, role: "user", text: "Open the gate", files: [], createdAt: "2026-01-01T00:00:00Z" }] });
    if (method === "resolveIntegrationAction") {
      calls.push(params);
      return ok({ status: params.approve ? "done" : "declined" });
    }
    return new Promise(() => {});
  } });
  const nav = await request("navigation", {});
  const { id, state } = await request("open", { mode: "tet", seen: nav.revision });
  assert.deepEqual(state.integrationActions, [action]);
  const host = { route: {}, nav: { environments: [], threads: [
    { environmentId: "work", threadId: "parent", agents: [{ threadId: "child" }] }] } };
  const rows = waitingRows(portalNavigation([host], [{ nav, route: {} }], new Map()));
  assert.deepEqual(rows.slice(0, -1).map(row => [row.action.id, !!row.tet, row.threadId, row.parentThreadId]),
    [["gate", true, undefined, undefined], ["job", false, "child", "parent"]]);
  const card = "integration/gate";
  const focused = await request("open", { mode: "tet", focusId: card, seen: nav.revision });
  const landed = focused.state.focusId ? focused.state : (await request("poll", { id: focused.id, after: focused.version, seen: nav.revision })).state;
  assert.deepEqual([landed.focusId, landed.messages.length, landed.error], [card, 1, undefined]);
  assert.deepEqual(rows.at(-1), { integration: "i-mail", spaceId: "personal", title: "Mail", waiting: true });
  const call = params => request("call", { id, method: "resolveIntegrationAction", params });
  await assert.rejects(call({ id: "hidden", approve: true }));
  assert.equal((await call({ id: "job", approve: false, args: {} })).status, "declined");
  // The rule the person chose on a mail card has to reach the home, or "always" would send once and ask again.
  await call({ id: "job", approve: true, always: "ania@example.org", args: {} });
  assert.deepEqual(calls, [{ id: "job", approve: false }, { id: "job", approve: true, always: "ania@example.org" }]);
  const expired = describeAction(action, en => en);
  assert.equal(expired.status, "expired");
  assert.match(expired.details, /cover\.gate/);
});

// A conversation whose last turn failed. `answer` replies to each send, and `show` waits until the view has the next page.
async function failedTurn(t, answer = () => {}) {
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const sent = [];
  const ok = value => ({ status: 200, data: { value } });
  const page = (version, retryMessageId) => ({ ref, version, requests: [], messages: [
    { id: "ask", ref: { ...ref, messageId: "ask" }, role: "user", text: "Check the mail", quote: "Earlier", files: [], failed: true, createdAt: "2026-01-01T00:00:00Z" },
    { id: "error", ref: { ...ref, messageId: "error" }, role: "system", text: "Raw", files: [], createdAt: "2026-01-01T00:00:01Z",
      error: { runId: "run", cause: "unknown", retryMessageId } }] });
  let next = Promise.withResolvers();
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "catalog") return ok({ assignments: [], homeEnvironmentId: "home", available: true, spaces: [{ id: "personal" }], contact: ref });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "contactWork") return ok({ files: [] });
    if (method === "contact") return ok(params.after ? await next.promise : page(1, "ask"));
    if (method === "sendTet") { sent.push(params); return await answer(sent.length) ?? ok({ ref, messageId: "new" }); }
    return new Promise(() => {});
  } });
  const nav = await request("navigation", {});
  let { id, version } = await request("open", { mode: "tet", seen: nav.revision });
  const call = messageId => request("call", { id, method: "retryTet", params: { messageId } });
  async function show(update) {
    const { resolve } = next;
    next = Promise.withResolvers();
    resolve(update);
    const offered = update.messages[1].error.retryMessageId;
    for (let shown = false; !shown;) {
      const reply = await request("poll", { id, after: version, seen: nav.revision });
      version = reply.version;
      shown = reply.state?.messages.some(m => m.error && m.error.retryMessageId === offered);
    }
  }
  return { sent, call, show, page };
}

// A second click must not make Tet answer twice, and trying again after a withdrawal must not be taken for the first attempt.
test("a failed Tet turn sends the same message once per attempt", async t => {
  const { sent, call, show, page } = await failedTurn(t);
  await assert.rejects(call("ask"), { status: 409 });
  await Promise.all([call("error"), call("error")]);
  await call("error");
  assert.equal(sent.length, 1, "until the conversation shows the first attempt");
  await show(page(2));
  await assert.rejects(call("error"), { status: 409 });
  await show(page(3, "ask"));
  await call("error");
  assert.deepEqual(sent.map(({ text, quote }) => [text, quote]), [["Check the mail", "Earlier"], ["Check the mail", "Earlier"]]);
  assert.notEqual(sent[0].commandId, sent[1].commandId);
});

// The home can accept a retry and lose its reply. Under a new ID the next click would make Tet answer twice.
test("an unconfirmed retry keeps its ID until it is refused or withdrawn", async t => {
  const refused = { status: 409, data: { error: "Busy" } };
  const { sent, call, show, page } = await failedTurn(t, attempt => {
    if (attempt === 2 || attempt === 4) throw new Error("Connection lost");
    if (attempt === 1 || attempt === 3) return refused;
  });
  for (let i = 0; i < 4; i++) await assert.rejects(call("error"));
  const [first, lost, ...rest] = sent.map(({ commandId }) => commandId);
  assert.notEqual(first, lost, "a refused attempt is over");
  assert.deepEqual(rest, [lost, lost], "a later refusal says nothing about the lost attempt");
  await show(page(2));
  await show(page(3, "ask"));
  await call("error");
  assert.ok(![first, lost].includes(sent[4].commandId), "a withdrawn attempt is over");
});

function el(tag, name, ...children) {
  return { children, setAttribute() {}, append(...items) { children.push(...items); },
    replaceChildren(...items) { children.splice(0, children.length, ...items); } };
}

// Firefox system modules have no global ResizeObserver. A mail card must not break the waiting list.
test("a draft in the waiting list observes its own window", () => {
  let observed;
  const win = { ResizeObserver: class { observe(body) { observed = body; } } };
  const element = (...args) => ({ ...el(...args), ownerDocument: { defaultView: win } });
  waitingAction({ summary: "Mail · Send", tool: "send_mail", args: { from: [], body: "Preview" },
    status: "pending", expiresAt: new Date(Date.now() + 60_000).toISOString() }, null, element, en => en, assert.fail, new Set(), assert.fail);
  assert.deepEqual(observed.children, ["Preview"]);
});

// A choice button sends its value and decline sends none.
test("integration answers distinguish No from declining the action", async () => {
  const calls = [];
  const action = { id: "invite", summary: "Calendar · Invite", args: {}, status: "pending",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    input: { message: "Notify attendees?", choices: [{ value: true }, { value: false }] } };
  for (const answer of ["No", "Decline"]) {
    const row = waitingAction(action, null, el, en => en, params => {
      calls.push(params);
      return { ...action, status: params.approve ? "continued" : "declined" };
    }, new Set(), assert.fail);
    const controls = row.children.at(-1);
    await controls.children.find(button => button.children[0] === answer).onclick();
    assert.deepEqual(controls.children, [answer === "No" ? "Continued" : "Declined"]);
  }
  assert.deepEqual(calls, [{ id: "invite", approve: true, choice: false }, { id: "invite", approve: false }]);
});

// A home-authored image notice must retain its event ID for attachment lookup without attributing it to Tet.
test("integration notices carry the integration name", () => {
  const eventId = "integration/123";
  const [notice] = transcript({ thread: { id: "tet", modelSelection: {} }, runs: [], runtimeRequests: [],
    turnItems: [], visibleTurnItems: [], messages: [{ id: "photo", threadId: "tet", role: "system",
      createdBy: "system", creationSource: "sdk", applicationEvent: { agentId: "tet", eventId },
      createdAt: "2026-12-19T12:00:00Z", text: "Home Assistant · camera" }] }, "home").messages;
  assert.equal(notice.author, "Home Assistant");
  assert.equal(notice.eventId, eventId);
});

// A home grant must allow memory and reminders without opening the guidance editor.
test("web contact can review memory and manage reminders in the open conversation", async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "conversation" };
  const ok = value => ({ status: 200, data: { value } });
  const tet = { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "panel") return ok({ notifications: [], watches: [], jobs: [], helpers: [] });
    if (method === "catalog") return ok({ assignments: [], homeEnvironmentId: "home", available: true,
      spaces: [{ id: "personal" }], contact: ref, memoryRevisions: { personal: 7 } });
    if (method === "contactWork") return ok({ requests: [], files: [] });
    if (method === "contactMemory") return ok(params.undoRevision);
    if (method === "reminders") return ok([{ id: "monday" }]);
    if (method === "watches") return ok({ monitors: [{ id: "forecast" }], releases: [] });
    if (method === "changeReminder") return ok(params.revision);
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ ref, version: 1, messages: [], requests: [] });
    if (method === "contact") return new Promise(() => {});
    throw new Error(method);
  } };
  const request = webContact(t, tet);
  const { revision: seen } = await request("navigation", {});
  const opened = await request("open", { mode: "tet", seen });
  const { id } = opened;
  const call = (method, params) => request("call", { id, method, params });
  assert.equal(opened.state.memoryRevision, 7);
  assert.equal(await call("contactMemory", { targetThreadId: ref.threadId, undoRevision: 7 }), 7);
  await assert.rejects(call("contactMemory", { targetThreadId: "other" }));
  await assert.rejects(call("editGuidance", {}));
  const [reminder] = await call("reminders", {});
  assert.equal(await call("changeReminder", { id: reminder.id, action: "edit", revision: 3 }), 3);
  assert.equal((await call("watches", {})).monitors[0].id, "forecast");
  // The page needs both to follow a remote tab. Here they only fail because no such tab exists.
  for (const method of ["threadTabOpened", "threadSessionReopen"])
    await assert.rejects(call(method, { tab: { kind: "preview", tabId: "gone" }, tabId: "next" }), error => error.status !== 400);
});

// A mixed list must keep host-qualified assignments, name the threads of a hidden Space and leave out an unverified one.
test("web navigation lists the threads of every Space and only those with a verified place", { timeout: 5000 }, async t => {
  const hosts = new Map(["home", "other"].map(environmentId => [environmentId, { environmentId, projects: [],
    threads: new Map([["same", { id: "same", title: environmentId, activeRunId: "run" }]]) }]));
  const spaces = [{ id: "personal", name: "Personal" }, { id: "work", name: "Work", visibleToOthers: false }];
  hosts.get("home").threads.set("unknown", { id: "unknown", title: "Unknown owner" });
  const catalog = { spaces, assignments: [
    { ref: { environmentId: "other", threadId: "same" }, spaceId: "work" },
    { ref: { environmentId: "home", threadId: "unknown" }, spaceId: null },
  ],
    history: [{ ref: { source: "chatgpt", threadId: "archive" }, title: "private archive", spaceId: "work" }] };
  const ready = Promise.withResolvers();
  const app = workspace({ hosts, emit(type, data) {
    if (type === "catalog") ready.resolve(data.catalog);
  } });
  t.after(() => app.dispose());
  app.setHome({ async request({ method, params }) {
    if (method === "changes") return params.after ? new Promise(() => {}) : { status: 200, data: { revision: 1 } };
    return { status: 200, data: { value: method === "catalog" ? catalog : { notifications: [] } } };
  } });
  const result = await ready.promise;
  hosts.get("other").threads.set("late", { id: "late", title: "Not yet classified" });
  const nav = threadNavigation(hosts, "home", result, true);
  assert.deepEqual(nav.spaces.map(space => space.name), ["Personal", "Work"]);
  assert.deepEqual(nav.threads.map(row => [row.spaceId, row.title, row.running]),
    [["personal", "home", true], ["work", "other", true], ["work", "private archive", undefined]]);
  assert.deepEqual(threadNavigation(hosts, "home", null, true).threads, []);
  const stopped = [];
  Object.assign(hosts.get("other"), { ready: true, client: { threads: { stop: id => stopped.push(id) } } });
  await app.stopListedThread({ environmentId: "other", threadId: "same" });
  assert.deepEqual(stopped, ["same"]);
});

// A helper must stay searchable before adding, and opening an older result must fetch that reply’s own page.
test("Tet keeps helper replies and the original thread through Add to chats", { timeout: 5000 }, async t => {
  const contact = { source: "seszat", environmentId: "home", threadId: "tet" };
  const ref = { ...contact, environmentId: "work", threadId: "job" };
  const helper = { matterId: "task", added: false, adopted: false, tetMessages: [] };
  const page = { id: "job-page", name: "page.html", mime: "text/html", publishedHeight: 420, version: 3 };
  const result = "matter/task/one";
  const replies = [{ id: result, result, files: [page] }, { id: "reply", own: true, text: "Next", files: ["input.pdf"] }];
  const writes = [];
  const ok = value => ({ status: 200, data: { value } });
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "catalog") return ok({ homeEnvironmentId: "home", available: true, tetQuestions: true, contact,
      spaces: [{ id: "personal" }, { id: "private", visibleToOthers: false }],
      assignments: [{ ref, spaceId: "personal", helper },
        { ref: { ...ref, threadId: "private" }, spaceId: "private", hiddenHelper: true },
        { ref: { ...ref, threadId: "adopted" }, spaceId: "personal", helper: { adopted: true } }] });
    if (method === "history") return ok({ messages: [], live: contact });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "contact" && !params.after) return ok({ ref: contact, version: 1, messages: [], requests: [] });
    if (method === "contactWork") return ok({ files: [], matters: [
      { id: "task", thread: ref, runId: "two", spaceId: "personal", replies, added: helper.added }] });
    if (method === "contactReference" && params.ref.messageId === result) return ok({ contact: true, spaceId: "personal" });
    if (method === "contactFile" && params.messageId === result && params.fileId === page.id) return ok({ ...page, base64: "YWJj" });
    if (method === "writeMatter") {
      writes.push(wire(params));
      if (params.addToChats) helper.added = true;
      return ok({ added: helper.added });
    }
    return new Promise(() => {});
  } });
  const host = { route: { service: "host" }, nav: { environments: [], threads: [ref,
    { ...ref, threadId: "private" }, { ...ref, threadId: "adopted" }] } };
  const navigation = async () => portalNavigation([host], [{ nav: await request("navigation", {}), route: {} }], new Map());
  const nav = await navigation();
  assert.deepEqual(nav.threads.map(row => row.hiddenHelper), [true, true, false]);
  const hit = { ref: { ...ref, messageId: "answer" }, text: "found" };
  const inHidden = { ref: { ...hit.ref, threadId: "private" } }, unlisted = { ref: { ...hit.ref, threadId: "gone" } };
  assert.deepEqual(searchResults({ values: [{ host, value: { hits: [hit, inHidden, unlisted] } }] }, nav, true).hits, [hit, inHidden]);
  const { id } = await request("open", { mode: "tet" });
  await setImmediate();
  const { state } = await request("poll", { id });
  const [answer, own] = state.matters[0].replies;
  assert.deepEqual(own, replies[1]);
  assert.deepEqual(answer.files[0], { ...page, ref: { ...contact, messageId: result, fileId: page.id } });
  const call = (method, params) => request("call", { id, method, params });
  const file = { ref: answer.files[0].ref };
  assert.deepEqual((await call("reference", file)).ref, file.ref);
  assert.deepEqual(await call("openFile", file), { ...page, bytes: Uint8Array.of(97, 98, 99), size: 3 });
  const params = { matterId: "task", threadId: "tet", runId: "two", commandId: randomUUID() };
  await call("respond", { ...params, text: "Next" });
  assert.equal(helper.added, false);
  await call("respond", { ...params, commandId: randomUUID(), addToChats: true });
  assert.equal(writes[1].targetThreadId, "tet");
  assert.equal(writes[1].text, undefined);
  assert.deepEqual((await navigation()).threads[0], { ...ref, spaceId: "personal", hiddenHelper: false });
  const home = await request("open", { mode: "spaces" });
  const add = threadId => request("call", { id: home.id, method: "addToChats",
    params: { environmentId: "work", threadId, matterId: "task", commandId: randomUUID() } });
  await assert.rejects(add("other"), { status: 409 });
  await add("job");
  assert.equal(writes[2].id, "task");
  await call("respond", { ...params, commandId: randomUUID(), dismiss: true });
  assert.equal(writes[3].dismiss, true);
});

// A host response arriving first must not flash a private title while the home is loading.
test("portal waits for the home before defaulting unassigned threads to Personal", () => {
  const thread = { environmentId: "laptop", threadId: "task", title: "Task" };
  const hosts = [{ route: {}, nav: { environments: [], threads: [thread] } }];
  const spaces = [{ id: "personal" }, { id: "work" }];
  const read = nav => portalNavigation(hosts, [{ route: {}, nav }], new Map());
  assert.deepEqual(read(undefined).threads, []);
  const empty = read({ home: true, spaces, assignments: [] });
  assert.deepEqual(empty.spaces, spaces);
  assert.equal(empty.threads[0].spaceId, "personal");
});

// A work host's Personal default must never select the library for an unassigned or differently placed thread.
test("Connect guidance requires the exact home placement including explicit Personal", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const space = lib.createSpace({ name: "Work" });
  const ref = { source: "seszat", environmentId: "office", threadId: "one" };
  lib.assign(ref, space.id);
  lib.assign({ ...ref, environmentId: "laptop" }, "personal");
  const nav = { spaces: lib.spaces(), assignments: lib.assignments() };
  const host = { ...ref, mode: "thread", spaceId: "personal" };
  assert.equal(guidanceSpace(nav, host).id, space.id);
  assert.equal(guidanceSpace(nav, { ...host, environmentId: "laptop" }).id, "personal");
  assert.equal(guidanceSpace(nav, { ...host, environmentId: "unassigned" }), undefined);
  nav.spaces.find(row => row.id === space.id).archived = true;
  assert.equal(guidanceSpace(nav, host).id, space.id);
});

// Revoking a single editor or contact must preserve unrelated drafts until sign-out.
test("Connect removes drafts by grant", () => {
  const key = (editor, contact) => "nostreka.guidance." + JSON.stringify(["home", "personal", editor, contact]);
  const keys = new Set([key("a", "tet"), key("b", "tet"), key("c", "other"), "composer"]);
  const storage = { removeItem: name => keys.delete(name) };
  forgetGuidance(storage, keys, "a");
  assert.deepEqual([...keys], [key("b", "tet"), key("c", "other"), "composer"]);
  forgetGuidance(storage, keys, "tet");
  assert.deepEqual([...keys], [key("c", "other"), "composer"]);
  forgetGuidance(storage, keys);
  assert.deepEqual([...keys], ["composer"]);
});

function guidanceHome(t) {
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home", tetOnly: true,
    hosts: [{ name: "Home", environmentId: "home", url: "http://127.0.0.1:1",
      auth: { type: "bearer", token: crypto.randomUUID() } }] });
  t.after(() => home.close());
  const tet = { owner: "owner", homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes" || method === "contact" && params.after) return new Promise(() => {});
    if (method === "contact") return { status: 200, data: { value: { version: 1, ref: null, messages: [], requests: [] } } };
    const value = await home.call(method, spaceId, params, signal, true);
    return { status: 200, data: { value } };
  } };
  return { home, tet };
}

// A return visit must mark removals without replaying text or sources from a now-hidden Space.
test("the owner sees only current memory and a per-Space record of visited IDs", async t => {
  const { home, tet } = guidanceHome(t);
  const lib = createLibrary(home.db);
  const space = lib.createSpace({ name: "Warsztat" });
  const text = "Odnawiam meble.";
  lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "shop", title: "Meble",
    messages: [{ role: "user", author: "You", id: "original", text, createdAt: "2026-04-04T11:00:00Z" }] }, { spaceId: space.id });
  const ideas = createIdeas(home.db, Date.now);
  const pages = createPages(home.db, { lib, backgroundWork: { enabled: true }, hosts: new Map(), changed() {}, now: Date.now, ideas: () => ideas,
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { rpc: async () => ({ output: { remove: [], add: [{ page: "about", text, tentative: false, asked: false, evidence: [1] }] } }) } } });
  await pages.sync();
  await pages.close();
  await assert.rejects(home.call("memoryPages", "personal", {}, t.signal), { status: 403 });
  const request = webContact(t, tet);
  const { id } = await request("open", { mode: "tet" });
  const visit = () => request("call", { id, method: "memoryPages", params: {} });
  const { claims: [claim] } = await visit();
  assert.equal(claim.sources[0].ref.messageId, "original");
  lib.updateSpace(space.id, { visibleToOthers: false });
  const next = await visit();
  assert.deepEqual(next.claims, []);
  assert.deepEqual(next.previous, [{ id: claim.id, page: "about" }]);
  assert.deepEqual((await visit()).previous, []);
  assert.deepEqual((await home.call("memoryPages", space.id, {}, t.signal, true)).claims, []);
});

// Catches the owner's list or search losing a conversation of a hidden Space, two with one title that cannot be told
// apart, a result that does not open from its own Space, and an agent's reader that starts seeing them.
test("the owner finds same-named conversations of two hidden Spaces, and other Spaces still cannot", async t => {
  const { home, tet } = guidanceHome(t);
  const lib = createLibrary(home.db);
  const spaces = ["Klient A", "Klient B"].map(name => lib.createSpace({ name, seesOthers: false, visibleToOthers: false }).id);
  for (const [i, spaceId] of spaces.entries()) {
    lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "offer-" + i, title: "Oferta",
      messages: [{ role: "user", author: "You", id: "m" + i, text: "Rabat jesienny " + i, createdAt: "2026-04-04T11:00:00Z" }] }, { spaceId });
  }
  const methods = [];
  const request = webContact(t, { ...tet, request(call, signal) { methods.push(call.method); return tet.request(call, signal); } });
  const nav = portalNavigation([], [{ nav: await request("navigation", {}), route: { host: "home" } }], new Map());
  const listed = () => nav.threads.map(row => [row.title, nav.spaces.find(s => s.id === row.spaceId).name]).sort();
  assert.deepEqual(listed(), [["Oferta", "Klient A"], ["Oferta", "Klient B"]]);
  methods.length = 0;
  const { hits } = await request("search", { query: "rabat jesienny" });
  assert.deepEqual(hits.map(hit => hit.ref.threadId).sort(), ["offer-0", "offer-1"]);
  // Nothing but the search itself reaches Tet, so no model sees the results.
  assert.deepEqual(new Set(methods), new Set(["search", "contactSearch"]));
  for (const { ref } of hits) {
    const { spaceId } = nav.threads.find(row => row.originRef.threadId === ref.threadId);
    assert.equal((await request("resolve", { ref, spaceId })).spaceId, spaceId);
    await assert.rejects(request("resolve", { ref, spaceId: "personal" }), { status: 404 });
  }
  const agent = async (reader, params) => (await home.call("search", reader, { query: "rabat jesienny", ...params }, t.signal)).hits.map(hit => hit.ref.threadId);
  assert.deepEqual(await agent("personal"), []);
  // Only the owner's own app may ask for everything.
  assert.deepEqual(await agent("personal", { everywhere: true }), []);
  assert.deepEqual(await agent(spaces[0]), ["offer-0"]);
  await assert.rejects(home.call("search", "*", { query: "rabat jesienny" }, t.signal));
  assert.deepEqual((await home.call("catalog", "personal", {}, t.signal)).history, []);
  // An archived Tet message found while standing in a restricted Space resolves in personal, not the restricted Space.
  lib.importConversation({ source: "tet", environmentId: "home", threadId: "tet-archive", title: "Tet",
    messages: [{ role: "user", author: "You", id: "tm1", text: "Haslo archiwalne", createdAt: "2026-04-04T11:05:00Z" }] }, { spaceId: "personal" });
  const tetHits = (await home.call("search", spaces[0], { query: "haslo archiwalne", everywhere: true }, t.signal, true)).hits;
  assert.equal(tetHits.length, 1);
  assert.equal(tetHits[0].ref.source, "tet");
  await assert.rejects(home.call("reference", spaces[0], { ref: tetHits[0].ref }, t.signal, true), { status: 404 });
  assert.equal((await home.call("reference", "personal", { ref: tetHits[0].ref }, t.signal, true)).spaceId, "personal");
  // Saved files in a hidden Space appear in the owner's catalog, but not in a non-owner catalog.
  const saved = lib.note(spaces[0], { name: "secret-note.md", text: "Tajna notatka" });
  assert.ok((await home.call("catalog", "personal", {}, t.signal, true)).files.some(f => f.id === saved.id && f.spaceId === spaces[0]));
  assert.ok(!(await home.call("catalog", "personal", {}, t.signal)).files.some(f => f.id === saved.id));
});

// Turning memory back on must not read what the person wrote while it was off, and Tet must not see the pages meanwhile.
test("memory switched off hides the pages from Tet and never reads what was said meanwhile", async t => {
  const { home } = guidanceHome(t);
  const lib = createLibrary(home.db);
  let now = Date.parse("2026-04-04T11:00:00Z");
  const say = text => lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: text, title: text,
    messages: [{ role: "user", author: "You", id: text, text, createdAt: new Date(now).toISOString() }] });
  const read = [];
  const ideas = createIdeas(home.db, () => now);
  const pages = createPages(home.db, { lib, backgroundWork: { enabled: true }, hosts: new Map(), changed() {}, invalidateSession() {},
    now: () => now, ideas: () => ideas,
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } }, client: { async rpc(_, { prompt }) {
      const { records } = JSON.parse(prompt.split("\n").at(-1));
      read.push(...records.map(record => record.data));
      return { output: { remove: [], add: records.map(({ number, data }) =>
        ({ page: "about", text: data, tentative: false, asked: false, evidence: [number] })) } };
    } } } });
  t.after(() => pages.close());
  say("before");
  await pages.sync();
  now += 60_000;
  pages.set(false);
  now += 60_000;
  say("private");
  await pages.sync();
  assert.deepEqual(pages.view("personal").pages["O tobie"], []);
  assert.deepEqual(pages.view("personal", { forOwner: true }).claims.map(claim => claim.text), ["before"]);
  now += 60_000;
  pages.set(true);
  now += 60_000;
  say("after");
  await pages.sync();
  assert.deepEqual(read, ["before", "after"]);
  assert.deepEqual(pages.view("personal").pages["O tobie"], ["before", "after"]);
});

// Removing a Memory view entry quoted it into the chat and waited for the model, and a rebuild from the same message restored it.
test("removing a memory entry applies at once, survives a rebuild from the same evidence and can be undone", async t => {
  const { home, tet } = guidanceHome(t);
  const lib = createLibrary(home.db);
  const text = "Podlewasz pomidory we wtorki.";
  const say = (threadId, words, createdAt = "2026-04-04T11:00:00Z") => lib.importConversation({ source: "chatgpt", environmentId: "home",
    threadId, title: "Ogród", messages: [{ role: "user", author: "You", id: threadId, text: words, createdAt }] });
  say("first", "Zapamiętaj, że podlewam pomidory we wtorki.");
  const ideas = createIdeas(home.db, Date.now);
  const inputs = [];
  const pages = createPages(home.db, { lib, backgroundWork: { enabled: true }, hosts: new Map(), changed() {}, now: Date.now, ideas: () => ideas,
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } }, client: { async rpc(_, { prompt }) {
      const input = JSON.parse(prompt.split("\n").at(-1));
      inputs.push(input);
      return { output: { remove: [], add: [{ page: "about", text, tentative: false, asked: true, evidence: [input.records.at(-1).number] }] } };
    } } } });
  t.after(() => pages.close());
  const pass = () => {
    home.db.exec("UPDATE tet_memory SET requested=requested+1");
    return pages.sync();
  };
  await pages.sync();
  const request = webContact(t, tet);
  const { id } = await request("open", { mode: "tet" });
  const memory = params => request("call", { id, method: "memoryPages", params });
  const [claim] = (await memory({})).claims;
  assert.equal(claim.text, text);
  const calls = inputs.length;
  assert.deepEqual((await memory({ remove: claim.id })).claims, []);
  assert.deepEqual(pages.view("personal").pages["O tobie"], []);
  assert.equal(inputs.length, calls);
  // A reindex reads the same message again.
  home.db.exec("DELETE FROM tet_memory_seen");
  await pass();
  assert.deepEqual(inputs.at(-1).records.map(r => r.withdrawn), [[text]]);
  assert.deepEqual((await memory({})).claims, []);
  assert.deepEqual((await memory({ restore: claim.id })).claims, [claim]);
  // An older client asks for the removal as a correction without replacement text.
  assert.deepEqual((await memory({ id: claim.id, replacement: null, language: "pl" })).claims, []);
  // A later request to remember the same fact counts again, as its own entry.
  say("again", "Jednak zapamiętaj, że podlewam pomidory we wtorki.", new Date(Date.now() + 1000).toJSON());
  await pass();
  const [again] = (await memory({})).claims;
  assert.equal(again.text, text);
  assert.notEqual(again.id, claim.id);
  assert.deepEqual(again.sources.map(s => s.ref.threadId), ["again"]);
});

// A sync route must not save or propose from an unassigned thread, including a namesake on another machine.
test("only a thread reserved in its Space can propose edits over Connect", async t => {
  const { home, tet } = guidanceHome(t);
  const environmentId = "laptop";
  const host = { environmentId, ready: true, projects: [], threads: new Map(),
    config: { providers: [], settings: {}, environment: { capabilities: {} } } };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit() {} });
  t.after(() => app.dispose());
  app.setHome(homeGrant(tet));
  await app.open({ id: "desktop", environmentId });
  const operation = { method: "send", operationId: crypto.randomUUID() };
  const { ref } = await app.call("desktop", "prepareSend", operation);
  const propose = (context, space = "personal") => home.call("agentEditGuidance", space, {
    ...context, action: "save", kind: "instruction", name: "language", instructions: "Use Polish.",
    userMessageId: "m", runId: "r",
  }, t.signal, true);
  const other = await home.call("createSpace", "personal", { name: "Other" }, t.signal);
  await assert.rejects(propose({ ...ref, threadId: "unknown" }), { status: 403 });
  await assert.rejects(propose({ ...ref, environmentId: "office" }), { status: 403 });
  await assert.rejects(propose(ref, other.id), { status: 403 });
  assert.equal(home.db.prepare("SELECT count(*) AS n FROM tet_guide_proposals").get().n, 0);
  assert.equal((await propose(ref)).status, "proposal_required");

  const request = webContact(t, tet);
  const reserved = await request("reserve", { spaceId: "personal", environmentId, threadId: ref.threadId });
  assert.notEqual(reserved.threadId, ref.threadId);
  const split = workspace({ hosts: new Map([[environmentId, host]]), emit() {} });
  t.after(() => split.dispose());
  await split.open({ id: "web", environmentId });
  const prepared = await split.call("web", "prepareSend", { ...operation, reservedThreadId: reserved.threadId });
  assert.deepEqual(prepared.ref, reserved);
  const proposed = await propose(prepared.ref);
  assert.equal(proposed.status, "proposal_required");
  const work = await home.call("contactMemory", "personal", { workPreview: prepared.ref }, t.signal, true);
  assert.deepEqual(work.proposals.map(row => row.id), [proposed.proposalId]);
});

// A remote owner with no Tet conversation can list existing entries but cannot undo or read the editor through Settings.
test("pre-conversation Settings is read-only and bound to the selected Space", async t => {
  const { home, tet } = guidanceHome(t);
  const entry = { action: "save", kind: "skill", name: "plan", purpose: "Private summary",
    instructions: "Private steps", enabled: false, baseRevision: 0 };
  await home.call("editGuidance", "personal", entry, t.signal, true);
  const other = await home.call("createSpace", "personal", { name: "Other" }, t.signal);
  await home.call("editGuidance", other.id, { ...entry, name: "hidden" }, t.signal, true);
  await assert.rejects(home.call("contactMemory", "personal", {}, t.signal), { status: 403 });
  const request = webContact(t, tet);
  const { id } = await request("open", { mode: "tet", spaceId: "personal" });
  const call = (method, params = {}) => request("call", { id, method, params });
  const snapshot = await call("contactMemory");
  assert.deepEqual(snapshot.entries.filter(row => row.sourceKind === "native").map(row => row.name), ["plan"]);
  assert.ok(snapshot.entries.some(row => row.sourceKind === "bundled" && row.name === "craft-standards"));
  assert.doesNotMatch(JSON.stringify(snapshot), /Private|hidden/);
  await assert.rejects(call("getGuidance"), { status: 403 });
  await assert.rejects(call("contactMemory", { undoRevision: snapshot.revision }), { status: 403 });
  await assert.rejects(call("contactMemory", { targetThreadId: "guessed" }), { status: 403 });
  await assert.rejects(call("contactMemory", { workPreview: { environmentId: "laptop", threadId: "guessed" } }), { status: 403 });
});

// A paired computer's Tet connection to a home with two Spaces, and the browser's workspace on top of it.
async function guidanceDesktop(t) {
  const { home, tet: contact } = guidanceHome(t);
  const other = await home.call("createSpace", "personal", { name: "Other" }, t.signal);
  const gate = { async wait() {} };
  const tet = { ...contact,
    async request(call, signal) {
      const reply = await contact.request(call, signal);
      // No engine runs in this test.
      if (call.method === "catalog") reply.data.value.available = true;
      return reply;
    },
    async guidance(call, signal) {
      if (call.method === "editGuidance") await gate.wait();
      return contact.request(call, signal);
    } };
  const engine = { ready: true, generation: 1, client: { threads: { list: async () => [] },
    rpc: async () => ({ people: [], environmentOwnerSubject: null }) } };
  async function connect(route) {
    const server = { active: true, async send(message) { device.onmessage?.(wire(message)); },
      close() { this.active = false; this.onclose?.(); device.onclose?.(); } };
    const device = { async send(message) { server.onmessage(wire(message)); } };
    await serveContact(server, { service: "tet", side: "host", device: "laptop", ...route }, engine, tet, () => server.active);
    t.after(() => server.close());
    return { server, device };
  }
  const app = workspace({ hosts: new Map(), emit() {}, native: async () => {} });
  t.after(() => app.dispose());
  async function attach() {
    const channel = await connect();
    app.setHome((await remote(channel.device)).tet);
    await app.refresh();
    return channel.server;
  }
  const rule = { action: "save", kind: "instruction", name: "language", instructions: "Use Polish.", baseRevision: 0 };
  const call = (spaceId, method, params) =>
    app.call(spaceId, method, { environmentId: "home", spaceId, ...params });
  const open = spaceId => app.open({ id: spaceId, mode: "guidance", environmentId: "home", spaceId });
  const saved = async spaceId => (await home.call("getGuidance", spaceId, {}, t.signal, true)).entries
    .filter(row => row.sourceKind === "native").map(row => row.name);
  return { app, attach, connect, gate, rule, call, open, saved, spaces: ["personal", other.id] };
}

// Catches editing on a paired computer or unlocked web session needing a grant per Space again, or reaching non-web temporary access.
test("a paired computer and web session edit every Space over their Tet connection while non-web temporary access cannot", { timeout: 5000 }, async t => {
  const { attach, connect, rule, call, open, saved, spaces } = await guidanceDesktop(t);
  await attach();
  for (const space of spaces) {
    await open(space);
    const { revision } = await call(space, "getGuidance");
    await call(space, "editGuidance", { ...rule, baseRevision: revision });
    assert.deepEqual(await saved(space), ["language"]);
  }
  const edit = spaceId => ({ method: "editGuidance", spaceId, params: { ...rule, name: "other" } });
  const temporary = (await remote((await connect({ expires: Date.now() + 60_000 })).device)).tet;
  assert.equal(temporary.guidance, false);
  const webChannel = await connect({ web: true });
  const web = binaryExchange(webChannel.device);
  const nav = await web("navigation", {});
  assert.equal(nav.guidance, true);
  const { id, navigation: openNav } = await web("open", { mode: "tet", spaceId: "personal" });
  assert.equal(openNav.guidance, true);
  // Conversation `call` never carries guidance writes.
  await assert.rejects(web("call", { id, method: "editGuidance", params: { ...rule, name: "other" } }), { status: 403 });
  // Direct web `guidance` edits every Space without a separate grant or 30-minute limit.
  for (const space of spaces) {
    const current = await web("guidance", { method: "getGuidance", spaceId: space, params: { sharing: true } });
    assert.equal(current.sharing, undefined, "web session never receives desktop sharing metadata");
    await web("guidance", { method: "editGuidance", spaceId: space,
      params: { ...rule, name: "web-rule", baseRevision: current.revision } });
    assert.deepEqual(await saved(space), ["language", "web-rule"]);
  }
  // Web sessions keep the same Space, revision, Git-source and agent-edit boundaries.
  await assert.rejects(web("guidance", { method: "editGuidance", spaceId: "missing", params: { ...rule, baseRevision: 0 } }));
  await assert.rejects(web("guidance", { method: "editGuidance", spaceId: "personal", params: { ...rule, baseRevision: undefined } }), { status: 409 });
  await assert.rejects(web("guidance", { method: "listGitSources", spaceId: spaces[1], params: {} }), { status: 403 });
  await assert.rejects(web("guidance", { method: "agentEditGuidance", spaceId: "personal", params: rule }), { status: 403 });
  for (const space of spaces) {
    assert.equal((await temporary.request(edit(space), t.signal)).status, 403);
    assert.deepEqual(await saved(space), ["language", "web-rule"]);
  }
  // The home still refuses a Space it does not have, a missing revision and Git sources outside Personal.
  const { tet } = await remote((await connect()).device);
  const status = async request => (await tet.request(request, t.signal)).status;
  assert.notEqual(await status(edit("missing")), 200);
  assert.equal(await status({ method: "editGuidance", spaceId: "personal", params: { ...rule, baseRevision: undefined } }), 409);
  assert.equal(await status({ method: "listGitSources", spaceId: spaces[1], params: {} }), 403);
  assert.equal(await status({ method: "agentEditGuidance", spaceId: "personal", params: rule }), 403);
});

// Catches an in-flight web guidance save completing after the web Tet channel closes or is revoked.
test("a closed web Tet channel aborts an in-flight guidance edit", { timeout: 5000 }, async t => {
  const { connect, gate, rule, saved } = await guidanceDesktop(t);
  const { server, device } = await connect({ web: true });
  const web = binaryExchange(device);
  const { revision } = await web("guidance", { method: "getGuidance", spaceId: "personal", params: {} });
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  gate.wait = () => { reached.resolve(); return release.promise; };
  const pending = assert.rejects(
    web("guidance", { method: "editGuidance", spaceId: "personal", params: { ...rule, baseRevision: revision } }),
    { status: 503 },
  );
  await reached.promise;
  server.close();
  release.resolve();
  await pending;
  assert.deepEqual(await saved("personal"), []);
});

// Catches an in-flight or stale editor saving after its connection was lost or Fleet was locked.
test("a lost or locked Tet connection cannot save an edit", { timeout: 5000 }, async t => {
  const { app, attach, gate, rule, call, open, saved } = await guidanceDesktop(t);
  const server = await attach();
  await open("personal");
  const { revision } = await call("personal", "getGuidance");
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  gate.wait = () => { reached.resolve(); return release.promise; };
  const pending = assert.rejects(call("personal", "editGuidance", { ...rule, baseRevision: revision }), { status: 503 });
  await reached.promise;
  app.suspendHome();
  server.close();
  release.resolve();
  await pending;
  gate.wait = async () => {};
  await assert.rejects(call("personal", "editGuidance", { ...rule, baseRevision: revision }), { status: 503 });
  // A new connection does not revive the old editor. It must read the current entries first.
  await attach();
  await assert.rejects(call("personal", "editGuidance", { ...rule, baseRevision: revision }), { status: 409 });
  await call("personal", "getGuidance");
  // Locking removes the home at once, without a reply from it.
  app.setHome(null);
  await assert.rejects(call("personal", "editGuidance", { ...rule, baseRevision: revision }));
  await assert.rejects(open("personal"), { status: 403 });
  assert.deepEqual(await saved("personal"), []);
});

// The accepting device can disappear before the import finishes, even for longer than the reservation lifetime.
test("another client confirms a moved thread in its original Space", async t => {
  const { home, tet } = guidanceHome(t);
  const lib = createLibrary(home.db);
  const space = lib.createSpace({ name: "Praca", seesOthers: false });
  const source = { source: "seszat", environmentId: "laptop", threadId: "main" };
  lib.assign(source, space.id);
  const thread = { id: "main", title: "Main", modelSelection: { instanceId: "codex", model: "test" } };
  const addProject = { title: "Demo", repository: "example.org/demo" };
  const options = [{ environmentId: "office", label: "Office", projectSelectionRequired: true, addProject }];
  const calls = [];
  const host = { ready: true, shellCurrent: true, environmentId: "laptop", projects: [], threads: new Map([["main", thread]]),
    config: { settings: {}, providers: [], environment: { capabilities: { peerLinks: true, threadHandoffReservation: true } } },
    client: { async rpc(method, input) {
      calls.push({ method, input });
      if (method === "threadHandoff.options") return { options };
      const [move] = lib.handoffs();
      assert.equal(lib.spaceOf(move), space.id);
      return { state: "departing", handoffId: input.handoffId, environmentId: input.environmentId };
    } } };
  const app = workspace({ hosts: new Map([["laptop", host]]), emit() {},
    followThread(_, threadId, focus, update) {
      setImmediate().then(() => update({ messages: [], requests: [], modelSelection: thread.modelSelection }));
      return { threadId, stop() {}, projection: () => ({ thread }) };
    } });
  app.setHome(homeGrant(tet));
  await app.refresh();
  await app.open({ id: "desktop", ...source });
  await setImmediate();
  const { machines } = await app.call("desktop", "handoffOptions", { threadId: "main" });
  assert.deepEqual(machines[0].addProject, addProject);
  await app.call("desktop", "respond", { handoff: true, threadId: "main", environmentId: "office", addProject });
  app.dispose();
  const [move] = lib.handoffs();
  assert.deepEqual(calls.at(-1), { method: "threadHandoff.start", input: { threadId: "main", environmentId: "office",
    handoffId: move.handoffId, addProject } });
  assert.equal(lib.finishHandoff({ ...move, environmentId: "other", arrived: false }), false);
  home.db.exec("UPDATE lib_handoffs SET expires=0");
  const target = { ...host, environmentId: "office", threads: new Map([[move.threadId, { id: move.threadId, arrived: true }]]) };
  const other = workspace({ hosts: new Map([["office", target]]), emit() {} });
  t.after(() => other.dispose());
  other.setHome(homeGrant(tet));
  await other.refresh();
  await setImmediate();
  assert.deepEqual(lib.handoffs(), []);
  assert.equal(lib.spaceOf(move), space.id);
});

test("handoffOptions surfaces ThreadHandoffError with status 409 so web clients show the refusal message", async t => {
  const refusal = "Attached working folders would stay on this computer. Detach them to move just the conversation and its own files.";
  const thread = { id: "main", title: "Scratch", modelSelection: { instanceId: "codex", model: "test" } };
  const host = { ready: true, shellCurrent: true, environmentId: "laptop", name: "Laptop",
    projects: [], threads: new Map([["main", thread]]),
    config: { settings: {}, providers: [], environment: { capabilities: { peerLinks: true, threadHandoffReservation: true } } },
    client: { async rpc(method) {
      if (method === "threadHandoff.options") throw Object.assign(new Error(refusal), { _tag: "ThreadHandoffError", reason: "refused" });
      throw new Error(`unexpected ${method}`);
    } } };
  const app = workspace({ hosts: new Map([["laptop", host]]), emit() {},
    followThread(_, threadId, focus, update) {
      setImmediate().then(() => update({ messages: [], requests: [], modelSelection: thread.modelSelection }));
      return { threadId, stop() {}, projection: () => ({ thread }) };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "desktop", source: "seszat", environmentId: "laptop", threadId: "main" });
  await setImmediate();
  await assert.rejects(
    app.call("desktop", "handoffOptions", { threadId: "main" }),
    error => error.status === 409 && error.message === refusal,
  );
});

// Catches web/channel.mjs failing to forward live-thread previewMove and move to the Tet home.
test("web channel forwards live-thread previewMove and move to the Tet home", async t => {
  using db = new DatabaseSync(":memory:");
  const { createCatalog } = await import("../build/seszat/tet/catalog.mjs");
  const lib = createLibrary(db);
  const catalog = createCatalog(lib, new Map([["home", {}]]), new Map());
  const work = lib.createSpace({ name: "Work", seesOthers: false, visibleToOthers: false });
  let away = false, lost = false;
  const request = webContact(t, {
    homeEnvironmentId: "home",
    async request({ method, spaceId, params }) {
      if (method === "changes") return new Promise(() => {});
      if (method === "catalog") {
        if (away) return { status: 503, data: { error: "Tet is offline." } };
        return { status: 200, data: { value: { homeEnvironmentId: "home", assignments: lib.assignments(), spaces: lib.spaces() } } };
      }
      if (method === "previewMove" || method === "move") {
        const value = await catalog.move(spaceId, params, method === "move");
        return lost ? { status: 502, data: { error: "Lost." } } : { status: 200, data: { value } };
      }
      throw new Error(method);
    },
  });
  const ref = { source: "seszat", environmentId: "work-mac", threadId: "t1" };
  // Prime the channel's cached catalog before the move.
  assert.deepEqual((await request("navigation", {})).assignments, []);
  const preview = await request("previewMove", { spaceId: "personal", ref, to: work.id });
  assert.ok(preview.preview);
  assert.deepEqual(preview.readers, ["Work"]);
  await assert.rejects(request("move", { spaceId: "personal", ref, to: work.id, preview: "stale" }), { status: 409 });
  const listed = async () => (await request("navigation", {})).assignments.find(a => a.ref.threadId === "t1")?.spaceId;
  // A list read before the move must not stand in for one that cannot be read now.
  away = true;
  await request("move", { spaceId: "personal", ref, to: work.id, preview: preview.preview });
  assert.equal(lib.spaceOf(ref), work.id);
  await assert.rejects(listed(), { status: 503 });
  away = false;
  assert.equal(await listed(), work.id);

  // The same holds when the home moved the thread but its reply was lost.
  const back = await request("previewMove", { spaceId: work.id, ref, to: "personal" });
  lost = true;
  await assert.rejects(request("move", { spaceId: work.id, ref, to: "personal", preview: back.preview }), { status: 502 });
  assert.notEqual(await listed(), work.id);

  // Another device moved the thread. The refused question about the old Space is the first this page hears of it.
  lost = false;
  lib.move(ref, work.id, { commit: true });
  await assert.rejects(request("previewMove", { spaceId: "personal", ref, to: work.id }), { status: 404 });
  assert.equal(await listed(), work.id);
});

// The thread can be on a computer without a library, so the page asks the home about its files itself.
test("web channel asks the Tet home about the files of a thread and passes on only the reviewed ones", async t => {
  const calls = [];
  const request = webContact(t, { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes") return new Promise(() => {});
    calls.push([method, params]);
    return method === "threadFiles" ? { status: 200, data: { value: { files: [], pending: [], kept: 1 } } } : { status: 409, data: { error: "Delete the conversation first." } };
  } });
  const ref = { environmentId: "work-mac", threadId: "t1" }, live = { source: "seszat", ...ref };
  assert.equal((await request("threadFiles", { ref })).kept, 1);
  const files = [{ id: "f", revisionId: "r", spaceId: "personal" }];
  await assert.rejects(request("deleteThreadFiles", { ref, files, pending: [] }), { status: 409 });
  assert.deepEqual(wire(calls.filter(([method]) => method !== "catalog")), [["threadFiles", { ref: live }], ["deleteThreadFiles", { ref: live, files, pending: [] }]]);
});

// Passing an AbortSignal from the standalone HTTP listener must not opt into the remote portal's initial projection wait.
test("standalone web open returns immediately with an AbortSignal while remote channels still wait", { timeout: 5000 }, async t => {
  const ref = { environmentId: "home", threadId: "conversation" };
  const messages = [{ id: "m-1", ref, text: "Hello" }];
  const ok = value => ({ status: 200, data: { value } });
  function makeHost(remote) {
    let release, opens = 0;
    const tet = { homeEnvironmentId: "home", async request({ method, params }) {
      if (method === "changes") return new Promise(() => {});
      if (method === "panel") return ok({ notifications: [], watches: [], jobs: [], helpers: [] });
      if (method === "catalog") return ok({ assignments: [], homeEnvironmentId: "home", available: true, spaces: [{ id: "personal" }] });
      if (method === "history") return ok({ messages: [], live: ref });
      if (method === "contact") {
        if (params.after) return new Promise(() => {});
        opens++;
        await new Promise(resolve => { release = resolve; });
        return ok({ ref, version: 1, messages, requests: [] });
      }
      throw new Error(method);
    } };
    const app = connect({ hosts: [], tet, remote }, () => true);
    t.after(() => app.dispose());
    return { app, release: () => release?.(), opens: () => opens };
  }

  const client = { id: "browser" };
  const local = makeHost(false);
  await local.app.ensureHome();
  const localSignal = new AbortController();
  const opened = await local.app.open(client, { mode: "tet", spaceId: "personal" }, localSignal.signal);
  assert.equal(opened.state.loading, true);
  assert.deepEqual(opened.state.messages, []);
  const poll = local.app.request(client, "poll", { id: opened.id, after: opened.version, seen: opened.revision, delta: true }, localSignal.signal);
  local.release();
  const next = await poll;
  const applied = applyViewDelta(opened.state, opened.version, next.delta);
  assert.equal(applied.loading, false);
  assert.deepEqual(applied.messages, messages);
  await local.app.request(client, "close", { id: opened.id }, localSignal.signal);

  // Disconnect cancellation still rejects and releases the view on standalone open.
  const cancelled = new AbortController();
  cancelled.abort(new DOMException("Disconnected", "AbortError"));
  await assert.rejects(local.app.open(client, { mode: "tet", spaceId: "personal" }, cancelled.signal), { name: "AbortError" });

  // Remote portal channels keep waiting briefly so a quick projection fits in the opening reply.
  const portal = makeHost(true);
  await portal.app.ensureHome();
  const portalSignal = new AbortController();
  const pending = portal.app.open(client, { mode: "tet", spaceId: "personal" }, portalSignal.signal);
  while (portal.opens() === 0) await setImmediate();
  portal.release();
  const populated = await pending;
  assert.equal(populated.state.loading, false);
  assert.deepEqual(populated.state.messages, messages);
  await portal.app.request(client, "close", { id: populated.id }, portalSignal.signal);

  // Aborting a remote open mid-wait still rejects without leaking the view.
  const midAbort = new AbortController();
  const waiting = portal.app.open(client, { mode: "tet", spaceId: "personal" }, midAbort.signal);
  while (portal.opens() < 2) await setImmediate();
  midAbort.abort(new DOMException("Disconnected", "AbortError"));
  await assert.rejects(waiting, { name: "AbortError" });
});

// Catches a part of the conversation, such as the list of background commands, taking the updates away from
// the whole page, which then stays on "Loading thread…".
test("every subscriber on the web page gets updates until it leaves", () => {
  const page = [], part = [];
  const leavePage = subscribe(update => page.push(update));
  const leavePart = subscribe(update => part.push(update));
  publish(1);
  leavePart();
  publish(2);
  leavePage();
  assert.deepEqual([page, part], [[1, 2], [1]]);
});

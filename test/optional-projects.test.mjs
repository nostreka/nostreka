// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createFileSearch } from "../build/seszat/tet/file-search.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { folderKey, projectKey, savedKey, sharedProject } from "../client/view/file-collection.js";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { serveDevice } from "../build/seszat/web/channel.mjs";
import { binaryExchange } from "../build/seszat/web/page/exchange.js";

const finder = fs.readFileSync(new URL("../client/view/file-finder.js", import.meta.url), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "");
const { foundFile } = runInNewContext(finder + "\n({ foundFile })", { folderKey, projectKey, savedKey, Intl, locale: "en", t: en => en });
const thread = (threadId, environmentId = "work") => ({ source: "seszat", environmentId, threadId });

test("before projects are enabled, no schema migration runs on lib_threads and normal threads still work", () => {
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const cols = db.prepare("PRAGMA table_info(lib_threads)").all().map(c => c.name);
  assert.equal(cols.includes("projectId"), false);

  lib.assign(thread("t-1"), "personal");
  assert.equal(lib.spaceOf(thread("t-1")), "personal");
  assert.equal(lib.projectOf(thread("t-1")), null);
  assert.throws(() => lib.setThreadProject(thread("t-1"), "proj-1"), { status: 503 });
});

test("repository-free projects with Polish names, persistent assignment independent of placedBy, change and detach", () => {
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db, ref => ref, { projects: true });

  const wiata = lib.createProject({ name: "Budowa wiaty — żółć i gęślą jaźń", parentId: "personal" });
  const dach = lib.createProject({ name: "Dachówka i rynny", parentId: "personal" });
  assert.equal(wiata.parentId, "personal");
  assert.equal(wiata.name, "Budowa wiaty — żółć i gęślą jaźń");
  assert.equal(wiata.seesOthers, true);
  assert.equal(wiata.visibleToOthers, true);

  const workSpace = lib.createSpace({ name: "Praca", seesOthers: true, visibleToOthers: false });
  const workProj = lib.createProject({ name: "Projekt w Pracy", parentId: workSpace.id });
  assert.equal(workProj.visibleToOthers, false);

  // Thread in Personal with placedBy = null stays in Personal, placedBy remains null.
  const t1 = thread("t-polish");
  lib.setThreadProject(t1, wiata.id);
  assert.equal(lib.spaceOf(t1), "personal");
  assert.equal(lib.projectOf(t1), wiata.id);
  const row1 = db.prepare("SELECT spaceId, placedBy, projectId FROM lib_threads WHERE key=?").get(JSON.stringify(t1));
  assert.equal(row1.spaceId, "personal");
  assert.equal(row1.placedBy, null);
  assert.equal(row1.projectId, wiata.id);
  // Assigning a project stops auto-routing from moving the thread out of Personal.
  assert.equal(lib.unplaced(t1), false);

  // Cannot assign a project from another Space.
  assert.throws(() => lib.setThreadProject(t1, workProj.id), { status: 409 });

  // Change project in the same Space and then detach; placedBy stays null.
  lib.setThreadProject(t1, dach.id);
  assert.equal(lib.projectOf(t1), dach.id);
  lib.setThreadProject(t1, null);
  assert.equal(lib.projectOf(t1), null);
  const rowAfterDetach = db.prepare("SELECT spaceId, placedBy, projectId FROM lib_threads WHERE key=?").get(JSON.stringify(t1));
  assert.equal(rowAfterDetach.placedBy, null);
  assert.equal(rowAfterDetach.projectId, null);

  // Manual Space placement (placedBy = 'person') is preserved when setting/detaching a project.
  const t2 = thread("t-manual");
  lib.assign(t2, workSpace.id);
  lib.setThreadProject(t2, workProj.id);
  assert.equal(lib.projectOf(t2), workProj.id);
  assert.equal(db.prepare("SELECT placedBy FROM lib_threads WHERE key=?").get(JSON.stringify(t2)).placedBy, "person");
  lib.setThreadProject(t2, null);
  assert.equal(db.prepare("SELECT placedBy FROM lib_threads WHERE key=?").get(JSON.stringify(t2)).placedBy, "person");
});

test("starting from a project sets context inherited by continuations, handoffs and subagents", () => {
  const db = new DatabaseSync(":memory:");
  const parents = new Map();
  const sourceOf = ref => parents.get(ref.threadId) ?? ref;
  const lib = createLibrary(db, sourceOf, { projects: true });

  const wiata = lib.createProject({ name: "Budowa wiaty", parentId: "personal" });

  // Start directly from the project: Space is Personal, projectId is wiata.
  const root = thread("root-1");
  lib.assign(root, wiata.id);
  assert.equal(lib.spaceOf(root), "personal");
  assert.equal(lib.projectOf(root), wiata.id);

  // Subagent inherits both Space and projectId via sourceThread.
  const sub = thread("sub-1");
  parents.set("sub-1", root);
  assert.equal(lib.spaceOf(sub), "personal");
  assert.equal(lib.projectOf(sub), wiata.id);
  assert.throws(() => lib.setThreadProject(sub, null), { status: 409 });

  // Handoff to another computer inherits projectId.
  const handoff = lib.reserveHandoff("personal", root, "laptop");
  assert.equal(lib.projectOf({ source: "seszat", environmentId: "laptop", threadId: handoff.threadId }), wiata.id);

  // Archived conversation continuation inherits projectId.
  const archived = { source: "chatgpt", environmentId: "import", threadId: "chat-1" };
  lib.importConversation({ ...archived, title: "Wiaty", messages: [{ id: "m1", role: "user", author: "Kacper", createdAt: "2026-12-30T10:00:00Z", text: "Wiata" }] });
  lib.setThreadProject(archived, wiata.id);
  const live = lib.linkContinuation(archived, thread("cont-1"));
  assert.equal(lib.projectOf(live), wiata.id);
  assert.equal(lib.assignments().find(a => a.ref.threadId === "cont-1")?.projectId, wiata.id);
});

test("moving threads and projects across Spaces with different visibility previews reach, preserves manual placement, and cleans invalid assignments even after older apps", () => {
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db, ref => ref, { projects: true });
  const catalog = createCatalog(lib, new Map(), new Map());

  const hidden = lib.createSpace({ name: "Prywatne", seesOthers: false, visibleToOthers: false });
  const visible = lib.createSpace({ name: "Wspólne", seesOthers: true, visibleToOthers: true });
  const proj = lib.createProject({ name: "Sprawa sądowa", parentId: hidden.id });

  const manualThread = thread("t-manual");
  lib.assign(manualThread, hidden.id, proj.id); // placedBy = 'person' (non-personal Space)
  assert.equal(lib.projectOf(manualThread), proj.id);

  // Moving thread to another Space reports clearsProject in preview and clears projectId on commit.
  const threadMovePreview = lib.move(manualThread, visible.id, { commit: false });
  assert.equal(threadMovePreview.clearsProject, "Sprawa sądowa");
  assert.ok(threadMovePreview.gained.some(s => s.id === "personal"));
  lib.move(manualThread, visible.id, { commit: true });
  assert.equal(lib.spaceOf(manualThread), visible.id);
  assert.equal(lib.projectOf(manualThread), null);

  // Reassign a manually placed thread in hidden and preview moving the project from hidden -> visible.
  const tStay = thread("t-stay");
  lib.assign(tStay, hidden.id);
  lib.setThreadProject(tStay, proj.id);
  const projPreview = catalog.previewProjectMove(proj.id, visible.id);
  assert.ok(projPreview.readers.includes("Personal"));
  assert.equal(projPreview.detachedThreads, 1);
  assert.equal(projPreview.movingThreads, 0);

  // Moving project from hidden -> visible leaves manually placed thread in hidden and clears its projectId.
  lib.updateSpace(proj.id, { parentId: visible.id });
  assert.equal(lib.spaceOf(tStay), hidden.id);
  assert.equal(lib.projectOf(tStay), null);

  // Where only the new Space itself could read them, the threads started in the project follow it. One taken out of it stays,
  // and so does one that the person put into the project later.
  const open = lib.createProject({ name: "Ogród", parentId: visible.id });
  const tFollow = thread("t-follow"), tLeft = thread("t-left"), tLater = thread("t-later");
  lib.assign(tFollow, visible.id, open.id);
  lib.assign(tLeft, visible.id, open.id);
  lib.setThreadProject(tLeft, null);
  lib.assign(tLater, visible.id);
  lib.setThreadProject(tLater, open.id);
  const openPreview = catalog.previewProjectMove(open.id, hidden.id);
  assert.deepEqual([openPreview.movingThreads, openPreview.detachedThreads, openPreview.readers], [1, 1, ["Prywatne"]]);
  lib.updateSpace(open.id, { parentId: hidden.id });
  assert.deepEqual([tFollow, tLeft, tLater].map(ref => [lib.spaceOf(ref), lib.projectOf(ref)]),
    [[hidden.id, open.id], [visible.id, null], [visible.id, null]]);

  // The same in Personal, where nobody placed an ordinary thread.
  const shed = lib.createProject({ name: "Szopa", parentId: "personal" });
  const started = thread("p-started"), added = thread("p-added");
  lib.assign(started, "personal", shed.id);
  lib.assign(added, "personal");
  lib.setThreadProject(added, shed.id);
  const shedPreview = catalog.previewProjectMove(shed.id, visible.id);
  assert.deepEqual([shedPreview.movingThreads, shedPreview.detachedThreads], [1, 1]);
  lib.updateSpace(shed.id, { parentId: visible.id });
  assert.deepEqual([started, added].map(ref => [lib.spaceOf(ref), lib.projectOf(ref)]), [[visible.id, shed.id], ["personal", null]]);

  // Old-app simulation: move a thread in SQLite directly without clearing projectId, then restart library.
  const tOld = thread("t-old-app");
  lib.assign(tOld, visible.id, proj.id);
  assert.equal(lib.projectOf(tOld), proj.id);
  db.prepare("UPDATE lib_threads SET spaceId=? WHERE key=?").run(hidden.id, JSON.stringify(tOld));
  // Reopen library (simulating restart after an older app modified lib_threads).
  const lib2 = createLibrary(db, ref => ref, { projects: true });
  assert.equal(lib2.spaceOf(tOld), hidden.id);
  assert.equal(lib2.projectOf(tOld), null);
});

test("delivered files appear in the assigned project via association without copying to the project folder", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-opt-proj-"));
  try {
    const db = new DatabaseSync(":memory:");
    const spacesRoot = join(dir, "Spaces");
    const libRoot = join(dir, "Library");
    fs.mkdirSync(spacesRoot, { recursive: true });
    fs.mkdirSync(libRoot, { recursive: true });
    const lib = createLibrary(db, ref => ref, {
      projects: true,
      storage: {
        tetDir: join(dir, "tet"),
        localHostId: "home",
        nostrekaHome: null,
        seszatHome: null,
        roots: [{ id: "bulk", path: spacesRoot, stagingDir: join(dir, "s-stage") }],
        libraryRoots: [{ id: "library", path: libRoot, stagingDir: join(dir, "l-stage") }],
      },
    });

    const wiata = lib.createProject({ name: "Budowa wiaty", parentId: "personal" });
    const t = thread("t-wiata", "home");
    lib.assign(t, "personal");

    const deliveries = createDeliveries(db, {
      rootId: "library",
      lib,
      storage: null,
      resolve: () => lib.space("personal"),
      rootOf: ({ environmentId, threadId }) => JSON.stringify(thread(threadId, environmentId)),
    });

    const payload = Buffer.from("Kosztorys drewna na wiatę");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const caller = { environmentId: "home", threadId: "t-wiata", op: "begin" };
    const begun = await deliveries.call({ ...caller, operationId: "op-wiata-0001", name: "kosztorys.pdf", mime: "application/pdf", size: payload.length, sha256 });
    assert.equal(begun.state, "pending");
    await deliveries.call({ ...caller, op: "chunk", operationId: "op-wiata-0001", offset: 0, base64: payload.toString("base64") });
    const committed = await deliveries.call({ ...caller, op: "commit", operationId: "op-wiata-0001" });
    assert.equal(committed.state, "confirmed");
    assert.equal(committed.fileRef.projectId, undefined);

    const search = createFileSearch(db, { lib, readers: new Map(), storage: null, deliveries, contact: () => false });

    // Before assigning the project, searching the project does NOT show the Personal thread's file.
    const before = await search(() => ({ reader: wiata.id, spaces: [wiata], visible: () => true }), { query: "" }, new AbortController().signal);
    assert.equal(before.items.length, 0);

    // Assign the thread to the project: no files copied to project folder, yet the delivery is immediately visible in project search!
    lib.setThreadProject(t, wiata.id);
    const projectFolder = join(spacesRoot, wiata.folderName);
    const diskFiles = fs.existsSync(projectFolder) ? fs.readdirSync(projectFolder) : [];
    assert.equal(diskFiles.length, 0);

    const after = await search(() => ({ reader: wiata.id, spaces: [wiata], visible: () => true }), { query: "" }, new AbortController().signal);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].name, "kosztorys.pdf");
    assert.equal(after.items[0].spaceId, "personal");
    assert.equal(after.items[0].spaceName, "Personal");
    assert.equal(after.items[0].projectId, wiata.id);
    // Found from the whole Space, a question about it still belongs to the project. A neighbour's file does not.
    const wide = await search(() => ({ reader: "personal", spaces: [lib.space("personal")], visible: () => true }), { query: "kosztorys" }, new AbortController().signal);
    const row = foundFile(wide.items[0], { spaceId: "personal" });
    assert.deepEqual([row.spaceId, sharedProject([row], "personal", "personal")], ["personal", wiata.id]);
    assert.equal(sharedProject([foundFile(wide.items[0], { spaceId: "personal", known: { key: "saved", spaceId: "personal" } })], "personal", "personal"), wiata.id);
    assert.equal(sharedProject([{ spaceId: "neighbour" }], "personal", wiata.id), "neighbour");
    assert.equal(sharedProject([{ spaceId: "neighbour" }, row], "personal", wiata.id), undefined);
    assert.equal(sharedProject([{ spaceId: "personal" }], "personal", wiata.id), undefined);
    assert.equal(after.items[0].fileRef.projectId, wiata.id);

    // Opening the search result using its returned spaceId/itemId/revisionId succeeds through catalog.document.
    const catalog = createCatalog(lib, new Map(), new Map(), () => null, deliveries.bytes);
    // The page of the project lists it too, still as a file of its Space.
    const [listed] = catalog.library(wiata.id).filter(row => row.projectIds?.includes(wiata.id));
    assert.equal(listed.title, "kosztorys.pdf");
    assert.equal(listed.spaceId, "personal");
    const opened = await catalog.document(after.items[0].spaceId, after.items[0].itemId, after.items[0].revisionId);
    assert.equal(Buffer.from(opened.base64, "base64").toString("utf8"), "Kosztorys drewna na wiatę");

    // Detaching removes it from the project view while keeping it in Personal.
    lib.setThreadProject(t, null);
    const detached = await search(() => ({ reader: wiata.id, spaces: [wiata], visible: () => true }), { query: "" }, new AbortController().signal);
    assert.equal(detached.items.length, 0);
    const inPersonal = await search(() => ({ reader: "personal", spaces: [lib.space("personal")], visible: () => true }), { query: "" }, new AbortController().signal);
    assert.equal(inPersonal.items.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linkProjects preserves custom display name across restarts while syncing normal Kata renames", () => {
  const db = new DatabaseSync(":memory:");
  const lib1 = createLibrary(db, ref => ref, { projects: true });
  const other = lib1.createSpace({ name: "Ogród" });
  const p1 = lib1.createProject({ id: "kata-01a", name: "Wiata", kataProject: "Wiata", parentId: "personal" });
  const p2 = lib1.createProject({ id: "kata-01b", name: "Wiata", kataProject: "Wiata 2", parentId: other.id });
  assert.equal(p1.name, "Wiata");
  assert.equal(p2.name, "Wiata");

  // Simulate restart: fresh createLibrary has an empty in-memory projects map.
  const lib2 = createLibrary(db, ref => ref, { projects: true });
  lib2.linkProjects([
    { id: "kata-01a", name: "WiataRenamed" },
    { id: "kata-01b", name: "Wiata 2" },
  ]);
  // Normal project without custom display name syncs its Kata rename.
  assert.equal(lib2.space("kata-01a").name, "WiataRenamed");
  // Project whose display name differed from its technical Kata name keeps its display name!
  assert.equal(lib2.space("kata-01b").name, "Wiata");
});

test("homeGrant allows createProject, setThreadProject, previewProjectMove, and reserve with projectId while sanitizing ref", async () => {
  const calls = [];
  const grant = homeGrant({
    owner: "owner",
    homeEnvironmentId: "home",
    request: async (req) => {
      calls.push(req);
      return { status: 200, data: { ok: true } };
    },
  });

  const c1 = await grant.request({ method: "createProject", spaceId: "personal", params: { name: "Żółć", parentId: "personal" } });
  assert.equal(c1.status, 200);

  const c2 = await grant.request({
    method: "setThreadProject",
    spaceId: "personal",
    params: { ref: { source: "seszat", environmentId: "work", threadId: "t1", extra: "drop-me" }, projectId: "proj-1" },
  });
  assert.equal(c2.status, 200);
  assert.deepEqual(calls.at(-1).params, { ref: { source: "seszat", environmentId: "work", threadId: "t1" }, projectId: "proj-1" });

  const c3 = await grant.request({ method: "previewProjectMove", spaceId: "personal", params: { id: "proj-1", parentId: "other" } });
  assert.equal(c3.status, 200);

  const c4 = await grant.request({ method: "reserve", spaceId: "personal", params: { environmentId: "work", projectId: "proj-1" } });
  assert.equal(c4.status, 200);
  assert.equal(calls.at(-1).params.projectId, "proj-1");
});

// Catches a page of Connect whose choice of a project is confirmed but never reaches the home.
test("a page that reaches its work computer apart from Tet creates, reserves and changes a project through the channel", { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-projects-channel-"));
  const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, projects: true,
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "none" } }], libraryOptions: { defaultsDir: null } }, () => {});
  const wire = message => JSON.parse(JSON.stringify(message));
  const server = { binary: true, sendBinary: (id, bytes) => browser.onbinary(id, bytes), async send(message) { browser.onmessage(wire(message)); } };
  const browser = { async send(message) { server.onmessage(wire(message)); }, sendBinary: (id, bytes) => server.onbinary(id, bytes) };
  serveDevice(server, "device", { web: true, tet: { owner: "owner", homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; }
    catch (error) { return { status: error.status ?? 500, data: { error: error.message } }; }
  } } }, () => true);
  t.after(async () => { server.onclose(); await home.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const request = binaryExchange(browser);
  const { id } = await request("open", { mode: "spaces", spaceId: "personal" });
  const project = await request("call", { id, method: "createProject", params: { name: "Wiata – żółć", parentId: "personal" } });
  assert.deepEqual([project.name, project.parentId], ["Wiata – żółć", "personal"]);
  const stored = threadId => ({ ...home.db.prepare("SELECT spaceId, projectId FROM lib_threads WHERE key=?").get(JSON.stringify(thread(threadId, "laptop"))) });
  const { threadId } = await request("reserve", { environmentId: "laptop", spaceId: "personal", projectId: project.id });
  assert.deepEqual(stored(threadId), { spaceId: "personal", projectId: project.id });
  const ref = { environmentId: "laptop", threadId };
  await request("setThreadProject", { spaceId: "personal", ref, projectId: null });
  assert.deepEqual(stored(threadId), { spaceId: "personal", projectId: null });
  await request("setThreadProject", { spaceId: "personal", ref, projectId: project.id });
  assert.deepEqual(stored(threadId), { spaceId: "personal", projectId: project.id });
});

// Catches a draft in the desktop browser that forgets its project after dictation, a list of skills or a change of computer.
test("a new thread in the desktop browser keeps the chosen project until the person changes it", async () => {
  const source = fs.readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const tab = {}, home = { environmentId: "home" }, laptop = { environmentId: "laptop", account: "me" }, calls = [];
  let saved;
  const view = { id: "draft", environmentId: "home", spaceId: "garden", sealedDraft: "text" };
  const win = { gBrowser: { selectedTab: tab } }, entry = { win, view, tab };
  const handle = runInNewContext("(" + source.match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    panels: new Map(), closing: new Set(), catalog: { spaces: [{ id: "garden" }, { id: "work" }] },
    ownerOf: () => home, valid: () => true, broker: async (_, { method }) => { calls.push(method); return {}; },
    persist: ({ view: { spaceProjectId } }) => { saved = spaceProjectId; }, push() {}, ready: async () => ({}),
    hostFor: () => laptop, canDraft: () => true, allHosts: () => [home, laptop], draft: () => ({ text: "text" }), spaceOf: v => v.spaceId,
    projectFor: () => null, protectLocal: value => value, release() {}, remember: (_, next) => { saved = next.spaceProjectId; }, load() {},
  });
  await handle(entry, "setThreadProject", { projectId: "shed" });
  for (const method of ["skills", "dictate", "checkProviders", "createProject"]) await handle(entry, method, {});
  assert.deepEqual([view.spaceProjectId, saved], ["shed", "shed"]);
  assert.deepEqual(calls, ["setThreadProject", "skills", "dictate", "checkProviders", "createProject"]);
  await handle(entry, "switchComputer", { environmentId: "laptop" });
  assert.equal(saved, "shed");
  await handle(entry, "setThreadProject", { projectId: null });
  assert.deepEqual([view.spaceProjectId, saved], [undefined, undefined]);
  // A project belongs to one Space.
  await handle(entry, "setThreadProject", { projectId: "shed" });
  await handle(entry, "switchSpace", { spaceId: "work" });
  assert.deepEqual([view.spaceId, view.spaceProjectId, saved], ["work", undefined, undefined]);
});

// Catches "It failed. Try again." after a project was created, because its page opened before the browser knew the project.
test("the desktop browser waits until it knows a new project before its page opens", async () => {
  const source = fs.readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const view = { id: "page", mode: "space", spaceId: "garden" }, observers = new Set(), catalog = { spaces: [{ id: "garden" }] };
  const handle = runInNewContext(`${source.match(/^const listedSpace = .*$/m)[0]}
    ${source.match(/^function spaceListed\([\s\S]*?^}/m)[0]}
    (${source.match(/^async function handle\([\s\S]*?^}/m)[0]})`, {
    panels: new Map(), catalog, catalogTopic: "catalog", setTimeout, clearTimeout, ownerOf: () => ({ environmentId: "home" }), valid: () => true,
    broker: async () => ({ id: "shed" }), Services: { obs: { addObserver: f => observers.add(f), removeObserver: f => observers.delete(f) } },
  });
  let created;
  const creating = handle({ win: {}, view, tab: {} }, "createProject", { name: "Shed" }).then(value => { created = value; });
  await new Promise(setImmediate);
  assert.equal(observers.size, 1);
  for (const check of observers) check();
  await new Promise(setImmediate);
  assert.equal(created, undefined);
  catalog.spaces.push({ id: "shed", parentId: "garden" });
  for (const check of observers) check();
  await creating;
  assert.deepEqual([created.id, observers.size], ["shed", 0]);
});

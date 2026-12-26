// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { watchRepositories } from "../build/seszat/connect/thread-repositories.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary, sees } from "../build/seszat/tet/library.mjs";
import { sourceThread } from "../build/seszat/tet/lineage.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";

const thread = threadId => ({ source: "seszat", environmentId: "work", threadId });
const project = name => ({ id: "kata-" + name, name });

// Catches an upgrade that makes a project easier to find than it was, or loses the Space of threads kept in a project.
test("an upgrade moves only untouched projects into Personal", () => {
  using db = new DatabaseSync(":memory:");
  createLibrary(db).linkProjects(["plain", "used", "hidden"].map(project));
  // The shape before projects had a Space.
  db.exec(`DROP VIEW lib_access; ALTER TABLE lib_spaces DROP COLUMN parentId; ALTER TABLE lib_threads DROP COLUMN placedBy;
    UPDATE lib_spaces SET visibleToOthers=0 WHERE id='kata-hidden'`);
  db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,'kata-used')").run(JSON.stringify(thread("old")));
  const lib = createLibrary(db);
  lib.linkProjects(["plain", "used", "hidden", "later"].map(project));
  assert.deepEqual(lib.spaces().map(row => [row.name, row.parentId ?? null]),
    [["Personal", null], ["plain", "personal"], ["used", null], ["hidden", null], ["later", "personal"]]);
  assert.equal(lib.spaceOf(thread("old")), "kata-used");
  assert.equal(lib.canRead("personal", thread("old")), true);
  assert.equal(lib.space("kata-hidden").visibleToOthers, false);
  // A project that was its own Space brings its threads along, unless that would open them to more Spaces.
  lib.updateSpace("kata-used", { parentId: "personal" });
  assert.equal(lib.spaceOf(thread("old")), "personal");
  db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,'kata-hidden')").run(JSON.stringify(thread("secret")));
  assert.throws(() => lib.updateSpace("kata-hidden", { parentId: "personal" }), { status: 409 });
  // An export from before the upgrade still names the project.
  const old = { source: "backup", environmentId: "work", threadId: "exported", title: "Old", messages: [] };
  assert.equal(lib.importConversation(old, { spaceId: "kata-plain" }).spaceId, "personal");
});

// Catches a hidden project shown by the previous release, and what that release changed being lost or widened.
test("switches survive a visit to the previous release", () => {
  using db = new DatabaseSync(":memory:");
  let lib = createLibrary(db);
  lib.linkProjects(["shop", "site", "blog"].map(project));
  const client = lib.createSpace({ name: "Client" });
  for (const id of ["kata-shop", "kata-site"]) lib.updateSpace(id, { parentId: client.id });
  lib.updateSpace(client.id, { visibleToOthers: false });
  const row = id => db.prepare("SELECT seesOthers, visibleToOthers FROM lib_spaces WHERE id=?").get(id);
  assert.deepEqual({ ...row("kata-shop") }, { seesOthers: 1, visibleToOthers: 0 });
  // It writes each row on its own and puts a thread straight into a project.
  db.exec(`UPDATE lib_spaces SET seesOthers=0 WHERE id='${client.id}'; UPDATE lib_spaces SET visibleToOthers=0 WHERE id='kata-blog'`);
  db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,'kata-site')").run(JSON.stringify(thread("direct")));
  lib = createLibrary(db);
  assert.deepEqual({ ...row("kata-shop") }, { seesOthers: 0, visibleToOthers: 0 });
  assert.deepEqual([lib.space("kata-blog").parentId, lib.space("kata-blog").visibleToOthers], [undefined, false]);
  assert.equal(lib.spaceOf(thread("direct")), client.id);
  // It keeps this view. A project it closes is closed at once, to its Space and to the other projects there.
  db.exec("UPDATE lib_spaces SET parentId='personal', seesOthers=1, visibleToOthers=0 WHERE id IN ('kata-blog','kata-shop')");
  const reads = db.prepare("SELECT 1 FROM lib_access WHERE reader=? AND source='kata-blog'");
  assert.deepEqual(["kata-blog", "personal", "kata-shop"].map(reader => !!reads.get(reader)), [true, false, false]);
});

// Catches a thread that leaves the Space the person chose in the previous release once its project comes by again.
test("a move made in the previous release stays", () => {
  using db = new DatabaseSync(":memory:");
  let lib = createLibrary(db);
  lib.linkProjects([project("shop")]);
  const work = lib.createSpace({ name: "Work" });
  lib.updateSpace("kata-shop", { parentId: work.id });
  lib.place(thread("plan"), "kata-shop");
  db.exec("UPDATE lib_threads SET spaceId='personal'");
  lib = createLibrary(db);
  for (const parentId of ["personal", work.id]) lib.updateSpace("kata-shop", { parentId });
  assert.equal(lib.spaceOf(thread("plan")), "personal");
});

// Catches Tet losing the thread it looks after when the project moves, one half of a conversation moving without the
// other, and a takeover that failed but still decides where the thread belongs.
test("a thread Tet looks after keeps its Space and its matter", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), lib = createLibrary(db);
  const matters = createMatters(db, { home: { ready: true }, changed() {}, now: () => 0, updateWake: () => new Date(60000).toISOString(), allowed: () => true,
    recent: () => ({}), jobResult: () => ({ status: "idle" }), jobInSpace: lib.canRead, keep: lib.keep });
  const adopt = (ref, register = () => ({ title: "Plan", agent: "Codex", messageId: null })) =>
    matters.adopt(lib.spaceOf(ref), { messageId: "asked" }, ref, "Worker", false, signal, register);
  const [work, home] = ["Work", "Home"].map(name => lib.createSpace({ name }));
  // This project is still a Space of its own.
  lib.linkProjects([{ ...project("shop"), parentId: null }]);
  lib.assign(thread("plan"), "kata-shop");
  const { id } = await adopt(thread("plan"));
  for (const { id: parentId } of [work, home]) {
    lib.updateSpace("kata-shop", { parentId });
    assert.equal(lib.spaceOf(thread("plan")), work.id);
    assert.equal(matters.read("kata-shop", id).id, id);
  }
  // The person moves the thread itself. Tet goes on where the matter's Space can see it.
  const hidden = lib.createSpace({ name: "Hidden", visibleToOthers: false });
  for (const [to, reachable] of [["personal", true], [hidden.id, false], [home.id, true]]) {
    lib.move(thread("plan"), to, { commit: true });
    assert.deepEqual(matters.list("kata-shop").map(matter => matter.id), reachable ? [id] : []);
    if (reachable) assert.equal(matters.read("kata-shop", id).id, id);
    else assert.throws(() => matters.read("kata-shop", id), { status: 404 });
  }
  // The archived part of a conversation goes wherever the live part goes.
  const archived = { source: "backup", environmentId: "work", threadId: "before" };
  lib.place(thread("live"), "kata-shop");
  db.prepare("INSERT INTO lib_threads(key,spaceId,continuation,placedBy) VALUES (?,?,?,'kata-shop')")
    .run(JSON.stringify(archived), home.id, JSON.stringify(thread("live")));
  await adopt(thread("live"));
  lib.updateSpace("kata-shop", { parentId: work.id });
  assert.deepEqual(db.prepare("SELECT DISTINCT spaceId FROM lib_threads WHERE key LIKE '%live%' OR key LIKE '%before%'").all()
    .map(row => row.spaceId), [home.id]);
  await assert.rejects(adopt(thread("lost"), () => {
    assert.deepEqual([matters.adopts(thread("lost")), matters.holds(thread("lost"))], [true, false]);
    throw new Error("The computer went away.");
  }));
  assert.deepEqual([matters.adopts(thread("lost")), lib.unplaced(thread("lost"))], [false, true]);
});

// Catches a project that escapes its Space's switches, or work in a hidden Space that cannot reach its own project.
test("a project follows the switches and the archive of its Space", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([project("shop"), project("site")]);
  const client = lib.createSpace({ name: "Client", visibleToOthers: false });
  lib.updateSpace("kata-shop", { parentId: client.id });
  const access = (reader, source) => {
    const viewed = !!db.prepare("SELECT 1 FROM lib_access WHERE reader=? AND source=?").get(reader, source);
    assert.equal(viewed, sees(lib.space(reader), lib.space(source)), `${reader} → ${source}`);
    return viewed;
  };
  assert.deepEqual([access("personal", "kata-shop"), access(client.id, "kata-shop"), access("kata-shop", client.id),
    access(client.id, "kata-site"), access("personal", "kata-site")], [false, true, true, true, true]);
  lib.updateSpace(client.id, { archived: true });
  assert.equal(lib.space("kata-shop").archived, true);
  lib.updateSpace("kata-shop", { description: "Shop" });
  lib.updateSpace(client.id, { archived: false, visibleToOthers: true });
  assert.deepEqual([lib.space("kata-shop").archived, access("personal", "kata-shop")], [false, true]);
  for (const parentId of ["kata-site", "kata-shop"]) assert.throws(() => lib.updateSpace("kata-shop", { parentId }), { status: 400 });
  assert.throws(() => lib.updateSpace(client.id, { parentId: "personal" }), { status: 400 });
  assert.throws(() => lib.deleteSpace(client.id), { status: 409 });
});

// Catches placement that overrides the person, hides a thread for good or leaves it behind when its project moves.
test("a thread follows the project it works on until the person moves it", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([project("shop"), project("site")]);
  const [work, home] = ["Work", "Home"].map(name => lib.createSpace({ name }));
  lib.updateSpace("kata-shop", { parentId: work.id });
  lib.assign(thread("first"), "personal");
  assert.equal(lib.place(thread("first"), "kata-shop").id, work.id);
  assert.equal(lib.spaceOf(thread("first")), work.id);
  // The first project decides, once.
  lib.updateSpace("kata-site", { parentId: home.id });
  assert.equal(lib.place(thread("first"), "kata-site"), null);
  // A thread placed while its project was still in Personal joins the Space the project moves to.
  lib.linkProjects([project("shop"), project("site"), project("new")]);
  assert.equal(lib.place(thread("early"), "kata-new"), null);
  assert.equal(lib.spaceOf(thread("early")), "personal");
  lib.updateSpace("kata-new", { parentId: home.id });
  assert.equal(lib.spaceOf(thread("early")), home.id);
  // The person's choice stays, even back in Personal.
  lib.move(thread("first"), "personal", { commit: true });
  assert.equal(lib.unplaced(thread("first")), false);
  lib.updateSpace("kata-shop", { parentId: home.id });
  assert.equal(lib.spaceOf(thread("first")), "personal");
  lib.assign(thread("chosen"), "kata-shop");
  assert.equal(lib.spaceOf(thread("chosen")), home.id);
  assert.equal(lib.place(thread("chosen"), "kata-site"), null);
  // One handed to Tet stays where they agreed on it, also when its project moves.
  lib.place(thread("matter"), "kata-site");
  lib.keep(thread("matter"));
  lib.updateSpace("kata-site", { parentId: work.id });
  assert.equal(lib.spaceOf(thread("matter")), home.id);
  // One on its way to another computer waits, so both copies keep one Space.
  lib.assign(thread("moving"), "personal");
  const { handoffId, ...copy } = lib.reserveHandoff("personal", thread("moving"), "laptop");
  assert.equal(lib.place(thread("moving"), "kata-site"), null);
  lib.finishHandoff({ handoffId, handoffFrom: thread("moving"), environmentId: copy.environmentId, threadId: copy.threadId, arrived: true });
  assert.equal(lib.place(copy, "kata-site").id, work.id);
});

// Catches a thread that other Spaces can suddenly find because its project, and not the person, moved it.
test("placement never makes a thread easier to find", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([project("shop"), project("site")]);
  const open = lib.createSpace({ name: "Open" }), hidden = lib.createSpace({ name: "Hidden", visibleToOthers: false });
  assert.equal(lib.place(thread("early"), "kata-shop"), null);
  lib.updateSpace("kata-site", { parentId: hidden.id });
  assert.equal(lib.place(thread("closed"), "kata-site").id, hidden.id);
  lib.updateSpace("personal", { visibleToOthers: false });
  // Its project may still wait in Personal. That must not decide anything for later.
  assert.equal(lib.place(thread("private"), "kata-shop"), null);
  assert.equal(lib.unplaced(thread("private")), true);
  for (const id of ["kata-shop", "kata-site"]) lib.updateSpace(id, { parentId: open.id });
  assert.deepEqual(["early", "private", "closed"].map(id => lib.spaceOf(thread(id))), ["personal", "personal", hidden.id]);
});

// Catches a person who cannot move a thread that runs on another computer than their Tet home, or a device that
// reaches a live thread through that home in any other way.
test("the owner moves a thread on another computer from any device", async () => {
  using db = new DatabaseSync(":memory:");
  const rows = [{ id: "plan", title: "Plan" }, { id: "busy", activeRunId: "run" }, { id: "background", busy: true }, { id: "child", lineage: { relationshipToParent: "subagent", parentThreadId: "plan" } }];
  const work = { environmentId: "work", ready: true, config: {}, client: { threads: { list: async () => rows } } };
  const readers = new Map([["work", work]]);
  const lib = createLibrary(db, sourceThread.bind(null, readers)), catalog = createCatalog(lib, new Map([["home", {}]]), readers);
  const [first, second] = ["First", "Second"].map(name => lib.createSpace({ name }).id);
  const asked = [];
  const device = homeGrant({ async request({ method, spaceId, params }) {
    asked.push(params);
    return { status: 200, data: { value: await catalog.move(spaceId, params, method === "move") } };
  } });
  const move = async (ref, from, to) => {
    const { data } = await device.request({ method: "previewMove", spaceId: from, params: { ref, to } });
    return device.request({ method: "move", spaceId: from, params: { ref, to, preview: data.value.preview } });
  };
  await move({ ...thread("plan"), messageId: "extra" }, "personal", first);
  assert.equal(lib.spaceOf(thread("plan")), first);
  assert.equal(lib.unplaced(thread("plan")), false);
  assert.deepEqual(asked[0].ref, thread("plan"));
  for (const id of ["busy", "background"]) await assert.rejects(move(thread(id), "personal", first), { status: 409 });
  await assert.rejects(move(thread("child"), first, second), { status: 409 });
  await assert.rejects(move(thread("gone"), "personal", first), { status: 404 });
  // A copy on its way to another computer goes along.
  const { handoffId: _, ...copy } = lib.reserveHandoff(first, thread("plan"), "laptop");
  // The computer sleeps. Its thread still belongs where the person says.
  work.ready = false;
  const apart = lib.createSpace({ name: "Apart", seesOthers: false }).id;
  db.prepare("INSERT INTO lib_revisions(id,revisionId,spaceId,data) VALUES ('letter','letter-1',?,?)")
    .run(first, JSON.stringify({ id: "letter", name: "Letter", refs: [{ ...thread("plan"), messageId: "sent" }] }));
  const { data: { value: { unavailable } } } = await device.request({ method: "previewMove", spaceId: first, params: { ref: thread("plan"), to: apart } });
  assert.deepEqual(unavailable, ["Letter"]);
  await move(thread("plan"), first, second);
  await move(thread("never seen"), "personal", second);
  assert.deepEqual([thread("plan"), copy, thread("never seen")].map(ref => lib.spaceOf(ref)), [second, second, second]);
  for (const method of ["history", "openFile", "saveNote", "library"])
    assert.equal((await device.request({ method, spaceId: second, params: { ref: thread("plan") } })).status, 403);
});

// Catches a watch that ends, or reads a thread again and again, because the thread closed or left its repository during a report.
test("a thread that closes or leaves its repository ends only its own reports", { timeout: 10000 }, async () => {
  const stop = new AbortController(), working = [{ attachment: { role: "working", attachedAt: "2026-12-01" }, repository: { canonicalKey: "host/a" } }];
  const threads = ["closes", "leaves", "stays"].map(id => ({ id, lineage: {} })), next = Promise.withResolvers(), reads = {}, reports = {};
  const host = { client: {
    shell: { async *subscribe({ signal }) {
      yield { state: { snapshot: { threads } } };
      await next.promise;
      yield { state: { snapshot: { threads: threads.slice(1) } } };
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } },
    locations: { read: async id => ({ attachments: (reads[id] = (reads[id] ?? 0) + 1) > 1 && id === "leaves" ? [] : working }) },
  } };
  await watchRepositories(host, async id => {
    reports[id] = (reports[id] ?? 0) + 1;
    if (id === "closes") {
      next.resolve();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (reports.stays === 5) stop.abort();
    return false;
  }, { signal: stop.signal, every: 5, again: 10 });
  assert.deepEqual([reports, reads.closes, reads.leaves], [{ closes: 1, leaves: 1, stays: 5 }, 1, 2]);
});

// Catches a report for a subagent, a read-only location or a settled thread, one lost while the home is away, and
// endless requests to a home that does not know them.
test("a computer reports the repositories an agent works in until the home has placed the thread", { timeout: 10000 }, async () => {
  const location = (role, attachedAt, canonicalKey) => ({ attachment: { role, attachedAt }, repository: canonicalKey ? { canonicalKey } : null });
  const attached = {
    work: [location("working", "2026-12-02", "host/b"), location("reference", "2026-12-01", "host/c"), location("working", "2026-12-01", "host/a"), location("working", "2026-12-03")],
    child: [location("working", "2026-12-01", "host/a")], done: [location("working", "2026-12-01", "host/a")], chat: [],
  };
  const threads = [{ id: "work", lineage: {} }, { id: "child", lineage: { relationshipToParent: "subagent" } },
    { id: "done", lineage: {}, settledAt: "2026-12-01" }, { id: "chat", lineage: {} }];
  const host = { client: {
    shell: { async *subscribe({ signal }) {
      yield { state: { snapshot: { threads } } };
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } },
    locations: { read: async id => ({ attachments: attached[id] }) },
  } };
  const stop = new AbortController(), reports = [];
  const placed = Promise.withResolvers();
  const watch = watchRepositories(host, async (...report) => {
    reports.push(report);
    if (reports.length === 1) throw Object.assign(new Error("Tet home is offline."), { status: 503 });
    placed.resolve();
    return true;
  }, { signal: stop.signal, every: 5 });
  await placed.promise;
  await new Promise(resolve => setTimeout(resolve, 40));
  stop.abort();
  await watch;
  assert.deepEqual(reports, [["work", ["host/a", "host/b"]], ["work", ["host/a", "host/b"]]]);
  // The thread itself does not change, for instance while it moves between computers.
  let asked = 0;
  const later = new AbortController();
  await watchRepositories(host, async () => { if (++asked === 2) later.abort(); return asked === 2; },
    { signal: later.signal, every: 5, again: 20 });
  assert.equal(asked, 2);
  let refusals = 0;
  await watchRepositories(host, async () => { refusals++; throw Object.assign(new Error("Access ended."), { status: 401 }); },
    { signal: new AbortController().signal, every: 5 });
  assert.equal(refusals, 1);
});

// Catches a thread that stops working with the Tet home away because of its Space, and a draft that starts outside its own.
test("a thread in any Space works without the Tet home, and only a new one waits for it", async t => {
  const spaces = [["personal", true, true], ["open", true, true], ["hidden", true, false], ["closed", false, true], ["filed", true, true, true]]
    .map(([id, seesOthers, visibleToOthers, archived = false]) => ({ id, name: id, seesOthers, visibleToOthers, archived }));
  const ids = spaces.map(space => space.id);
  const host = { environmentId: "work", name: "Work", ready: true, generation: 1, projects: [],
    threads: new Map(ids.map(id => [id, { id, title: id }])), config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  const ready = Promise.withResolvers();
  const cleared = [];
  const app = workspace({ hosts: new Map([["work", host]]), native() {}, emit(event, data) {
    if (event === "catalog") ready.resolve();
    if (data?.update?.type === "clear") cleared.push(data.id);
  }, followThread: () => ({ stop() {}, focus() {}, promptSuggestion() {}, projection() {} }) });
  t.after(() => app.dispose());
  let away = false;
  const home = () => ({ owner: "me", homeEnvironmentId: "home", remote: true, async request({ method, params }) {
    if (away) throw new Error("away");
    if (method === "changes") return params.after ? new Promise(() => {}) : { status: 200, data: { revision: 1 } };
    return { status: 200, data: { value: method !== "catalog" ? { notifications: [] } : { owner: "me", homeEnvironmentId: "home",
      available: true, spaces, assignments: ids.map(id => ({ ref: thread(id), spaceId: id })) } } };
  } });
  const blocked = async () => {
    const result = [];
    for (const threadId of ids) if ((await app.open({ id: threadId, environmentId: "work", threadId })).homeOffline) result.push(threadId);
    // Only the home can put a new thread in its Space.
    if ((await app.open({ id: "draft", environmentId: "work", spaceId: "open" })).homeOffline) result.push("draft");
    return result;
  };
  app.setHome(home());
  await ready.promise;
  assert.deepEqual(await blocked(), []);
  away = true;
  app.suspendHome();
  assert.deepEqual(await blocked(), ["draft"]);
  // A new route to the same home, still without an answer.
  app.setHome(home());
  app.suspendHome();
  assert.deepEqual(await blocked(), ["draft"]);
  // Once access to the home ends, nothing says which Space a thread is in.
  cleared.length = 0;
  app.setHome(null);
  assert.deepEqual(cleared, ["open", "hidden", "closed", "filed", "draft"]);
});

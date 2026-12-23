// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { watchRepositories } from "../build/seszat/connect/thread-repositories.mjs";
import { createLibrary, sees } from "../build/seszat/tet/library.mjs";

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
  assert.throws(() => lib.updateSpace("kata-used", { parentId: "personal" }), { status: 409 });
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
  // Leaving a hidden Personal would let other Spaces find the thread.
  lib.updateSpace("personal", { visibleToOthers: false });
  assert.equal(lib.place(thread("private"), "kata-site"), null);
  assert.equal(lib.unplaced(thread("private")), true);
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
  let refusals = 0;
  await watchRepositories(host, async () => { refusals++; throw Object.assign(new Error("Access ended."), { status: 401 }); },
    { signal: new AbortController().signal, every: 5 });
  assert.equal(refusals, 1);
});

// Catches an open Space that stops working with the Tet home away, and a closed one that goes on without its check.
test("only a thread in an open Space works without the Tet home", async t => {
  const spaces = [["personal", true, true], ["open", true, true], ["hidden", true, false], ["closed", false, true], ["filed", true, true, true]]
    .map(([id, seesOthers, visibleToOthers, archived = false]) => ({ id, name: id, seesOthers, visibleToOthers, archived }));
  const ids = spaces.map(space => space.id);
  const host = { environmentId: "work", name: "Work", ready: true, generation: 1, projects: [],
    threads: new Map(ids.map(id => [id, { id, title: id }])), config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  const ready = Promise.withResolvers();
  const app = workspace({ hosts: new Map([["work", host]]), native() {}, emit: event => { if (event === "catalog") ready.resolve(); },
    followThread: () => ({ stop() {}, focus() {}, promptSuggestion() {}, projection() {} }) });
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
  assert.deepEqual(await blocked(), ["hidden", "closed", "filed", "draft"]);
  // A new route to the same home, still without an answer.
  app.setHome(home());
  app.suspendHome();
  assert.deepEqual(await blocked(), ["hidden", "closed", "filed", "draft"]);
});

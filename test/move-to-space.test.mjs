// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { sourceThread } from "../build/seszat/tet/lineage.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { connect } from "../build/seszat/web/host.mjs";
import { moveByPlan, moveChangesAccess } from "../client/view/integration.js";

const thread = threadId => ({ source: "seszat", environmentId: "work", threadId });
function folder(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-move-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Catches a move out of a hidden project that hides who gains access, loses a version, takes saved items along with a
// thread, or goes through after access has changed.
test("a move from a hidden project says who gains access and goes through only as the person saw it", async t => {
  const db = new DatabaseSync(":memory:");
  const rows = [{ id: "talk" }];
  const work = { environmentId: "work", ready: true, config: {}, client: { threads: { list: async () => rows } } };
  const readers = new Map([["work", work]]);
  const lib = createLibrary(db, sourceThread.bind(null, readers), { storage: { tetDir: folder(t), localHostId: "home" } });
  t.after(() => { lib.spaceFiles.close(); db.close(); });
  let matter = null;
  const catalog = createCatalog(lib, new Map([["home", {}]]), readers, () => matter);
  const secret = lib.createSpace({ name: "Case", visibleToOthers: false }), home = lib.createSpace({ name: "Home" });
  lib.linkProjects([{ id: "kata-court", name: "court", parentId: secret.id }]);

  // A saved item leaves the project with both versions.
  const first = lib.note("kata-court", { name: "Letter", text: "Draft" });
  const second = lib.note("kata-court", { id: first.id, name: "Letter", text: "Final", baseRevisionId: first.revisionId });
  const item = catalog.moveSaved("kata-court", { id: first.id, to: home.id }, false);
  assert.deepEqual([item.readers.toSorted(), item.unavailable, item.busy], [["Home", "Personal"], [], false]);
  const moved = catalog.moveSaved("kata-court", { id: first.id, to: home.id, preview: item.preview }, true);
  assert.deepEqual([second, first].map(({ revisionId }) => lib.item("personal", first.id, revisionId).text), ["Final", "Draft"]);

  // The way back holds until access changes.
  catalog.moveSaved(home.id, { id: first.id, to: "kata-court", preview: moved.undo }, true);
  assert.equal(lib.item("personal", first.id), null);
  assert.equal(lib.versions("kata-court", first.id).length, 2);

  // A thread that quotes the letter leaves it where it is, and says that it loses it.
  lib.assign(thread("talk"), "kata-court");
  assert.equal(lib.spaceOf(thread("talk")), secret.id);
  db.prepare("INSERT INTO lib_revisions(id,revisionId,spaceId,data) VALUES ('proof','proof-1',?,?)")
    .run(secret.id, JSON.stringify({ id: "proof", name: "Proof", refs: [{ ...thread("talk"), messageId: "sent" }] }));
  const plan = () => catalog.move(secret.id, { ref: thread("talk"), to: home.id }, false);
  const commit = (preview, options) => catalog.move(secret.id, { ref: thread("talk"), to: home.id, preview }, true, options);
  const seen = await plan();
  assert.deepEqual([seen.readers.toSorted(), seen.unavailable, seen.matter], [["Home", "Personal"], ["Proof"], undefined]);
  const late = lib.createSpace({ name: "Late" });
  await assert.rejects(commit(seen.preview), { status: 409 });
  assert.equal(lib.spaceOf(thread("talk")), secret.id);
  assert.deepEqual((await plan()).readers.toSorted(), ["Home", "Late", "Personal"]);
  lib.deleteSpace(late.id);

  // Work in progress is no reason to hide the consequences. Only the turn that asks may move its own thread.
  rows[0].activeRunId = "run";
  const working = await plan();
  assert.deepEqual([working.busy, working.preview], [true, seen.preview]);
  await assert.rejects(commit(working.preview), { status: 409, message: /finish before moving/ });
  const undo = (await commit(working.preview, { own: true })).undo;
  assert.equal(lib.spaceOf(thread("talk")), home.id);
  delete rows[0].activeRunId;
  assert.equal(lib.item(secret.id, "proof").spaceId, secret.id);
  await catalog.move(home.id, { ref: thread("talk"), to: secret.id, preview: undo }, true);
  assert.equal(lib.spaceOf(thread("talk")), secret.id);

  // Tet's matter stays where it was agreed. It ends when that Space can no longer see the thread.
  matter = secret.id;
  assert.deepEqual((await plan()).matter, { space: "Case", continues: true });
  await assert.rejects(commit(seen.preview), { status: 409 });
  matter = home.id;
  assert.equal((await plan()).matter, undefined);
  const { matter: ended } = await catalog.move(secret.id, { ref: thread("talk"), to: lib.createSpace({ name: "Apart", visibleToOthers: false }).id }, false);
  assert.deepEqual(ended, { space: "Home", continues: false });
});

// Catches Files acting on the opened Space instead of the item's own one: a wrong item with the same name, a refused move
// into the opened Space, an overwritten file or an undo that takes back a newer version.
test("Files moves and undoes each item in the Space that holds it", { timeout: 20000 }, async t => {
  const home = createHome(join(folder(t), "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home",
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }] });
  t.after(() => home.close());
  const direct = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const other = await direct("createSpace", "personal", { name: "Work" });
  const mine = await direct("saveNote", "personal", { title: "Plan", text: "Mine" });
  const theirs = await direct("saveNote", other.id, { title: "Plan", text: "First" });
  const later = await direct("saveNote", other.id, { title: "Plan", text: "Second", id: theirs.id, baseRevisionId: theirs.revisionId });

  const tet = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; }
    catch (error) { return { status: error.status ?? 502, data: { error: error.message } }; }
  } });
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id } = await web.open(client, { mode: "spaces", spaceId: "personal", section: "files" });
  const call = (method, params) => web.request(client, "call", { id, method, params }, t.signal);
  const list = async () => new Map((await call("library")).map(item => [item.id, item]));

  const items = await list();
  assert.deepEqual([mine, theirs].map(({ id }) => [items.get(id).title, items.get(id).spaceId]), [["Plan.md", "personal"], ["Plan.md", other.id]]);
  assert.equal(items.get(theirs.id).versions.length, 2);

  // The opened Space already has a Plan. Neither file changes.
  const target = { id: theirs.id, from: other.id };
  const plan = await call("previewMove", { ...target, spaceId: "personal" });
  await assert.rejects(call("moveSaved", { ...target, spaceId: "personal", preview: plan.preview }), { status: 409, message: /already has a file with this name/ });
  assert.deepEqual([...await list()], [...items]);

  // A save is taken back only while it is still the latest one.
  await assert.rejects(call("undoSave", { ...target, revisionId: theirs.revisionId }), { status: 409 });
  await call("undoSave", { ...target, revisionId: later.revisionId });
  const text = async item => Buffer.from((await direct("openSaved", item.spaceId, { id: item.id })).base64, "base64").toString();
  assert.deepEqual([await text(mine), await text(theirs)], ["Mine", "First"]);

  // Without the clash it moves into the opened Space, and back.
  const third = await direct("saveNote", other.id, { title: "Budget", text: "Numbers" });
  const budget = { id: third.id, from: other.id };
  const seen = await call("previewMove", { ...budget, spaceId: "personal" });
  const { undo } = await call("moveSaved", { ...budget, spaceId: "personal", preview: seen.preview });
  assert.equal((await list()).get(third.id).spaceId, "personal");
  await call("moveSaved", { id: third.id, from: "personal", spaceId: other.id, preview: undo });
  assert.equal((await list()).get(third.id).spaceId, other.id);
});

// Catches a stale plan that goes through with other consequences, asks again without a reason, or hides why it was refused.
test("a stale plan asks again only when its consequences changed", async () => {
  const refused = (message = "Access changed. Review the move again.") => Object.assign(new Error(message), { status: 409 });
  const plan = { readers: ["Work", "Home"], unavailable: ["Lease"], preview: "old" };
  const run = (next, current = next.preview, seen = plan) => {
    const asked = [];
    return moveByPlan(seen, async () => next, async preview => {
      asked.push(preview);
      if (preview !== current) throw refused();
      return { undo: "back" };
    }).then(result => ({ ...result, asked }));
  };
  const matter = { space: "Personal", continues: true };
  // The same or less than the person agreed to needs no new answer.
  for (const change of [{ readers: ["Home", "Work"] }, { readers: ["Work"] }, { readers: [], unavailable: [] }])
    assert.deepEqual(await run({ ...plan, ...change, preview: "new" }), { moved: { undo: "back" }, asked: ["old", "new"] });
  for (const [seen, now] of [[matter, matter], [matter, undefined], [{ ...matter, continues: false }, matter]])
    assert.deepEqual(await run({ ...plan, matter: now, readers: ["Work"], preview: "new" }, "new", { ...plan, matter: seen }), { moved: { undo: "back" }, asked: ["old", "new"] });
  // More does, also when a second Space has the name of the first, or when something else got better.
  for (const change of [{ readers: ["Work", "Home", "Late"] }, { readers: ["Work", "Home", "Work"] }, { readers: ["Late"], unavailable: [] },
    { readers: [], unavailable: ["Lease", "Offer"] }, { matter }]) {
    const next = { ...plan, ...change, preview: "new" };
    assert.deepEqual(await run(next), { changed: next, asked: ["old"] });
  }
  for (const now of [{ ...matter, continues: false }, { ...matter, space: "Work" }]) {
    const next = { ...plan, readers: [], matter: now, preview: "new" };
    assert.deepEqual(await run(next, "new", { ...plan, matter }), { changed: next, asked: ["old"] });
  }
  // One silent retry is enough. A plan that keeps changing goes back to the person.
  let reads = 0;
  const { changed } = await moveByPlan(plan, async () => ({ ...plan, readers: [], preview: "new-" + ++reads }), async () => { throw refused(); });
  assert.equal(changed.preview, "new-2");
  await assert.rejects(moveByPlan(plan, async () => plan, async () => { throw refused("Taken"); }), { message: "Taken" });
  await assert.rejects(moveByPlan(plan, () => assert.fail(), async () => { throw refused("Wait for the conversation to finish before moving it."); }), /finish/);
  assert.equal(moveChangesAccess({ readers: ["Work"], matter: { space: "Home", continues: true } }, "Work"), false);
  assert.equal(moveChangesAccess({ readers: [], matter: { space: "Home", continues: false } }, "Work"), true);
});

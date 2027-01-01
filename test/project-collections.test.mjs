// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createFileSearch } from "../build/seszat/tet/file-search.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createProjectCollections } from "../build/seszat/tet/project-collections.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";

const signal = new AbortController().signal;
const thread = threadId => ({ source: "seszat", environmentId: "pc", threadId });
const pick = ({ environmentId, threadId }) => ({ environmentId, threadId });

// Conversations about a timber shelter that nobody put into a project, in a home with files in the library and in a folder.
async function shelter(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-collect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roots = Object.fromEntries(["Spaces", "Library"].map(name => [name, join(dir, name)]));
  for (const path of Object.values(roots)) fs.mkdirSync(path);
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db, ref => ref, { projects: true, storage: { tetDir: join(dir, "tet"), localHostId: "home", nostrekaHome: null, seszatHome: null,
    roots: [{ id: "bulk", path: roots.Spaces, stagingDir: join(dir, "a") }], libraryRoots: [{ id: "library", path: roots.Library, stagingDir: join(dir, "b") }] } });
  const contact = ref => ref.threadId === "tet";
  const deliveries = createDeliveries(db, { rootId: "library", lib, storage: null, resolve: ({ threadId }) => lib.space(lib.spaceOf(thread(threadId)) ?? "personal"),
    rootOf: ({ threadId }) => JSON.stringify(thread(threadId)) });
  const names = { photos: "Zdjęcia placu", offers: "Oferty na drewno", boat: "Łódka", secret: "Wiata u sąsiada", quiet: "Wiata bez Teta", tet: "Tet", garden: "Wiata w ogrodzie" };
  const host = { ready: true, environmentId: "pc", config: {} };
  host.client = { threads: { list: async () => Object.entries(names).map(([id, title]) => ({ id, title })) } };
  const readers = new Map([["pc", host]]);
  const hidden = lib.createSpace({ name: "Prywatne", visibleToOthers: false }), garden = lib.createSpace({ name: "Ogród" });
  for (const id of Object.keys(names)) lib.assign(thread(id), id === "secret" ? hidden.id : id === "garden" ? garden.id : "personal");
  lib.setLookupOff(thread("quiet"), true);

  let count = 0;
  async function deliver(threadId, name, text, more = {}) {
    const bytes = Buffer.from(text), operationId = "operation-" + ++count, caller = { environmentId: "pc", threadId };
    await deliveries.call({ ...caller, op: "begin", operationId, name, mime: "application/pdf", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...more });
    await deliveries.call({ ...caller, op: "chunk", operationId, offset: 0, base64: bytes.toString("base64") });
    return (await deliveries.call({ ...caller, op: "commit", operationId })).fileRef;
  }
  const files = { photo: await deliver("photos", "IMG_4821.pdf", "zdjęcie"), offer: await deliver("offers", "oferta.pdf", "1000 zł"), sketch: await deliver("tet", "szkic.pdf", "szkic"),
    boat: await deliver("boat", "silnik.pdf", "silnik"), secret: await deliver("secret", "granica.pdf", "granica"), quiet: await deliver("quiet", "ciche.pdf", "ciche") };
  files.offer2 = await deliver("offers", "oferta.pdf", "900 zł", { itemId: files.offer.itemId, baseRevisionId: files.offer.revisionId });
  const plan = await lib.spaceFiles.write(lib.space("personal"), "Dom/plan wiaty.txt", { text: "plan", baseRevisionId: null });
  const tasks = { open: 0 }, made = [];
  const collections = createProjectCollections(db, { lib, readers, storage: null, contact, changed() {}, openTasks: async () => tasks.open,
    createProject: async (parentId, { name }) => { const row = lib.createProject({ name, parentId }); made.push(row.id); return row; } });
  const search = createFileSearch(db, { lib, readers: new Map(), storage: null, deliveries, contact });
  const filesIn = async id => (await search(() => ({ reader: id, spaces: [lib.space(id)], visible: () => true }), {}, signal)).items.map(row => row.name).sort();
  const saved = (ref, name) => ({ space: "personal", itemId: ref.itemId, collection: "delivery", name });
  const propose = (groups, more) => collections.propose(lib.space("personal"), { project: "Wiata", note: "Zebrane.", groups, ...more }, "asked", signal);
  const all = [{ title: "Drewno", threads: [pick(thread("offers"))], files: [saved(files.offer, "oferta.pdf"), saved(files.sketch, "szkic.pdf"), { space: "personal", itemId: plan.itemId, collection: "folder", name: "Dom/plan wiaty.txt" }] },
    { title: "Plac", threads: [pick(thread("photos"))] }, { title: "Chyba nie", uncertain: true, threads: [pick(thread("boat"))] }];
  return { db, lib, deliveries, files, garden, hidden, tasks, made, collections, filesIn, saved, propose, all, names, readers, plan };
}
const states = view => Object.fromEntries(view.groups.flatMap(group => group.entries.map(row => [row.title, row.state])));

test("conversations and files about a shelter become a project after one review, with every version and nothing else touched", async t => {
  const { lib, files, made, collections, filesIn, propose, all } = await shelter(t);
  const review = await propose(all);
  assert.equal(review.status, "waiting_for_person");
  assert.deepEqual([review.project, review.space, review.readers, review.withConversation], [{ id: null, name: "Wiata", isNew: true, archived: false }, "Personal", ["Ogród"], 1]);
  assert.deepEqual(review.groups.map(group => [group.title, group.entries.map(row => [row.title, row.files ?? row.source ?? null, !!row.uncertain])]), [
    ["Drewno", [["Oferty na drewno", 1, false], ["szkic.pdf", "Tet", false], ["Dom/plan wiaty.txt", null, false]]],
    ["Plac", [["Zdjęcia placu", 1, false]]], ["Chyba nie", [["Łódka", 1, true]]]]);
  // A review changes nothing.
  assert.deepEqual([made, lib.projectOf(thread("offers"))], [[], null]);

  const done = await collections.apply(review.id, undefined, signal);
  assert.deepEqual(states(done), { "Oferty na drewno": "added", "szkic.pdf": "added", "Dom/plan wiaty.txt": "added", "Zdjęcia placu": "added", "Łódka": "proposed" });
  const [project] = made;
  assert.deepEqual(await filesIn(project), ["IMG_4821.pdf", "oferta.pdf", "plan wiaty.txt", "szkic.pdf"]);
  assert.deepEqual([lib.projectOf(thread("boat")), lib.projectOf(thread("tet"))], [null, null]);
  assert.equal(lib.versions("personal", files.offer.itemId).length, 2);
  // Nothing was copied or moved out of its Space.
  assert.deepEqual([lib.spaceOf(thread("offers")), lib.versions("personal", files.sketch.itemId)[0].spaceId, lib.items(project, project).length], ["personal", "personal", 0]);

  assert.deepEqual(collections.recent("personal").map(row => [row.id, row.project, row.linked]), [[review.id, "Wiata", 4]]);
  const undone = await collections.undo(review.id, undefined, signal);
  assert.equal(undone.state, "undone");
  assert.deepEqual([lib.projectOf(thread("offers")), lib.projectOf(thread("photos")), lib.space(project).archived, lib.unplaced(thread("offers"))], [null, null, true, true]);
  assert.equal(lib.versions("personal", files.offer.itemId).length, 2);
});

test("one undo leaves what somebody changed in the meantime, and a used project stays", async t => {
  const { lib, files, made, collections, filesIn, propose, all } = await shelter(t);
  const { id } = await propose(all);
  await collections.apply(id, undefined, signal);
  const roof = lib.createProject({ name: "Dach" });
  lib.setThreadProject(thread("offers"), roof.id);
  lib.addProjectItem(made[0], files.boat.itemId, "person");
  const view = await collections.undo(id, undefined, signal);
  assert.deepEqual(states(view), { "Oferty na drewno": "kept", "szkic.pdf": "undone", "Dom/plan wiaty.txt": "undone", "Zdjęcia placu": "undone", "Łódka": "proposed" });
  assert.equal(lib.projectOf(thread("offers")), roof.id);
  assert.deepEqual([await filesIn(made[0]), view.project.archived], [["silnik.pdf"], false]);
  // A repeated undo finds nothing more to take back.
  assert.deepEqual(states(await collections.undo(id, undefined, signal)), states(view));
});

test("a part that changed after the review fails alone, can be repeated, and single items can be taken back", async t => {
  const { lib, collections, propose, all, garden } = await shelter(t);
  const { id, groups } = await propose(all);
  const roof = lib.createProject({ name: "Dach" });
  lib.setThreadProject(thread("offers"), roof.id);
  lib.move(thread("photos"), garden.id, { commit: true });
  const [first, second] = await Promise.all([collections.apply(id, undefined, signal), collections.apply(id, undefined, signal)]);
  const reasons = view => view.groups.flatMap(group => group.entries.flatMap(row => row.reason ?? []));
  assert.deepEqual([reasons(first), reasons(second)], [["other_project", "moved"], ["other_project", "moved"]]);
  assert.equal(lib.projectOf(thread("offers")), roof.id);
  lib.setThreadProject(thread("offers"), null);
  assert.equal(states(await collections.apply(id, undefined, signal))["Oferty na drewno"], "added");
  const sketch = groups[0].entries.find(row => row.title === "szkic.pdf").key;
  const less = await collections.undo(id, [sketch], signal);
  assert.deepEqual([less.state, states(less)["szkic.pdf"], states(less)["Oferty na drewno"]], ["done", "undone", "added"]);
});

test("a new project in which everything failed can still be taken back", async t => {
  const { lib, files, made, garden, collections, saved, propose } = await shelter(t);
  const { id } = await propose([{ title: "Szkic", files: [saved(files.sketch, "szkic.pdf")] }]);
  lib.move(files.sketch.itemId, garden.id, { commit: true });
  const failed = await collections.apply(id, undefined, signal);
  assert.deepEqual([states(failed), failed.project.isNew, failed.project.id, failed.project.archived], [{ "szkic.pdf": "failed" }, true, made[0], false]);
  const back = await collections.undo(id, undefined, signal);
  assert.deepEqual([back.state, back.project.archived, lib.space(made[0]).archived], ["undone", true, true]);
});

test("a hidden Space and a conversation Tet leaves alone stay out without a name, and another Space is only named", async t => {
  const { lib, files, hidden, collections, saved, propose } = await shelter(t);
  const review = await propose([{ title: "Wiata", threads: [thread("secret"), thread("quiet"), thread("garden"), thread("missing"), thread("offers"), thread("tet")].map(pick),
    files: [{ ...saved(files.secret, "granica.pdf"), space: hidden.id }, saved(files.quiet, "ciche.pdf")] }]);
  assert.deepEqual([review.unavailable, review.ownConversation, review.outside], [5, 1, [{ title: "Wiata w ogrodzie", space: "Ogród" }]]);
  assert.deepEqual(Object.keys(states(review)), ["Oferty na drewno"]);
  assert.doesNotMatch(JSON.stringify(review), /granica|ciche|sąsiada|bez Teta|Prywatne/);
  await collections.apply(review.id, undefined, signal);
  for (const id of ["secret", "quiet", "garden"]) assert.equal(lib.projectOf(thread(id)), null);
  // What goes into hiding afterwards loses its name on the card too.
  lib.setLookupOff(thread("offers"), true);
  assert.doesNotMatch(JSON.stringify(collections.read(review.id)), /Oferty/);
});

test("an existing project takes only what it lacks, and taking a conversation from another one is left to the person", async t => {
  const { lib, collections, propose, all } = await shelter(t);
  const own = lib.createProject({ name: "Wiata" }), roof = lib.createProject({ name: "Dach" });
  lib.setThreadProject(thread("photos"), own.id);
  lib.setThreadProject(thread("offers"), roof.id);
  const review = await propose(all.slice(0, 2), { project: "wiata" });
  const offers = review.groups[0].entries[0];
  assert.deepEqual([review.project.id, review.already, offers.inProject, offers.uncertain], [own.id, 1, "Dach", true]);
  await collections.apply(review.id, undefined, signal);
  assert.equal(lib.projectOf(thread("offers")), roof.id);
  await collections.apply(review.id, [offers.key], signal);
  assert.equal(lib.projectOf(thread("offers")), own.id);
  const back = await collections.undo(review.id, undefined, signal);
  assert.deepEqual([lib.projectOf(thread("offers")), lib.projectOf(thread("photos")), back.project.archived], [roof.id, own.id, false]);
  // A new review replaces the one still waiting, and one that was declined cannot be used.
  const old = await propose(all), next = await propose(all);
  assert.equal(collections.read(old.id).state, "replaced");
  await collections.dismiss(next.id);
  await assert.rejects(collections.apply(next.id, undefined, signal), { status: 409 });
});

test("a file put into a project outlives its conversation, and moving the project or the file is told and followed", async t => {
  const { lib, deliveries, files, garden, made, collections, filesIn, saved, propose } = await shelter(t);
  const catalog = createCatalog(lib, new Map(), new Map());
  const { id } = await propose([{ title: "Pliki", files: [saved(files.offer, "oferta.pdf"), saved(files.sketch, "szkic.pdf")] }]);
  const reviewed = deliveries.trash.threadFiles(thread("offers"), "personal").files;
  assert.deepEqual(reviewed.map(row => row.name), ["oferta.pdf"]);
  await collections.apply(id, undefined, signal);
  const [project] = made;
  // Neither a new list nor one reviewed before the file went into the project takes it.
  assert.deepEqual(deliveries.trash.threadFiles(thread("offers"), "personal").files, []);
  assert.deepEqual(deliveries.trash.deleteThreadFiles(thread("offers"), "personal", { files: reviewed }), { deleted: 0, kept: 1 });
  assert.deepEqual(await filesIn(project), ["oferta.pdf", "szkic.pdf"]);

  const before = catalog.previewProjectMove(project, garden.id);
  assert.equal(before.detachedFiles, 2);
  lib.move(files.sketch.itemId, garden.id, { commit: true });
  assert.deepEqual([lib.deliveredProjects().get(files.sketch.itemId), lib.deliveredProjects().get(files.offer.itemId), await filesIn(project)], [undefined, [project], ["oferta.pdf"]]);
  const after = catalog.previewProjectMove(project, garden.id);
  assert.deepEqual([after.detachedFiles, after.preview === before.preview], [1, false]);
});

test("one matter gets one offer of a project, and a phone reaches the card through its own grant", async t => {
  const { collections } = await shelter(t);
  assert.equal(collections.offer("Budowa wiaty").mayOffer, true);
  const again = collections.offer(" budowa WIATY ");
  assert.deepEqual([again.mayOffer, again.earlierOffers.map(row => row.topic)], [false, ["budowa wiaty"]]);
  const calls = [];
  const grant = homeGrant({ owner: "me", homeEnvironmentId: "home", request: async call => { calls.push(call.method); return { status: 200, data: {} }; } });
  assert.equal((await grant.request({ method: "collection", spaceId: "personal", params: { id: "x", action: "undo" } })).status, 200);
  assert.deepEqual(calls, ["collection"]);
});

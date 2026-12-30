// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createFileSearch } from "../build/seszat/tet/file-search.mjs";
import { searchFolders } from "../build/seszat/tet/file-search-folders.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";

const tempRoot = fs.mkdtempSync(join(tmpdir(), "nostreka-file-search-"));
after(() => fs.rmSync(tempRoot, { recursive: true }));
const makeTempDir = () => fs.mkdtempSync(join(tempRoot, "test-"));
const offline = { call: async () => { throw Object.assign(new Error("offline"), { status: 503 }); } };
const paths = result => result.entries.map(entry => entry.path).sort();
const named = (result, path) => result.entries.find(entry => entry.path === path)?.previousNames;

function home(t, options = {}) {
  const dir = makeTempDir();
  const db = new DatabaseSync(join(dir, "tet.sqlite"));
  const lib = createLibrary(db, ref => ref, { storage: { tetDir: dir, localHostId: "home", ...options } });
  t.after(() => { lib.spaceFiles.close(); db.close(); });
  const space = lib.space("personal");
  return { db, lib, space, folder: join(dir, "spaces", space.folderName) };
}

function put(folder, path, text = path) {
  fs.mkdirSync(join(folder, path, ".."), { recursive: true });
  fs.writeFileSync(join(folder, path), text);
}

function remoteHost(t, options = {}) {
  const dir = makeTempDir();
  const root = join(dir, "Files");
  fs.mkdirSync(root);
  const store = createStorageStore({ home: join(dir, "host"), hostId: "nas", storageRoots: [{ id: "files", path: root }], ...options });
  t.after(() => store.close());
  const [host, device] = [{ active: true }, { active: true }];
  const link = (from, to) => { from.send = async msg => { setImmediate(() => to.onmessage?.(JSON.parse(JSON.stringify(msg)))); }; };
  link(host, device);
  link(device, host);
  serveStorage(host, store, { hostId: "nas" });
  const client = storageClient(device);
  const space = { id: "remote", name: "Remote", folderName: "Remote", storageHostId: "nas", storageRootId: "files" };
  return { client, space, folder: join(root, "Remote"), storage: { call: async (hostId, fn) => { assert.equal(hostId, "nas"); return fn(client); } } };
}

test("search combines folders and saved evidence, while only separately kept words survive deletion", async t => {
  const { db, lib, space, folder } = home(t);
  const search = createFileSearch(db, { lib, readers: new Map(), storage: offline });
  const find = (query, params) => search(() => ({ reader: space.id, spaces: [space], visible: () => true }), { query, ...params }, t.signal);
  const ref = { source: "chatgpt", environmentId: "archive", threadId: "storm" };
  const message = { ...ref, messageId: "source" };
  const fileRef = { ...message, fileId: "image" };
  lib.importConversation({ ...ref, title: "Weather", messages: [
    { id: "source", role: "user", author: "You", createdAt: new Date().toISOString(), text: "ulewa na działce",
      files: [{ id: "image", name: "IMG_4821.jpg", mime: "image/jpeg", base64: "YQ==" }] },
  ] });
  lib.save(space.id, { fileRef });
  const proof = lib.save(space.id, { fileRef, statementRef: message });
  put(folder, "A/B/rain.md");
  lib.spaceFiles.reconcileSpace(space);
  lib.spaceFiles.move(space, "A/B/rain.md", "A/B/notes.md");
  assert.deepEqual((await find("rain")).items.map(row => row.match), [{ kind: "previousName", text: "A/B/rain.md" }]);
  assert.equal((await find("a/b/")).items[0].match.kind, "path");
  assert.equal((await find("", { path: "A/B" })).items.length, 1);
  assert.equal((await find("")).items.length, 5);
  const page = await find("ULEWA");
  assert.deepEqual(page.items.find(row => row.match.kind === "message").match.ref, message);
  assert.equal(page.items.length, 2);
  lib.remove(message);
  const after = await find("ulewa");
  assert.deepEqual(after.items.map(row => [row.match.kind, row.itemId]), [["statement", proof.id]]);
  assert.equal((await find("IMG_4821")).items.length, 2);
  await assert.rejects(find("", { limit: 101 }), { status: 400 });
});

test("a folder search covers a Space and its projects when only one of them has the folder", async t => {
  const { db, lib, space, folder } = home(t);
  lib.linkProjects([{ id: "kata-garden", name: "Garden" }]);
  const project = lib.space("kata-garden");
  const projectFolder = join(folder, "..", project.folderName);
  const search = createFileSearch(db, { lib, readers: new Map(), storage: offline });
  const find = (path, spaces = [space, project]) =>
    search(() => ({ reader: space.id, spaces, visible: () => true }), { path }, t.signal);
  const found = page => page.items.map(row => [row.spaceId, row.path]);
  put(projectFolder, "Plans/beds.md");
  put(folder, "Trips/rome.md");

  // Missing in the Space, then missing in the project.
  const plans = await find("Plans");
  assert.deepEqual(found(plans), [[project.id, "Plans/beds.md"]]);
  assert.equal(plans.incomplete, false);
  assert.deepEqual(found(await find("Trips")), [[space.id, "Trips/rome.md"]]);

  // A plain file at the path, or above it, is not a folder either.
  put(folder, "Plans");
  put(projectFolder, "Plans/2026/may.md");
  assert.deepEqual(found(await find("Plans/2026")), [[project.id, "Plans/2026/may.md"]]);
  assert.deepEqual(found(await find("Plans")).map(([id]) => id), Array(3).fill(project.id));

  await assert.rejects(find("../x"), { status: 400 });
  await assert.rejects(find("Plans", [space]), { status: 400 });
  await assert.rejects(find("Trips", [project]), { status: 404 });
});

test("a search lists every folder and keeps the names from before a move", async t => {
  const { lib, space, folder } = home(t);
  put(folder, "Trips/Rome/plan.md");
  put(folder, "Trips/photo.png");
  put(folder, "top.md");
  lib.spaceFiles.reconcileSpace(space);
  // Not indexed yet when the folder moves.
  put(folder, "Trips/Rome/new.md");
  lib.spaceFiles.move(space, "Trips", "Journeys", { baseRevisionId: lib.spaceFiles.stat(space, "Trips").revisionId });
  lib.spaceFiles.move(space, "Journeys/Rome/plan.md", "Journeys/Rome/itinerary.md");
  lib.spaceFiles.move(space, "top.md", "other.md");
  lib.spaceFiles.move(space, "other.md", "top.md");

  const all = await searchFolders(lib, offline, space, "");
  assert.equal(all.incomplete, false);
  assert.deepEqual(paths(all), ["Journeys", "Journeys/Rome", "Journeys/Rome/itinerary.md", "Journeys/Rome/new.md", "Journeys/photo.png", "top.md"]);
  assert.deepEqual(named(all, "Journeys"), ["Trips"]);
  assert.deepEqual(named(all, "Journeys/Rome"), ["Trips/Rome"]);
  assert.deepEqual(named(all, "Journeys/photo.png"), ["Trips/photo.png"]);
  assert.deepEqual(named(all, "Journeys/Rome/new.md"), ["Trips/Rome/new.md"]);
  assert.deepEqual(named(all, "Journeys/Rome/itinerary.md"), ["Trips/Rome/plan.md", "Journeys/Rome/plan.md"]);
  assert.deepEqual(named(all, "top.md"), ["other.md"]);
  assert.deepEqual(paths(await searchFolders(lib, offline, space, "Journeys/Rome")), ["Journeys/Rome/itinerary.md", "Journeys/Rome/new.md"]);

  // Something new at the same path is another item.
  lib.spaceFiles.remove(space, "Journeys", { baseRevisionId: lib.spaceFiles.stat(space, "Journeys").revisionId, recursive: true });
  put(folder, "Journeys/photo.png");
  lib.spaceFiles.reconcileSpace(space);
  const fresh = await searchFolders(lib, offline, space, "Journeys");
  assert.equal(named(fresh, "Journeys/photo.png"), undefined);
  assert.equal(named(await searchFolders(lib, offline, space, ""), "Journeys"), undefined);
});

test("readers of another Space never see the names a file had before", async t => {
  const { lib, space, folder } = home(t);
  const other = lib.createSpace({ name: "Other" });
  put(folder, "secret name.md");
  lib.spaceFiles.reconcileSpace(space);
  lib.spaceFiles.move(space, "secret name.md", "plain.md");
  const { itemId } = lib.spaceFiles.stat(space, "plain.md");
  lib.spaceFiles.moveAcrossSpaces(space, other, itemId);
  const { entries } = await searchFolders(lib, offline, other, "");
  assert.deepEqual(entries.map(({ path, itemId, previousNames }) => ({ path, itemId, previousNames })),
    [{ path: "plain.md", itemId, previousNames: undefined }]);
});

test("earlier names survive a copy of the Space to another disk", async t => {
  const target = makeTempDir();
  const crossing = { ...fs, renameSync(from, to) {
    if (from.includes("/spaces/") && to.startsWith(target)) throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    fs.renameSync(from, to);
  } };
  const { lib, space, folder } = home(t, { fs: crossing, roots: [{ id: "disk", path: target }] });
  put(folder, "old/file.md");
  lib.spaceFiles.reconcileSpace(space);
  lib.spaceFiles.move(space, "old", "new", { baseRevisionId: lib.spaceFiles.stat(space, "old").revisionId });
  await lib.setSpaceStorage(space.id, { storageRootId: "disk" });
  assert.equal(fs.existsSync(folder), false);
  const result = await searchFolders(lib, offline, lib.space(space.id), "");
  assert.deepEqual(named(result, "new"), ["old"]);
  assert.deepEqual(named(result, "new/file.md"), ["old/file.md"]);
});

test("a remote search keeps earlier names and leaves cloud-only files in the cloud", async t => {
  const opened = [];
  const spy = { ...fs, openSync: (path, ...rest) => { opened.push(String(path)); return fs.openSync(path, ...rest); } };
  const { client, space, folder, storage } = remoteHost(t, { fs: spy, isDataless: path => path.endsWith("cloud.md") });
  const { lib } = home(t);
  put(folder, "a/b/cloud.md");
  put(folder, "a/b/here.md");
  await client.move(space, "a", "moved", { baseRevisionId: (await client.stat(space, "a")).revisionId });
  const result = await searchFolders(lib, storage, space, "");
  const optional = { optional: true };
  for (const path of ["missing", "moved/b/here.md"]) {
    assert.deepEqual(await searchFolders(lib, storage, space, path, t.signal, optional), { entries: [], incomplete: false });
  }
  fs.renameSync(join(folder, ".."), join(folder, "../../offline"));
  assert.deepEqual(await searchFolders(lib, storage, space, "moved", t.signal, optional), { entries: [], incomplete: true });
  assert.equal(result.incomplete, false);
  assert.deepEqual(paths(result), ["moved", "moved/b", "moved/b/cloud.md", "moved/b/here.md"]);
  assert.deepEqual(named(result, "moved/b/cloud.md"), ["a/b/cloud.md"]);
  assert.equal(result.entries.find(entry => entry.path === "moved/b/cloud.md").dataless, true);
  assert.deepEqual(opened.filter(path => path.endsWith("cloud.md")), []);
});

test("a search keeps what it found when a folder or a computer cannot be reached", async t => {
  const { lib, space, folder } = home(t);
  const { client, space: remote, folder: remoteFolder } = remoteHost(t);
  put(remoteFolder, "good/file.md");
  put(remoteFolder, "bad/file.md");
  const flaky = { call: async (_, fn) => fn({ list: (target, opts, signal) =>
    opts.path === "bad" ? offline.call() : client.list(target, opts, signal) }) };
  const partial = await searchFolders(lib, flaky, remote, "");
  assert.equal(partial.incomplete, true);
  assert.deepEqual(paths(partial), ["bad", "good", "good/file.md"]);
  assert.deepEqual(await searchFolders(lib, offline, remote, ""), { entries: [], incomplete: true });

  // The caller's own mistakes and cancellation are not a partial answer.
  put(folder, "note.md");
  await assert.rejects(searchFolders(lib, offline, space, "absent"), { status: 404 });
  await assert.rejects(searchFolders(lib, offline, space, "note.md"), { status: 400 });
  await assert.rejects(searchFolders(lib, offline, space, "../x"), { status: 400 });
  const stop = new AbortController();
  const waiting = searchFolders(lib, { call: () => new Promise(() => {}) }, remote, "", stop.signal);
  stop.abort();
  await assert.rejects(waiting, { name: "AbortError" });

  // A computer that never answers ends the search at its time limit.
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("late", "TimeoutError")));
  assert.deepEqual(await searchFolders(lib, { call: () => new Promise(() => {}) }, remote, ""), { entries: [], incomplete: true });
});

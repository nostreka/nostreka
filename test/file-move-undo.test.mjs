// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { moveFiles, reversed } from "../client/file-batch.mjs";

const names = ["read.png", "unread.png", "replaced.png", "plan.md"];

// Files put on the disk by something else, such as a sync client. The list is older than the first reading of a file,
// which gives it another revision.
async function folder(t, remote) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-move-undo-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  let space, root, files;
  if (remote) {
    fs.mkdirSync(join(dir, "Files"));
    const store = createStorageStore({ home: join(dir, "host"), hostId: "nas", storageRoots: [{ id: "files", path: join(dir, "Files") }] });
    t.after(() => store.close());
    const [host, device] = [{ active: true }, { active: true }];
    const link = (from, to) => { from.send = async msg => { setImmediate(() => to.onmessage?.(JSON.parse(JSON.stringify(msg)))); }; };
    link(host, device);
    link(device, host);
    serveStorage(host, store, { hostId: "nas" });
    [space, root, files] = [{ id: "remote", name: "Remote", folderName: "Remote", storageHostId: "nas", storageRootId: "files" },
      join(dir, "Files/Remote"), storageClient(device)];
  } else {
    const db = new DatabaseSync(join(dir, "tet.sqlite"));
    const lib = createLibrary(db, ref => ref, { storage: { tetDir: dir, localHostId: "home" } });
    t.after(() => { lib.spaceFiles.close(); db.close(); });
    space = lib.space("personal");
    [root, files] = [join(dir, "spaces", space.folderName), lib.spaceFiles];
  }
  for (const place of ["A", "B"]) fs.mkdirSync(join(root, place), { recursive: true });
  for (const name of names) fs.writeFileSync(join(root, "A", name), Buffer.from([0x89, ...Buffer.from(name)]));
  // The home knows them from its regular look at the disk.
  if (!remote) files.reconcileSpace(space);
  const rows = (await files.list(space, remote ? { path: "A" } : "A")).entries.map(entry => ({ ...entry, from: entry.path, to: "B/" + entry.name }));
  for (const name of ["read.png", "replaced.png", "plan.md"]) await files.read(space, "A/" + name, {});
  return { root, space, files, rows, at: place => fs.readdirSync(join(root, place)).sort(),
    options: { move: async (from, to, baseRevisionId) => files.move(space, from, to, { baseRevisionId, expectedKind: "file" }), stat: async path => files.stat(space, path) } };
}
const states = results => Object.fromEntries(results.map(({ name, state }) => [name, state]));

for (const [host, remote] of [["the home", false], ["a storage host", true]]) {
  test(`undo on ${host} brings back files that were read and leaves a replacement`, async t => {
    const { root, rows, at, options } = await folder(t, remote);
    const moved = await moveFiles(rows, options);
    assert.deepEqual(states(moved), Object.fromEntries(names.map(name => [name, "done"])));
    lookalike(join(root, "B/replaced.png"), "replaced.png", rows.find(({ name }) => name === "replaced.png").mtimeMs);
    assert.deepEqual(states(await moveFiles(reversed(moved), options)), { "read.png": "done", "unread.png": "done", "plan.md": "done", "replaced.png": "changed" });
    assert.deepEqual([at("A"), at("B")], [["plan.md", "read.png", "unread.png"], ["replaced.png"]]);
    assert.equal(fs.readFileSync(join(root, "B/replaced.png"), "utf8"), "x".repeat(13));
  });
}

test("a file that is first read after the move still comes back", async t => {
  for (const remote of [false, true]) {
    const { files, space, rows, at, options } = await folder(t, remote);
    const moved = await moveFiles(rows, options);
    for (const name of names) await files.read(space, "B/" + name, {});
    assert.deepEqual(states(await moveFiles(reversed(moved), options)), Object.fromEntries(names.map(name => [name, "done"])));
    assert.deepEqual(at("B"), []);
  }
});

// Such as a copy that keeps the date. Only the revision tells it from the file that was moved.
function lookalike(path, name, mtimeMs) {
  fs.rmSync(path);
  fs.writeFileSync(path, "x".repeat(name.length + 1));
  fs.utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

test("an older home that tells no revision never moves back a file that could be another one", async t => {
  const { root, rows, at, options } = await folder(t);
  const old = { ...options, async move(...args) { const { from, to } = await options.move(...args); return { from, to }; } };
  const moved = await moveFiles(rows, old);
  lookalike(join(root, "B/replaced.png"), "replaced.png", rows.find(({ name }) => name === "replaced.png").mtimeMs);
  assert.deepEqual(states(await moveFiles(reversed(moved), old)), { "plan.md": "done", "unread.png": "done", "read.png": "changed", "replaced.png": "changed" });
  assert.deepEqual(at("B"), ["read.png", "replaced.png"]);
});

test("after a lost answer only a confirmed file counts as moved, and Undo leaves the others", async t => {
  const { root, rows, at, options } = await folder(t);
  const lost = { ...options, async move(from, to, revisionId) {
    await options.move(from, to, revisionId);
    if (from === "A/replaced.png") lookalike(join(root, to), "replaced.png", rows.find(row => row.from === from).mtimeMs);
    throw Object.assign(new Error("offline"), { status: 503 });
  } };
  const moved = await moveFiles(rows, lost);
  assert.deepEqual(states(moved), { "plan.md": "done", "unread.png": "done", "read.png": "other", "replaced.png": "other" });
  await moveFiles(reversed(moved.filter(({ state }) => state === "done")), options);
  assert.deepEqual(at("B"), ["read.png", "replaced.png"]);
});

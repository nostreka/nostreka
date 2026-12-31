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
  return { root, rows, at: place => fs.readdirSync(join(root, place)).sort(),
    options: { move: async (from, to, baseRevisionId) => files.move(space, from, to, { baseRevisionId, expectedKind: "file" }), stat: async path => files.stat(space, path) } };
}
const states = results => Object.fromEntries(results.map(({ name, state }) => [name, state]));

for (const [host, remote] of [["the home", false], ["a storage host", true]]) {
  test(`undo on ${host} brings back files that were read and leaves a replacement`, async t => {
    const { root, rows, at, options } = await folder(t, remote);
    const moved = await moveFiles(rows, options);
    assert.deepEqual(states(moved), Object.fromEntries(names.map(name => [name, "done"])));
    fs.rmSync(join(root, "B/replaced.png"));
    fs.writeFileSync(join(root, "B/replaced.png"), "somebody else's");
    assert.deepEqual(states(await moveFiles(reversed(moved), options)), { "read.png": "done", "unread.png": "done", "plan.md": "done", "replaced.png": "changed" });
    assert.deepEqual([at("A"), at("B")], [["plan.md", "read.png", "unread.png"], ["replaced.png"]]);
    assert.equal(fs.readFileSync(join(root, "B/replaced.png"), "utf8"), "somebody else's");
  });
}

test("an older home that tells no revision still lets files that were read come back", async t => {
  const { rows, at, options } = await folder(t);
  const old = { ...options, async move(...args) { const { from, to } = await options.move(...args); return { from, to }; } };
  const moved = await moveFiles(rows, old);
  assert.deepEqual(new Set((await moveFiles(reversed(moved), old)).map(({ state }) => state)), new Set(["done"]));
  assert.deepEqual(at("B"), []);
});

test("a file whose answer was lost is known by more than its name", async t => {
  const { root, rows, at, options } = await folder(t);
  const lost = { ...options, async move(from, to, revisionId) {
    await options.move(from, to, revisionId);
    if (from === "A/replaced.png") {
      fs.rmSync(join(root, to));
      fs.writeFileSync(join(root, to), "somebody else's");
    }
    throw Object.assign(new Error("offline"), { status: 503 });
  } };
  const moved = await moveFiles(rows, lost);
  assert.deepEqual(states(moved), { "read.png": "done", "unread.png": "done", "plan.md": "done", "replaced.png": "other" });
  await moveFiles(reversed(moved.filter(({ state }) => state === "done")), options);
  assert.deepEqual(at("B"), ["replaced.png"]);
});

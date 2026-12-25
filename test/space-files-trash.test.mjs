// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { moveToSystemTrash } from "../build/seszat/tet/system-trash.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";

function makeTempDir(t, prefix = "nostreka-trash-") {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeChannelPair() {
  const a = { active: true, onmessage: null, onbinary: null, onclose: null };
  const b = { active: true, onmessage: null, onbinary: null, onclose: null };
  a.send = async msg => { queueMicrotask(() => b.onmessage?.(structuredClone(msg))); };
  b.send = async msg => { queueMicrotask(() => a.onmessage?.(structuredClone(msg))); };
  a.sendBinary = async (id, bytes) => { queueMicrotask(() => b.onbinary?.(id, new Uint8Array(bytes))); };
  b.sendBinary = async (id, bytes) => { queueMicrotask(() => a.onbinary?.(id, new Uint8Array(bytes))); };
  a.close = code => { a.active = false; b.active = false; b.onclose?.(code); };
  b.close = code => { a.active = false; b.active = false; a.onclose?.(code); };
  return [a, b];
}

test("moveToSystemTrash moves file and folder to Linux FreeDesktop Trash with valid .trashinfo and honors disabled trash", async t => {
  if (process.platform !== "linux") return;
  const root = makeTempDir(t, "nostreka-xdg-trash-");
  const xdgData = join(root, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  const env = { ...process.env, XDG_DATA_HOME: xdgData, NOSTREKA_TRASH_DISABLED: "0" };

  // File move to Trash
  const file = join(root, "hello.md");
  fs.writeFileSync(file, "hello trash");
  const res = await moveToSystemTrash(file, { env });
  assert.equal(res.trashed, true);
  assert.equal(res.trashKind, "xdg-trash");
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(res.trashPath, "utf8"), "hello trash");
  const infoPath = join(xdgData, "Trash", "info", "hello.md.trashinfo");
  assert.equal(fs.existsSync(infoPath), true);
  const info = fs.readFileSync(infoPath, "utf8");
  assert.match(info, /^\[Trash Info\]\nPath=/);
  assert.match(info, /DeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

  // Folder move to Trash
  const dir = join(root, "bundle");
  fs.mkdirSync(join(dir, "sub"), { recursive: true });
  fs.writeFileSync(join(dir, "sub", "a.txt"), "inside");
  const dirRes = await moveToSystemTrash(dir, { env });
  assert.equal(dirRes.trashed, true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(join(dirRes.trashPath, "sub", "a.txt"), "utf8"), "inside");

  // Disabled trash leaves original untouched
  const keep = join(root, "keep.txt");
  fs.writeFileSync(keep, "still here");
  await assert.rejects(
    () => moveToSystemTrash(keep, { env: { ...env, NOSTREKA_TRASH_DISABLED: "1" } }),
    err => err.code === "TRASH_UNAVAILABLE" && err.reason === "no-trash",
  );
  assert.equal(fs.readFileSync(keep, "utf8"), "still here");
});

test("trash, no-trash, failed move, deep subfolder change during permanent delete, multiple deleted texts, and empty Space with history", async t => {
  const root = makeTempDir(t);
  const tetDir = join(root, "tet");
  fs.mkdirSync(tetDir, { recursive: true });
  const trashBin = join(root, "fake-trash");
  fs.mkdirSync(trashBin, { recursive: true });

  let trashMode = "ok";
  const trashItem = async fullPath => {
    if (trashMode === "no-trash") {
      throw Object.assign(new Error("No Trash on volume"), { status: 409, code: "TRASH_UNAVAILABLE", reason: "no-trash" });
    }
    if (trashMode === "failed") {
      throw Object.assign(new Error("I/O error moving to Trash"), { status: 409, code: "TRASH_FAILED", reason: "failed" });
    }
    const dest = join(trashBin, `${Date.now()}-${Math.random().toString(36).slice(2)}-${fullPath.split("/").pop()}`);
    fs.renameSync(fullPath, dest);
    return { trashed: true, trashKind: "xdg-trash", trashDir: trashBin, trashPath: dest, location: trashBin };
  };

  const db = new DatabaseSync(join(tetDir, "tet.sqlite"));
  const lib = createLibrary(db, ref => ref, {
    storage: { tetDir, localHostId: "host-local", localHostName: "Draugr", trashItem },
  });
  t.after(() => lib.spaceFiles.close());
  t.after(() => db.close());

  const sp = lib.createSpace({ name: "Scratch" });
  const files = lib.spaceFiles;

  // 1. Default list advertises trash support and computer name
  const initialList = files.list(sp, "");
  assert.equal(initialList.trash, true);
  assert.deepEqual(initialList.computer, { id: "host-local", name: "Draugr" });

  // 2. Two sequential deletions of the same text path stay recoverable and never overwrite a new file
  await files.write(sp, "notes.md", { text: "version one", baseRevisionId: null });
  const stat1 = files.stat(sp, "notes.md");
  const tr1 = await files.trash(sp, "notes.md", { baseRevisionId: stat1.revisionId, expectedKind: "file", operationId: "op-1" });
  assert.equal(tr1.outcome, "trashed");
  assert.equal(tr1.computer.name, "Draugr");
  assert.equal(tr1.location, trashBin);
  assert.ok(tr1.undoRevisionId);

  // Idempotent retry of same operationId returns cached result
  const tr1Again = await files.trash(sp, "notes.md", { baseRevisionId: stat1.revisionId, expectedKind: "file", operationId: "op-1" });
  assert.deepEqual(tr1Again, tr1);

  // Status check confirms done
  const st1 = files.deletionStatus(sp, { operationId: "op-1", path: "notes.md" });
  assert.equal(st1.state, "done");
  assert.equal(st1.exists, false);

  await files.write(sp, "notes.md", { text: "version two", baseRevisionId: null });
  const stat2 = files.stat(sp, "notes.md");
  const tr2 = await files.trash(sp, "notes.md", { baseRevisionId: stat2.revisionId, expectedKind: "file" });
  assert.equal(tr2.outcome, "trashed");
  assert.ok(tr2.undoRevisionId);
  assert.notEqual(tr2.undoRevisionId, tr1.undoRevisionId);

  const deleted = files.listDeletedTexts(sp);
  assert.equal(deleted.rows.length, 2);
  assert.equal(deleted.rows[0].revisionId, tr2.undoRevisionId);
  assert.equal(deleted.rows[1].revisionId, tr1.undoRevisionId);

  // Create a third file at the same path; restoring v1 must NOT overwrite it
  await files.write(sp, "notes.md", { text: "live third", baseRevisionId: null });
  const collide = await files.restoreUndo(sp, "notes.md", tr1.undoRevisionId, { toPath: "notes.md" });
  assert.equal(collide.outcome, "exists");
  assert.equal(collide.suggestedName, "notes-2.md");
  assert.equal(files.read(sp, "notes.md").text, "live third");

  // Restore v1 to suggested non-colliding name
  const restored = await files.restoreUndo(sp, "notes.md", tr1.undoRevisionId, { toPath: collide.suggestedName });
  assert.equal(restored.outcome, "restored");
  assert.equal(files.read(sp, "notes-2.md").text, "version one");
  assert.equal(files.read(sp, "notes.md").text, "live third");

  // Clean up both notes
  await files.trash(sp, "notes.md", { baseRevisionId: files.stat(sp, "notes.md").revisionId, expectedKind: "file" });
  await files.trash(sp, "notes-2.md", { baseRevisionId: files.stat(sp, "notes-2.md").revisionId, expectedKind: "file" });

  // 3. No-trash volume keeps original and returns not-trashed with summary + confirmToken
  files.mkdir(sp, "project");
  files.mkdir(sp, "project/deep");
  await files.write(sp, "project/deep/a.md", { text: "deep text", baseRevisionId: null });
  await files.write(sp, "project/deep/bin.dat", { base64: Buffer.from([0, 1, 2, 3]).toString("base64"), baseRevisionId: null });

  trashMode = "no-trash";
  const folderStat = files.stat(sp, "project");
  const noTrash = await files.trash(sp, "project", { baseRevisionId: folderStat.revisionId, expectedKind: "folder" });
  assert.equal(noTrash.outcome, "not-trashed");
  assert.equal(noTrash.reason, "no-trash");
  assert.equal(noTrash.summary.files, 2);
  assert.equal(noTrash.summary.folders, 1);
  assert.equal(noTrash.summary.textsKept, 1);
  assert.ok(noTrash.confirmToken);
  // Original is still intact
  assert.equal(files.read(sp, "project/deep/a.md").text, "deep text");

  // 4. Failed move also keeps original untouched
  trashMode = "failed";
  const failedMove = await files.trash(sp, "project", { baseRevisionId: files.stat(sp, "project").revisionId, expectedKind: "folder" });
  assert.equal(failedMove.outcome, "not-trashed");
  assert.equal(failedMove.reason, "failed");
  assert.equal(files.read(sp, "project/deep/a.md").text, "deep text");

  // 5. Deep subfolder change during permanent delete confirmation blocks stale token and protects the new file
  await files.write(sp, "project/deep/new-file.md", { text: "must survive", baseRevisionId: null });
  const changed = await files.deletePermanently(sp, "project", { confirmToken: noTrash.confirmToken });
  assert.equal(changed.outcome, "changed");
  assert.equal(changed.added.count, 1);
  assert.deepEqual(changed.added.paths, ["project/deep/new-file.md"]);
  assert.equal(changed.modified.count, 0);
  assert.equal(files.read(sp, "project/deep/new-file.md").text, "must survive");
  assert.equal(files.read(sp, "project/deep/a.md").text, "deep text");

  // Confirming with the updated token deletes permanently and preserves text files in Deleted texts
  const deletedPerm = await files.deletePermanently(sp, "project", { confirmToken: changed.confirmToken, operationId: "op-perm" });
  assert.equal(deletedPerm.outcome, "deleted");
  assert.throws(() => files.stat(sp, "project"), { status: 404 });

  // Text file from the deleted folder can be restored even though parent folder is gone
  const deletedAfterFolder = files.listDeletedTexts(sp);
  const deepSnap = deletedAfterFolder.rows.find(r => r.path === "project/deep/new-file.md");
  assert.ok(deepSnap);
  const restoredDeep = await files.restoreUndo(sp, deepSnap.path, deepSnap.revisionId, { toPath: deepSnap.path });
  assert.equal(restoredDeep.outcome, "restored");
  assert.equal(files.read(sp, "project/deep/new-file.md").text, "must survive");
  trashMode = "ok";
  await files.trash(sp, "project", { baseRevisionId: files.stat(sp, "project").revisionId, expectedKind: "folder" });

  // 6. Empty Space (NOT archived!) with only retained history: preview shows version count, delete confirms and leaves folder on disk
  const spaceDir = files.resolveSpaceDir(sp).spaceDir;
  assert.equal(sp.archived, false);
  const preview = lib.spaceDeletePreview(sp.id);
  assert.equal(preview.available, true);
  assert.equal(preview.blockers.files, 0);
  assert.equal(preview.blockers.threads, 0);
  assert.equal(preview.blockers.projects, 0);
  assert.ok(preview.versions > 0);

  // Wrong version count refuses and returns updated preview
  const mismatch = lib.deleteSpace(sp.id, { versions: 0 });
  assert.equal(mismatch.outcome, "changed");
  assert.equal(mismatch.preview.versions, preview.versions);

  // Matching version count deletes Space without prior archiving and leaves disk folder untouched
  const delSpace = lib.deleteSpace(sp.id, { versions: preview.versions });
  assert.equal(delSpace.outcome, "deleted");
  assert.equal(fs.existsSync(spaceDir), true);
  assert.throws(() => lib.space(sp.id), { status: 404 });
  assert.equal(files.countRetainedVersions(sp.id), 0);

  // Personal remains protected
  assert.throws(() => lib.deleteSpace("personal", { versions: 0 }), { status: 400 });
});

test("remote storage host handles trash, deletePreview, deletePermanently, deletedTexts, and spaceStats over Connect protocol", async t => {
  const root = makeTempDir(t, "nostreka-remote-trash-");
  const remoteHome = join(root, "remote-home");
  const remoteRoot = join(root, "remote-files");
  const remoteTrash = join(root, "remote-trash");
  fs.mkdirSync(remoteHome, { recursive: true });
  fs.mkdirSync(remoteRoot, { recursive: true });
  fs.mkdirSync(remoteTrash, { recursive: true });

  const store = createStorageStore({
    home: remoteHome,
    hostId: "host-mac",
    name: "Hlidskjalf",
    storageRoots: [{ id: "main", path: remoteRoot }],
    trashItem: async fullPath => {
      const dest = join(remoteTrash, `${Date.now()}-${fullPath.split("/").pop()}`);
      fs.renameSync(fullPath, dest);
      return { trashed: true, trashKind: "macos-trash", trashDir: remoteTrash, trashPath: dest, location: "~/.Trash" };
    },
  });
  t.after(() => store.close());

  const [clientCh, serverCh] = makeChannelPair();
  serveStorage(serverCh, store, { hostId: store.hostId, name: store.name, current: () => true });
  const client = storageClient(clientCh);

  const spRef = { id: "sp-remote", name: "Remote", folderName: "Remote", storageRootId: "main" };
  await client.ensureSpace(spRef, { exclusive: true });
  await client.write(spRef, "doc.md", { text: "on mac", baseRevisionId: null });

  const listed = await client.list(spRef, { path: "" });
  assert.equal(listed.trash, true);
  assert.equal(listed.computer.name, "Hlidskjalf");

  const tr = await client.trash(spRef, "doc.md", {
    baseRevisionId: listed.entries[0].revisionId,
    expectedKind: "file",
    operationId: "rem-1",
  });
  assert.equal(tr.outcome, "trashed");
  assert.equal(tr.computer.name, "Hlidskjalf");
  assert.equal(tr.location, "~/.Trash");

  const stats = await client.spaceStats(spRef);
  assert.equal(stats.fileCount, 0);
  assert.ok(stats.versions > 0);
  assert.equal(stats.computer.name, "Hlidskjalf");

  const delTexts = await client.deletedTexts(spRef);
  assert.equal(delTexts.rows.length, 1);
  assert.equal(delTexts.rows[0].path, "doc.md");

  await client.cleanupSpace(spRef);
  const statsAfter = await client.spaceStats(spRef);
  assert.equal(statsAfter.versions, 0);
  // Folder on disk stays!
  assert.equal(fs.existsSync(join(remoteRoot, "Remote")), true);
});

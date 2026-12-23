// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { createEmbeddings } from "../build/seszat/tet/embeddings.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { handleFilesHttpRequest, UNDO_MIN_KEEP, UNDO_RETENTION_MS } from "../build/seszat/tet/space-files.mjs";

const sha256 = buf => createHash("sha256").update(buf).digest("hex");

function makeTempDir(t, prefix = "nostreka-space-files-") {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Catches regressions in resumable BLOB migration, filename collision disambiguation, frozen proof preservation, and HTML search after clearing SQLite BLOBs.
test("resumable migration exports SQLite BLOBs with SHA-256 parity while keeping proofs, citations and HTML search working", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  const dbPath = join(tetDir, "tet.sqlite");

  const projectId = "kata-01h00000000000000000000001";
  const privateId = "kata-01h00000000000000000000002";
  const pngBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const pngBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
  const proofBytes = Buffer.from("immutable-proof-payload");
  let firstDecisionRev, secondDecisionRev, htmlItem, proofItem, migratedNoteId, migratedNoteRev;
  let oldHistoryItemId, oldestHistoryRev, privateOldPngRev;

  // Seed legacy SQLite-backed library without folder storage.
  {
    using db = new DatabaseSync(dbPath);
    const legacy = createLibrary(db);
    legacy.linkProjects([{ id: projectId, name: "studio" }, { id: privateId, name: "secret" }]);
    // A project hidden before projects had a Space stays one of its own.
    db.prepare("UPDATE lib_spaces SET parentId=NULL, visibleToOthers=0 WHERE id=?").run(privateId);
    const docs = legacy.documents(projectId);
    const d1 = docs.write({ name: "decisions.md", text: "# Decisions\n\nInitial draft.", baseRevisionId: null });
    firstDecisionRev = d1.revisionId;
    const d2 = docs.write({ name: "decisions.md", text: "# Decisions\n\nChoose sandstone.", baseRevisionId: d1.revisionId });
    secondDecisionRev = d2.revisionId;
    htmlItem = docs.write({ name: "preview.html", text: "<h1>Atrium</h1>", baseRevisionId: null });
    const p1 = docs.write({ name: "diagram.png", base64: pngBytes1.toString("base64"), baseRevisionId: null });
    docs.write({ name: "diagram.png", base64: pngBytes2.toString("base64"), baseRevisionId: p1.revisionId });

    // Private Space binary with two revisions (older revision archived, must stay inaccessible from Personal).
    const pDocs = legacy.documents(privateId);
    const priv1 = pDocs.write({ name: "secret.png", base64: pngBytes1.toString("base64"), baseRevisionId: null });
    privateOldPngRev = priv1.revisionId;
    pDocs.write({ name: "secret.png", base64: pngBytes2.toString("base64"), baseRevisionId: priv1.revisionId });

    // 25 year-old revisions of a note must ALL survive migration (never pruned).
    let prev = legacy.note(projectId, { name: "history.md", text: "Rev 0" });
    oldHistoryItemId = prev.id;
    oldestHistoryRev = prev.revisionId;
    for (let i = 1; i < 25; i++) {
      prev = legacy.note(projectId, { id: prev.id, name: "history.md", text: `Rev ${i}`, baseRevisionId: prev.revisionId });
    }
    db.prepare("UPDATE lib_revisions SET data = json_set(data, '$.createdAt', '2024-01-01T00:00:00.000Z') WHERE id=?").run(oldHistoryItemId);

    // Note with a dot in its title (must still become .md and stay searchable), plus collisions.
    const dotNote = legacy.note(projectId, { name: "Spotkanie 12.03", text: "Omówić dach" });
    migratedNoteId = dotNote.id;
    migratedNoteRev = dotNote.revisionId;
    legacy.note(projectId, { name: "Notes.md", text: "Upper notes" });
    legacy.note(projectId, { name: "notes.md", text: "Lower notes" });
    legacy.note(projectId, { name: "CON.md", text: "Reserved name content" });
    legacy.note(projectId, { name: "Case: 1.md", text: "Colon name content" });
    legacy.note(projectId, { name: "existing.md", text: "Migrated copy" });

    // Add a frozen conversation proof that must remain in tet.sqlite independent of Space folders.
    const ref = { source: "chatgpt", environmentId: "home", threadId: "t1" };
    legacy.importConversation({
      ...ref,
      title: "Receipt",
      messages: [{
        id: "m1",
        role: "user",
        author: "You",
        text: "Proof attached",
        createdAt: new Date().toISOString(),
        files: [{ id: "f1", name: "receipt.pdf", mime: "application/pdf", base64: proofBytes.toString("base64") }],
      }],
    }, { spaceId: "personal" });
    proofItem = legacy.save("personal", {
      fileRef: { ...ref, messageId: "m1", fileId: "f1" },
      statementRef: { ...ref, messageId: "m1" },
    });
  }

  // Pre-create an existing file on disk that must NEVER be overwritten during migration.
  const studioDir = join(tetDir, "spaces", "studio");
  fs.mkdirSync(studioDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(studioDir, "existing.md"), "Pre-existing disk file");

  // Simulate an interrupted migration crashing right after exporting the colliding existing.md item.
  {
    using db = new DatabaseSync(dbPath);
    assert.throws(() => createLibrary(db, ref => ref, {
      storage: { tetDir, localHostId: "home" },
      migrationOptions: {
        strict: true,
        onBeforeCommitItem({ relPath }) {
          if (relPath.startsWith("existing-migrated-")) throw new Error("Simulated crash mid-migration");
        },
      },
    }), /Simulated crash mid-migration/);
  }

  // Resume migration cleanly on restart.
  using db = new DatabaseSync(dbPath);
  const lib = createLibrary(db, ref => ref, { storage: { tetDir, localHostId: "home" } });
  t.after(() => lib.spaceFiles.close());
  lib.linkProjects([{ id: projectId, name: "studio" }, { id: privateId, name: "secret" }]);

  // Readable files exist with matching SHA-256, zero overwrites, and zero duplicate -2 on collision resume.
  assert.equal(fs.readFileSync(join(studioDir, "decisions.md"), "utf8"), "# Decisions\n\nChoose sandstone.");
  assert.equal(fs.readFileSync(join(studioDir, "preview.html"), "utf8"), "<h1>Atrium</h1>");
  assert.equal(sha256(fs.readFileSync(join(studioDir, "diagram.png"))), sha256(pngBytes2));
  assert.equal(fs.readFileSync(join(studioDir, "existing.md"), "utf8"), "Pre-existing disk file");
  const diskFiles = fs.readdirSync(studioDir);
  const migratedExisting = diskFiles.filter(name => name.startsWith("existing-migrated-") && name.endsWith(".md"));
  assert.equal(migratedExisting.length, 1);
  assert.ok(diskFiles.includes("Spotkanie 12.03.md"));
  assert.ok(diskFiles.includes("Notes.md"));
  assert.ok(diskFiles.some(name => name.startsWith("notes-") && name.endsWith(".md")));
  assert.ok(diskFiles.some(name => name === "Case- 1.md" || name === "Case-1.md"));
  assert.ok(!diskFiles.includes("CON.md"));

  // Migrated SQLite document BLOBs are cleared, while frozen conversation proof stays intact in tet.sqlite.
  const remainingDocBlobs = db.prepare("SELECT count(*) n FROM lib_revisions WHERE saveKey IS NULL AND bytes IS NOT NULL").get().n;
  assert.equal(remainingDocBlobs, 0);
  const proofRow = db.prepare("SELECT bytes FROM lib_revisions WHERE id=?").get(proofItem.id);
  assert.deepEqual(Buffer.from(proofRow.bytes), proofBytes);
  assert.equal(lib.item("personal", proofItem.id).base64, proofBytes.toString("base64"));

  // All 25 migrated year-old revisions survive and remain readable; private archive stays isolated from Personal.
  assert.equal(lib.item(projectId, oldHistoryItemId, oldestHistoryRev).text, "Rev 0");
  assert.equal(lib.spaceFiles.listUndo(lib.space(projectId), "history.md").length, 25);
  assert.equal(lib.spaceFiles.readArchiveBlob("personal", privateOldPngRev), null);

  // Repeated binary reads return a stable revisionId and pinned reads succeed.
  const docs = lib.documents(projectId);
  const pngRead1 = docs.read("diagram.png");
  const pngRead2 = docs.read("diagram.png");
  assert.equal(pngRead1.revisionId, pngRead2.revisionId);
  assert.equal(docs.read("diagram.png", pngRead1.revisionId).base64, pngBytes2.toString("base64"));

  // Editing and undoing a migrated note updates disk, items() and search consistently.
  assert.equal(lib.search(projectId, "dach").length, 1);
  const updatedNote = lib.note(projectId, {
    id: migratedNoteId,
    name: "Spotkanie 12.03",
    text: "Zmieniony plan dachu",
    baseRevisionId: migratedNoteRev,
  });
  assert.equal(fs.readFileSync(join(studioDir, "Spotkanie 12.03.md"), "utf8"), "Zmieniony plan dachu");
  assert.equal(lib.item(projectId, migratedNoteId).text, "Zmieniony plan dachu");
  lib.undo(projectId, migratedNoteId, updatedNote.revisionId);
  assert.equal(fs.readFileSync(join(studioDir, "Spotkanie 12.03.md"), "utf8"), "Omówić dach");

  // Historical citations and nostreka-documents API keep working transparently, and undo lives outside Space folder.
  assert.equal(docs.list()[0].name, "decisions.md");
  assert.equal(docs.read("decisions.md", firstDecisionRev).text, "# Decisions\n\nInitial draft.");
  assert.equal(docs.read("decisions.md").revisionId, secondDecisionRev);
  assert.equal(docs.read("preview.html").revisionId, htmlItem.revisionId);
  assert.ok(fs.existsSync(join(tetDir, "space-undo")));
  assert.ok(!diskFiles.some(name => name.includes("undo") || name.endsWith(".sqlite")));

  // HTML search succeeds without ERR_INVALID_ARG_TYPE even though lib_revisions.bytes is NULL.
  const memory = createMemory({ lib, hosts: new Map() });
  const { hits } = await memory.search(projectId, "atrium", { visibleThreads: [] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "preview.html:1");
  assert.match(hits[0].text, /Atrium/);

  // Non-fatal startup: a broken symlink in one Space folder must not prevent startup.
  const brokenSpace = lib.createSpace({ name: "Broken" });
  const brokenDir = join(tetDir, "spaces", brokenSpace.folderName);
  fs.rmSync(brokenDir, { recursive: true, force: true });
  fs.symlinkSync(tetDir, brokenDir);
  const resumed = createLibrary(db, ref => ref, { storage: { tetDir, localHostId: "home" } });
  t.after(() => resumed.spaceFiles.close());
  assert.ok(resumed.spaces().some(s => s.id === "personal"));
});

// Catches regressions that open or hydrate cloud-only dataless files during list/size/reconcile/search or leak safeBackup/.partial files into agent search.
test("cloud-only dataless files trigger zero opens on list/reconcile/search and conflict/partial files stay out of search", t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  using db = new DatabaseSync(join(tetDir, "tet.sqlite"));

  const opened = [];
  const spyFs = new Proxy(fs, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "openSync" || prop === "readFileSync" || prop === "createReadStream") {
        return function (filePath, ...rest) {
          opened.push(String(filePath));
          return value.call(target, filePath, ...rest);
        };
      }
      return value;
    },
  });

  const lib = createLibrary(db, ref => ref, {
    storage: {
      tetDir,
      localHostId: "home",
      fs: spyFs,
      isDataless: fullPath => fullPath.endsWith("cloud-video.mp4") || fullPath.endsWith("cloud-notes.md"),
    },
  });
  t.after(() => lib.spaceFiles.close());

  const personal = lib.space("personal");
  const spaceDir = join(tetDir, "spaces", personal.folderName);
  fs.writeFileSync(join(spaceDir, "cloud-video.mp4"), "simulated-cloud-placeholder-bytes");
  fs.writeFileSync(join(spaceDir, "cloud-notes.md"), "hidden-cloud-text-token");
  fs.writeFileSync(join(spaceDir, "decisions-demeter-safeBackup-0001.md"), "conflict-copy-secret");
  fs.writeFileSync(join(spaceDir, "draft.md.partial"), "partial-upload-secret");
  fs.writeFileSync(join(spaceDir, ".DS_Store"), "macos-noise");
  fs.writeFileSync(join(spaceDir, "~$report.docx"), "office-lock");
  fs.writeFileSync(join(spaceDir, "local.md"), "ordinary-local-token");

  opened.length = 0;
  const listed = lib.spaceFiles.list(personal, "");
  assert.deepEqual(listed.entries.map(e => e.name), ["cloud-notes.md", "cloud-video.mp4", "local.md"]);
  assert.equal(listed.entries.find(e => e.name === "cloud-video.mp4").dataless, true);
  assert.equal(listed.entries.find(e => e.name === "cloud-notes.md").dataless, true);
  assert.equal(listed.entries.find(e => e.name === "local.md").dataless, false);
  assert.deepEqual(listed.conflicts.map(c => c.name), ["decisions-demeter-safeBackup-0001.md"]);

  const stats = lib.spaceFiles.measureSpace(personal);
  assert.equal(stats.fileCount, 3);
  assert.equal(stats.conflictCount, 1);
  assert.equal(stats.datalessCount, 2);

  lib.reconcileSpaceFiles("personal");
  assert.equal(lib.search("personal", "ordinary-local-token").length, 1);
  assert.deepEqual(lib.search("personal", "hidden-cloud-text-token"), []);
  assert.deepEqual(lib.search("personal", "conflict-copy-secret"), []);
  assert.deepEqual(lib.search("personal", "partial-upload-secret"), []);

  // Zero opens on dataless, safeBackup, .partial, or OS noise files!
  for (const forbidden of ["cloud-video.mp4", "cloud-notes.md", "safeBackup", ".partial", ".DS_Store", "~$report.docx"]) {
    assert.equal(opened.some(p => p.includes(forbidden)), false, `Must not open ${forbidden}, saw: ${opened.join(", ")}`);
  }

  // Non-hydrating read refuses dataless files without calling open().
  assert.throws(() => lib.spaceFiles.read(personal, "cloud-notes.md", { allowHydrate: false }), { status: 409 });
  assert.equal(opened.some(p => p.includes("cloud-notes.md")), false);

  // Deleting a placeholder checks its revision without fetching content for Undo.
  const placeholder = lib.spaceFiles.stat(personal, "cloud-video.mp4");
  lib.spaceFiles.remove(personal, placeholder.path, { baseRevisionId: placeholder.revisionId });
  assert.equal(opened.some(p => p.includes("cloud-video.mp4")), false);

  // Explicit hydrate reads the file.
  assert.equal(lib.spaceFiles.read(personal, "cloud-notes.md", { allowHydrate: true }).text, "hidden-cloud-text-token");
});

// Undo must preserve the bytes of invalid UTF-8 and NUL-containing files without exposing lossy editable text.
test("binary undo snapshots restore byte-for-byte and invalid names stay read-only", async t => {
  const tetDir = makeTempDir(t);
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db, ref => ref, { storage: { tetDir, localHostId: "home" } });
  const files = lib.spaceFiles;
  t.after(() => files.close());
  const space = lib.space("personal");
  const folder = join(tetDir, "spaces", space.folderName);
  for (const bytes of [Buffer.from([0xff, 97, 98]), Buffer.from([0, 97, 98])]) {
    const path = bytes[0] + ".md";
    const { revisionId } = await files.write(space, path, { bytes });
    const next = await files.write(space, path, { text: "Zażółć\r\n", baseRevisionId: revisionId });
    assert.equal(files.readUndo(space, path, next.revisionId).text, "Zażółć\r\n");
    const undo = files.readUndo(space, path, revisionId);
    assert.equal(undo.binary, true);
    assert.equal(undo.text, null);
    assert.equal(files.read(space, path, { revisionId }).base64, bytes.toString("base64"));
    await files.restoreUndo(space, path, revisionId, { baseRevisionId: next.revisionId });
    assert.deepEqual(fs.readFileSync(join(folder, path)), bytes);
    assert.equal(files.read(space, path).text, undefined);
  }
  fs.writeFileSync(join(folder, "aa?.md"), "Preview only");
  const invalid = files.read(space, "aa?.md");
  assert.equal(invalid.text, "Preview only");
  assert.ok(invalid.readOnly && invalid.renameRequired);
});

// Catches regressions where external disk edits are overwritten, leave stale search or embedding hits, or lose after-image text undo history.
test("external edit triggers 409, invalidates search and embeddings, and restores previous after-image from text undo", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  using db = new DatabaseSync(join(tetDir, "tet.sqlite"));

  let fakeNow = Date.parse("2026-01-01T00:00:00Z");
  const lib = createLibrary(db, ref => ref, {
    storage: { tetDir, localHostId: "home", now: () => fakeNow },
  });
  t.after(() => lib.spaceFiles.close());

  const personal = lib.space("personal");
  const v1 = await lib.spaceFiles.write(personal, "plan.md", { text: "Choose sandstone", baseRevisionId: null });
  const v2 = await lib.spaceFiles.write(personal, "plan.md", { text: "Choose marble", baseRevisionId: v1.revisionId });
  await lib.spaceFiles.write(personal, "other.md", { text: "Unrelated birch note", baseRevisionId: null });

  t.mock.method(globalThis, "fetch", async (_, { body }) => ({
    ok: true,
    json: async () => ({
      data: JSON.parse(body).input.map((text, index) => {
        const embedding = Array(1024).fill(0);
        if (text.includes("marble")) embedding[0] = 1;
        else if (text.includes("granite")) embedding[1] = 1;
        else embedding[2] = 1;
        return { index, embedding };
      }),
    }),
  }));

  const embeddings = createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test-key" });
  await embeddings.sync();
  const initialHits = await embeddings.search("personal", "marble");
  assert.ok(initialHits.some(h => h.ref.threadId === v2.itemId && h.score > 0.5));
  assert.equal(lib.search("personal", "marble").length, 1);

  // External edit directly on disk.
  const planPath = join(tetDir, "spaces", personal.folderName, "plan.md");
  fs.writeFileSync(planPath, "External granite edit on disk");

  // Stale write must fail with 409 and leave external edit untouched.
  await assert.rejects(
    lib.spaceFiles.write(personal, "plan.md", { text: "Stale overwrite", baseRevisionId: v2.revisionId }),
    { status: 409 },
  );
  assert.equal(fs.readFileSync(planPath, "utf8"), "External granite edit on disk");

  // Stale search and embedding hits are invalidated immediately; fresh text is indexed on sync.
  assert.deepEqual(lib.search("personal", "marble"), []);
  assert.equal(lib.search("personal", "granite").length, 1);
  const afterEditHits = (await embeddings.search("personal", "marble")) ?? [];
  assert.equal(afterEditHits.some(h => h.ref.threadId === v2.itemId), false);
  await embeddings.sync();
  const graniteHits = await embeddings.search("personal", "granite");
  assert.ok(graniteHits.some(h => h.ref.threadId === v2.itemId && h.score > 0.5));

  // Change feed respects byte caps and emits tombstones on cross-Space moves and dataless transitions.
  const feed = lib.spaceFiles.changesFeed(new Map([[personal.id, personal]]), { since: 0, includeText: true, maxTextBytes: 30 });
  assert.equal(feed.hasMore, true);
  assert.ok(feed.changes.length >= 1);
  const fullFeed = lib.spaceFiles.changesFeed(new Map([[personal.id, personal]]), { since: 0, includeText: true });
  assert.equal(fullFeed.changes.at(-1).text, "External granite edit on disk");

  // Reading an unchanged text file must not bump its updatedAt.
  const beforeRead = db.prepare("SELECT updatedAt FROM lib_space_files WHERE spaceId='personal' AND relPath='plan.md'").get().updatedAt;
  fakeNow += 60_000;
  lib.spaceFiles.read(personal, "plan.md");
  const afterRead = db.prepare("SELECT updatedAt FROM lib_space_files WHERE spaceId='personal' AND relPath='plan.md'").get().updatedAt;
  assert.equal(afterRead, beforeRead);

  // NFD filename created externally on disk (like macOS Finder Polish diacritics) can be listed, read, and edited cleanly.
  const nfdName = "Za\u0301pisy.md";
  const nfcName = nfdName.normalize("NFC");
  fs.writeFileSync(join(tetDir, "spaces", personal.folderName, nfdName), "NFD initial");
  const nfdEntry = lib.spaceFiles.list(personal, "").entries.find(e => e.name === nfcName);
  assert.ok(nfdEntry);
  const nfdRead = lib.spaceFiles.read(personal, nfdEntry.path);
  assert.equal(nfdRead.text, "NFD initial");
  const nfdUpdated = await lib.spaceFiles.write(personal, nfdEntry.path, {
    text: "NFD updated",
    baseRevisionId: nfdRead.revisionId,
  });
  assert.equal(lib.spaceFiles.read(personal, nfcName).text, "NFD updated");
  assert.notEqual(nfdUpdated.revisionId, nfdRead.revisionId);

  // Cross-Space move leaves a deleted tombstone in the source Space's change feed,
  // keeps the moved file readable in the destination Space, and assigns a fresh itemId if old path is recreated.
  const privateSpace = lib.createSpace({ name: "Private", visibleToOthers: false });
  const cursorBeforeMove = lib.spaceFiles.changesFeed(new Map([[personal.id, personal]]), { since: 0 }).cursor;
  lib.move(nfdUpdated.itemId, privateSpace.id, { commit: true });
  assert.equal(lib.item(privateSpace.id, nfdUpdated.itemId).text, "NFD updated");
  const moveFeed = lib.spaceFiles.changesFeed(new Map([[personal.id, personal]]), { since: cursorBeforeMove });
  assert.ok(moveFeed.changes.some(c => c.spaceId === "personal" && c.path === nfcName && c.deleted === true));
  const pagedFeed = lib.spaceFiles.changesFeed(new Map([[personal.id, personal]]), { since: 0, limit: 1 });
  assert.equal(pagedFeed.hasMore, true);
  const recreated = await lib.spaceFiles.write(personal, nfcName, { text: "Fresh file at old path", baseRevisionId: null });
  assert.notEqual(recreated.itemId, nfdUpdated.itemId);

  // Undoing the first edit must recover the original external text.
  const preExistingPath = join(tetDir, "spaces", personal.folderName, "preexisting.md");
  fs.writeFileSync(preExistingPath, "Created outside Nostreka");
  const preRead = lib.spaceFiles.read(personal, "preexisting.md");
  const preItemId = lib.spaceFiles.stat(personal, "preexisting.md").itemId;
  const firstEdit = lib.note("personal", {
    id: preItemId,
    name: "preexisting.md",
    text: "First Nostreka edit",
    baseRevisionId: preRead.revisionId,
  });
  assert.equal(lib.undo("personal", preItemId, firstEdit.revisionId), true);
  assert.equal(fs.readFileSync(preExistingPath, "utf8"), "Created outside Nostreka");

  // Restore previous Nostreka after-image (v2) from text undo using current disk revision.
  const current = lib.spaceFiles.stat(personal, "plan.md");
  const restored = await lib.spaceFiles.restoreUndo(personal, "plan.md", v2.revisionId, { baseRevisionId: current.revisionId });
  assert.equal(fs.readFileSync(planPath, "utf8"), "Choose marble");
  assert.ok(restored.revisionId !== v2.revisionId);

  // Moving unchanged bytes must update both filename search and the content type, including folder descendants.
  const source = await lib.spaceFiles.write(personal, "oldfolder/oldname.md", { text: "uniquecontent" });
  lib.spaceFiles.move(personal, source.path, "oldfolder/newname.html");
  const renamed = lib.spaceFiles.stat(personal, "oldfolder/newname.html");
  const folder = lib.spaceFiles.stat(personal, "oldfolder");
  lib.spaceFiles.move(personal, "oldfolder", "newfolder", { baseRevisionId: folder.revisionId });
  assert.equal(lib.spaceFiles.stat(personal, "newfolder/newname.html").revisionId, renamed.revisionId);
  lib.reconcileSpaceFiles(personal.id);
  const indexed = db.prepare("SELECT mime, kind, searchable FROM lib_space_files WHERE itemId=?").get(source.itemId);
  assert.deepEqual({ ...indexed }, { mime: "text/html", kind: "document", searchable: "text" });
  for (const word of ["oldfolder", "oldname"]) assert.equal(lib.search(personal.id, word).length, 0);
  for (const word of ["newfolder", "newname", "uniquecontent"]) assert.equal(lib.search(personal.id, word).length, 1);
  lib.spaceFiles.move(personal, "newfolder/newname.html", "newfolder/newname.bin");
  assert.equal(lib.search(personal.id, "uniquecontent").length, 0);

  // An unchanged binary citation must survive both a parent rename and a direct move, without hiding external edits.
  const image = await lib.spaceFiles.write(personal, "A/diagram.png", { bytes: randomBytes(32) });
  const a = lib.spaceFiles.stat(personal, "A");
  lib.spaceFiles.move(personal, "A", "B", { baseRevisionId: a.revisionId });
  const metadata = db.prepare("SELECT revisionId, sha256 FROM lib_space_files WHERE itemId=?");
  const original = { revisionId: image.revisionId, sha256: image.sha256 };
  assert.deepEqual({ ...metadata.get(image.itemId) }, original);
  assert.equal(lib.item(personal.id, image.itemId, image.revisionId).name, "B/diagram.png");
  lib.spaceFiles.move(personal, "B/diagram.png", "B/renamed.png", { baseRevisionId: image.revisionId });
  lib.reconcileSpaceFiles(personal.id);
  assert.deepEqual({ ...metadata.get(image.itemId) }, original);
  const replaced = join(tetDir, "spaces", personal.folderName, "B/renamed.png");
  fs.writeFileSync(replaced, randomBytes(32));
  fs.utimesSync(replaced, 1, 1);
  const b = lib.spaceFiles.stat(personal, "B");
  lib.spaceFiles.move(personal, "B", "C", { baseRevisionId: b.revisionId });
  assert.equal(lib.item(personal.id, image.itemId, image.revisionId), null);

  // Undo retention keeps at least UNDO_MIN_KEEP (20) versions even when older than 30 days.
  let rev = restored.revisionId;
  for (let i = 0; i < UNDO_MIN_KEEP + 4; i++) {
    fakeNow += 24 * 60 * 60 * 1000;
    const next = await lib.spaceFiles.write(personal, "plan.md", { text: `Version ${i}`, baseRevisionId: rev });
    rev = next.revisionId;
  }
  fakeNow += UNDO_RETENTION_MS * 2;
  await lib.spaceFiles.write(personal, "plan.md", { text: "Latest after 60d", baseRevisionId: rev });
  const history = lib.spaceFiles.listUndo(personal, "plan.md");
  assert.equal(history.length, UNDO_MIN_KEEP);
});

// Catches regressions in path/symlink/root containment, dev/ino mount checks, immutable folderName on rename, deleteSpace safety, and missing-folder write refusal.
test("security boundaries, mount identity, immutable folderName, deleteSpace and missing-folder refusal hold", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "nostreka-home", "userdata", "secrets", "tet");
  const nostrekaHome = join(rootTmp, "nostreka-home");
  const seszatHome = join(rootTmp, "seszat-home");
  const extRoot = join(rootTmp, "external-root");
  const outsideFile = join(rootTmp, "outside-secret.txt");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(seszatHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(extRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(outsideFile, "top-secret");

  // Reject NOSTREKA_HOME, SESZAT_HOME, tetDir, and ancestor root exports.
  for (const badPath of [nostrekaHome, join(nostrekaHome, "sub"), rootTmp, seszatHome, tetDir]) {
    using tmpDb = new DatabaseSync(":memory:");
    assert.throws(() => createLibrary(tmpDb, ref => ref, {
      storage: {
        tetDir,
        localHostId: "home",
        nostrekaHome,
        seszatHome,
        roots: [{ id: "bad", path: badPath }],
      },
    }), { status: 403 });
  }

  // Reject world/group-readable storage-roots.json (must be 0600).
  const rootsJson = join(tetDir, "storage-roots.json");
  fs.writeFileSync(rootsJson, JSON.stringify([{ id: "bulk", path: extRoot }]), { mode: 0o644 });
  fs.chmodSync(rootsJson, 0o644);
  {
    using tmpDb = new DatabaseSync(":memory:");
    assert.throws(() => createLibrary(tmpDb, ref => ref, {
      storage: { tetDir, localHostId: "home", nostrekaHome, seszatHome },
    }), { status: 400 });
  }
  fs.chmodSync(rootsJson, 0o600);

  using db = new DatabaseSync(join(tetDir, "tet.sqlite"));
  const lib = createLibrary(db, ref => ref, {
    storage: { tetDir, localHostId: "home", nostrekaHome, seszatHome },
  });
  t.after(() => lib.spaceFiles.close());

  // Create Space with forbidden OneDrive chars -> sanitized immutable folderName.
  const created = lib.createSpace({ name: "Case: lease?", storageRootId: "bulk" });
  assert.ok(!created.folderName.includes(":") && !created.folderName.includes("?"));
  const renamed = lib.updateSpace(created.id, { name: "Renamed Display Name" });
  assert.equal(renamed.name, "Renamed Display Name");
  assert.equal(renamed.folderName, created.folderName);

  // Path traversal, OneDrive-invalid names, and symlink escapes are rejected.
  const spaceDir = join(extRoot, created.folderName);
  fs.symlinkSync(outsideFile, join(spaceDir, "escape.txt"));
  await assert.rejects(lib.spaceFiles.write(renamed, "../escape.md", { text: "no", baseRevisionId: null }), { status: 400 });
  await assert.rejects(lib.spaceFiles.write(renamed, "CON.md", { text: "no", baseRevisionId: null }), { status: 400 });
  await assert.rejects(lib.spaceFiles.write(renamed, "bad:name.md", { text: "no", baseRevisionId: null }), { status: 400 });
  assert.throws(() => lib.spaceFiles.read(renamed, "escape.txt"), { status: 403 });
  assert.deepEqual(lib.spaceFiles.list(renamed, "").entries, []);
  fs.unlinkSync(join(spaceDir, "escape.txt"));

  // deleteSpace checks disk contents and never deletes the Space folder on disk.
  await lib.spaceFiles.write(renamed, "keep.md", { text: "hello", baseRevisionId: null });
  assert.throws(() => lib.deleteSpace(renamed.id), { status: 409 });
  lib.spaceFiles.remove(renamed, "keep.md");
  assert.equal(lib.deleteSpace(renamed.id), true);
  assert.ok(fs.existsSync(spaceDir));

  // Missing folder reports "Folder not found" and refuses writes instead of recreating itself.
  const missingSpace = lib.createSpace({ name: "Disappearing" });
  const missingDir = join(tetDir, "spaces", missingSpace.folderName);
  fs.rmSync(missingDir, { recursive: true, force: true });
  assert.throws(() => lib.spaceFiles.list(missingSpace, ""), /Folder not found/);
  await assert.rejects(
    lib.spaceFiles.write(missingSpace, "new.md", { text: "nope", baseRevisionId: null }),
    /Folder not found/,
  );
  assert.equal(fs.existsSync(missingDir), false);

  // Reject overriding reserved root ID 'spaces', unknown root on createSpace, and storage rebinding on updateSpace.
  {
    using tmpDb = new DatabaseSync(":memory:");
    assert.throws(() => createLibrary(tmpDb, ref => ref, {
      storage: { tetDir, localHostId: "home", nostrekaHome, seszatHome, roots: [{ id: "spaces", path: extRoot }] },
    }), { status: 400 });
  }
  assert.throws(() => lib.createSpace({ name: "BadRoot", storageRootId: "nonexistent" }), { status: 404 });
  assert.throws(() => lib.updateSpace("personal", { storageRootId: "bulk" }), { status: 409 });

  // Unmounted dedicated mountPath refuses BEFORE pinning or writing to /.
  {
    const unmountedDir = join(rootTmp, "fake-mount", "spaces");
    fs.mkdirSync(unmountedDir, { recursive: true, mode: 0o700 });
    using mountDb = new DatabaseSync(":memory:");
    const mountLib = createLibrary(mountDb, ref => ref, {
      storage: {
        tetDir,
        localHostId: "home",
        nostrekaHome,
        seszatHome,
        roots: [{ id: "vol", path: unmountedDir, mountPath: join(rootTmp, "fake-mount") }],
      },
    });
    t.after(() => mountLib.spaceFiles.close());
    assert.throws(() => mountLib.createSpace({ name: "OnUnmounted", storageRootId: "vol" }), { status: 503 });
    assert.equal(mountDb.prepare("SELECT count(*) n FROM lib_storage_roots WHERE rootId='vol'").get().n, 0);
  }

  // Unmounted/replaced root (different inode at same path) refuses writes with 503.
  // Rename instead of removing so ext4's LIFO inode freelist cannot reuse the same inode number.
  const bulkSpace = lib.createSpace({ name: "BulkWork", storageRootId: "bulk" });
  fs.renameSync(extRoot, `${extRoot}-old`);
  fs.mkdirSync(extRoot, { mode: 0o700 });
  fs.mkdirSync(join(extRoot, bulkSpace.folderName), { mode: 0o700 });
  await assert.rejects(
    lib.spaceFiles.write(bulkSpace, "file.md", { text: "should fail", baseRevisionId: null }),
    { status: 503 },
  );
});

// Catches regressions in resumable chunked uploads staged outside the Space folder, idempotent SHA-256 commit, and HTTP Range binary streaming.
test("resumable chunked upload commits with verified SHA-256 and HTTP Range returns exact byte slices", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });

  const config = {
    owner: "owner",
    homeEnvironmentId: "home",
    storageDir: tetDir,
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  };
  const home = createHome(join(tetDir, "tet.sqlite"), config);
  t.after(() => home.close());

  const server = createServer((req, res) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    void handleFilesHttpRequest(req, res, {
      spaceFiles: home.spaceFiles,
      getSpace: id => home.getSpace(id),
      signal: controller.signal,
    }).catch(err => {
      if (!res.writableEnded) {
        res.writeHead(err.status ?? 500, { "content-type": "application/json" }).end(
          JSON.stringify({ error: err.message, ...(err.offset !== undefined ? { offset: err.offset } : {}) }),
        );
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const payload = randomBytes(200 * 1024);
  const digest = sha256(payload);
  const splitAt = 80 * 1024;
  const spaceDir = join(tetDir, "spaces", "Personal");

  // A desktop home grant must relay file bytes on the binary lane and preserve Tet's offsets and Range semantics.
  const link = peer => ({ binary: true, async send(data) { peer.onmessage(JSON.parse(JSON.stringify(data))); },
    sendBinary: (id, bytes) => peer.onbinary(id, bytes) });
  const browser = {};
  const host = link(browser);
  Object.assign(browser, link(host));
  serveRemote(host, { tet: { url: base, token: randomUUID(), homeEnvironmentId: "home" } });
  t.after(() => { browser.onclose(); host.onclose(); });
  const { tet } = await remote(browser);
  async function chunk(method, params) {
    const reply = await tet.request({ method, spaceId: "personal", params }, t.signal);
    assert.equal(reply.status, 200);
    return reply.data.value;
  }

  // Start upload.
  const startRes = await fetch(`${base}/files/personal/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "media/clip.bin", size: payload.length, baseRevisionId: null }),
  });
  assert.equal(startRes.status, 201);
  const { uploadId } = await startRes.json();

  // Upload first chunk and verify staging happens outside the Space folder.
  const p1 = await fetch(`${base}/files/personal/uploads/${uploadId}`, {
    method: "PATCH",
    headers: { "content-type": "application/octet-stream", "upload-offset": "0" },
    body: payload.subarray(0, splitAt),
  });
  assert.equal(p1.status, 200);
  assert.equal((await p1.json()).offset, splitAt);
  assert.deepEqual(fs.readdirSync(spaceDir), []);

  // Out-of-order retry gets 409 with authoritative offset; status reports exact offset to resume.
  const conflictChunk = await fetch(`${base}/files/personal/uploads/${uploadId}`, {
    method: "PATCH",
    headers: { "content-type": "application/octet-stream", "upload-offset": "0" },
    body: payload.subarray(0, 16),
  });
  assert.equal(conflictChunk.status, 409);
  assert.equal((await conflictChunk.json()).offset, splitAt);

  const statusRes = await fetch(`${base}/files/personal/uploads/${uploadId}`);
  assert.equal((await statusRes.json()).offset, splitAt);

  // Resume with remaining bytes.
  const rest = new Blob([payload.subarray(splitAt)]);
  const p2 = await chunk("spaceFilesUploadChunk", { uploadId, offset: splitAt, files: [{ size: rest.size, stream: rest.stream() }] });
  assert.equal(p2.offset, payload.length);

  // Wrong SHA-256 is rejected without committing.
  const badCommit = await fetch(`${base}/files/personal/uploads/${uploadId}/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sha256: "0".repeat(64) }),
  });
  assert.equal(badCommit.status, 400);
  assert.equal(fs.existsSync(join(spaceDir, "media/clip.bin")), false);

  // Valid commit places file atomically and is idempotent on retry.
  const commit1 = await fetch(`${base}/files/personal/uploads/${uploadId}/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sha256: digest }),
  });
  assert.equal(commit1.status, 200);
  const committed = await commit1.json();
  assert.equal(committed.sha256, digest);
  assert.equal(sha256(fs.readFileSync(join(spaceDir, "media/clip.bin"))), digest);

  const commit2 = await fetch(`${base}/files/personal/uploads/${uploadId}/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sha256: digest }),
  });
  assert.equal(commit2.status, 200);
  const retry = await commit2.json();
  assert.equal(retry.idempotent, true);
  assert.equal(retry.revisionId, committed.revisionId);

  // HEAD and binary HTTP Range reads return exact slices and 416 on out-of-bounds.
  const head = await fetch(`${base}/files/personal/content/media/clip.bin`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal(head.headers.get("content-length"), String(payload.length));

  const sliceRes = await fetch(`${base}/files/personal/content/media/clip.bin`, {
    headers: { range: "bytes=1000-2023" },
  });
  assert.equal(sliceRes.status, 206);
  assert.equal(sliceRes.headers.get("content-range"), `bytes 1000-2023/${payload.length}`);
  assert.deepEqual(Buffer.from(await sliceRes.arrayBuffer()), payload.subarray(1000, 2024));

  const part = await chunk("spaceFilesDownloadChunk", { path: "media/clip.bin", offset: 1000, length: 1024 });
  assert.equal(part.etag, head.headers.get("etag"));
  assert.deepEqual(part.bytes, payload.subarray(1000, 2024));
  assert.equal(part.base64, undefined);

  const suffixRes = await fetch(`${base}/files/personal/content/media/clip.bin`, {
    headers: { range: "bytes=-512" },
  });
  assert.equal(suffixRes.status, 206);
  assert.deepEqual(Buffer.from(await suffixRes.arrayBuffer()), payload.subarray(payload.length - 512));

  const badRange = await fetch(`${base}/files/personal/content/media/clip.bin`, {
    headers: { range: `bytes=${payload.length + 10}-` },
  });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get("content-range"), `bytes */${payload.length}`);
});

// Catches regressions where local or --tet-only homes fail startup because session.rs sets SESZAT_HOME=NOSTREKA_HOME and places tetDir inside it.
test("built-in spaces root works when SESZAT_HOME equals NOSTREKA_HOME while custom roots inside it stay forbidden", async t => {
  const rootTmp = makeTempDir(t);
  const homeDir = join(rootTmp, "tet-home", "host");
  const tetDir = join(homeDir, "userdata", "secrets", "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });

  using db = new DatabaseSync(join(tetDir, "tet.sqlite"));
  const lib = createLibrary(db, ref => ref, {
    storage: { tetDir, localHostId: "home", nostrekaHome: homeDir, seszatHome: homeDir },
  });
  t.after(() => lib.spaceFiles.close());

  const saved = lib.note("personal", { name: "note.md", text: "ok" });
  assert.equal(lib.item("personal", saved.id).text, "ok");
  assert.equal(fs.readFileSync(join(tetDir, "spaces", "Personal", "note.md"), "utf8"), "ok");
  assert.ok(saved.revisionId);

  // Custom roots overlapping SESZAT_HOME must still be refused even when NOSTREKA_HOME is separate.
  using badCustomDb = new DatabaseSync(":memory:");
  assert.throws(() => createLibrary(badCustomDb, ref => ref, {
    storage: {
      tetDir,
      localHostId: "home",
      nostrekaHome: join(rootTmp, "other-nostreka"),
      seszatHome: homeDir,
      roots: [{ id: "bad", path: join(homeDir, "custom") }],
    },
  }), { status: 403 });

  // A separate SESZAT_HOME placed inside the built-in spaces/ folder must still be refused.
  using badBuiltInDb = new DatabaseSync(":memory:");
  assert.throws(() => createLibrary(badBuiltInDb, ref => ref, {
    storage: {
      tetDir,
      localHostId: "home",
      nostrekaHome: homeDir,
      seszatHome: join(tetDir, "spaces", "nested-seszat"),
    },
  }), { status: 403 });
});

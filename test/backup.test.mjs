// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { hash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createBackup } from "../build/seszat/tet/backup.mjs";
import { createIntegrationStore } from "../build/seszat/tet/integration-store.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";

function channel(t, serve, connect) {
  const link = peer => ({ active: true, onclose() {}, async send(data) { peer.onmessage(structuredClone(data)); },
    sendBinary: (id, bytes) => peer.onbinary(id, bytes) });
  const a = {}, b = link(a);
  Object.assign(a, link(b));
  serve(a);
  t.after(() => a.onclose());
  return connect(b);
}

// A removed attachment must not block a host's export forever. Transient failures still require a retry.
test("a paired home exports and restores visible history even when an attachment was removed", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "home-backup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["tasks", "Backup", "Spaces", "fresh/tasks"]) fs.mkdirSync(join(dir, name), { recursive: true });
  const root = join(dir, "Backup");
  const store = createStorageStore({ home: join(dir, "storage"), hostId: "nas", storageRoots: [
    { id: "data", path: join(dir, "Spaces") },
  ], backupRoots: [
    { id: "backup", path: root, stagingDir: join(dir, "staging") },
  ] });
  t.after(() => store.close());
  const storage = channel(t, server => serveStorage(server, store, { hostId: "nas", backupWriter: true }), storageClient);
  assert.deepEqual((await storage.hello()).roots.map(r => r.id), ["data"]);
  const setting = { storageHostId: "nas", rootId: "backup" };
  const secret = randomUUID();
  using db = new DatabaseSync(join(dir, "tet.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE tet_installation(installationKey); CREATE TABLE tet_search(apiKey); CREATE TABLE tet_integration_state(integration, key, value)");
  db.prepare("INSERT INTO tet_installation VALUES (?)").run(secret);
  db.prepare("INSERT INTO tet_search VALUES (?)").run(secret);
  // Integration state holds rotated OAuth grants, which never belong in a backup.
  db.prepare("INSERT INTO tet_integration_state VALUES (?, ?, ?)").run("onedrive", "grant", JSON.stringify({ refreshToken: secret }));
  // Catches an export retaining any person settings, access credentials, OAuth client or pending sign-in.
  const integrations = createIntegrationStore(db);
  integrations.write("private", { entry: { id: "private", name: secret }, setup: false, generation: 1, secrets: { token: secret } });
  integrations.clients.put({ issuer: "example", redirectUri: "*", scope: "integration:private",
    source: "own", clientId: "test", clientSecret: secret });
  integrations.signins.put({ state: "pending", integration: "private", verifier: secret, expiresAt: Date.now() + 60_000 });
  // Catches a restore that forgets whom the person always lets Tet write to.
  integrations.rules.add("managed-mail", "send_mail", "ania@example.org");
  using ledger = new DatabaseSync(join(dir, "tasks/tasks.db"));
  ledger.exec("PRAGMA journal_mode=WAL; CREATE TABLE issues(title); INSERT INTO issues VALUES ('Research')");
  const lib = createLibrary(db, undefined, { storage: { tetDir: dir, localHostId: "home" } });
  t.after(() => lib.spaceFiles.close());
  const space = lib.createSpace({ name: "Garden", visibleToOthers: false });
  lib.assign({ source: "seszat", environmentId: "work", threadId: "old" }, space.id);
  const origin = JSON.stringify({ source: "seszat", environmentId: "home", threadId: "tet", messageId: "question" });
  db.exec("CREATE TABLE tet_matters(origin); CREATE TABLE tet_watches(ref, delivery, status)");
  db.prepare("INSERT INTO tet_matters VALUES (?)").run(origin);
  db.prepare("INSERT INTO tet_watches VALUES (?, ?, 'active')").run(origin, JSON.stringify({ destination: "old", feedKey: "feed" }));
  // Catches an export keeping the server's continuation state of an integration question.
  db.exec("CREATE TABLE tet_integration_actions(input)");
  db.prepare("INSERT INTO tet_integration_actions VALUES (?)").run(JSON.stringify({ requests: {}, requestState: secret, round: 1 }));
  const rules = createLibraryStore(db, { defaultsDir: null });
  rules.acceptManaged({ digest: "machine-local", entries: [] }, new Date().toISOString());
  rules.edit("personal", null, { action: "save", kind: "instruction", name: "language", instructions: "Reply in Polish." }, rules.revision());
  const createdAt = new Date().toISOString();
  const fileId = "old-" + randomUUID();
  const removedId = "pending-" + randomUUID();
  let assetStatus = 503;
  let gap = false, timeout = false, slowPages = 0, fileSearches = 0;
  const orphan = { id: "orphan", lineage: { relationshipToParent: "subagent", parentThreadId: "deleted" } };
  function source(environmentId, id) {
    const url = "https://synthetic.invalid";
    const thread = { id, title: id, createdAt, updatedAt: createdAt, modelSelection: {}, archivedAt: id === "old" ? createdAt : null };
    const publication = { id: "print", threadId: id, type: "dynamic_tool", status: "completed", toolName: "seszat_attachment_publish",
      output: { publishedFile: { id: fileId, name: "chart.pdf", mimeType: "application/pdf", sizeBytes: 5 } }, updatedAt: createdAt };
    const turnItems = id === "old" ? [publication, { ...publication, id: "internal", toolName: "shell", output: secret }] : [];
    const projection = { thread, turnItems, runs: [], runtimeRequests: [], providerSessions: [{ id: secret }],
      visibleTurnItems: turnItems.map(item => ({ item, sourceThreadId: id, sourceItemId: item.id, visibility: "local" })),
      messages: [{ id: "question", threadId: id, role: "user", text: "Magnolia", createdAt, attachments: [
        { id: "pending-" + randomUUID(), name: "notes.txt", mimeType: "text/plain" },
        { id: removedId, name: "removed.png", mimeType: "image/png" }] },
      { id: "reply", threadId: id, role: "assistant", text: "In bloom", createdAt, attachments: [] },
      { id: "error", threadId: id, role: "system", text: secret, createdAt, attachments: [] }] };
    return { environmentId, ready: true, name: environmentId, url,
      fetch: async path => path.includes(removedId)
        ? new Response("missing", { status: id === "old" ? assetStatus : 410 }) : new Response("bytes"),
      client: { httpBaseUrl: url, getState: () => ({ phase: "connected", environmentId, generation: 1 }),
        getSessionState: () => ({ authenticated: true, scopes: ["orchestration:read"] }), getDescriptor: () => ({ environmentId }),
        rpc: (_, { resource }) => ({ relativeUrl: "/api/assets/a.b/" + resource.attachmentId + ".bin" }),
        threads: { list: () => [thread, orphan, { id: "foreign", ownerSubject: "someone", title: secret }],
          getSnapshot(requested, { bounded }) {
            if (requested !== id) return { projection: { ...projection, thread: { id: requested, ownerSubject: "someone" } } };
            if (id !== "old") return { projection };
            assert.equal(bounded, true);
            return { projection: { ...projection, messages: projection.messages.slice(1), turnItems: [], visibleTurnItems: [] },
              historyCursor: "recent", hasMoreHistory: true };
          },
          getHistoryPage(requested, { cursor, throughEntryId }) {
            assert.equal(requested, "old");
            if (throughEntryId) fileSearches++;
            if (timeout || slowPages-- > 0) throw Object.assign(new Error(secret), { _tag: "SeszatHttpError", reason: "timeout" });
            if (cursor === "recent" && !throughEntryId)
              return { items: [], messages: [], hasMoreHistory: true, nextCursor: gap ? "recent" : "older" };
            return { items: projection.visibleTurnItems, messages: projection.messages.slice(0, 1),
              detached: !!throughEntryId, hasMoreHistory: false };
          } } } };
  }
  const home = source("home", "tet"), host = source("work", "old");
  const call = channel(t, server => serveWork(server, ":memory:", "grant", host), workClient);
  const work = { list: () => [host], call: (_, ...args) => call(...args), storage: { list: () => [], call: (_, fn) => fn(storage) } };
  const hosts = new Map([["home", home]]);
  const run = async () => {
    const backup = createBackup(dir, setting, { hosts, work, lib, changed() {} });
    await backup.start();
    await backup.close();
    return backup.status();
  };
  await assert.rejects(call("backupMessages", { threadId: "foreign" }), { status: 403 });
  const warnings = t.mock.method(console, "warn", () => {});
  timeout = true;
  assert.ok((await run()).hosts.find(h => h.environmentId === "work").failed);
  assert.deepEqual(warnings.mock.calls[0].arguments, ["Backup failed", {
    environmentId: "work", threadId: "old", operation: "backupMessages", kind: "TimeoutError", status: 504,
  }]);
  timeout = false;
  gap = true;
  assert.ok((await run()).hosts.find(h => h.environmentId === "work").failed);
  assert.equal(fs.readdirSync(join(root, "threads")).length, 1);
  gap = false;
  const failed = (await run()).hosts.find(h => h.environmentId === "work");
  assert.ok(failed.failed);
  assert.equal(failed.at, undefined);
  assert.deepEqual(warnings.mock.calls.map(({ arguments: [, row] }) => [row.threadId, row.operation]),
    [["old", "backupMessages"], ["old", "backupMessages"], ["old", "backupFile"]]);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /Magnolia|notes.txt|In bloom/);
  assetStatus = 404;
  // One slow page must not cost a long conversation its export, nor each file another walk through the history.
  slowPages = 2;
  const first = await run();
  assert.equal(fileSearches, 0);
  assert.equal(first.error, null);
  assert.ok(first.snapshotAt && first.hosts.every(row => row.at && !row.failed));
  const names = fs.readdirSync(join(root, "threads"));
  assert.equal(names.length, 2);
  assert.deepEqual(fs.readdirSync(join(root, "home")).sort(), ["tasks.db", "tet.sqlite"]);
  await assert.rejects(storage.read({ id: "fake", storageRootId: "backup", folderName: "home" }, "tet.sqlite"));
  const thread = join(root, "threads", names[0]);
  const inode = fs.statSync(thread).ino;
  ledger.exec("INSERT INTO issues VALUES ('Later')");
  const second = await run();
  assert.equal(second.snapshotAt, first.snapshotAt);
  assert.equal(fs.statSync(thread).ino, inode);
  const before = names.map(name => fs.statSync(join(root, "threads", name)).ino);
  (await home.client.threads.list())[0].title = "Renamed";
  const renamed = await run();
  assert.equal(names.filter((name, i) => fs.statSync(join(root, "threads", name)).ino !== before[i]).length, 1);
  host.ready = false;
  // A missing listing is not proof that the parent was deleted.
  orphan.delegatedFrom = { environmentId: "work", threadId: "old" };
  const offline = await run();
  assert.equal(offline.hosts.find(h => h.environmentId === "work").at, renamed.hosts.find(h => h.environmentId === "work").at);
  assert.ok(offline.hosts.find(h => h.environmentId === "home").failed);
  assert.equal(warnings.mock.calls.at(-1).arguments[1].operation, "parent");
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const path = join(root, name);
    if (fs.statSync(path).isFile()) assert.equal(fs.readFileSync(path).includes(secret), false);
  }
  const fresh = join(dir, "fresh");
  fs.copyFileSync(join(root, "home/tet.sqlite"), join(fresh, "tet.sqlite"));
  fs.copyFileSync(join(root, "home/tasks.db"), join(fresh, "tasks/tasks.db"));
  using tasks = new DatabaseSync(join(fresh, "tasks/tasks.db"));
  assert.equal(tasks.prepare("SELECT count(*) n FROM issues").get().n, 1);
  const imported = execFileSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main",
    "build/seszat/tet/restore.mjs", root, fresh], { encoding: "utf8" });
  assert.match(imported, /Imported 2 conversations/);
  using restored = new DatabaseSync(join(fresh, "tet.sqlite"));
  // Catches a restored home whose rules paired computers refuse as older than the ones they saw after the backup.
  const restoredRules = createLibraryStore(restored, { defaultsDir: null });
  assert.equal(restoredRules.managedSnapshot(), null);
  assert.ok(restoredRules.revision() > rules.revision() + 1000);
  restoredRules.undo("personal", restoredRules.lastChange().revision);
  assert.deepEqual(restoredRules.list("personal"), []);
  const history = createLibrary(restored);
  assert.equal(history.threads("personal").length, 1);
  const reminder = JSON.parse(restored.prepare("SELECT origin FROM tet_matters").get().origin);
  assert.equal(history.open("personal", reminder).messages[0].text, "Magnolia");
  const watch = restored.prepare("SELECT ref, delivery FROM tet_watches").get();
  assert.deepEqual(JSON.parse(watch.ref), reminder);
  assert.deepEqual(JSON.parse(watch.delivery), { feedKey: "feed" });
  assert.deepEqual(JSON.parse(restored.prepare("SELECT input FROM tet_integration_actions").get().input), { requests: {}, round: 1 });
  assert.equal(createIntegrationStore(restored).rules.has("managed-mail", "send_mail", "ania@example.org"), true);
  const [{ ref }] = history.search(space.id, "Magnolia").filter(hit => hit.ref.threadId === "old");
  const page = history.page(space.id, ref);
  assert.equal(page.archived, true);
  const files = page.messages.flatMap(m => m.files);
  assert.deepEqual(files.map(f => f.name).sort(), ["chart.pdf", "notes.txt", "removed.png"]);
  const removed = files.find(f => f.id === removedId);
  assert.ok(removed.missing && !removed.sha256);
  assert.equal(removed.mime, "image/png");
  for (const f of files.filter(f => !f.missing)) assert.equal(history.file(space.id, f.ref).base64, "Ynl0ZXM=");
  const provider = { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: [{ slug: "example" }] };
  home.client.getConfig = () => ({ settings: { defaultRuntimeMode: "auto", providerInstances: { codex: provider } }, providers: [provider] });
  let created;
  home.client.threads.create = input => { created = input; };
  const conversations = createConversations(restored, { lib: history, hosts, home, changed() {} });
  await conversations.submit(space.id, "archive", { origin: ref, text: "Next", commandId: randomUUID(),
    modelSelection: { instanceId: "codex", model: "example" } }, new AbortController().signal);
  assert.notEqual(created.threadId, ref.threadId);
  assert.match(JSON.stringify(created.initialMessage.context), /Magnolia/);
});

// Catches a daily export that sends imported files again, forgets sent files after an interruption, publishes a
// snapshot before its files, or a restore that loses or silently damages them.
test("imported files are sent once, survive an interrupted export and return on restore", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "home-files-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["tasks", "Backup", "Spaces"]) fs.mkdirSync(join(dir, name), { recursive: true });
  const root = join(dir, "Backup");
  const store = createStorageStore({ home: join(dir, "storage"), hostId: "nas", storageRoots: [
    { id: "data", path: join(dir, "Spaces") },
  ], backupRoots: [{ id: "backup", path: root, stagingDir: join(dir, "staging") }] });
  t.after(() => store.close());
  const storage = channel(t, server => serveStorage(server, store, { hostId: "nas", backupWriter: true }), storageClient);
  await storage.hello();
  using ledger = new DatabaseSync(join(dir, "tasks/tasks.db"));
  ledger.exec("CREATE TABLE issues(title)");
  using db = new DatabaseSync(join(dir, "tet.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const lib = createLibrary(db, undefined, { storage: { tetDir: dir, localHostId: "home" } });
  t.after(() => lib.spaceFiles.close());
  const digest = bytes => hash("sha256", bytes);
  const add = (threadId, messages) => lib.importConversation({ source: "chatgpt", environmentId: "archive", threadId, title: threadId,
    messages: messages.map(([id, text, ...files]) => ({ id, role: "user", author: "Test", createdAt: "2026-12-01T10:00:00Z", text,
      files: files.map((bytes, i) => ({ id: `${id}-${i}`, name: `${id}-${i}.bin`, mime: "application/octet-stream",
        ...bytes && { base64: bytes.toString("base64") } })) })) });
  const big = randomBytes(5_000_000), small = randomBytes(1000), empty = Buffer.alloc(0);
  add("garden", [["one", "Magnolia", big, small], ["two", "Same file", big, empty, null]]);

  let sent = [], onWrite;
  const client = { ...storage, async writeBackup(rootId, path, chunks, options) {
    onWrite?.(path);
    await storage.writeBackup(rootId, path, chunks, options);
    sent.push({ path, size: options.size });
  } };
  const work = { list: () => [], storage: { list: () => [], call: (_, fn) => fn(client) } };
  const run = async () => {
    sent = [];
    // A new instance each time, as after a restart.
    const backup = createBackup(dir, { storageHostId: "nas", rootId: "backup" }, { hosts: new Map(), work, lib, changed() {} });
    await backup.start();
    await backup.close();
    return backup.status();
  };
  const nextDay = () => {
    const file = join(dir, "backup.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), snapshotAt: 1 }));
  };
  const files = () => sent.filter(row => row.path.startsWith("files/")).map(row => row.path.slice(6)).sort();
  const databases = ["home/tasks.db", "home/tet.sqlite"];

  onWrite = () => { if (sent.length) throw new Error("Connection lost."); };
  const interrupted = await run();
  assert.ok(interrupted.error && !interrupted.snapshotAt);
  const [first] = files();
  assert.equal(sent.length, 1);
  assert.equal(fs.existsSync(join(root, "home")), false);
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith("snapshot-")), false);

  onWrite = null;
  const complete = await run();
  assert.ok(!complete.error && complete.snapshotAt);
  assert.deepEqual(files(), [big, small, empty].map(digest).filter(sha => sha !== first).sort());
  assert.deepEqual(sent.slice(-2).map(row => row.path), databases);

  nextDay();
  add("garden", [["one", "Magnolia in bloom", big, small], ["two", "Same file", big, empty, null]]);
  assert.equal((await run()).error, null);
  assert.deepEqual(sent.map(row => row.path), databases);
  assert.ok(sent.reduce((sum, row) => sum + row.size, 0) < 500_000);

  // A storage host that stops answering ends the export, by itself or once it is known to be offline. The next one completes.
  for (const method of ["backupFiles", "writeBackup"]) {
    nextDay();
    db.exec("CREATE TABLE IF NOT EXISTS touched(x); INSERT INTO touched VALUES (1)");
    const answer = client[method], asked = Promise.withResolvers();
    client[method] = () => { asked.resolve(); return new Promise(() => {}); };
    const backup = createBackup(dir, { storageHostId: "nas", rootId: "backup" },
      { hosts: new Map(), work, lib, changed() {}, patience: 2000 });
    const stuck = backup.start();
    await asked.promise;
    if (method === "writeBackup") backup.interrupt();
    await stuck;
    assert.equal(backup.status().error, "Backup unavailable.");
    assert.equal(fs.readdirSync(dir).some(name => name.startsWith("snapshot-")), false);
    client[method] = answer;
    await backup.start();
    assert.equal(backup.status().error, null);
    assert.ok(Date.now() - backup.status().snapshotAt < 60_000);
    await backup.close();
  }

  // A file damaged in the home never takes the name of the intact content, and the backup still completes.
  nextDay();
  const torn = randomBytes(1500);
  add("torn", [["four", "Torn", torn]]);
  db.exec("UPDATE lib_files SET bytes=x'00' WHERE id='four-0'");
  assert.equal((await run()).error, null);
  assert.deepEqual(files(), []);
  assert.equal(new DatabaseSync(join(root, "home/tet.sqlite")).prepare("SELECT hex(bytes) h FROM lib_files WHERE id='four-0'").get().h, "00");
  await assert.rejects(storage.writeBackup("backup", "files/" + digest(torn), [Buffer.alloc(1500)],
    { size: 1500, signal: new AbortController().signal }), { status: 409 });
  assert.equal(fs.existsSync(join(root, "files", digest(torn))), false);

  // The storage host lost one file and holds part of another, as after a synced deletion. An older host cannot tell.
  const names = [big, small].map(digest).sort();
  fs.unlinkSync(join(root, "files", digest(small)));
  fs.truncateSync(join(root, "files", digest(big)), 10);
  for (const older of [true, false]) {
    nextDay();
    db.exec("CREATE TABLE IF NOT EXISTS touched(x); INSERT INTO touched VALUES (1)");
    client.backupFiles = older ? async () => undefined : storage.backupFiles;
    assert.equal((await run()).error, null);
    assert.deepEqual(files(), older ? [] : names);
  }

  // The home deletes a conversation while its files are on the way. The snapshot still has all of it.
  nextDay();
  add("pond", [["three", "Lilies", randomBytes(2000), randomBytes(3000)]]);
  const history = lib => ["garden", "pond"].map(threadId => {
    const { messages } = lib.open("personal", { source: "chatgpt", environmentId: "archive", threadId });
    return messages.map(message => [message, message.files.map(({ ref }) => {
      const { base64, missing } = lib.file("personal", ref);
      return missing ? null : digest(Buffer.from(base64, "base64"));
    })]);
  });
  const expected = history(lib);
  using old = new DatabaseSync(join(dir, "tet.sqlite"));
  fs.mkdirSync(join(dir, "old"));
  old.prepare("VACUUM INTO ?").run(join(dir, "old/tet.sqlite"));
  onWrite = () => {
    onWrite = null;
    lib.remove({ source: "chatgpt", environmentId: "archive", threadId: "pond" });
  };
  assert.equal((await run()).error, null);
  assert.equal(files().length, 2);

  assert.equal(fs.existsSync(join(root, "threads")), false);
  const restore = target => spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main",
    "build/seszat/tet/restore.mjs", root, join(dir, target)], { encoding: "utf8" });
  const restored = target => {
    using db = new DatabaseSync(join(dir, target, "tet.sqlite"));
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const lib = createLibrary(db);
    assert.equal(lib.search("personal", "Lilies").length, 1);
    return history(lib);
  };
  fs.mkdirSync(join(dir, "fresh"));
  fs.copyFileSync(join(root, "home/tet.sqlite"), join(dir, "fresh/tet.sqlite"));
  const lost = join(root, "files", digest(small)), damaged = join(root, "files", digest(big));
  fs.renameSync(lost, lost + ".away");
  fs.writeFileSync(damaged, "damaged");
  const partial = restore("fresh");
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /Could not restore 3 files/);
  assert.match(partial.stderr, new RegExp(`garden / one-1.bin \\(${digest(small)}\\): File missing`));
  assert.match(partial.stderr, new RegExp(`garden / two-0.bin \\(${digest(big)}\\): Attachment checksum mismatch`));
  assert.deepEqual(restored("fresh")[0].map(([, hashes]) => hashes), [[null, null], [null, digest(empty), null]]);
  fs.renameSync(lost + ".away", lost);
  fs.writeFileSync(damaged, big);
  const repaired = restore("fresh");
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(restored("fresh"), expected);

  // A backup made before files moved out of the database restores without them.
  fs.renameSync(join(root, "files"), join(root, "files-away"));
  assert.equal(restore("old").status, 0);
  assert.deepEqual(restored("old"), expected);
});

// Catches orphaned files left in `files/` after messages are deleted, premature deletion of files still
// referenced by either the home snapshot or any exported thread, and regressions on older storage hosts.
test("unused backup files are removed only when neither home snapshot nor exported threads refer to them", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "home-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["tasks", "Backup", "Spaces", "fresh/tasks"]) fs.mkdirSync(join(dir, name), { recursive: true });
  const root = join(dir, "Backup");
  const store = createStorageStore({ home: join(dir, "storage"), hostId: "nas", storageRoots: [
    { id: "data", path: join(dir, "Spaces") },
  ], backupRoots: [{ id: "backup", path: root, stagingDir: join(dir, "staging") }] });
  t.after(() => store.close());
  const storage = channel(t, server => serveStorage(server, store, { hostId: "nas", backupWriter: true }), storageClient);
  await storage.hello();

  using ledger = new DatabaseSync(join(dir, "tasks/tasks.db"));
  ledger.exec("CREATE TABLE issues(title)");
  using db = new DatabaseSync(join(dir, "tet.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const lib = createLibrary(db, undefined, { storage: { tetDir: dir, localHostId: "home" } });
  t.after(() => lib.spaceFiles.close());

  const digest = bytes => hash("sha256", bytes);
  const sharedBytes = randomBytes(1200);
  const homeOnlyBytes = randomBytes(1300);
  const threadOnlyBytes = randomBytes(1400);
  const keepBytes = randomBytes(1500);
  const sharedSha = digest(sharedBytes);
  const homeOnlySha = digest(homeOnlyBytes);
  const threadOnlySha = digest(threadOnlyBytes);
  const keepSha = digest(keepBytes);

  const addImported = (threadId, entries) => lib.importConversation({
    source: "chatgpt", environmentId: "archive", threadId, title: threadId,
    messages: entries.map(([id, text, bytes]) => ({
      id, role: "user", author: "Test", createdAt: "2026-12-01T10:00:00Z", text,
      files: bytes ? [{ id: `${id}-0`, name: `${id}.bin`, mime: "application/octet-stream", base64: bytes.toString("base64") }] : [],
    })),
  });
  addImported("hist-keep", [["k1", "Keep home", keepBytes]]);
  addImported("hist-drop", [["d1", "Drop home", homeOnlyBytes], ["s1", "Shared home", sharedBytes]]);

  const attachments = new Map([
    ["att-shared", sharedBytes],
    ["att-thread", threadOnlyBytes],
    ["att-keep", keepBytes],
  ]);
  let threadUpdatedAt = "2026-12-01T10:00:00.000Z";
  let threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread with files", createdAt: threadUpdatedAt, attachments: [
      { id: "att-shared", name: "shared.bin", mimeType: "application/octet-stream" },
      { id: "att-thread", name: "thread.bin", mimeType: "application/octet-stream" },
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  const makeHost = () => {
    const url = "https://synthetic.invalid";
    return {
      environmentId: "work", ready: true, name: "work", url,
      fetch: async path => {
        for (const [id, bytes] of attachments) if (path.includes(id)) return new Response(bytes);
        return new Response("missing", { status: 404 });
      },
      client: {
        httpBaseUrl: url,
        getState: () => ({ phase: "connected", environmentId: "work", generation: 1 }),
        getSessionState: () => ({ authenticated: true, scopes: ["orchestration:read"] }),
        getDescriptor: () => ({ environmentId: "work" }),
        rpc: (_, { resource }) => ({ relativeUrl: "/api/assets/a.b/" + resource.attachmentId + ".bin" }),
        threads: {
          list: () => [{ id: "t1", title: "Work", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: threadUpdatedAt, modelSelection: {}, archivedAt: null }],
          getSnapshot: () => ({
            projection: {
              thread: { id: "t1", title: "Work", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: threadUpdatedAt, modelSelection: {}, archivedAt: null },
              turnItems: [], visibleTurnItems: [], runs: [], runtimeRequests: [], providerSessions: [],
              messages: threadMessages,
            },
          }),
        },
      },
    };
  };
  const host = makeHost();
  const call = channel(t, server => serveWork(server, ":memory:", "grant", host), workClient);
  const client = { ...storage };
  const work = { list: () => [host], call: (_, ...args) => call(...args), storage: { list: () => [], call: (_, fn) => fn(client) } };
  const run = async () => {
    const backup = createBackup(dir, { storageHostId: "nas", rootId: "backup" }, { hosts: new Map(), work, lib, changed() {} });
    await backup.start();
    await backup.close();
    return backup.status();
  };
  const nextDay = () => {
    const file = join(dir, "backup.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), snapshotAt: 1 }));
  };
  const storedFiles = () => fs.readdirSync(join(root, "files")).sort();

  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [sharedSha, homeOnlySha, threadOnlySha, keepSha].sort());

  // Removing both `threadOnly` and `shared` from the exported thread removes `threadOnly` immediately,
  // while `shared` stays because `home/tet.sqlite` still refers to it.
  threadUpdatedAt = "2026-12-01T11:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread trimmed", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [sharedSha, homeOnlySha, keepSha].sort());

  // Removing the imported conversation drops both `homeOnly` and `shared` on the next daily snapshot.
  lib.remove({ source: "chatgpt", environmentId: "archive", threadId: "hist-drop" });
  nextDay();
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha]);

  // Even if `backup.json` is lost and the work host is offline, pruning preserves files referenced on disk.
  fs.unlinkSync(join(dir, "backup.json"));
  host.ready = false;
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha]);

  // Re-attaching a previously pruned file uploads it again cleanly.
  host.ready = true;
  threadUpdatedAt = "2026-12-01T12:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread re-added", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
      { id: "att-thread", name: "thread.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha, threadOnlySha].sort());

  // A file deleted from the library leaves the export although its conversation did not change, and returns with it.
  const deletedFile = { environmentId: "work", attachmentId: "att-thread", sha256: threadOnlySha };
  const filesOf = () => JSON.parse(fs.readFileSync(join(root, "threads", fs.readdirSync(join(root, "threads"))[0]), "utf8")).messages[0].files.map(file => [file.id, file.missing, file.sha256]);
  lib.hideFile(deletedFile);
  assert.equal((await run()).error, null);
  assert.deepEqual(filesOf(), [["att-keep", undefined, keepSha], ["att-thread", true, undefined]]);
  assert.deepEqual(storedFiles(), [keepSha]);
  lib.showFile(deletedFile);
  assert.equal((await run()).error, null);
  assert.deepEqual(filesOf(), [["att-keep", undefined, keepSha], ["att-thread", undefined, threadOnlySha]]);
  // While a delivered version with this content is kept, also in the trash, removing its last conversation leaves it.
  const version = lib.deliver("personal", { saveKey: "delivery:1", name: "thread.bin", mime: "a/b", sha256: threadOnlySha, size: threadOnlyBytes.length, version: 1, stored: { hostId: "nas", rootId: "library" } });
  db.prepare("UPDATE lib_revisions SET spaceId=NULL WHERE id=?").run(version.id);
  nextDay();
  lib.hideFile(deletedFile);
  assert.equal((await run()).error, null);
  assert.deepEqual(filesOf()[1], ["att-thread", true, undefined]);
  assert.deepEqual(storedFiles(), [keepSha, threadOnlySha].sort());
  db.prepare("DELETE FROM lib_revisions WHERE id=?").run(version.id);
  lib.showFile(deletedFile);
  nextDay();
  assert.equal((await run()).error, null);

  // Older storage hosts without `pruneBackup` do not break backups.
  threadUpdatedAt = "2026-12-01T13:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread trimmed again", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  client.pruneBackup = async () => { throw Object.assign(new Error("Unsupported storage action."), { status: 400 }); };
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha, threadOnlySha].sort());

  // Once the storage host is updated, the pending prune runs on the next cycle.
  client.pruneBackup = storage.pruneBackup;
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha]);

  // If the storage host deletes a file during prune but the reply is lost, the next export refreshes its file list
  // before trusting `sent`, so re-attaching that file uploads it again instead of leaving a broken reference.
  threadUpdatedAt = "2026-12-01T14:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread re-added before lost prune reply", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
      { id: "att-thread", name: "thread.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha, threadOnlySha].sort());
  threadUpdatedAt = "2026-12-01T15:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread trimmed before lost prune reply", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  client.pruneBackup = async (rootId, signal) => {
    await storage.pruneBackup(rootId, signal);
    throw Object.assign(new Error("Connection lost."), { status: 503 });
  };
  assert.equal((await run()).error, "Backup unavailable.");
  assert.deepEqual(storedFiles(), [keepSha]);
  client.pruneBackup = storage.pruneBackup;
  threadUpdatedAt = "2026-12-01T16:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread trimmed again", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
      { id: "att-thread", name: "thread.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha, threadOnlySha].sort());
  threadUpdatedAt = "2026-12-01T17:00:00.000Z";
  threadMessages = [
    { id: "m1", threadId: "t1", role: "user", text: "Thread trimmed again", createdAt: threadUpdatedAt, attachments: [
      { id: "att-keep", name: "keep.bin", mimeType: "application/octet-stream" },
    ] },
  ];
  assert.equal((await run()).error, null);
  assert.deepEqual(storedFiles(), [keepSha]);

  // Restoring after pruning yields the remaining imported history and exported thread with intact hashes.
  const fresh = join(dir, "fresh");
  fs.copyFileSync(join(root, "home/tet.sqlite"), join(fresh, "tet.sqlite"));
  fs.copyFileSync(join(root, "home/tasks.db"), join(fresh, "tasks/tasks.db"));
  const res = spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main",
    "build/seszat/tet/restore.mjs", root, fresh], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  using restored = new DatabaseSync(join(fresh, "tet.sqlite"));
  const restoredLib = createLibrary(restored);
  const hist = restoredLib.open("personal", { source: "chatgpt", environmentId: "archive", threadId: "hist-keep" });
  assert.equal(hist.messages[0].text, "Keep home");
  assert.equal(digest(Buffer.from(restoredLib.file("personal", hist.messages[0].files[0].ref).base64, "base64")), keepSha);
  const exported = restoredLib.open("personal", { source: "backup", environmentId: "work", threadId: "t1" });
  assert.equal(exported.messages[0].text, "Thread trimmed again");
  assert.equal(digest(Buffer.from(restoredLib.file("personal", exported.messages[0].files[0].ref).base64, "base64")), keepSha);
});

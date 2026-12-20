// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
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
  const createdAt = new Date().toISOString();
  const fileId = "old-" + randomUUID();
  const removedId = "pending-" + randomUUID();
  let assetStatus = 503;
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
        threads: { list: () => [thread, { id: "foreign", ownerSubject: "someone", title: secret }],
          getSnapshot: requested => ({ projection: requested === id ? projection :
            { ...projection, thread: { id: requested, ownerSubject: "someone" } } }) } } };
  }
  const home = source("home", "tet"), host = source("work", "old");
  const call = channel(t, server => serveWork(server, ":memory:", "grant", host), workClient);
  const work = { list: () => [host], call: (_, ...args) => call(...args), storage: { call: (_, fn) => fn(storage) } };
  const hosts = new Map([["home", home]]);
  const run = async () => {
    const backup = createBackup(dir, setting, { hosts, work, lib, changed() {} });
    await backup.start();
    await backup.close();
    return backup.status();
  };
  await assert.rejects(call("backupMessages", { threadId: "foreign" }), { status: 403 });
  const failed = (await run()).hosts.find(h => h.environmentId === "work");
  assert.ok(failed.failed);
  assert.equal(failed.at, undefined);
  assetStatus = 404;
  const first = await run();
  assert.equal(first.error, null);
  assert.ok(first.snapshotAt && first.hosts.every(row => row.at));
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
  assert.equal((await run()).hosts.find(h => h.environmentId === "work").at, renamed.hosts.find(h => h.environmentId === "work").at);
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
  const history = createLibrary(restored);
  assert.equal(history.threads("personal").length, 1);
  const reminder = JSON.parse(restored.prepare("SELECT origin FROM tet_matters").get().origin);
  assert.equal(history.open("personal", reminder).messages[0].text, "Magnolia");
  const watch = restored.prepare("SELECT ref, delivery FROM tet_watches").get();
  assert.deepEqual(JSON.parse(watch.ref), reminder);
  assert.deepEqual(JSON.parse(watch.delivery), { feedKey: "feed" });
  assert.deepEqual(JSON.parse(restored.prepare("SELECT input FROM tet_integration_actions").get().input), { requests: {}, round: 1 });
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

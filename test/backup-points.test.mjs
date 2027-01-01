// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import "./fixtures/microsoft-fetch.mjs";
import { fakeMicrosoft } from "./fixtures/microsoft.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createBackup } from "../build/seszat/tet/backup.mjs";
import { quickXor } from "../build/seszat/tet/backup-points.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { signIn } from "../build/seszat/tet/integration-microsoft.mjs";
import { createHistoryBackfill } from "../build/seszat/tet/history-backfill.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const tempRoot = fs.mkdtempSync(join(tmpdir(), "nostreka-points-"));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const xorOf = bytes => { const hash = quickXor(); hash.update(bytes); return hash.digest(); };
const day = 86_400_000;
const createdAt = "2026-12-01T10:00:00.000Z";
const walk = root => fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }).filter(name => fs.statSync(join(root, name)).isFile()).sort() : [];
const caller = { environmentId: "laptop", threadId: "work" };

function pair() {
  const [a, b] = [0, 1].map(() => ({ active: true, binary: true, path: "direct", limitedUntil: 0 }));
  for (const [from, to] of [[a, b], [b, a]]) {
    from.send = async msg => { const copy = JSON.parse(JSON.stringify(msg)); setImmediate(() => to.onmessage?.(copy)); };
    from.sendBinary = async (id, bytes) => { await to.onbinary?.(id, Buffer.from(bytes)); };
    from.close = () => { a.active = b.active = false; a.onclose?.(); b.onclose?.(); };
  }
  return [a, b];
}

function openStore(t, dir, hostId, synced) {
  const root = (id, name) => ({ id, path: join(synced, name), stagingDir: join(dir, "staging", name) });
  for (const name of ["Spaces", "Backup", "Library"]) fs.mkdirSync(join(synced, name), { recursive: true });
  const store = createStorageStore({ home: join(dir, hostId), hostId, name: hostId, storageRoots: [root("bulk", "Spaces")],
    backupRoots: [root("backup", "Backup")], libraryRoots: [root("library", "Library")] });
  t.after(() => store.close());
  const [client, server] = pair();
  serveStorage(server, store, { hostId, backupWriter: true });
  return storageClient(client);
}

// A home that keeps nothing itself, a storage host whose folder a sync client carries to OneDrive, and a laptop with
// the conversations. `cloud` is what has arrived there.
function world(t, { library = true, local = false, isDataless } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T12:00:00Z") });
  t.mock.method(console, "warn", () => {});
  const dir = fs.mkdtempSync(join(tempRoot, "world-")), synced = join(dir, "Nostreka"), tet = join(dir, "tet");
  fs.mkdirSync(join(tet, "tasks"), { recursive: true });
  using ledger = new DatabaseSync(join(tet, "tasks/tasks.db"));
  ledger.exec("CREATE TABLE issues(title); INSERT INTO issues VALUES ('Shelter')");
  const w = { dir, synced, tet, cloud: new Map(), threads: new Map(), laptop: { environmentId: "laptop", name: "Laptop", ready: true }, elsewhere: {} };
  const root = (id, name) => ({ id, path: join(synced, name), stagingDir: join(dir, "staging", name) });
  if (local) for (const name of ["Spaces", "Backup", "Library"]) fs.mkdirSync(join(synced, name), { recursive: true });
  const db = w.db = new DatabaseSync(join(tet, "tet.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const lib = w.lib = createLibrary(db, undefined, { storage: { tetDir: tet, localHostId: local ? "nas" : "home", nostrekaHome: null, seszatHome: null,
    ...(local && { isDataless, roots: [root("bulk", "Spaces")], backupRoots: [root("backup", "Backup")], libraryRoots: [root("library", "Library")] }) } });
  const nas = w.nas = local ? lib.spaceFiles : openStore(t, dir, "nas", synced);
  t.after(() => { lib.spaceFiles.close(); db.close(); });
  db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='bulk'").run();
  createConversations(db, { lib, hosts: new Map(), home: { environmentId: "home" }, changed() {} });
  const storage = { list: () => [], call: (id, run) => run(id === "nas" ? nas : w.elsewhere[id]) };
  w.deliveries = createDeliveries(db, { rootId: "library", lib, storage, resolve: (_, space) => lib.space(space ?? "personal"),
    rootOf: ({ environmentId, threadId }) => JSON.stringify({ source: "seszat", environmentId, threadId }) });
  w.deliver = (bytes, input = {}, deliveries = w.deliveries, client = nas) => deliver(deliveries, client, bytes, input);
  const work = { list: () => [w.laptop], storage, async call(_, action, { threadId, fileId }) {
    if (!w.laptop.ready) throw Object.assign(new Error("Offline."), { status: 503 });
    if (action === "backupThreads") return [...w.threads.values()].map(({ messages, ...row }) => ({ archived: false, createdAt, parent: false, ...row }));
    const { messages } = w.threads.get(threadId);
    if (action === "backupFile") return { base64: messages.flatMap(m => m.files).find(file => file.id === fileId).bytes.toString("base64") };
    return messages.map(m => ({ ...m, files: m.files.map(({ id, name }) => ({ id, name, mime: "application/pdf", threadId })) }));
  } };
  // Every change gives the conversation a new time, as on a real computer.
  let version = 0;
  const at = () => new Date(Date.parse(createdAt) + ++version * 1000).toISOString();
  w.say = (id, text, ...files) => w.threads.set(id, { id, title: id, updatedAt: at(),
    messages: [{ id: id + "-1", role: "user", author: "Me", text, createdAt: at(), files: files.map((bytes, i) => ({ id: `${id}-file-${i}`, name: `${id}-${i}.pdf`, bytes })) }] });
  w.setting = { storageHostId: "nas", rootId: "backup", ...(library && { libraryRootId: "library" }) };
  // Files on disk carry the real time. Give new ones the time of this world, like the points.
  const dated = new Set();
  const date = () => { for (const name of walk(synced)) if (!dated.has(name)) fs.utimesSync(join(synced, name), new Date(), new Date()), dated.add(name); };
  // A new instance each time, as after a restart.
  w.run = async (cloud = true) => {
    date();
    const backup = createBackup(tet, w.setting, { hosts: new Map(), work, lib, changed() {},
      ...(cloud && { cloud: async folder => [...w.cloud].filter(([path]) => dirname(path) === folder)
        .map(([path, bytes]) => ({ name: basename(path), size: bytes.length, hash: xorOf(bytes) })) }) });
    await backup.start();
    await backup.close();
    date();
    return backup.status();
  };
  w.pass = (ms = day + 1) => t.mock.timers.tick(ms);
  w.sync = (pick = () => true) => {
    const here = walk(synced);
    for (const name of here) if (pick(name)) w.cloud.set(name, fs.readFileSync(join(synced, name)));
    for (const name of w.cloud.keys()) if (!here.includes(name) && pick(name)) w.cloud.delete(name);
  };
  w.points = () => walk(join(synced, "Backup/points")).map(name => JSON.parse(fs.readFileSync(join(synced, "Backup/points", name), "utf8")));
  return w;
}

async function deliver(deliveries, client, bytes, { operationId = randomUUID(), name = "Quote.pdf", ...input } = {}) {
  const begun = await deliveries.call({ ...caller, op: "begin", operationId, name, mime: "application/pdf", size: bytes.length, sha256: sha(bytes), ...input });
  if (!begun.upload) return begun;
  await client.libraryChunk(begun.upload.uploadId, 0, bytes);
  const done = await deliveries.call({ ...caller, op: "commit", operationId });
  assert.equal(done.state, "confirmed", JSON.stringify(done));
  return done;
}

// A clean machine that got nothing but the files in OneDrive.
function rebuild(t, w, { hostId = "new-nas", cloud = w.cloud, point } = {}) {
  const dir = fs.mkdtempSync(join(tempRoot, "clean-")), synced = join(dir, "Downloaded"), tet = join(dir, "tet");
  for (const [name, bytes] of cloud) {
    fs.mkdirSync(dirname(join(synced, name)), { recursive: true });
    fs.writeFileSync(join(synced, name), bytes);
  }
  fs.mkdirSync(tet);
  const from = join(synced, "Backup", ...(point ? ["points", point] : []));
  const run = () => spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", "build/seszat/tet/restore.mjs", from, tet, hostId], { encoding: "utf8" });
  const result = { dir, synced, tet, run, ...run() };
  if (!fs.existsSync(join(tet, "tet.sqlite"))) return result;
  result.open = () => {
    const db = new DatabaseSync(join(tet, "tet.sqlite")), client = openStore(t, dir, hostId, synced);
    const lib = createLibrary(db, undefined, { storage: { tetDir: tet, localHostId: "new-home", nostrekaHome: null, seszatHome: null } });
    t.after(() => { lib.spaceFiles.close(); db.close(); });
    const deliveries = createDeliveries(db, { rootId: "library", lib, storage: { call: (id, run) => { assert.equal(id, hostId); return run(client); } },
      resolve: (_, space) => lib.space(space ?? "personal"), rootOf: () => null });
    const version = async (ref, reader = "personal") => {
      const row = lib.item(reader, ref.itemId, ref.revisionId);
      return row && deliveries.bytes(row);
    };
    return { db, lib, deliveries, client, version };
  };
  return result;
}

for (const local of [false, true]) test(`Space document links survive a folder-only restore on ${local ? "Tet" : "another storage host"}`, async t => {
  const w = world(t, { local }), space = w.lib.space("personal");
  if (local) w.nas.ensureSpaceFolder(space);
  else await w.nas.ensureSpace(space, { exclusive: false });
  const plan = await w.nas.write(space, "private-plan.md", { text: "same" });
  const twin = await w.nas.write(space, "second.md", { text: "same" });
  const changed = await w.nas.write(space, "edited.md", { text: "before" });
  const moved = await w.nas.write(space, "moved.md", { text: "moved" });
  const folder = join(w.synced, "Spaces", space.folderName);
  fs.writeFileSync(join(folder, "photo.bin"), "binary");
  const link = `nostreka://document/${space.id}/${plan.itemId}/${plan.revisionId}`;
  using tasks = new DatabaseSync(join(w.tet, "tasks/tasks.db"));
  tasks.prepare("UPDATE issues SET title=?").run(link);
  assert.equal((await w.run()).error, null);
  const [point] = w.points();
  assert.equal(point.spaceFiles.length, 5);
  const binary = point.spaceFiles.find(row => row.sha256 === sha("binary"));
  assert.ok(binary);
  assert.ok(!JSON.stringify(point).includes("private-plan.md"));
  fs.renameSync(join(folder, "moved.md"), join(folder, "elsewhere.md"));
  fs.writeFileSync(join(folder, "edited.md"), "after");
  w.sync();
  const copy = rebuild(t, w);
  assert.equal(copy.status, 1);
  assert.match(copy.stderr, /Missing or moved Space files: 1/);
  using ledger = new DatabaseSync(join(copy.tet, "tasks/tasks.db"));
  const [, itemId, revisionId] = new URL(ledger.prepare("SELECT title FROM issues").get().title).pathname.slice(1).split("/");
  if (local) {
    using db = new DatabaseSync(join(copy.tet, "tet.sqlite"));
    const root = (id, name) => ({ id, path: join(copy.synced, name), stagingDir: join(copy.dir, "stage", name) });
    const lib = createLibrary(db, undefined, { storage: { tetDir: copy.tet, localHostId: "new-nas",
      roots: [root("bulk", "Spaces")], backupRoots: [root("backup", "Backup")] } });
    try {
      const sp = lib.space(space.id);
      assert.equal(lib.spaceFiles.read(sp, undefined, { itemId, revisionId }).text, "same");
      assert.equal(lib.spaceFiles.read(sp, undefined, { itemId: changed.itemId }).text, "after");
    } finally { lib.spaceFiles.close(); }
    return;
  }
  const { client, lib } = copy.open();
  const [sp] = lib.uncreatedSpaces();
  const result = await client.ensureSpace(sp, { exclusive: false, restore: lib.spaceFiles.pendingRestore(sp.id) });
  assert.deepEqual([result.restored, result.missing], [false, 1]);
  const read = (itemId, revisionId) => client.read(sp, undefined, { itemId, revisionId });
  assert.equal((await read(binary.itemId, binary.revisionId)).path, "photo.bin");
  assert.equal((await read(itemId, revisionId)).path, "private-plan.md");
  assert.equal((await read(twin.itemId, twin.revisionId)).path, "second.md");
  assert.equal((await read(changed.itemId)).text, "after");
  await assert.rejects(read(changed.itemId, changed.revisionId));
  await assert.rejects(read(moved.itemId));
});

test("synchronized edits, moves and removals keep recovery points current", async t => {
  const w = world(t, { local: true }), sp = w.lib.space("personal");
  const folder = w.nas.ensureSpaceFolder(sp);
  for (const name of ["plan.md", "old.md", "move.md"]) await w.nas.write(sp, name, { text: "original" });
  await w.run();
  const check = async () => {
    w.pass(3_600_001);
    const { points, error } = await w.run();
    assert.equal(error, null);
    assert.deepEqual([points.missing, points.cloud.missing, points.cloud.at], [0, 0, points.at]);
    return points.at;
  };
  w.sync();
  const first = await check();
  fs.writeFileSync(join(folder, "plan.md"), "revision");
  fs.unlinkSync(join(folder, "old.md"));
  fs.renameSync(join(folder, "move.md"), join(folder, "moved.md"));
  w.sync();
  assert.equal(await check(), first);

  // The host changed again but OneDrive still has the preceding bytes.
  fs.writeFileSync(join(folder, "plan.md"), "unsynced");
  w.pass(3_600_001);
  const lag = (await w.run()).points;
  assert.deepEqual([lag.missing, lag.cloud.missing, lag.cloud.at], [0, 1, null]);
  w.sync();
  assert.equal(await check(), first);

  let previous = first;
  for (let i = 0; i < 5; i++) {
    w.pass();
    const current = (await w.run()).points;
    assert.equal(current.cloud.at, previous);
    assert.ok(current.at > previous);
    assert.deepEqual(w.points().map(p => Date.parse(p.createdAt)), [previous, current.at]);
    w.sync();
    fs.writeFileSync(join(folder, "plan.md"), "revision " + i);
    w.sync();
    previous = await check();
    assert.deepEqual(w.points().map(p => Date.parse(p.createdAt)), [current.at]);
  }
});

test("an unavailable Space folder or storage root does not look like a file removal", async t => {
  const w = world(t, { local: true }), sp = w.lib.space("personal");
  const folder = w.nas.ensureSpaceFolder(sp);
  await w.nas.write(sp, "plan.md", { text: "plan" });
  await w.run();
  w.sync();
  w.pass(3_600_001);
  let whole = (await w.run()).points.cloud.at;
  assert.ok(whole);
  for (const path of [folder, dirname(folder)]) {
    fs.renameSync(path, path + "-offline");
    w.pass(3_600_001);
    const missing = (await w.run()).points;
    assert.deepEqual([missing.missing, missing.cloud.at], [1, null]);
    w.pass();
    const next = await w.run();
    assert.equal(next.points.missing, 1);
    assert.ok(w.points().some(point => Date.parse(point.createdAt) === whole));
    fs.renameSync(path + "-offline", path);
    w.sync();
    w.pass(3_600_001);
    const back = (await w.run()).points;
    assert.deepEqual([back.missing, back.cloud.at], [0, back.at]);
    whole = back.at;
  }
});

test("a delayed Space folder keeps the point incomplete and registration can resume", async t => {
  const w = world(t), sp = w.lib.space("personal");
  await w.nas.ensureSpace(sp, { exclusive: false });
  const doc = await w.nas.write(sp, "late.md", { text: "original" });
  await w.run();
  w.sync(name => !name.startsWith("Spaces/"));
  w.pass(3_600_001);
  const partial = (await w.run()).points;
  assert.deepEqual([partial.missing, partial.cloud.at, partial.cloud.missing], [0, null, 1]);
  const copy = rebuild(t, w);
  assert.equal(copy.status, 1);
  assert.match(copy.stderr, /Missing or moved Space files: 1/);
  const { lib, client } = copy.open();
  const register = () => client.ensureSpace(sp, { exclusive: false, restore: lib.spaceFiles.pendingRestore(sp.id) });
  assert.equal((await register()).restored, false);
  const path = join("Spaces", sp.folderName, "late.md");
  w.cloud.set(path, Buffer.from("modified"));
  w.pass(3_600_001);
  assert.equal((await w.run()).points.cloud.missing, 1);
  w.sync();
  w.pass(3_600_001);
  assert.equal((await w.run()).points.cloud.at, partial.at);
  fs.writeFileSync(join(copy.synced, path), w.cloud.get(path));
  assert.equal(copy.run().status, 0);
  assert.equal((await register()).restored, true);
  assert.equal((await client.read(sp, undefined, { itemId: doc.itemId, revisionId: doc.revisionId })).text, "original");
  const edit = await client.write(sp, "late.md", { text: "changed", baseRevisionId: doc.revisionId });
  const reverted = await client.write(sp, "late.md", { text: "original", baseRevisionId: edit.revisionId });
  await register();
  assert.equal((await client.read(sp, undefined, { itemId: doc.itemId })).revisionId, reverted.revisionId);
});

test("losing an older point's content on both sides cannot displace the last whole point", async t => {
  const w = world(t);
  w.say("one", "whole");
  await w.run();
  w.sync();
  w.pass(3_600_001);
  const whole = (await w.run()).points.cloud.at;
  const bytes = randomBytes(30);
  w.say("one", "second", bytes);
  w.pass();
  await w.run();
  w.sync();
  const path = "Library/files/" + sha(bytes);
  fs.unlinkSync(join(w.synced, path));
  w.cloud.delete(path);
  w.laptop.ready = false;
  w.pass(3_600_001);
  const second = (await w.run()).points;
  assert.deepEqual([second.missing, second.cloud.at, second.cloud.missing], [1, whole, 1]);
  w.pass();
  assert.equal((await w.run()).points.cloud.at, whole);
  assert.equal(Date.parse(w.points()[0].createdAt), whole);
});

test("a failed listing keeps the last conversation, a confirmed empty listing retires it", async t => {
  const w = world(t);
  w.say("last", "remember");
  await w.run();
  w.sync();
  const orphan = [...w.cloud].find(([name]) => name.startsWith("Backup/conversations/"));
  w.threads.clear();
  w.laptop.ready = false;
  w.pass();
  await w.run();
  assert.equal(w.points().at(-1).conversations.length, 1);
  w.laptop.ready = true;
  w.pass();
  await w.run();
  assert.equal(w.points().at(-1).conversations.length, 0);
  w.sync();
  const cloud = new Map(w.cloud);
  for (const name of [...cloud.keys()].filter(key => key.startsWith("Backup/points/")).sort().slice(0, -1)) cloud.delete(name);
  cloud.set(...orphan);
  assert.equal(rebuild(t, w, { cloud }).open().lib.threads("personal").length, 0);
});

test("a retry stays on the original databases and refuses an unrelated destination", async t => {
  const w = world(t);
  w.say("one", "original");
  await w.run();
  w.sync();
  const copy = rebuild(t, w);
  assert.equal(copy.status, 0, copy.stderr);
  w.pass();
  w.say("one", "later");
  await w.run();
  w.sync();
  fs.cpSync(w.synced, copy.synced, { recursive: true });
  const again = copy.run();
  assert.equal(again.status, 0, again.stderr);
  assert.ok(again.stdout.includes(w.points()[0].createdAt));
  const latest = walk(join(copy.synced, "Backup/points")).at(-1);
  const other = spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", "build/seszat/tet/restore.mjs",
    join(copy.synced, "Backup/points", latest), copy.tet, "new-nas"], { encoding: "utf8" });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /original recovery point/);
  fs.unlinkSync(join(copy.tet, "restore-point.json"));
  const before = fs.readFileSync(join(copy.tet, "tet.sqlite"));
  const refused = copy.run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Existing databases/);
  assert.deepEqual(fs.readFileSync(join(copy.tet, "tet.sqlite")), before);
});

test("retrying a partial restore removes conversations retired since, keeping saved files", async t => {
  const w = world(t), sp = w.lib.space("personal"), bytes = randomBytes(100);
  await w.nas.ensureSpace(sp, { exclusive: false });
  await w.nas.write(sp, "late.md", { text: "late" });
  w.say("removed", "Magnolia", bytes);
  w.say("kept", "Garden");
  await w.run();
  w.sync(name => !name.startsWith("Spaces/"));
  const copy = rebuild(t, w);
  assert.equal(copy.status, 1);
  const { lib } = copy.open();
  const ref = { source: "backup", environmentId: "laptop", threadId: "removed" };
  const [message] = lib.open("personal", ref).messages;
  const saved = lib.save("personal", { fileRef: { ...ref, messageId: message.id, fileId: message.files[0].id } });
  w.threads.delete("removed");
  w.pass();
  await w.run();
  fs.cpSync(w.synced, copy.synced, { recursive: true });
  const again = copy.run();
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(lib.threads("personal").map(row => row.ref.threadId), ["kept"]);
  assert.equal(lib.item("personal", saved.id).base64, bytes.toString("base64"));
});

test("one point retires more conversations than sync can remove in a single pass", async t => {
  const w = world(t, { local: true });
  for (let i = 0; i < 205; i++) w.say("thread" + i, "old");
  assert.equal((await w.run()).error, null);
  assert.equal(w.points()[0].conversations.length, 205);
  w.threads.clear();
  w.pass();
  assert.equal((await w.run()).error, null);
  const latest = w.points().at(-1);
  assert.equal(latest.deletedThreads.length, 205);
  assert.equal(latest.conversations.length, 0);
  w.sync();
  const copy = rebuild(t, w);
  assert.equal(copy.status, 0, copy.stderr);
  assert.equal(copy.open().lib.threads("personal").length, 0);
  w.pass(3_600_001);
  await w.run();
  assert.ok(walk(join(w.synced, "Backup/conversations")).length >= 5);
  await w.run();
  assert.equal(walk(join(w.synced, "Backup/conversations")).length, 0);
});

test("a cloud-only Space document keeps its link without certifying an unverified point", async t => {
  let offline = false;
  const w = world(t, { local: true, isDataless: path => offline && path.endsWith("plan.md") });
  const sp = w.lib.space("personal");
  w.nas.ensureSpaceFolder(sp);
  const plan = await w.nas.write(sp, "plan.md", { text: "unchanged" });
  await w.run();
  w.sync();
  w.pass(3_600_001);
  const whole = (await w.run()).points.cloud.at;
  assert.ok(whole);
  offline = true;
  for (let day = 0; day < 4; day++) {
    w.pass();
    const status = (await w.run()).points;
    assert.equal(status.missing, 1);
    w.sync();
    w.pass(3_600_001);
    const checked = (await w.run()).points;
    assert.equal(checked.cloud.missing, 1);
    assert.notEqual(checked.cloud.at, checked.at);
    assert.ok(w.points().some(point => Date.parse(point.createdAt) === whole));
  }
  const [file] = w.points().at(-1).spaceFiles;
  assert.deepEqual(w.points().at(-1).missing, ["spaces/" + file.syncHash]);
  assert.deepEqual([file.itemId, file.revisionId, file.sha256], [plan.itemId, plan.revisionId, sha("unchanged")]);
  const copy = rebuild(t, w);
  assert.equal(copy.status, 0, copy.stderr);
  const { lib, client } = copy.open();
  await client.ensureSpace(sp, { exclusive: false, restore: lib.spaceFiles.pendingRestore(sp.id) });
  assert.equal((await client.read(sp, undefined, { itemId: plan.itemId, revisionId: plan.revisionId })).text, "unchanged");
  // No cloud connection: the normal three-day rotation must still spare the last verified point.
  for (let i = 0; i < 4; i++) {
    w.pass();
    assert.equal((await w.run(false)).points.missing, 1);
  }
  assert.ok(w.points().some(point => Date.parse(point.createdAt) === whole));
  offline = false;
  w.sync();
  w.pass(3_600_001);
  const verified = (await w.run()).points;
  assert.deepEqual([verified.missing, verified.cloud.at], [0, verified.at]);
});

test("QuickXorHash matches OneDrive's", () => {
  // From Microsoft's reference implementation, as published in rclone's tests.
  assert.equal(xorOf(Buffer.alloc(0)), "AAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  assert.equal(xorOf(Buffer.from("Sg==", "base64")), "SgAAAAAAAAAAAAAAAQAAAAAAAAA=");
  assert.equal(xorOf(Buffer.from("tbQ=", "base64")), "taAFAAAAAAAAAAAAAgAAAAAAAAA=");
  const bytes = randomBytes(100_003), hash = quickXor();
  for (let at = 0; at < bytes.length; at += 777) hash.update(bytes.subarray(at, at + 777));
  assert.equal(hash.digest(), xorOf(bytes));
});

// Catches an export that stores content twice or leaves versions out, and a restore that needs anything beyond the
// synchronized folder, brings deleted things back or changes who may see what.
test("the synchronized folder alone restores every version after its conversation was deleted", async t => {
  const w = world(t);
  const [first, second, photo, trashed, purged, secret, note] = [70_000, 60_000, 50_000, 4000, 3000, 2000, 1000].map(n => randomBytes(n));
  const one = await w.deliver(first), { itemId } = one.fileRef;
  const two = await w.deliver(second, { itemId, baseRevisionId: one.fileRef.revisionId, name: "Quote, 3 racks.pdf" });
  const hidden = w.lib.createSpace({ name: "Court", visibleToOthers: false });
  w.db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='bulk' WHERE id=?").run(hidden.id);
  const court = await w.deliver(secret, { space: hidden.id, name: "Letter.pdf" });
  const inTrash = await w.deliver(trashed, { name: "Old.pdf" }), gone = await w.deliver(purged, { name: "Gone.pdf" });
  const [trashedRow, goneRow] = [inTrash, gone].map(({ fileRef }) => w.lib.item("personal", fileRef.itemId));
  for (const { id, revisionId } of [trashedRow, goneRow]) w.deliveries.trash.remove("personal", { id, revisionId });
  w.deliveries.trash.purge("personal", { id: goneRow.id });
  // The same photo in a conversation, in imported history, saved as evidence and among Tet's result copies.
  w.say("kept", "Shelter foundations", photo, first);
  w.say("deleted", "Magnolia", note, second);
  const chat = { source: "chatgpt", environmentId: "archive", threadId: "chat" };
  w.lib.importConversation({ ...chat, title: "Chat", messages: [{ id: "m", role: "user", author: "Me", createdAt, text: "Look",
    files: [{ id: "f", name: "IMG_4821.jpg", mime: "image/jpeg", base64: photo.toString("base64") }] }] });
  const evidence = w.lib.save("personal", { fileRef: { ...chat, messageId: "m", fileId: "f" } });
  w.db.prepare("INSERT INTO tet_job_files(threadId,eventId,id,name,mime,bytes) VALUES ('tet','e','job-1','a.jpg','image/jpeg',?)").run(photo);
  assert.equal((await w.run()).error, null);
  w.threads.delete("deleted");
  w.pass();
  assert.equal((await w.run()).error, null);
  w.sync();
  w.pass();
  await w.run();
  w.sync();

  // Every content once, and none of it inside the databases or the earlier format's folders.
  const files = walk(w.synced), contents = files.map(name => sha(fs.readFileSync(join(w.synced, name))));
  assert.equal(new Set(contents).size, files.length);
  for (const bytes of [first, second, photo, trashed, secret]) assert.equal(contents.filter(row => row === sha(bytes)).length, 1);
  for (const name of files.filter(name => !name.startsWith("Library/")))
    for (const bytes of [first, second, photo, trashed, secret]) assert.equal(fs.readFileSync(join(w.synced, name)).includes(bytes.subarray(0, 64)), false, name);
  assert.deepEqual([...new Set(files.map(name => name.split("/").slice(0, 2).join("/")))], ["Backup/conversations", "Backup/databases", "Backup/points", "Library/files"]);
  // The point names versions, access and deletions without any title.
  const point = w.points().at(-1);
  assert.deepEqual(point.documents.map(row => [row.revisionId, row.version, row.spaceId, row.sha256]),
    [[one.fileRef.revisionId, 1, "personal", sha(first)], [two.fileRef.revisionId, 2, "personal", sha(second)],
      [court.fileRef.revisionId, 1, hidden.id, sha(secret)], [trashedRow.revisionId, 1, null, sha(trashed)]]);
  assert.equal(point.spaces.find(row => row.id === hidden.id).visibleToOthers, 0);
  assert.deepEqual(point.deleted.map(row => [row.id, row.state]).sort(), [[trashedRow.id, "trash"], [goneRow.id, "purged"]].sort());
  assert.doesNotMatch(JSON.stringify(point), /Quote|Court|Letter|Magnolia/);

  fs.rmSync(w.synced, { recursive: true });
  const clean = rebuild(t, w);
  assert.equal(clean.status, 0, clean.stderr);
  const { db, lib, deliveries, client, version } = clean.open();
  assert.deepEqual([await version(one.fileRef), await version(two.fileRef), await version(court.fileRef, hidden.id)], [first, second, secret]);
  assert.equal(await version(court.fileRef), null);
  assert.equal(await version(gone.fileRef, "*"), null);
  assert.equal(await version(inTrash.fileRef, "*"), null);
  assert.equal(lib.file("personal", { ...chat, messageId: "m", fileId: "f" }).base64, photo.toString("base64"));
  assert.equal(lib.item("personal", evidence.id).base64, photo.toString("base64"));
  assert.deepEqual(Buffer.from(db.prepare("SELECT bytes FROM tet_job_files").get().bytes), photo);
  const old = lib.open("personal", { source: "backup", environmentId: "laptop", threadId: "kept" }).messages[0];
  assert.deepEqual(old.files.map(file => lib.file("personal", file.ref).base64), [photo, first].map(bytes => bytes.toString("base64")));
  assert.equal(lib.threads("personal").some(row => row.ref.threadId === "deleted"), false);
  // Life goes on: the trash gives back, a new version follows the last one, and a stale base is still a conflict.
  deliveries.trash.restore("personal", { id: trashedRow.id });
  assert.deepEqual(await version(inTrash.fileRef), trashed);
  const three = await deliver(deliveries, client, randomBytes(500), { itemId, baseRevisionId: two.fileRef.revisionId });
  assert.equal(three.version, 3);
  assert.equal((await deliver(deliveries, client, note, { itemId, baseRevisionId: one.fileRef.revisionId })).reason, "conflict");
  assert.equal(new DatabaseSync(join(clean.tet, "tasks/tasks.db")).prepare("SELECT title FROM issues").get().title, "Shelter");
});

// A merged home needs both IDs in a configuration that no backup holds. Without it the restored database is refused.
test("a home merged with a work engine opens after a restore from the folder alone", async t => {
  const w = world(t);
  w.db.exec(`CREATE TABLE IF NOT EXISTS tet_owner (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, home TEXT);
    INSERT INTO tet_owner VALUES (1,'local:contact','contact');
    CREATE TABLE tet_merged_engine(id INTEGER PRIMARY KEY CHECK(id=1), environmentId TEXT NOT NULL);
    INSERT INTO tet_merged_engine VALUES (1,'engine')`);
  await w.run();
  w.sync();
  const clean = rebuild(t, w), path = join(clean.tet, "config.json");
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^Environment ID for this home: engine$/m);
  assert.equal(fs.statSync(path).mode & 0o077, 0);
  const written = fs.readFileSync(path, "utf8"), config = JSON.parse(written);
  const open = config => createHome(join(clean.tet, "tet.sqlite"), { ...config,
    hosts: [{ environmentId: "engine", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x".repeat(32) } }] }, () => {});
  assert.throws(() => open({ owner: "local:engine", homeEnvironmentId: "engine", tetOnly: false }), /another engine/);
  await open(config).close();
  // A retry keeps the settings the owner has added since.
  assert.equal(clean.run().status, 0);
  assert.equal(fs.readFileSync(path, "utf8"), written);
});

// Catches a point called complete because the host has it, and a cleanup that removes the last one OneDrive holds.
test("a point counts for OneDrive only once all of it arrived, in whatever order, and the last whole one stays", async t => {
  const w = world(t);
  await w.deliver(randomBytes(5000));
  w.say("garden", "Magnolia", randomBytes(3000));
  const status = async () => (await w.run()).points;
  assert.deepEqual([(await status()).cloud.at, w.points().length], [null, 1]);
  // The manifest first, the content last.
  for (const part of ["Backup/points", "Backup/databases", "Backup/conversations"]) {
    w.sync(name => name.startsWith(part));
    w.pass(3_600_001);
    const { cloud } = await status();
    assert.equal(cloud.at, null);
    assert.ok(cloud.missing > 0);
  }
  w.sync();
  w.pass(3_600_001);
  const whole = await status();
  assert.deepEqual([whole.cloud.at, whole.cloud.missing], [whole.at, 0]);

  // Days without a connection: points come and go on the host, the one in OneDrive stays.
  for (let i = 0; i < 5; i++) {
    w.pass();
    w.say("garden", "Magnolia " + i, randomBytes(3000));
    const { at, cloud } = await status();
    assert.deepEqual([cloud.at, at > cloud.at], [whole.at, true]);
  }
  assert.equal(w.points().length, 3);
  assert.equal(Date.parse(w.points()[0].createdAt), whole.at);
  const before = rebuild(t, w);
  assert.equal(before.status, 0, before.stderr);
  // Cut in the middle of the next transfer. The earlier point still restores.
  w.sync(name => name.startsWith("Backup/points"));
  const cut = rebuild(t, w);
  assert.equal(cut.status, 0, cut.stderr);
  assert.match(cut.stderr, /lacks \d+ files/);
  assert.match(cut.stdout, new RegExp(w.points()[0].createdAt));

  w.sync();
  w.pass(3_600_001);
  const caughtUp = await status();
  assert.equal(caughtUp.cloud.at, caughtUp.at);
  w.pass(3_600_001);
  await w.run();
  assert.equal(w.points().length, 1);

  w.pass();
  await w.run();
  w.sync();
  // One content changes in OneDrive without changing its size, then another disappears.
  const content = [...w.cloud.keys()].filter(name => name.startsWith("Library/"));
  w.cloud.set(content[0], randomBytes(w.cloud.get(content[0]).length));
  for (const missing of [1, 2]) {
    if (missing === 2) w.cloud.delete(content[1]);
    w.pass(3_600_001);
    const { cloud } = await status();
    assert.deepEqual([cloud.at, cloud.missing], [null, missing]);
  }
  const clean = rebuild(t, w);
  assert.equal(clean.status, 1);
  for (const name of content.slice(0, 2)) assert.ok(clean.stderr.includes("files/" + basename(name)), clean.stderr);
});

test("an older point respects later deletions across splits and merges, including after purge", async t => {
  const w = world(t);
  const addPair = async () => {
    const first = await w.deliver(Buffer.from("keep"), { name: "One.pdf" });
    const second = await w.deliver(Buffer.from("second"), { name: "Two.pdf",
      itemId: first.fileRef.itemId, baseRevisionId: first.fileRef.revisionId });
    return [first.fileRef, second.fileRef];
  };
  const [one, two] = await addPair(), [deleted, survivor] = await addPair();
  const a = (await w.deliver(Buffer.from("a"))).fileRef, b = (await w.deliver(Buffer.from("b"))).fileRef;
  const c = (await w.deliver(Buffer.from("c"), { name: "C.pdf" })).fileRef;
  const d = (await w.deliver(Buffer.from("d"), { name: "D.pdf" })).fileRef;
  assert.equal((await w.run()).error, null);
  w.sync();
  const original = walk(join(w.synced, "Backup/points"))[0];
  const { history, trash } = w.deliveries;
  const split = ref => history.separate("personal", { id: ref.itemId, revisionId: ref.revisionId, operationId: randomUUID() }).files[0].fileRef;
  const remove = ref => trash.remove("personal", { id: ref.itemId, revisionId: ref.revisionId });
  const separated = split(two);
  remove(separated);
  const live = split(survivor);
  remove(deleted);
  const merged = history.merge("personal", { id: a.itemId, revisionId: a.revisionId,
    intoId: b.itemId, intoRevisionId: b.revisionId, operationId: randomUUID() }).files[0].fileRef;
  remove(merged);
  trash.purge("personal", { id: merged.itemId });
  await trash.sweep();
  const combined = history.merge("personal", { id: c.itemId, revisionId: c.revisionId,
    intoId: d.itemId, intoRevisionId: d.revisionId, operationId: randomUUID() }).files[0].fileRef;
  remove(combined);
  w.pass();
  assert.equal((await w.run()).error, null);
  w.sync();
  const early = new Map(w.cloud);
  early.delete("Backup/databases/" + w.points().at(-1).databases["tet.sqlite"]);
  for (const options of [{ point: original }, { cloud: early }]) {
    const restored = rebuild(t, w, options);
    assert.equal(restored.status, 0, restored.stderr);
    const { lib, deliveries, version } = restored.open();
    assert.equal(await version(two), null);
    assert.deepEqual(await version(one), Buffer.from("keep"));
    assert.equal(await version(deleted), null);
    assert.deepEqual(await version(survivor), Buffer.from("second"));
    assert.deepEqual(await version(live), Buffer.from("second"));
    for (const ref of [a, b]) assert.equal(await version(ref), null);
    for (const ref of [c, d]) assert.equal(await version(ref), null);
    assert.deepEqual(deliveries.trash.list("personal").map(row => row.name).sort(), ["D.pdf", "One.pdf", "Two.pdf"]);
    deliveries.trash.restore("personal", { id: combined.itemId });
    assert.deepEqual(await version(c), Buffer.from("c"));
    assert.deepEqual(await version(d), Buffer.from("d"));
    assert.deepEqual(deliveries.history.list("personal", { id: combined.itemId }).versions.map(v => v.version), [2, 1]);
    deliveries.trash.restore("personal", { id: separated.itemId });
    assert.deepEqual(await version(two), Buffer.from("second"));
    assert.deepEqual(await version(separated), Buffer.from("second"));
    assert.equal(lib.versions("personal", one.itemId).length, 1);
    assert.equal(await version(deleted), null);
  }
});

for (const purge of [false, true]) test(`a version split out of an earlier trash entry stays live (purge original: ${purge})`, async t => {
  const w = world(t);
  const { history, trash } = w.deliveries;
  const first = Buffer.from("first"), second = Buffer.from("second");
  const { fileRef: one } = await w.deliver(first, { attachmentId: "work-file-0" });
  const id = one.itemId;
  const { fileRef: two } = await w.deliver(second, { itemId: id, baseRevisionId: one.revisionId, attachmentId: "work-file-1" });
  await w.deliver(second, { itemId: id, baseRevisionId: two.revisionId, attachmentId: "still-hidden" });
  trash.remove("personal", { id, revisionId: two.revisionId });
  assert.equal((await w.run()).error, null);
  const point = walk(join(w.synced, "Backup/points"))[0];

  // One destination exists only in the newer database.
  const spaceId = purge ? w.lib.createSpace({ name: "Later" }).id : "personal";
  trash.restore("personal", { id, spaceId });
  const moved = history.separate(spaceId, { id, revisionId: two.revisionId, operationId: randomUUID() }).files[0].fileRef;
  trash.remove(spaceId, { id, revisionId: one.revisionId });
  if (purge) {
    trash.purge(spaceId, { id });
    await trash.sweep();
  }
  w.lib.hideFile({ environmentId: "laptop", attachmentId: "still-hidden", sha256: sha(second) });
  w.say("work", "Both files", first, second);
  w.pass();
  assert.equal((await w.run()).error, null);
  w.sync();
  const early = new Map(w.cloud);
  early.delete("Backup/databases/" + w.points().at(-1).databases["tet.sqlite"]);
  for (const options of [{ point }, { cloud: early }]) {
    const restored = rebuild(t, w, options);
    assert.equal(restored.status, 0, restored.stderr);
    const { lib, deliveries, version } = restored.open();
    assert.deepEqual(await version(two), second);
    assert.deepEqual(await version(moved), second);
    assert.equal(await version(one), null);
    assert.deepEqual(deliveries.trash.list("personal").map(row => row.id), purge ? [] : [id]);
    assert.equal(lib.fileHidden("laptop", "work-file-0"), true);
    assert.equal(lib.fileHidden("laptop", "work-file-1"), false);
    assert.equal(lib.fileHidden("laptop", "still-hidden"), true);
    const message = lib.open("personal", { source: "backup", environmentId: "laptop", threadId: "work" }).messages[0];
    assert.equal(lib.file("personal", message.files.find(file => file.id === "work-file-1").ref).base64, second.toString("base64"));
  }
});

test("a split survivor can still be recovered if neither Space exists in the older database", async t => {
  const w = world(t);
  const { history, trash } = w.deliveries;
  const old = w.lib.createSpace({ name: "Old" }).id;
  w.db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='bulk' WHERE id=?").run(old);
  const { fileRef: first } = await w.deliver(Buffer.from("first"), { space: old });
  const id = first.itemId;
  const { fileRef: second } = await w.deliver(Buffer.from("second"), { space: old, itemId: id, baseRevisionId: first.revisionId });
  trash.remove(old, { id, revisionId: second.revisionId });
  w.lib.deleteSpace(old, { remoteAvailable: true, remoteStats: { fileCount: 0 } });
  assert.equal((await w.run()).error, null);
  const point = walk(join(w.synced, "Backup/points"))[0];
  const later = w.lib.createSpace({ name: "Later" }).id;
  trash.restore("*", { id, spaceId: later });
  const moved = history.separate(later, { id, revisionId: second.revisionId, operationId: randomUUID() }).files[0].fileRef;
  trash.remove(later, { id, revisionId: first.revisionId });
  w.pass();
  assert.equal((await w.run()).error, null);
  w.sync();
  const restored = rebuild(t, w, { point });
  assert.equal(restored.status, 0, restored.stderr);
  const { deliveries, version } = restored.open();
  assert.equal(await version(moved, "*"), null);
  deliveries.trash.restore("*", { id: moved.itemId, spaceId: "personal" });
  assert.deepEqual(await version(second), Buffer.from("second"));
  assert.equal(await version(first), null);
});

test("an older deletion manifest with only the item ID still keeps the file in the trash", async t => {
  const w = world(t);
  const { fileRef } = await w.deliver(Buffer.from("older"));
  await w.run();
  const point = walk(join(w.synced, "Backup/points"))[0];
  w.deliveries.trash.remove("personal", { id: fileRef.itemId, revisionId: fileRef.revisionId });
  w.pass();
  await w.run();
  w.sync();
  const latest = [...w.cloud.keys()].filter(name => name.startsWith("Backup/points/")).sort().at(-1);
  const manifest = JSON.parse(w.cloud.get(latest));
  for (const entry of manifest.deleted) delete entry.revisions;
  const bytes = Buffer.from(JSON.stringify(manifest));
  w.cloud.delete(latest);
  w.cloud.set(latest.replace(/[a-f0-9]{16}\.json$/, sha(bytes).slice(0, 16) + ".json"), bytes);
  const old = rebuild(t, w, { point });
  assert.equal(old.status, 0, old.stderr);
  const { version, deliveries } = old.open();
  assert.equal(await version(fileRef), null);
  deliveries.trash.restore("personal", { id: fileRef.itemId });
  assert.deepEqual(await version(fileRef), Buffer.from("older"));
});

// Catches one lost version that stops every later backup, or that a restore passes over in silence.
test("a lost version makes later points incomplete, and restoring the last whole one keeps later deletions", async t => {
  const w = world(t);
  const [lost, kept, secret] = [randomBytes(4000), randomBytes(4100), randomBytes(4200)];
  const gone = await w.deliver(lost, { name: "Lost.pdf" }), deletedLater = await w.deliver(secret, { name: "Later.pdf" });
  w.say("garden", "Magnolia", kept);
  w.say("pond", "Lilies");
  await w.run();
  w.sync();
  w.pass(3_600_001);
  assert.equal((await w.run()).points.missing, 0);
  fs.writeFileSync(join(w.synced, "Library/files", sha(lost)), randomBytes(lost.length));
  fs.rmSync(join(w.synced, "Library/files", sha(kept)));
  w.threads.delete("pond");
  w.say("garden", "Magnolia in bloom", kept);
  const row = w.lib.item("personal", deletedLater.fileRef.itemId);
  w.deliveries.trash.remove("personal", { id: row.id, revisionId: row.revisionId });
  w.pass();
  const { error, points } = await w.run();
  assert.deepEqual([error, points.missing], [null, 1]);
  assert.deepEqual(w.points().at(-1).missing, ["files/" + sha(lost)]);
  // The conversation's computer still had its file.
  assert.deepEqual(fs.readFileSync(join(w.synced, "Library/files", sha(kept))), kept);
  assert.equal(w.points().length, 2);

  // OneDrive still has the intact content from before.
  w.sync(name => name !== "Library/files/" + sha(lost));
  const clean = rebuild(t, w, { hostId: "nas" });
  assert.equal(clean.status, 0, clean.stderr);
  // The damaged copy arrived too. No point is whole any more, and the rest comes back with a clear answer.
  const both = new Map(w.cloud).set("Library/files/" + sha(lost), randomBytes(4000));
  const partial = rebuild(t, w, { hostId: "nas", cloud: both });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, new RegExp("files/" + sha(lost)));
  await assert.rejects(partial.open().version(gone.fileRef), { status: 502 });
  // The newest point's manifest arrived, its database did not.
  const early = new Map(w.cloud);
  early.delete("Backup/databases/" + w.points().at(-1).databases["tet.sqlite"]);
  const older = rebuild(t, w, { hostId: "nas", cloud: early });
  assert.equal(older.status, 0, older.stderr);
  const { lib, version } = older.open();
  assert.equal(await version(deletedLater.fileRef), null);
  assert.deepEqual(await version(gone.fileRef), lost);
  assert.deepEqual(lib.threads("personal").map(row => row.ref.threadId), ["garden"]);
  assert.equal(lib.search("personal", "bloom").length, 1);
  // Putting the content back and running it again completes the restore.
  fs.writeFileSync(join(partial.synced, "Library/files", sha(lost)), lost);
  assert.equal(partial.run().status, 0);
});

// Catches conversations of the last hours missing from a restore, or a deleted one coming back with them.
test("a restore includes what conversations said after the last point", async t => {
  const w = world(t);
  w.say("garden", "Magnolia");
  w.say("pond", "Lilies");
  await w.run();
  w.pass(3_600_001);
  w.say("garden", "Magnolia in bloom");
  w.say("shed", "Timber", randomBytes(3000));
  assert.equal((await w.run()).error, null);
  assert.equal(w.points().length, 1);
  w.sync();
  const { lib } = rebuild(t, w).open();
  assert.deepEqual(["bloom", "Lilies", "Timber"].map(word => lib.search("personal", word).length), [1, 1, 1]);
  assert.equal(lib.open("personal", { source: "backup", environmentId: "laptop", threadId: "shed" }).messages[0].files[0].missing, false);
  // The next point no longer has a deleted conversation. A copy that sync has not removed yet changes nothing.
  const stale = [...w.cloud].filter(([name]) => name.startsWith("Backup/conversations/"));
  w.threads.delete("garden");
  w.pass();
  await w.run();
  w.sync();
  const cloud = new Map([...stale, ...w.cloud]);
  for (const name of [...cloud.keys()].filter(key => key.startsWith("Backup/points/")).sort().slice(0, -1)) cloud.delete(name);
  assert.deepEqual(rebuild(t, w, { cloud }).open().lib.threads("personal").map(row => row.ref.threadId).sort(), ["pond", "shed"]);
});

// Catches a hash shown as the content it stands for, and a restored home that can never write a point again.
test("a home restored without some content shows it as missing and goes on exporting", async t => {
  const w = world(t);
  const [photo, result, intact] = [randomBytes(4000), randomBytes(4100), randomBytes(4200)];
  const chat = { source: "chatgpt", environmentId: "archive", threadId: "chat", messageId: "m" };
  w.lib.importConversation({ ...chat, title: "Chat", messages: [{ id: "m", role: "user", author: "Me", createdAt, text: "Look",
    files: [photo, intact].map((bytes, i) => ({ id: "f" + i, name: "IMG.jpg", mime: "image/jpeg", base64: bytes.toString("base64") })) }] });
  const [evidence, kept] = [0, 1].map(i => w.lib.save("personal", { fileRef: { ...chat, fileId: "f" + i } }));
  // A document from before Space folders, which a start moves into one.
  const older = w.lib.save("personal", { fileRef: { ...chat, fileId: "f0" } });
  assert.equal(older.id, evidence.id);
  w.db.prepare("INSERT INTO lib_revisions(id,revisionId,spaceId,data,bytes) VALUES ('doc','doc-1','personal',?,?)")
    .run(JSON.stringify({ id: "doc", revisionId: "doc-1", kind: "document", name: "Plan.jpg", mime: "image/jpeg", sha256: sha(photo), searchable: "name" }), photo);
  w.db.prepare("INSERT INTO tet_job_files(threadId,eventId,id,name,mime,bytes) VALUES ('tet','e','job-1','a.jpg','image/jpeg',?)").run(result);
  await w.run();
  w.sync();
  const cloud = new Map(w.cloud), lost = [photo, result].map(bytes => "Library/files/" + sha(bytes));
  for (const name of lost) cloud.delete(name);
  const clean = rebuild(t, w, { cloud });
  assert.equal(clean.status, 1);
  for (const name of lost) assert.ok(clean.stderr.includes(basename(name)));
  const { db, lib, client, deliveries } = clean.open();
  const conversation = createConversations(db, { lib, hosts: new Map(), home: { environmentId: "home" }, changed() {} });
  assert.equal(lib.item("personal", evidence.id).base64, undefined);
  assert.equal(lib.item("personal", kept.id).base64, intact.toString("base64"));
  assert.throws(() => conversation.jobFile("tet", "e", "job-1"), { status: 404 });
  assert.equal(db.prepare("SELECT count(*) n FROM lib_revisions WHERE id='doc' AND bytes IS NULL").get().n, 1);
  assert.equal(walk(join(clean.synced, "Spaces")).length + walk(join(clean.tet, "spaces")).length, 0);
  const setting = { storageHostId: "new-nas", rootId: "backup", libraryRootId: "library" };
  const work = { list: () => [], storage: { list: () => [], call: (_, run) => run(client) } };
  const points = () => walk(join(clean.synced, "Backup/points"));
  for (let i = 0; i < 2; i++) {
    w.pass();
    const before = points();
    const backup = createBackup(clean.tet, setting, { hosts: new Map(), work, lib, changed() {} });
    await backup.start();
    await backup.close();
    assert.equal(backup.status().error, null);
    const [added] = points().filter(name => !before.includes(name));
    assert.deepEqual(JSON.parse(fs.readFileSync(join(clean.synced, "Backup/points", added), "utf8")).missing, lost.map(name => "files/" + basename(name)).sort());
  }
  // The import of older files never takes the gap for a file.
  const backfill = createHistoryBackfill(db, { homeEnvironmentId: "home", lib, deliveries, storage: work.storage });
  await backfill.runOnce();
  await backfill.close();
  const imported = db.prepare("SELECT DISTINCT data->>'sha256' sha256 FROM lib_revisions WHERE data->'stored' IS NOT NULL").all().map(row => row.sha256);
  assert.deepEqual(imported, [sha(intact)]);
  // The content turns up later. The same command fills it in.
  for (const name of lost) fs.writeFileSync(join(clean.synced, name), w.cloud.get(name));
  const again = clean.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(lib.item("personal", evidence.id).base64, photo.toString("base64"));
  assert.equal(conversation.jobFile("tet", "e", "job-1").base64, result.toString("base64"));
});

// Catches one result too large for an attachment that stops every later export of the conversation with Tet.
test("a large result known only by its receipt doesn't stop the export of its conversation", async t => {
  for (const library of [true, false]) await t.test(library ? "points" : "earlier format", async t => {
    const w = world(t, { library });
    const conversation = createConversations(w.db, { lib: w.lib, hosts: new Map(), home: { environmentId: "home" }, changed() {} });
    w.db.exec("INSERT INTO tet_job_files(threadId,eventId,id,name,mime) VALUES ('tet','e','job-1','big.xlsx','application/octet-stream')");
    w.db.prepare("INSERT INTO tet_job_publications VALUES ('tet','e','job-1',?)").run(JSON.stringify({ fullSizeBytes: 63 * 1024 * 1024 }));
    assert.throws(() => conversation.jobFile("tet", "e", "job-1"), { status: 413 });
    const row = { id: "tet", title: "Tet", createdAt, updatedAt: createdAt, archived: false, parent: false };
    const host = { environmentId: "laptop", name: "Laptop", ready: true };
    const answers = { backupThreads: [row], backupMessages: [{ id: "m", role: "assistant", author: "Tet", text: "Ready", createdAt,
      files: conversation.jobFiles("tet", ["e"]) }] };
    const work = { list: () => [host], storage: { list: () => [], call: (_, run) => run(w.nas) }, call: async (_, action) => structuredClone(answers[action]) };
    // Messages come from the stand-in computer. After that it counts as the home, which reads result copies from its database.
    let asked = 0;
    const hosts = { values: () => [], has: () => asked++ > 0 };
    const backup = createBackup(w.tet, w.setting, { hosts, work, lib: w.lib, conversation, changed() {} });
    await backup.start();
    await backup.close();
    const [name] = walk(join(w.synced, "Backup", library ? "conversations" : "threads"));
    const [file] = JSON.parse(fs.readFileSync(join(w.synced, "Backup", library ? "conversations" : "threads", name), "utf8")).messages[0].files;
    assert.deepEqual([file.name, file.missing], ["big.xlsx", true]);
  });
});

// Catches a cleanup that judges content by its age or by points alone, while a newer conversation relies on it.
test("content a conversation uses again after the newest point survives cleanup and deletion", async t => {
  const w = world(t);
  const [photo, quote] = [randomBytes(4000), randomBytes(4100)];
  const held = bytes => fs.existsSync(join(w.synced, "Library/files", sha(bytes)));
  w.say("first", "Magnolia", photo);
  await w.run();
  w.threads.delete("first");
  w.say("other", "Lilies");
  w.pass();
  await w.run();
  w.sync();
  const { fileRef } = await w.deliver(quote);
  w.say("second", "Again", photo, quote);
  w.pass(3_600_001);
  await w.run();
  assert.deepEqual([w.points().length, held(photo)], [1, true]);
  w.deliveries.trash.remove("personal", { id: fileRef.itemId, revisionId: fileRef.revisionId });
  w.deliveries.trash.purge("personal", { id: fileRef.itemId });
  await w.deliveries.trash.sweep();
  assert.ok(held(quote));
  w.sync();
  const clean = rebuild(t, w);
  assert.equal(clean.status, 0, clean.stderr);
  // Sync brought the record before its file.
  const cloud = new Map(w.cloud);
  cloud.delete("Library/files/" + sha(photo));
  const early = rebuild(t, w, { cloud });
  assert.equal(early.status, 1);
  assert.ok(early.stderr.includes("files/" + sha(photo)));
  // A file the person deleted is no loss.
  w.lib.hideFile({ environmentId: "laptop", attachmentId: "second-file-0", sha256: sha(photo) });
  w.pass();
  await w.run();
  w.sync();
  assert.equal(rebuild(t, w).status, 0);
});

// Catches content deleted for good that breaks the points still naming it, or that never goes.
test("content deleted for good stays until no point needs it", async t => {
  const w = world(t);
  const bytes = randomBytes(5000), attachment = randomBytes(5100);
  const { fileRef } = await w.deliver(bytes);
  w.say("garden", "Magnolia", attachment);
  await w.run();
  const held = value => fs.existsSync(join(w.synced, "Library/files", sha(value)));
  w.deliveries.trash.remove("personal", { id: fileRef.itemId, revisionId: fileRef.revisionId });
  w.deliveries.trash.purge("personal", { id: fileRef.itemId });
  w.threads.delete("garden");
  w.say("other", "Something else");
  await w.deliveries.trash.sweep();
  assert.ok(held(bytes));
  w.sync();
  w.pass();
  await w.run();
  assert.deepEqual([held(bytes), held(attachment)], [true, true]);
  w.sync();
  w.pass(3_600_001);
  await w.run();
  assert.deepEqual([held(bytes), held(attachment), w.points().length], [false, false, 1]);
  assert.deepEqual(w.points()[0].missing, []);
});

// Catches a switch to points that forgets conversations whose computer is off, or touches the earlier export.
test("points take over an earlier export, whose own restore keeps working", async t => {
  const w = world(t, { library: false });
  const [photo, other] = [randomBytes(4000), randomBytes(4100)];
  w.say("garden", "Magnolia", photo);
  w.say("pond", "Lilies", other);
  await w.run();
  const old = walk(w.synced), bytes = old.map(name => fs.readFileSync(join(w.synced, name)));
  assert.ok(old.every(name => /^Backup\/(files|home|threads)\//.test(name)));
  w.laptop.ready = false;
  w.setting = { ...w.setting, libraryRootId: "library" };
  assert.equal((await w.run()).error, null);
  assert.deepEqual(old.map(name => fs.readFileSync(join(w.synced, name))), bytes);
  assert.equal(w.points()[0].conversations.length, 2);
  const taken = walk(join(w.synced, "Backup/conversations"));
  // An unchanged conversation keeps its file when its computer returns, so sync sees no mass deletion.
  w.laptop.ready = true;
  await w.run();
  assert.deepEqual(walk(join(w.synced, "Backup/conversations")), taken);
  w.laptop.ready = false;
  // Losing the home's record while that computer is off changes nothing.
  fs.rmSync(join(w.tet, "backup.json"));
  w.pass();
  await w.run();
  assert.equal(w.points().at(-1).conversations.length, 2);
  // Once it is back, a conversation deleted there leaves the points.
  w.laptop.ready = true;
  w.threads.delete("pond");
  w.pass();
  await w.run();
  assert.deepEqual(w.points().at(-1).conversations.map(row => row.threadId), ["garden"]);
  w.sync();
  const clean = rebuild(t, w);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(clean.open().lib.threads("personal").map(row => row.ref.threadId), ["garden"]);

  const only = join(w.dir, "old");
  fs.mkdirSync(join(only, "tet"), { recursive: true });
  for (const name of old) fs.cpSync(join(w.synced, name), join(only, name));
  fs.copyFileSync(join(only, "Backup/home/tet.sqlite"), join(only, "tet/tet.sqlite"));
  const earlier = spawnSync(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", "build/seszat/tet/restore.mjs",
    join(only, "Backup"), join(only, "tet")], { encoding: "utf8" });
  assert.match(earlier.stdout, /Imported 2 conversations/);
});

test("a version kept on another storage host joins the synchronized folder", async t => {
  const w = world(t);
  const far = openStore(t, join(w.dir, "far"), "far", join(w.dir, "far/data"));
  w.elsewhere.far = far;
  const space = w.lib.createSpace({ name: "Far" });
  w.db.prepare("UPDATE lib_spaces SET storageHostId='far' WHERE id=?").run(space.id);
  const bytes = randomBytes(3_000_000);
  const { fileRef } = await w.deliver(bytes, { space: space.id }, w.deliveries, far);
  await w.run();
  w.sync();
  const clean = rebuild(t, w);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(await clean.open().version(fileRef), bytes);
});

test("only a home writes points, and a manifest that names absent content is refused", async t => {
  const w = world(t);
  const ids = { rootId: "backup", libraryRootId: "library" };
  const [client, server] = pair();
  const store = createStorageStore({ home: join(w.dir, "other"), hostId: "other", storageRoots: [],
    backupRoots: [{ id: "backup", path: join(w.dir, "A/Backup"), stagingDir: join(w.dir, "s1") }],
    libraryRoots: [{ id: "library", path: join(w.dir, "B/Library"), stagingDir: join(w.dir, "s2") }] });
  t.after(() => store.close());
  for (const name of ["A/Backup", "B/Library"]) fs.mkdirSync(join(w.dir, name), { recursive: true });
  serveStorage(server, store, { hostId: "other", backupWriter: false });
  const stranger = storageClient(client);
  await assert.rejects(stranger.points.settle(ids), { status: 403 });
  await assert.rejects(stranger.points.read(ids, "state"), { status: 403 });
  await assert.rejects(store.spaceFiles.points.settle(ids), { status: 409 });
  const manifest = Buffer.from(JSON.stringify({ version: 1, library: "Library", databases: { "tet.sqlite": sha("x") }, conversations: [], files: [], missing: [] }));
  const signal = new AbortController().signal, path = `points/20261230T120000Z-${sha(manifest).slice(0, 16)}.json`;
  assert.deepEqual(await w.nas.writeBackup("backup", path, [manifest], { size: manifest.length, signal, libraryRootId: "library" }), { missing: 1 });
  assert.deepEqual(w.points(), []);
  await assert.rejects(w.nas.writeBackup("backup", "threads/" + sha("x") + ".json", [manifest], { size: manifest.length, signal, libraryRootId: "library" }), { status: 400 });
  await assert.rejects(w.nas.writeBackup("backup", "databases/" + sha("x"), [manifest], { size: manifest.length, signal, libraryRootId: "library" }), { status: 409 });
});

// Catches an export that a lost connection leaves half done, or that calls a cut transfer a point.
test("a connection lost at any write leaves the last point whole, and the next run finishes", async t => {
  const w = world(t);
  await w.deliver(randomBytes(5000));
  w.say("garden", "Magnolia", randomBytes(3000));
  await w.run(false);
  const write = w.nas.writeBackup;
  for (let after = 0, done = false; !done; after++) {
    w.pass();
    w.say("garden", "Magnolia " + after, randomBytes(3000));
    let left = after;
    w.nas.writeBackup = (...args) => left-- > 0 ? write(...args) : Promise.reject(Object.assign(new Error("Disconnected."), { status: 503 }));
    const before = w.points().length, { error } = await w.run(false);
    done = !error;
    if (!done) assert.deepEqual([error, w.points().length], ["Backup unavailable.", before]);
    w.nas.writeBackup = write;
    assert.equal((await w.run(false)).error, null);
    const newest = w.points().at(-1);
    assert.deepEqual(newest.missing, []);
    const names = walk(w.synced);
    for (const file of newest.files) assert.ok(names.includes("Library/files/" + file));
    for (const { name } of newest.conversations) assert.ok(names.includes("Backup/conversations/" + name));
    assert.ok(after < 10);
  }
});

// A sync client sets the times of each file it has sent. That refused the point, and hid an earlier one from cleanup.
test("a sync client that touches files it has sent neither stops a point nor exposes the last one", async t => {
  const w = world(t);
  await w.deliver(randomBytes(5000));
  w.say("kept", "Shelter");
  let second = 0;
  const touch = () => { for (const name of walk(w.synced)) fs.utimesSync(join(w.synced, name), 1_800_000_000, 1_800_000_000 + ++second); };
  const { writeBackup } = w.nas, { drop } = w.nas.points;
  w.nas.writeBackup = (...args) => { if (args[1].startsWith("points/")) touch(); return writeBackup(...args); };
  w.nas.points.drop = (...args) => { touch(); return drop(...args); };
  assert.equal((await w.run()).error, null);
  const [point] = w.points();
  assert.deepEqual(point.missing, []);
  w.say("kept", "Shelter foundations");
  assert.equal((await w.run()).error, null);
  const held = walk(w.synced);
  assert.ok(held.includes("Backup/conversations/" + point.conversations[0].name));
  // A file that really changed still counts as missing.
  fs.writeFileSync(join(w.synced, "Library/files", point.files[0]), "damaged");
  assert.deepEqual((await w.nas.points.read({ rootId: "backup", libraryRootId: "library" }, "state")).files, []);
});

// A sync client gives a file the time it sent it, and can send a point after conversations saved since.
test("what was exported after a point survives cleanup when the point is sent last", async t => {
  const w = world(t), ids = { rootId: "backup", libraryRootId: "library" };
  w.say("kept", "Shelter");
  assert.equal((await w.run()).error, null);
  const before = walk(w.synced);
  w.pass(15 * 60_000);
  w.say("kept", "Shelter foundations", randomBytes(3000));
  assert.equal((await w.run()).error, null);
  const added = walk(w.synced).filter(name => !before.includes(name)), at = name => added.find(path => path.startsWith(name));
  const [point] = before.filter(name => name.startsWith("Backup/points/"));
  assert.equal(added.length, 2);
  [at("Library/files/"), at("Backup/conversations/"), point].forEach((name, i) => {
    const sent = Date.now() / 1000 + 60 * (i + 1);
    fs.utimesSync(join(w.synced, name), sent, sent);
  });
  await w.nas.points.prune(ids, [basename(point)]);
  for (const name of added) assert.ok(walk(w.synced).includes(name), name);
});

// A restored computer keeps its ID and lists no old conversation. Its next points called them deleted, so a second restore lost them.
test("conversations survive a second restore, and one deleted in between stays deleted", async t => {
  const w = world(t), photo = randomBytes(3000);
  w.say("kept", "Shelter", photo);
  w.say("unwanted", "Magnolia");
  await w.run();
  w.sync();
  const first = rebuild(t, w, { hostId: "nas" }), { db, lib, client } = first.open();
  // A new instance each time, as after a restart. `here` is what the computer lists.
  const again = async (here = []) => {
    w.pass();
    const backup = createBackup(first.tet, w.setting, { hosts: new Map(), lib, changed() {}, work: { list: () => [w.laptop],
      storage: { list: () => [], call: (_, run) => run(client) }, call: async (_, action, { threadId }) => action === "backupThreads"
        ? here.map(({ messages, ...row }) => ({ archived: false, createdAt, parent: false, ...row })) : here.find(row => row.id === threadId).messages } });
    await backup.start();
    await backup.close();
    assert.equal(backup.status().error, null);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const cloud = new Map(walk(first.synced).map(name => [name, fs.readFileSync(join(first.synced, name))]));
    return rebuild(t, w, { hostId: "nas", cloud }).open().lib;
  };
  const titles = lib => lib.threads("personal").filter(row => row.ref.source === "backup").map(row => row.ref.threadId).sort();
  let second = await again();
  assert.deepEqual(titles(second), ["kept", "unwanted"]);
  const [file] = second.open("personal", { source: "backup", environmentId: "laptop", threadId: "kept" }).messages[0].files;
  assert.equal(second.file("personal", file.ref).base64, photo.toString("base64"));
  lib.remove({ source: "backup", environmentId: "laptop", threadId: "unwanted" });
  second = await again();
  assert.deepEqual(titles(second), ["kept"]);
  // The old computer comes back with the conversation, continues it and later deletes it there.
  const at = "2026-12-02T10:00:00.000Z";
  const returned = { id: "kept", title: "Shelter", updatedAt: at, messages: [{ id: "later", role: "user", author: "Me", text: "Foundations", createdAt: at, files: [] }] };
  second = await again([returned]);
  assert.equal(second.open("personal", { source: "backup", environmentId: "laptop", threadId: "kept" }).messages.at(-1).text, "Foundations");
  assert.deepEqual(titles(await again()), []);
});

// Catches a home that asks the wrong OneDrive folder, misses later pages or calls an unread one complete.
test("a home that stores its own files sees in the person's OneDrive when a point arrived", async t => {
  const dir = fs.mkdtempSync(join(tempRoot, "home-")), synced = join(dir, "Nostreka"), tet = join(dir, "tet");
  for (const name of ["drive", "tet/tasks", "Nostreka/Backup", "Nostreka/Library"]) fs.mkdirSync(join(dir, name), { recursive: true });
  new DatabaseSync(join(tet, "tasks/tasks.db")).exec("CREATE TABLE issues(title)");
  const fake = await fakeMicrosoft(join(dir, "drive"), { clientId: signIn.clientId });
  process.env.FAKE_MICROSOFT = fake.url;
  const root = (id, name) => ({ id, path: join(synced, name), stagingDir: join(dir, "staging", name) });
  const config = { owner: "owner", homeEnvironmentId: "home", backupRoots: [root("backup", "Backup")], libraryRoots: [root("library", "Library")], library: { rootId: "library" },
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x".repeat(32) } }] };
  let home = createHome(join(tet, "tet.sqlite"), config, () => {});
  t.after(async () => { await home.close(); fake.close(); });
  const integrations = params => home.call("integrations", "personal", params, t.signal, true);
  const { id } = await integrations({ op: "add", source: "builtin", kind: "microsoft" });
  const { authorizationUrl } = await integrations({ op: "signIn", id, redirectUri: "https://nostreka.com/oauth/callback" });
  await integrations({ op: "completeSignIn", ...await fake.accept(authorizationUrl) });
  await home.close();
  // Enough conversations' files for a second page of the listing.
  using db = new DatabaseSync(join(tet, "tet.sqlite"));
  const lib = createLibrary(db);
  lib.importConversation({ source: "chatgpt", environmentId: "archive", threadId: "chat", title: "Chat", messages: [{ id: "m", role: "user", author: "Me", createdAt, text: "Look",
    files: Array.from({ length: 130 }, (_, i) => ({ id: "f" + i, name: i + ".bin", mime: "application/octet-stream", base64: randomBytes(100).toString("base64") })) }] });
  const cloudOf = async () => {
    const record = join(tet, "backup.json");
    if (fs.existsSync(record)) fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), cloud: undefined }));
    home = createHome(join(tet, "tet.sqlite"), { ...config, backup: { storageHostId: "home", rootId: "backup", libraryRootId: "library", oneDrive: { integration: id, folder: "Mine/Nostreka" } } }, () => {});
    home.start();
    let backup;
    for (let i = 0; i < 400 && !(backup?.points?.cloud && ("missing" in backup.points.cloud) && (backup.points.cloud.error || backup.points.cloud.missing !== undefined)); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      ({ backup } = await home.call("spaceStorageStatus", "personal", {}, t.signal, true));
    }
    await home.close();
    return backup;
  };
  const first = await cloudOf();
  assert.equal(first.error, null);
  assert.ok(first.points.at);
  assert.deepEqual([first.points.cloud.at, first.points.cloud.error], [null, "missing"]);
  const folders = new Map([["", fake.add({ name: "Nostreka", parent: fake.add({ name: "Mine" }).id }).id]]);
  const files = walk(synced);
  assert.ok(files.filter(name => name.startsWith("Library/")).length === 130);
  const folder = path => {
    if (path === ".") return folders.get("");
    if (!folders.has(path)) folders.set(path, fake.add({ name: basename(path), parent: folder(dirname(path)) }).id);
    return folders.get(path);
  };
  const put = name => fake.add({ name: basename(name), parent: folder(dirname(name)), content: fs.readFileSync(join(synced, name)) });
  for (const name of files.slice(0, -1)) put(name);
  const almost = await cloudOf();
  assert.deepEqual([almost.points.cloud.at, almost.points.cloud.missing, almost.points.cloud.error], [null, 1, undefined]);
  put(files.at(-1));
  const whole = await cloudOf();
  assert.deepEqual([whole.points.cloud.at, whole.points.cloud.missing], [whole.points.at, 0]);
  home = { close() {} };
});

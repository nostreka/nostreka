// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./fixtures/microsoft-fetch.mjs";
import { fakeMicrosoft } from "./fixtures/microsoft.mjs";
import { signIn as client } from "../build/seszat/tet/integration-microsoft.mjs";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";

const { clientId } = client, hour = 3600_000, redirectUri = "https://nostreka.com/oauth/callback";
const origin = { environmentId: "env", threadId: "thread" };
const parsed = result => JSON.parse(result.content[0].text);

async function setup(t, { config = [], ...options } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-onedrive-"));
  const clock = { now: Date.parse("2026-12-22T12:00:00Z") };
  const fake = await fakeMicrosoft(dir, { clientId, now: () => clock.now, ...options });
  process.env.FAKE_MICROSOFT = fake.url;
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    fake.close();
    db.close();
    fs.rmSync(dir, { recursive: true });
  });
  const home = createIntegrations(typeof config === "function" ? config(fake) : config, { db, now: () => clock.now });
  const answers = [];
  const kept = promise => promise.then(value => (answers.push(JSON.stringify(value)), value), error => {
    answers.push(error.message);
    throw error;
  });
  return { fake, clock, db, home,
    rpc: params => kept(home.rpc(params)),
    call: (id, tool, args = {}) => kept(home.call("personal", id, tool, args, origin)),
    async signIn(id) {
      const { authorizationUrl } = await kept(home.rpc({ op: "signIn", id, redirectUri }));
      return kept(home.rpc({ op: "completeSignIn", ...await fake.accept(authorizationUrl) }));
    },
    // Everything a person, a model or a card could see, against every token and address the fake handed out.
    noLeaks() {
      const seen = answers.join("\n") + JSON.stringify(db.prepare("SELECT * FROM tet_integration_actions").all());
      for (const secret of fake.secrets) assert.ok(!seen.includes(secret), `leaked ${secret.slice(0, 4)}`);
    } };
}

// Catches a sign-in that needs the person's own client, a grant that dies after an hour or a day, access that survives
// disconnecting, or one account's remembered state reaching the next account.
test("one sign-in connects OneDrive, refreshes for days and ends with disconnecting", async t => {
  const { fake, clock, db, home, rpc, call, signIn, noLeaks } = await setup(t);
  assert.deepEqual((await rpc({ op: "list" })).builtins.find(row => row.kind === "microsoft"), { kind: "microsoft", name: "OneDrive", fields: [], signIn: true });
  const { id, status } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  assert.equal(status.state, "not_connected");
  const { authorizationUrl } = await rpc({ op: "signIn", id, redirectUri });
  const query = new URL(authorizationUrl).searchParams;
  assert.equal(query.get("scope"), "https://graph.microsoft.com/Files.ReadWrite offline_access openid");
  assert.equal(query.get("prompt"), "select_account");

  const signed = await signIn(id);
  assert.deepEqual([signed.account, signed.secrets.grant, signed.name], ["Test Person", "set", "OneDrive"]);
  assert.equal((await rpc({ op: "test", id })).status.state, "working");
  const folder = fake.add({ name: "Zdjęcia" });
  await call(id, "select_photo_folder", { folderId: folder.id });

  for (const later of [2 * hour, 30 * hour, 80 * 24 * hour]) {
    clock.now += later;
    assert.deepEqual(parsed(await call(id, "list_files")).items.map(item => item.name), ["Zdjęcia"]);
  }
  assert.equal(fake.requests.filter(({ url }) => url.pathname.endsWith("/token")).length, 4);

  fake.revoked = true;
  await assert.rejects(call(id, "list_files"), { status: 401 });
  assert.equal((await rpc({ op: "list" })).entries[0].status.state, "needs_sign_in");
  fake.revoked = false;
  const remembered = () => db.prepare("SELECT count(*) AS n FROM tet_integration_state").get().n;
  await signIn(id);
  assert.equal(remembered(), 1);
  fake.sub = "SUB-OTHER";
  await signIn(id);
  assert.equal(remembered(), 0);

  // Disconnecting between the tool list and the call is a change of the connection, not a failure of OneDrive.
  const late = call(id, "list_files");
  await rpc({ op: "disconnect", id });
  await assert.rejects(late, { status: 409 });
  const before = fake.requests.length;
  await assert.rejects(call(id, "list_files"), { status: 404 });
  await assert.rejects(home.transfer("personal", undefined, "download_file", { id: folder.id }), { status: 404 });
  assert.equal(fake.requests.length, before);
  noLeaks();
});

// Catches a Files.Read grant that is lost or locked out by asking for more, a write that pretends to work with it, or the
// household's secret sent for a person's own grant of the same app.
test("a managed read-only grant keeps reading and is told how to get full access", async t => {
  process.env.TEST_MS_SECRET = "household-secret";
  t.after(() => { delete process.env.TEST_MS_SECRET; delete process.env.TEST_MS_GRANT; });
  const { fake, clock, rpc, call, signIn, noLeaks } = await setup(t, { secret: "household-secret", config(fake) {
    process.env.TEST_MS_GRANT = fake.seed("https://graph.microsoft.com/Files.Read openid");
    return [{ id: "onedrive", name: "OneDrive", builtin: { kind: "microsoft", clientId, clientSecretEnv: "TEST_MS_SECRET", initialGrantEnv: "TEST_MS_GRANT" } }];
  } });
  fake.add({ name: "umowa.txt", content: "Zażółć gęślą jaźń" });
  const [file] = parsed(await call("onedrive", "search_files", { query: "gęślą" })).items;
  assert.equal(parsed(await call("onedrive", "read_file", { id: file.id })).text, "Zażółć gęślą jaźń");
  await assert.rejects(call("onedrive", "create_folder", { name: "Nowy" }), /can only read OneDrive.*sign in again/);
  const { id } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  await signIn(id);
  await call(id, "create_folder", { name: "Nowy" });
  for (let day = 0; day < 3; day++) {
    clock.now += 25 * hour;
    for (const entry of ["onedrive", id]) assert.equal(parsed(await call(entry, "list_files")).items.length, 2);
  }
  noLeaks();
});

// Catches a changed file or a taken name being overwritten, a delete without the person or of a newer version, a page
// that hides the rest, a shortcut that deletes the original, or a name that breaks the address.
test("files are found, organized and deleted without overwriting anything that changed", async t => {
  const { fake, home, rpc, call, signIn, noLeaks } = await setup(t);
  const { id } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  await signIn(id);
  const act = async (tool, args) => parsed(await call(id, tool, args));

  const folder = await act("create_folder", { name: "Faktury żółte 100% #1" });
  await assert.rejects(call(id, "create_folder", { name: folder.name }), { status: 409 });
  await assert.rejects(call(id, "create_folder", { name: "a:b" }), /does not accept the name/);
  const report = fake.add({ name: "Kowalski's raport.txt", parent: folder.id, content: "maj" });
  assert.deepEqual((await act("search_files", { query: "Kowalski's" })).items.map(item => item.id), [report.id]);
  const file = await act("file_details", { path: `${folder.name}/${report.name}` });
  assert.deepEqual([file.id, file.path], [report.id, `/${folder.name}/${report.name}`]);

  const copied = await act("copy_item", { id: folder.id, folderId: "root", name: "Kopia" });
  assert.equal(copied.status, "completed");
  assert.deepEqual((await act("list_files", { folderId: copied.id })).items.map(item => item.name), [report.name]);
  await assert.rejects(call(id, "copy_item", { id: folder.id, folderId: "root", name: "Kopia" }), /already in that folder/);

  fake.edit(report.id, "czerwiec");
  await assert.rejects(call(id, "move_item", { id: report.id, name: "stary.txt", version: file.version }), { status: 409 });
  const transfer = (tool, args) => home.transfer("personal", undefined, tool, args);
  const size = 5, sha256 = "0".repeat(64);
  await assert.rejects(transfer("upload_file", { replaceId: report.id, version: file.version, size, sha256 }), { status: 409 });
  await assert.rejects(transfer("upload_file", { folderId: folder.id, name: report.name, size, sha256 }), /--replace/);

  const stale = await call(id, "delete_item", { id: report.id, name: report.name, version: file.version });
  assert.equal(stale.status, "pending");
  assert.match(stale.summary, /Kowalski's raport/);
  assert.equal((await home.resolve(stale.actionId, true)).status, "failed");
  const { version } = await act("file_details", { id: report.id });
  const pending = await call(id, "delete_item", { id: report.id, name: report.name, version });
  assert.ok(fake.items.has(report.id));
  assert.equal((await home.resolve(pending.actionId, true)).status, "done");
  assert.ok(report.recycled);

  const shared = fake.add({ name: "Wspólne", parent: "ROOT2", drive: "D2" });
  fake.add({ name: "plan.txt", parent: shared.id, drive: "D2", content: "plan" });
  const shortcut = fake.add({ name: "Wspólne", remote: shared.id, folder: false });
  const [plan] = (await act("list_files", { folderId: shortcut.id })).items;
  assert.equal((await act("read_file", { id: plan.id })).text, "plan");
  const link = await act("file_details", { id: shortcut.id });
  assert.equal((await act("move_item", { id: shortcut.id, name: "Skrót", version: link.version })).name, "Skrót");
  await act("move_item", { id: shortcut.id, name: "Wspólne" });
  await home.resolve((await call(id, "delete_item", { id: shortcut.id, name: "Wspólne", version: link.version, contents: link.contents })).actionId, true);
  assert.ok(shortcut.recycled && !shared.recycled);

  for (let n = 0; n < 130; n++) fake.add({ name: `n${n}.txt`, parent: folder.id, content: "" });
  const first = await act("list_files", { folderId: folder.id });
  assert.deepEqual([first.items.length, first.more], [100, true]);
  assert.equal((await act("list_files", { folderId: folder.id, cursor: first.nextCursor })).items.length, 30);

  // An ordinary call explains the command and hands out no address. A tool the person switched off stays off.
  assert.match((await call(id, "download_file", { id: plan.id })).content[0].text, /nostreka-ai onedrive get/);
  const { revision } = (await rpc({ op: "list" })).entries[0];
  await rpc({ op: "update", id, revision, tools: { download_file: "off", upload_file: "confirm" } });
  await assert.rejects(transfer("download_file", { id: plan.id }), { status: 403 });
  await assert.rejects(transfer("upload_file", { folderId: "root", name: "x", size, sha256 }), /ask first/);
  fake.throttle = 1;
  await assert.rejects(call(id, "list_files"), /Retry after 1 seconds/);
  noLeaks();
});

// Catches an upload that started before the person signed in to another account and leaves that account's address behind
// for the next one, or hands it out.
test("an upload that outlives its sign-in never reaches the next account", async t => {
  const { fake, home, rpc, signIn } = await setup(t);
  const { id } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  await signIn(id);
  const args = { folderId: "root", name: "film.bin", size: 50_000_000, sha256: "a".repeat(64) };
  const held = Promise.withResolvers(), reached = Promise.withResolvers();
  fake.onSession = () => (reached.resolve(), held.promise);
  const first = home.transfer("personal", id, "upload_file", args);
  first.catch(() => {});
  await reached.promise;
  const [before] = fake.uploads.keys();
  fake.onSession = undefined;
  fake.sub = "SUB-OTHER";
  await signIn(id);
  held.resolve();
  await assert.rejects(first, { status: 409 });
  const next = await home.transfer("personal", id, "upload_file", args);
  assert.ok(!next.address.includes(before));
  assert.equal((await home.transfer("personal", id, "upload_file", args)).address, next.address);
});

// Catches a folder deleted with more in it than the card showed, and the top level deleted, moved, renamed or downloaded.
test("deleting a folder takes only what the person saw, and the top level is never touched whole", async t => {
  const { fake, home, rpc, call, signIn } = await setup(t);
  const { id } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  await signIn(id);
  const folder = fake.add({ name: "Stare" }), inner = fake.add({ name: "Głębiej", parent: folder.id });
  fake.add({ name: "a.txt", parent: inner.id, content: "12345" });
  const remove = async () => {
    const { name, version, contents } = parsed(await call(id, "file_details", { id: folder.id }));
    return call(id, "delete_item", { id: folder.id, name, version, contents });
  };
  const small = await remove();
  assert.match(small.summary, /1 item directly inside, 0\.0 MB \(5 bytes\) in all/);
  fake.add({ name: "ważne.txt", parent: inner.id, content: "0123456789" });
  const refused = await home.resolve(small.actionId, true);
  assert.equal(refused.status, "failed");
  assert.match(refused.outcome.error, /Nothing was deleted.*15 bytes/);
  assert.ok(fake.items.has(folder.id));
  assert.equal((await home.resolve((await remove()).actionId, true)).status, "done");
  assert.ok(folder.recycled);

  for (const root of ["root", "ROOT", "D1/ROOT"]) {
    const { name, version, contents } = parsed(await call(id, "file_details", { id: root }));
    const { actionId } = await call(id, "delete_item", { id: root, name, version, contents });
    assert.match((await home.resolve(actionId, true)).outcome.error, /can't be deleted/);
    await assert.rejects(home.transfer("personal", id, "download_file", { id: root }), /whole OneDrive is not downloaded/);
    await assert.rejects(call(id, "move_item", { id: root, name: "Inny" }), /can't be moved or renamed/);
  }
  assert.ok(fake.items.has("ROOT"));
});

// Catches a page of long names cut in the middle, which loses the way to the rest, and contents sent off Microsoft's hosts.
test("a page of long names stays readable, and only Microsoft's hosts get contents", async t => {
  const { fake, home, rpc, call, signIn } = await setup(t);
  const { id } = await rpc({ op: "add", source: "builtin", kind: "microsoft" });
  await signIn(id);
  const long = "ż".repeat(240), folder = fake.add({ name: long, parent: fake.add({ name: long }).id });
  for (let n = 0; n < 130; n++) fake.add({ name: `${n} ${long}.txt`, parent: folder.id, content: "" });
  const seen = [];
  let cursor;
  do {
    const page = parsed(await call(id, "list_files", { folderId: folder.id, ...(cursor && { cursor }) }));
    seen.push(...page.items.map(item => item.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual([seen.length, new Set(seen).size], [130, 130]);

  fake.contentHost = "onedrive.com.example.org";
  await assert.rejects(home.transfer("personal", id, "download_file", { id: seen[0] }), /outside Microsoft/);
  await assert.rejects(home.transfer("personal", id, "upload_file", { folderId: "root", name: "x", size: 5, sha256: "b".repeat(64) }), /outside Microsoft/);
});

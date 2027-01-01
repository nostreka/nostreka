// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { describeAction } from "../client/view/integration.js";

function fixture(t, tools = {}, sharedBlob = false) {
  const dir = fs.mkdtempSync(join(tmpdir(), "mail-files-"));
  fs.mkdirSync(join(dir, "library"));
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db, undefined, { projects: true, storage: { tetDir: join(dir, "tet"), localHostId: "home",
    nostrekaHome: null, seszatHome: null, libraryRoots: [{ id: "library", path: join(dir, "library"), stagingDir: join(dir, "stage") }] } });
  const deliveries = createDeliveries(db, { rootId: "library", lib });
  const catalog = createCatalog(lib, new Map(), undefined, undefined, deliveries.bytes);
  const projectId = lib.createProject({ name: "Shelter" }).id;
  process.env.TEST_MAIL_FILES_TOKEN = "fixture-token";
  t.after(() => {
    delete process.env.TEST_MAIL_FILES_TOKEN;
    lib.spaceFiles.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bytes = Buffer.alloc(5 * 1024 * 1024, 42);
  const pick = { id: "msg", blobId: "chosen", name: "quote.pdf", projectId };
  const downloads = [];
  const sessionUrl = "https://mx.example/session";
  const home = createIntegrations([{ id: "inbox", name: "Mail", tools,
    builtin: { kind: "mail", protocol: "jmap", sessionUrl, tokenEnv: "TEST_MAIL_FILES_TOKEN" } }],
  { db, mailFiles: deliveries.mailFiles, async fetch(url, init) {
    if (url === sessionUrl) return Response.json({ apiUrl: "/jmap", downloadUrl: "/blob/{blobId}",
      primaryAccounts: { "urn:ietf:params:jmap:mail": "account" } });
    if (init.method === "GET") {
      downloads.push(url);
      return new Response(bytes);
    }
    const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
    assert.equal(method, "Email/get");
    assert.deepEqual(args.ids, ["msg"]);
    const list = [{ id: "msg", subject: "Private subject", preview: "https://example.org/other",
      attachments: [{ blobId: sharedBlob ? "chosen" : "other", name: "other.pdf", size: sharedBlob ? bytes.length : 12 },
        { blobId: "chosen", name: "quote.pdf", type: "application/pdf", size: bytes.length }] }];
    return Response.json({ methodResponses: [[method, { accountId: "account", list }, tag]] });
  } });
  const propose = (args = pick) => home.act("personal", "inbox", "save_mail_attachment", args);
  return { home, lib, catalog, downloads, pick, propose, bytes };
}

test("mail approval saves one independent version in Files, its project and Tet, even after retry", async t => {
  const { home, lib, catalog, downloads, pick, propose, bytes } = fixture(t);
  const read = () => home.read("personal", "inbox", "read_mail", { id: pick.id });
  assert.equal((await read()).structuredContent.message.attachments.length, 2);
  const { actionId } = await propose();
  const action = home.action(actionId);
  assert.equal(action.copiesTo, "Shelter");
  const card = describeAction(action, en => en);
  assert.match(card.details, /quote.pdf → Shelter/);
  assert.match(card.details, /disconnect/);
  assert.equal(card.buttons[0].text, "Save copy");
  assert.deepEqual(downloads, []);
  assert.equal((await home.resolve(actionId, false)).status, "declined");
  assert.deepEqual(downloads, []);
  for (let i = 0; i < 2; i++) {
    const result = await home.resolve((await propose()).actionId, true);
    assert.equal(result.status, "done", JSON.stringify(result.outcome));
    const answered = describeAction(result, en => en);
    assert.match(answered.details, /quote.pdf → Shelter/);
    assert.equal(answered.result, "The copy is in the project.");
    // A tool of another server with the same name and arguments keeps its own answer.
    const { copiesTo: _, ...foreign } = result;
    assert.equal(describeAction({ ...foreign, outcome: { text: "queued" } }, en => en).result, "queued");
    assert.deepEqual(downloads, Array(i + 1).fill("https://mx.example/blob/chosen"));
  }
  const [other, selected] = (await read()).structuredContent.message.attachments;
  assert.equal(other.fileRef, undefined);
  assert.equal(selected.fileRef.itemId, lib.projectItems(pick.projectId)[0]);
  delete process.env.TEST_MAIL_FILES_TOKEN;
  await assert.rejects(read());
  const files = catalog.library("personal");
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file.title, pick.name);
  assert.deepEqual(file.projectIds, [pick.projectId]);
  assert.deepEqual(lib.projectItems(pick.projectId), [file.id]);
  assert.equal(file.versions.length, 1);
  assert.doesNotMatch(JSON.stringify(files), /Private subject|example.org|other.pdf/);
  assert.deepEqual(Buffer.from((await catalog.document("personal", file.id, file.revisionId)).base64, "base64"), bytes);
});

test("JMAP parts with the same bytes and different names keep separate copies and links", async t => {
  const { home, lib, catalog, pick, propose } = fixture(t, {}, true);
  const second = { ...pick, name: "other.pdf", projectId: lib.createProject({ name: "Other" }).id };
  const read = async () => (await home.read("personal", "inbox", "read_mail", { id: pick.id })).structuredContent.message.attachments;
  async function save(args) {
    assert.equal((await home.resolve((await propose(args)).actionId, true)).status, "done");
  }
  await save(pick);
  const [unselected, first] = await read();
  assert.equal(unselected.fileRef, undefined);
  assert.deepEqual(lib.projectItems(pick.projectId), [first.fileRef.itemId]);
  await save(second);
  await save(pick);
  const [other, repeated] = await read();
  assert.deepEqual(repeated.fileRef, first.fileRef);
  assert.notEqual(other.fileRef.itemId, first.fileRef.itemId);
  assert.deepEqual(lib.projectItems(second.projectId), [other.fileRef.itemId]);
  assert.deepEqual(lib.projectItems(pick.projectId), [first.fileRef.itemId]);
  assert.deepEqual(catalog.library("personal").map(file => file.title).sort(), ["other.pdf", "quote.pdf"]);
  assert.equal(lib.item("personal", other.fileRef.itemId).name, second.name);
});

test("a stale card, a different Space and disabled mail reads cannot authorize a copy", async t => {
  const { home, lib, downloads, pick, propose } = fixture(t);
  const other = lib.createSpace({ name: "Other", visibleToOthers: false });
  await assert.rejects(propose({ ...pick, projectId: lib.createProject({ name: "Hidden", parentId: other.id }).id }));
  const { actionId } = await propose();
  delete process.env.TEST_MAIL_FILES_TOKEN;
  await assert.rejects(home.resolve(actionId, true));
  assert.deepEqual(downloads, []);
  assert.deepEqual(lib.projectItems(pick.projectId), []);
});

test("switching off read_mail blocks saving too", async t => {
  const { propose, downloads } = fixture(t, { read_mail: "off" });
  await assert.rejects(propose(), /switched off/);
  assert.deepEqual(downloads, []);
});

test("loss of the target during upload leaves no partial version", async t => {
  const { lib, catalog, home, propose, pick } = fixture(t);
  const store = lib.spaceFiles.library.store;
  lib.spaceFiles.library.store = async id => {
    const result = await store(id);
    lib.updateSpace(pick.projectId, { archived: true });
    return result;
  };
  assert.equal((await home.resolve((await propose()).actionId, true)).status, "failed");
  assert.deepEqual(catalog.library("personal"), []);
  assert.deepEqual(lib.projectItems(pick.projectId), []);
});

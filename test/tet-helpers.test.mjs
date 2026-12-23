// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDynamicHelpers } from "../build/seszat/tet/dynamic-helpers.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createSkills } from "../build/seszat/tet/skills.mjs";

const project = { id: 1, uid: "01H00000000000000000000001", name: "workshop" };
const space = "kata-" + project.uid.toLowerCase();
const name = "append_note";
const grant = { op: "document.append", space, name: "notes.md" };
const now = "2026-01-02T03:04:05.000Z";
const draft = {
  description: "Append a timestamped note", microagents: false, grants: [grant],
  inputSchema: { type: "object", properties: { note: { type: "string" }, name: { type: "string" } },
    required: ["note"], additionalProperties: false },
  code: `host.document.append({name: input.name, text: now + " " + input.note + "\\n"}); return true;`,
  tests: [{ input: { note: "test" }, now, expected: true, document: { before: "# Notes\n", after: `# Notes\n${now} test\n` } }],
};

// Drafts, changed versions and revoked approvals must never write through the owner RPC or escape their exact grant.
test("owner approves a tested version and only the granted project document changes", async t => {
  const ready = Promise.withResolvers();
  const home = createHome(":memory:", {
    owner: "local:test", homeEnvironmentId: "test", tetOnly: true,
    hosts: [{ environmentId: "test", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }],
  }, ready.resolve, { request: async () => ({ data: { projects: [project], issues: [] } }) });
  t.after(() => home.close());
  home.refreshProjects();
  await ready.promise;
  const hidden = await home.call("createSpace", "personal", { name: "Private", visibleToOthers: false }, t.signal, true);
  await home.call("editSpace", "personal", { id: space, parentId: hidden.id }, t.signal, true);
  const rpc = (action, params = {}, owner = true) => home.call("helper", space, { name, action, ...params }, t.signal, owner);
  const read = () => home.documentTool("read_document", { space: project.name, name: grant.name }, t.signal);
  const initial = await home.documentTool("write_document", { space: project.name, name: grant.name, text: "# Notes\n", baseRevisionId: null }, t.signal);
  const args = { note: "hello" };
  const { version } = await rpc("save", { draft });
  await assert.rejects(rpc("call", { args }), { status: 403 });
  await assert.rejects(rpc("approve", { version }, false), { status: 403 });
  assert.deepEqual(await rpc("test"), { passed: 1 });
  await rpc("approve", { version });
  assert.equal((await read()).revisionId, initial.revisionId);
  await assert.rejects(rpc("call", { args: { note: 7 } }), { status: 400 });
  await assert.rejects(rpc("call", { args: { ...args, name: "other.md" } }), { status: 403 });
  assert.equal(await rpc("call", { args }), true);
  const saved = await read();
  assert.match(saved.text, /^# Notes\n\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z hello\n$/);
  await rpc("revoke", { version });
  await assert.rejects(rpc("call", { args }), { status: 403 });
  await rpc("approve", { version });
  const edited = await rpc("save", { draft: { ...draft, code: draft.code + "\n// edited" } });
  await assert.rejects(rpc("approve", { version }), { status: 409 });
  await assert.rejects(rpc("call", { args }), { status: 403 });
  await rpc("approve", edited);
  const moved = await rpc("save", { draft: { ...draft, code: draft.code + "\n// edited", grants: [{ ...grant, name: "other.md" }] } });
  await assert.rejects(rpc("call", { args }), { status: 403 });
  const copy = await rpc("share", { to: "personal" });
  const shared = await home.call("helper", "personal", { action: "read", name }, t.signal, true);
  assert.deepEqual(shared.grants, []);
  assert.deepEqual(shared.requestedOps, ["document.append"]);
  assert.deepEqual(await home.call("helper", "personal", { action: "test", name }, t.signal, true), { passed: 1 });
  await assert.rejects(home.call("helper", "personal", { ...copy, action: "approve", grant }, t.signal, true), { status: 403 });
  await rpc("propose_delete");
  const panel = await home.call("panel", space, {}, t.signal, true);
  assert.equal(panel.helpers.find(h => h.name === name).deletionRequested, true);
  await rpc("delete", moved);
  await assert.rejects(rpc("call", { args }), { status: 404 });
  assert.deepEqual(await read(), saved);
});

// A name or inaccessible Space ID must never create a draft or replace a working helper.
test("saving a helper requires exact visible project Space IDs for every grant", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([{ id: space, name: project.name }]);
  const helpers = createDynamicHelpers(db, { home: { ready: true }, lib, changed() {} });
  const save = (...grants) => helpers.edit("personal", { action: "save", name, draft: { ...draft, grants } });
  await assert.rejects(save({ ...grant, space: project.name }), { status: 403 });
  assert.deepEqual(helpers.list("personal"), []);
  const { version } = await save(grant);
  await helpers.manage("personal", { action: "approve", name, version }, t.signal);
  await assert.rejects(save(grant, { ...grant, space: "personal" }), { status: 403 });
  lib.updateSpace(space, { parentId: lib.createSpace({ name: "Private", visibleToOthers: false }).id });
  await assert.rejects(save(grant), { status: 403 });
  assert.equal(helpers.approved("personal", name).version, version);
});

// A microagent must never acquire implicit grants or bypass sandbox failures and revision checks.
test("run_skill checks the offer and approval before applying a sandboxed append", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([{ id: space, name: project.name }]);
  const docs = lib.documents(space);
  const original = docs.write({ name: grant.name, baseRevisionId: null, text: "# Notes\n" });
  const call = { name, args: JSON.stringify({ note: "sample" }) };
  const home = { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: { rpc: async () => ({ output: { answer: "Ready", uncertainty: "", sources: [1], call } }) } };
  const skills = createSkills(db, home);
  let concurrent = true;
  const helpers = createDynamicHelpers(db, { home, lib, changed() {}, projectDocumentOp(sp, op, args) {
    assert.equal(sp.id, space);
    if (op === "read") return docs.read(args.name);
    if (concurrent) docs.write({ ...args, baseRevisionId: original.revisionId, text: "Newer\n" });
    return docs.write(args);
  } });
  const approve = async d => {
    const saved = await helpers.edit(space, { action: "save", name, draft: d });
    await helpers.manage(space, { action: "approve", ...saved }, t.signal);
  };
  const run = () => skills.run({ instructions: "Save a note" },
    { question: "Record this", evidence: [{ text: "sample", source: "person" }], helpers: [name] },
    t.signal, { helpers, space, beforeCall() {} });
  await assert.rejects(approve({ ...draft, code: "while (true) {}" }), { status: 400 });
  await assert.rejects(approve({ ...draft, code: "return false;" }), /sample 1: the returned value differs. Expected true, got false/);
  await approve(draft);
  await assert.rejects(run(), { status: 403 });
  await approve({ ...draft, microagents: true });
  call.name = "not_offered";
  await assert.rejects(run(), { status: 403 });
  call.name = name;
  await assert.rejects(run(), { status: 409 });
  assert.equal(docs.read(grant.name).text, "Newer\n");
  concurrent = false;
  assert.equal((await run()).helperResult, true);
  assert.match(docs.read(grant.name).text, /^Newer\n.* sample\n$/);
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { guidanceGrant, guidanceReceiver } from "../build/seszat/shared/guidance.mjs";
import { contactGrant } from "../build/seszat/shared/remote.mjs";

// A queued turn must take the latest private context without letting an unverified turn edit it.
test("Tet previews the next instruction and reads the selected skill only on demand", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  let invoke;
  const home = { environmentId: "home", ready: true, client: {
    applicationAgents: { register(options, callback) {
      assert.equal(options.turnContext, "application");
      assert.equal(options.webSearch, true);
      assert.equal(options.requestUserInput, true);
      invoke = callback;
      return { bind() {}, close() {} };
    } },
    threads: { readMessageContext: ({ threadId, messageId }) => ({
      thread: { id: threadId }, target: { messageId, runId: messageId, role: "user", text: "Compare" },
    }) },
  } };
  const lib = { spaces: () => [{ id: "work", name: "Work" }], spaceOf: () => "work" };
  const agent = createAssistant(db, { home, lib, config: {}, changed() {}, work: { list: () => [] },
    conversation: { contact: () => ref } });
  agent.attach({ feeds: [] });
  t.after(async () => { await agent.close(); db.close(); });
  async function send(messageId, owner = false, beforeStart = () => {}) {
    db.prepare("INSERT INTO tet_posts VALUES ('work','tet','tet',?,1)").run(messageId);
    assert.equal(await agent.prepare("work", { ...ref, messageId }, false, "Compare", [], signal, [], owner), "tet");
    beforeStart();
    return JSON.parse(await invoke({ threadId: "tet", runId: messageId, userMessageId: messageId,
      name: "seszat_turn_context", arguments: {}, signal }));
  }
  const read = id => invoke({ threadId: "tet", runId: id, userMessageId: id,
    name: "read_skill", arguments: { name: "offer" }, signal });
  const edit = changes => agent.guidance("work", { ...changes, baseRevision: agent.guidance("work").revision });
  const skill = { action: "save", kind: "skill", name: "offer", purpose: "Check quotes", instructions: "Check VAT" };
  edit({ action: "save", kind: "instruction", name: "unit", instructions: "Use EUR" });
  const { preview } = edit(skill);
  assert.ok(!preview.includes("Check VAT"));
  assert.ok(!JSON.stringify(agent.guidance("personal")).includes("offer"));
  const { skills, instructions } = await send("first");
  assert.deepEqual({ skills, instructions }, JSON.parse(preview));
  assert.deepEqual(instructions, [{ name: "unit", instructions: "Use EUR" }]);
  edit({ ...skill, instructions: "Check dates" });
  assert.equal((await read("first")).instructions, "Check VAT");
  await send("second", false, () => edit({ ...skill, instructions: "Updated while queued" }));
  assert.equal((await read("second")).instructions, "Updated while queued");
  const change = id => invoke({ threadId: "tet", runId: id, userMessageId: id,
    name: "edit_guidance", arguments: skill, signal });
  await assert.rejects(change("second"), /Only the owner/);
  await send("owner", true);
  home.config = { environment: { capabilities: { ephemeralGeneration: true } } };
  home.client.rpc = async () => ({ output: { allowed: true } });
  assert.deepEqual(await change("owner"), { saved: "offer" });
  // A stale undo must not overwrite a later correction or leak forgotten steps to the next turn.
  const saved = agent.contactMemory("work");
  assert.equal(saved.change.before.instructions, "Updated while queued");
  assert.equal(saved.change.after.instructions, "Check VAT");
  await send("forget", true);
  await invoke({ threadId: "tet", runId: "forget", userMessageId: "forget",
    name: "edit_guidance", arguments: { action: "remove", kind: "skill", name: "offer" }, signal });
  assert.throws(() => agent.contactMemory("work", saved.revision), { status: 409 });
  assert.ok(!(await send("third")).skills.some(row => row.name === "offer"));
  await assert.rejects(read("third"), /Skill unavailable/);
  const removed = agent.contactMemory("work");
  assert.equal(agent.contactMemory("work", removed.revision).change, undefined);
  assert.equal(agent.guidance("work").entries.find(row => row.name === "offer").instructions, "Check VAT");
  assert.throws(() => edit({ ...skill, name: "compare" }), /Built-in/);

  // Without a Tet post for an asynchronous answer, only a matching answered question may restore context.
  const item = { threadId: "tet", type: "user_input_request", runId: "third", requestId: "format",
    questionAnswer: { requestId: "format", answers: { format: "Tabela" } } };
  const reply = { threadId: "tet", id: "next", userMessageId: "async-answer:format", ordinal: 4 };
  home.client.threads.getSnapshot = (_, { bounded }) => ({ historyCursor: bounded && "older",
    projection: { thread: { id: "tet" }, turnItems: bounded ? [] : [item],
      runs: [{ threadId: "tet", id: "third", userMessageId: "third", ordinal: 3 }, reply] } });
  edit({ action: "save", kind: "instruction", name: "unit", instructions: "Use PLN" });
  const context = () => invoke({ threadId: "tet", runId: reply.id, userMessageId: reply.userMessageId,
    name: "seszat_turn_context", arguments: {}, signal });
  assert.equal(JSON.parse(await context()).instructions[0].instructions, "Use PLN");
  item.questionAnswer.requestId = "other";
  await assert.rejects(context(), /original request/);
});

// A stale device must neither overwrite a concurrent change nor revive a deleted or revoked share.
test("Tet edits conflict per entry and only a live recipient can read shared steps", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE tet_guides(spaceId,kind,name,purpose,body,messageId,PRIMARY KEY(spaceId,kind,name));
    INSERT INTO tet_guides VALUES ('work','instruction','unit','','Use EUR',NULL)`);
  const agent = createAssistant(db, { home: {}, lib: {}, config: {}, work: { list: () => [] } });
  t.after(async () => { await agent.close(); db.close(); });
  const homeEnvironmentId = "home", spaceId = "work";
  const tet = { homeEnvironmentId, owner: "owner", async guidance({ method, spaceId, params }) {
    try {
      const value = agent.guidance(spaceId, method === "editGuidance" ? params : undefined);
      return { status: 200, data: { value } };
    } catch (error) { return { status: error.status, data: { error: error.message } }; }
  } };
  const get = { method: "getGuidance", spaceId };
  const contact = contactGrant({ ...tet, request: tet.guidance });
  for (const method of ["getGuidance", "editGuidance", "readSkill"]) {
    assert.equal((await contact.request({ method, spaceId })).status, 403);
  }
  const controller = new AbortController();
  const grant = (device, scope, current = () => true) => guidanceGrant(tet, { device, current,
    guidance: { homeEnvironmentId, spaceId, ...scope }, signal: controller.signal });
  const edit = device => grant(device, { access: "edit" });
  const laptop = edit("laptop"), web = edit("web");
  const first = (await laptop(get)).data.value;
  assert.deepEqual((await web(get)).data.value, first);
  assert.equal(first.entries[0].instructions, "Use EUR");
  assert.equal((await web({ ...get, spaceId: "personal" })).status, 403);
  const change = (params, baseRevision = first.revision) => ({ method: "editGuidance", spaceId, params: { ...params, baseRevision } });
  const skill = { action: "save", kind: "skill", name: "offer", purpose: "Check quotes", instructions: "Check VAT" };
  const rule = { action: "save", kind: "instruction", name: "unit", instructions: "Use PLN" };
  assert.equal((await laptop(change(rule))).status, 200);
  const saved = (await web(change(skill))).data.value;
  assert.equal(saved.entries[0].id, first.entries[0].id);
  assert.equal((await web(change(rule))).status, 409);
  const { id, revision } = saved.entries[1];
  const target = { environmentId: "second", threadId: "job", instanceId: "office", driver: "claudeAgent" };
  const { threadId, ...recipient } = target;
  const scope = { access: "use", ...recipient, entryIds: [id] };
  let live = true;
  const worker = grant("operator", scope, () => live);
  const catalog = { ...get, params: target };
  const read = { method: "readSkill", spaceId, params: { ...target, entryId: id, revision } };
  const receiver = guidanceReceiver(target.environmentId);
  const connect = request => receiver.setGuidance("route", { peer: "tet", guidance: { ...scope, homeEnvironmentId, spaceId }, request });
  const start = () => receiver.forTurn("route", { ...target, homeEnvironmentId, spaceId }, controller.signal);
  connect(worker);
  assert.equal(receiver.job("unrelated", spaceId, threadId), undefined);
  const queued = receiver.job("tet", spaceId, threadId);
  const preview = await start();
  assert.deepEqual(preview.entries, [{ id, revision, kind: "skill", name: "offer", purpose: "Check quotes" }]);
  assert.equal(await preview.readSkill(id), "Check VAT");
  await assert.rejects(receiver.forTurn("route", { ...target, homeEnvironmentId, spaceId: "personal" }), { status: 403 });
  assert.equal((await worker(change(rule))).status, 403);
  assert.equal((await worker({ ...read, params: { ...read.params, instanceId: "other" } })).status, 403);
  const pending = worker(read);
  live = false;
  assert.equal((await pending).status, 403);
  assert.equal((await worker(catalog)).status, 403);
  receiver.setGuidance("route", null);
  await assert.rejects(preview.readSkill(id), { name: "AbortError" });
  await assert.rejects(queued({ name: "seszat_turn_context", arguments: recipient }), { status: 403 });
  await assert.rejects(start(), { status: 403 });
  const removed = (await web(change({ action: "remove", kind: "skill", name: skill.name }, saved.revision))).data.value;
  assert.equal((await laptop(change(skill, saved.revision))).status, 409);
  assert.equal((await laptop(change(skill, removed.revision))).status, 200);
  connect(grant("operator", scope));
  await assert.rejects(start(), { status: 409 });
  controller.abort();
  assert.equal((await web(get)).status, 403);
  assert.equal((await laptop(change(rule, removed.revision))).status, 403);
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";

// An editor change must not swap a running turn's procedure or expose it in the next Space.
test("Tet previews the next instruction and reads the selected skill only on demand", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  let invoke;
  const home = { environmentId: "home", ready: true, client: {
    applicationAgents: { register(_, callback) { invoke = callback; return { bind() {}, close() {} }; } },
    threads: { readMessageContext: ({ threadId, messageId }) => ({
      thread: { id: threadId }, target: { messageId, runId: messageId, role: "user", text: "Compare" },
    }) },
  } };
  const lib = { spaces: () => [{ id: "work", name: "Work" }], spaceOf: () => "work" };
  const agent = createAssistant(db, { home, lib, config: {}, work: { list: () => [] },
    conversation: { contact: () => ref } });
  agent.attach({ feeds: [] });
  t.after(async () => { await agent.close(); db.close(); });
  async function send(messageId) {
    db.prepare("INSERT INTO tet_posts VALUES ('work','tet','tet',?)").run(messageId);
    return (await agent.prepare("work", { ...ref, messageId }, false, "Compare", [], signal, [])).context;
  }
  const read = id => invoke({ threadId: "tet", runId: id, userMessageId: id,
    name: "read_skill", arguments: { name: "offer" }, signal });
  const skill = { action: "save", kind: "skill", name: "offer", purpose: "Check quotes", instructions: "Check VAT" };
  agent.guidance("work", { action: "save", kind: "instruction", name: "unit", instructions: "Use EUR" });
  const { preview } = agent.guidance("work", skill);
  assert.ok(!preview.includes("Check VAT"));
  assert.ok(!JSON.stringify(agent.guidance("personal")).includes("offer"));
  const { skills, instructions } = await send("first");
  assert.deepEqual({ skills, instructions }, JSON.parse(preview));
  assert.deepEqual(instructions, [{ name: "unit", instructions: "Use EUR" }]);
  agent.guidance("work", { ...skill, instructions: "Check dates" });
  assert.equal((await read("first")).instructions, "Check VAT");
  await send("second");
  assert.equal((await read("second")).instructions, "Check dates");
  agent.guidance("work", { action: "remove", kind: "skill", name: "offer" });
  assert.ok(!(await send("third")).skills.some(row => row.name === "offer"));
  await assert.rejects(read("third"), /Skill unavailable/);
});

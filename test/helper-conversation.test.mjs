// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { conversationContent, helperAuthors } from "../client/view/details.js";

// Settling another turn after takeover must not move helper history into the chat or displace integration approvals.
test("Tet keeps messages and approvals in place when a helper changes state", () => {
  const messages = [{ id: "ask", createdAt: "2026-01-01" }, { id: "reply", createdAt: "2026-01-03" }];
  const state = { integrationActions: [{ id: "approve", createdAt: "2026-01-02" }], matters: [
    { id: "first", driver: "tet", runId: "1", thread: { threadId: "job" }, title: "Test",
      replies: [{ id: "matter/first/1", at: Date.parse("2026-01-01T12:00Z"), text: "Result" }], log: [{ tet: true, text: "Old instructions", status: "delivered" }] },
    { id: "second", state: "question", report: { question: "Which date?" } },
  ] };
  for (const [status, cardAt] of [["working", 1], ["done", Date.parse("2026-01-04")]]) {
    Object.assign(state.matters[0], { state: status, driver: status === "done" ? "person" : "tet", cardAt });
    const { rows, helpers, waiting } = conversationContent(messages, state);
    assert.deepEqual(rows.map(row => row.id), ["ask", "matter/first/1", "integration/approve", "reply"]);
    assert.equal(rows[1].reply.text, "Result");
    assert.equal(rows[1].helper.action, status === "working" ? "activity" : "thread");
    assert.equal(JSON.stringify(rows).includes("Old instructions"), false);
    assert.deepEqual(conversationContent(messages.slice(1), { ...state, hasOlder: true }).rows.map(row => row.id),
      ["integration/approve", "reply"]);
    assert.deepEqual(helpers.map(m => m.id), ["second", "first"]);
    assert.equal(helpers[1].log[0].text, "Old instructions");
    assert.equal(waiting, 1);
  }
  for (const [status, runId, action] of [["done", "1", "reply"], ["done", "2", "activity"],
    ["question", "2", "activity"], ["cancelled", "1", "thread"]]) {
    Object.assign(state.matters[0], { driver: "tet", state: status, runId });
    assert.equal(conversationContent(messages, state).rows[1].helper.action, action);
  }
});

// A copied instruction or a matching ID in inherited history must never turn a person's words into Tet's.
test("only the home’s matching sender IDs mark messages from Tet", () => {
  const ref = { source: "seszat", environmentId: "host", threadId: "thread" };
  const message = { ref, id: "sent", role: "user", text: "Revision 2 from Tet. Keep the existing limits." };
  const rows = [message, { ...message, id: "copy" }, { ...message, ref: { ...ref, threadId: "parent" } }];
  const result = helperAuthors(rows, { ...ref, helper: { tetMessages: ["sent"], driver: "person" } });
  assert.equal(result[0].author, "Tet");
  assert.equal(result[0].agent, true);
  assert.deepEqual(result.slice(1), rows.slice(1));
  assert.equal(helperAuthors(rows, ref), rows);
  const answer = { ...message, id: "question-item", answerMessageId: "async-answer:request" };
  assert.equal(helperAuthors([answer], { ...ref, helper: { tetMessages: [answer.answerMessageId] } })[0].author, "Tet");
});

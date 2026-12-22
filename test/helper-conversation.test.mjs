// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { conversationContent, helperAuthors } from "../client/view/details.js";

// Settling another turn in the thread must not move helper history into the chat or displace integration approvals.
test("Tet keeps messages and approvals in place when a helper changes state", () => {
  const messages = [{ id: "ask", createdAt: "2026-01-01" }, { id: "reply", createdAt: "2026-01-03" }];
  const state = { integrationActions: [{ id: "approve", createdAt: "2026-01-02" }], matters: [
    { id: "first", runId: "1", thread: { threadId: "job" }, title: "Test",
      replies: [{ id: "matter/first/1", at: Date.parse("2026-01-01T12:00Z"), text: "Result" }], log: [{ tet: true, text: "Old instructions", status: "delivered" }] },
    { id: "second", state: "question", report: { question: "Which date?" } },
  ] };
  for (const [status, cardAt] of [["working", 1], ["done", Date.parse("2026-01-04")]]) {
    Object.assign(state.matters[0], { state: status, cardAt });
    const { rows, helpers, waiting } = conversationContent(messages, state);
    assert.deepEqual(rows.map(row => row.id), ["ask", "matter/first/1", "integration/approve", "reply"]);
    assert.equal(rows[1].reply.text, "Result");
    assert.equal(rows[1].helper.action, status === "working" ? "activity" : "reply");
    assert.equal(JSON.stringify(rows).includes("Old instructions"), false);
    assert.deepEqual(conversationContent(messages.slice(1), { ...state, hasOlder: true }).rows.map(row => row.id),
      ["integration/approve", "reply"]);
    assert.deepEqual(helpers.map(m => m.id), ["second", "first"]);
    assert.equal(helpers[1].log[0].text, "Old instructions");
    assert.equal(waiting, 1);
  }
  for (const [status, runId, action] of [["done", "1", "reply"], ["done", "2", "activity"],
    ["question", "2", "activity"], ["cancelled", "1", "thread"]]) {
    Object.assign(state.matters[0], { state: status, runId });
    assert.equal(conversationContent(messages, state).rows[1].helper.action, action);
  }
});

// A copied instruction or a matching ID in inherited history must never turn a person's words into Tet's.
test("only the home’s matching sender IDs mark messages from Tet", () => {
  const ref = { source: "seszat", environmentId: "host", threadId: "thread" };
  const message = { ref, id: "sent", role: "user", text: "Revision 2 from Tet. Keep the existing limits." };
  const rows = [message, { ...message, id: "copy" }, { ...message, ref: { ...ref, threadId: "parent" } }];
  const result = helperAuthors(rows, { ...ref, helper: { tetMessages: ["sent"] } });
  assert.equal(result[0].author, "Tet");
  assert.equal(result[0].agent, true);
  assert.deepEqual(result.slice(1), rows.slice(1));
  assert.equal(helperAuthors(rows, ref), rows);
  const own = { ...message, text: "Revision 3.\nPrzeczytaj jeszcze raz." };
  const brief = { ...message, id: "brief", text: "Tet delegated this matter. This brief is revision 1 and the full scope. Write your reports for the person in Polish.\nSprawdź." };
  const shown = helperAuthors([own, { ...own, id: "copy" }, brief], { ...ref, helper: { replyIds: ["sent"], tetMessages: ["brief"] } });
  assert.deepEqual(shown.map(m => m.text), ["Przeczytaj jeszcze raz.", own.text, "Sprawdź."]);
  const answer = { ...message, id: "question-item", answerMessageId: "async-answer:request" };
  assert.equal(helperAuthors([answer], { ...ref, helper: { tetMessages: [answer.answerMessageId] } })[0].author, "Tet");
});

// A new follow-up or adding to Chats must never reinsert an old card under a different Tet message.
test("one delivery anchors the exchange and becomes a link to the same conversation", () => {
  const messages = [{ id: "after", createdAt: new Date(500).toISOString() }];
  const thread = { environmentId: "host", threadId: "job" };
  const matter = { id: "m", title: "Journal", thread, state: "done", runId: "2", replies: [
    { id: "prior", own: true, at: 90, text: "Early answer" },
    { id: "matter/m/1", at: 100, text: "First answer" },
    { id: "own", own: true, at: 700, text: "Follow-up", files: ["input.pdf"] },
    { id: "matter/m/2", at: 900, text: "Second answer", files: [{ id: "page", publishedHeight: 420 }] },
  ] };
  const timeline = () => conversationContent(messages, { matters: [matter] }).rows;
  assert.deepEqual(timeline().map(row => row.id), ["matter/m/1", "after"]);
  const [row] = timeline();
  assert.equal(row.latestAt, 900);
  assert.equal(row.helper.action, "reply");
  assert.deepEqual(row.followups, matter.replies.slice(2));
  matter.added = true;
  const [link] = timeline();
  assert.equal(link.at, row.at);
  assert.equal(link.id, row.id);
  assert.equal(link.helper.thread, thread);
  assert.equal(link.helper.action, "thread");
  assert.deepEqual(link.followups, []);
  assert.equal(link.reply.text, undefined);
  assert.equal(matter.replies.length, 4);
});

// A start, a stop or a new turn must never move the card or count as a new delivery.
test("a visible delegation owns a single slot from start through delivery and adding to Chats", () => {
  const messages = ["ask", "later"].map((id, i) => ({ id, createdAt: new Date(i * 500).toISOString() }));
  const matter = { id: "m", title: "Builds", thread: { threadId: "job" }, startedAt: 100, runId: "1",
    replies: [{ id: "early", own: true, at: 150, text: "Early message" }] };
  const timeline = () => conversationContent(messages, { matters: [matter,
    { ...matter, id: "private", thread: undefined }, { ...matter, id: "existing", adopted: {} },
    { ...matter, id: "scheduled", startedAt: undefined, cardAt: 100 }] }).rows;
  for (const state of ["working", "question", "failed", "cancelled"]) {
    Object.assign(matter, { state, cardAt: 700 });
    const rows = timeline();
    assert.deepEqual(rows.map(row => row.id), ["ask", "matter/m", "later"]);
    assert.equal(rows[1].helper.state, state);
    assert.equal(rows[1].latestAt, undefined);
    assert.deepEqual(rows[1].followups, []);
  }
  matter.added = true;
  assert.equal(timeline()[1].helper.action, "thread");
  Object.assign(matter, { state: "done", added: false });
  const reply = { id: "matter/m/1", at: 800, text: "Result", files: [{ id: "page" }] };
  const next = { id: "own", own: true, at: 900, text: "Continue" };
  matter.replies.push(reply, next);
  const row = timeline()[1];
  assert.equal(row.id, "matter/m");
  assert.equal(row.at, 100);
  assert.equal(row.latestAt, 800);
  assert.equal(row.helper.action, "reply");
  assert.equal(row.reply, reply);
  assert.deepEqual(row.followups, [next]);
  assert.deepEqual(conversationContent(messages.slice(1), { matters: [matter], hasOlder: true }).rows, messages.slice(1));
  matter.added = true;
  assert.equal(timeline()[1].id, row.id);
  assert.equal(timeline()[1].reply.text, undefined);
  assert.deepEqual(timeline()[1].followups, []);
});

// Only a later question moves a consultation into the header. Its report must never impersonate a Tet answer.
test("consultation details stay with the original question while Tet replies at the end", () => {
  const messages = [{ id: "ask", role: "user" }, { id: "ack", role: "assistant" }];
  const matter = { id: "m", consultation: true, originMessageId: "ask", startedAt: 10, title: "Builds",
    brief: "Check servers", thread: { threadId: "job" }, state: "working",
    report: { summary: "Not finished" }, log: [{ status: "unconfirmed", text: "unconfirmed change" }] };
  const matters = [matter, { ...matter, id: "hidden", title: "private", thread: undefined }];
  const timeline = () => conversationContent(messages, { matters });
  assert.deepEqual(timeline().background, []);
  assert.equal(timeline().rows[0].consultations[0].brief, matter.brief);
  assert.equal(timeline().rows[0].consultations[0].summary, undefined);
  messages.push({ role: "user", id: "later" });
  matters.push({ ...matter, id: "next", originMessageId: "later" });
  Object.assign(matter, { state: "question", replyPending: true, report: { summary: "Checked" },
    replies: [{ id: "matter/m/1", at: 30, text: "standalone" }] });
  assert.deepEqual(timeline().background.map(m => m.id), ["m"]);
  assert.equal(timeline().rows[2].consultations[0].id, "next");
  assert.equal(timeline().background[0].replyPending, true);
  assert.equal(timeline().waiting, 0);
  assert.doesNotMatch(JSON.stringify(timeline().rows), /standalone/);
  messages.push({ role: "user", id: "third" });
  assert.deepEqual(timeline().background.map(m => m.id), ["m", "next"]);
  Object.assign(matter, { replyPending: false, state: "done", replies: [], files: [{ id: "file", name: "Builds.pdf" }] });
  assert.equal(timeline().rows[0].consultations[0].files, undefined);
  matter.result = "matter/m/1";
  messages.push({ role: "assistant", id: "answer", text: "Tet's conclusion" });
  const { rows, background } = timeline();
  assert.deepEqual(background.map(m => m.id), ["next"]);
  assert.deepEqual(rows.map(row => row.id), messages.map(m => m.id));
  assert.equal(rows.at(-1), messages.at(-1));
  assert.equal(rows[0].consultations[0].summary, "Checked");
  assert.deepEqual(rows[0].consultations[0].files, matter.files);
  assert.doesNotMatch(JSON.stringify(rows), /unconfirmed change|private/);
  matter.added = true;
  const links = timeline().rows.filter(row => row.helper);
  assert.equal(links.length, 1);
  assert.equal(links[0].helper.action, "thread");
  assert.equal(links[0].reply.text, undefined);
  assert.equal(timeline().rows[0].consultations, undefined);
});

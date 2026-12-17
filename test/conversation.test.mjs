// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { foldWork, withWorkLog } from "../client/view/details.js";
import { buildTimelineRows } from "../client/t3/timelineRows.js";
import { linkedFile } from "../client/view/file-links.js";

// A later attachment or a namesake on another host must never replace a linked revision.
test("a reply opens its own copy or an explicit earlier attachment in this thread", () => {
  const ref = { source: "seszat", environmentId: "host", threadId: "thread", messageId: "reply" };
  const first = { id: "first", name: "terms.md" };
  const newer = { id: "second", name: "terms.md" };
  const messages = [
    { ref: { ...ref, environmentId: "peer" }, files: [{ ...first, id: "foreign" }] },
    { ref: { ...ref, threadId: "other" }, files: [{ ...first, id: "other" }] },
    { ref, files: [first] },
    { ref: { ...ref, messageId: "missing" }, files: [] },
    { ref: { ...ref, messageId: "later" }, files: [newer] },
  ];
  assert.equal(linkedFile(messages, ref, "/docs/terms.md"), first);
  assert.equal(linkedFile(messages, messages[4].ref, "terms.md"), newer);
  assert.equal(linkedFile(messages, messages[4].ref, "attachment:first"), first);
  for (const id of ["second", "foreign", "other"])
    assert.equal(linkedFile(messages, ref, "attachment:" + id), undefined);
  assert.equal(linkedFile(messages, messages[3].ref, "/docs/terms.md"), undefined);
  assert.equal(linkedFile([{ ref, files: [first, newer] }], ref, "terms.md"), undefined);
});

// Older live answers put paths in the message and the actual files only on the question.
test("an answer keeps its message ID and file without exposing a provider path", () => {
  const thread = { id: "local", modelSelection: { model: "test" } };
  const at = "2026-01-01T00:00:00Z";
  const file = { type: "file", name: "color.txt", id: "test-file", mimeType: "text/plain" };
  const value = 'Red\n\nAttached file "color.txt": "/host/userdata/attachments/test-file.txt"';
  const question = { type: "user_input_request", questions: [{ id: "color", question: "Color?" }],
    questionAnswer: { requestId: "sample", answers: { color: value }, attachmentsByQuestionId: { color: [file] } } };
  const message = { type: "user_message", messageId: "async-answer:sample", text: "Color?\n" + value, attachments: [] };
  const projection = { thread, runs: [], runtimeRequests: [], messages: [], turnItems: [question, message],
    visibleTurnItems: [question, message].map(item => ({ sourceThreadId: thread.id, item: { ...item, updatedAt: at } })) };
  const { messages } = transcript(projection, "host");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "Color?\nRed");
  assert.equal(messages[0].files[0].ref.messageId, message.messageId);
  assert.equal(messages[0].files[0].id, file.id);
  projection.visibleTurnItems.shift();
  assert.doesNotMatch(transcript(projection, "host").messages[0].text, /userdata/);
});

// Live turns used to list every tool group until the final answer arrived.
test("one work fold keeps its state from the first tool through completion", () => {
  const thread = { id: "local", modelSelection: { model: "test" } };
  const at = "2026-01-01T00:00:00Z";
  const run = { id: "run", threadId: thread.id, status: "running", startedAt: at };
  const items = [{ type: "command_execution", input: "python3 file", status: "running" }];
  const rows = (open = new Set()) => {
    const visibleTurnItems = items.map((item, i) => ({ sourceThreadId: thread.id, sourceItemId: String(i), visibility: "local",
      item: { threadId: thread.id, runId: run.id, updatedAt: at, status: "completed", ...item } }));
    const { messages, workLog, activeTurn } = transcript({ thread, runs: [run], visibleTurnItems,
      turnItems: items, runtimeRequests: [], messages: [] }, "host");
    const all = withWorkLog(messages, workLog);
    const result = foldWork(all, open);
    return activeTurn ? buildTimelineRows(result, all, open, activeTurn) : result;
  };
  const [clock, first] = rows();
  assert.equal(clock.createdAt, at);
  assert.equal(first.steps, 1);
  assert.equal(first.entry.label, "python3");
  const open = new Set([first.id]);
  const tool = rows(open)[2].entries[0];
  open.add(tool.id);
  items[0].status = "completed";
  items.push({ type: "todo_list" }, { type: "reasoning", text: "Checking files" },
    { type: "dynamic_tool", toolName: "check" });
  assert.deepEqual(rows().map(row => row.kind), ["working", "work-live"]);
  assert.equal(rows()[1].summary.label, "Checking files");
  assert.equal(rows(open)[1].expanded, true);
  items[2].text = "password";
  assert.equal(rows()[1].summary, undefined);
  items.push({ type: "assistant_message", messageId: "progress", phase: "commentary", text: "Checking" },
    { type: "compaction" },
    { type: "command_execution", input: "cat missing", exitCode: 1 });
  const [, summary, progress, failure] = rows();
  assert.equal(summary.divider.steps, 4);
  assert.equal(progress.text, "Checking");
  assert.equal(failure.entries[0].exitCode, 1);
  items.push({ type: "assistant_message", messageId: "answer", phase: "final_answer", text: "Done" });
  run.status = "completed";
  run.completedAt = "2026-01-01T00:00:03Z";
  assert.equal(rows(open)[1].entries[0].id, tool.id);
  assert.equal(rows(open).at(-1).forkRunId, run.id);
  open.delete(first.id);
  assert.deepEqual(rows(open).map(row => row.divider?.seconds ?? row.entries?.[0].exitCode ?? row.text), [3, 1, "Done"]);
});

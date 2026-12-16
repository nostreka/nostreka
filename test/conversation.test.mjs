// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { foldWork } from "../client/view/details.js";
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

// A final answer used to hide a manually opened tool when the outer turn folded.
test("a completed turn keeps inspected work open and failures outside the fold", () => {
  const group = { entries: [{ id: "cmd" }], fold: { id: "turn" } };
  const failure = { entries: [{ id: "failed" }] };
  const rows = [group, failure];
  assert.deepEqual(foldWork(rows, new Set()).slice(1), [failure]);
  assert.deepEqual(foldWork(rows, new Set(["cmd:stage"])).slice(1), rows);
  assert.deepEqual(foldWork(rows, new Set(["cmd:stage", "turn:closed"])).slice(1), [failure]);
});

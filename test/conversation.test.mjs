// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { foldWork } from "../client/view/details.js";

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

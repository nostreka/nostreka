// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { rewindTargets, transcript } from "../build/seszat/client/transcript.mjs";
import { withWorkLog } from "../client/view/details.js";
import { buildTimelineRows } from "../client/t3/timelineRows.js";
import { summarizeToolGroup } from "../client/t3/presentation.js";
import { linkedFile } from "../client/view/file-links.js";

// Links and plain-text fallbacks must not expose credentials embedded in a repository URL.
test("repository addresses hide credentials and link only clean HTTP(S) URLs", async () => {
  const { repositoryAddress } = await import("../client/view/guidance-data.js");
  for (const url of ["https://example.com/rules", "http://localhost:3000/skills"])
    assert.equal(repositoryAddress(url).href, url);
  for (const url of ["javascript:alert(1)", "git@host:rules.git", "file:///tmp", "/tmp/rules", "https://", "http:///x"])
    assert.equal(repositoryAddress(url).href, undefined);
  for (const scheme of ["http", "https", "ssh"])
    assert.deepEqual(repositoryAddress(scheme + "://example:placeholder@host/rules"),
      { text: scheme + "://host/rules", invalidCredentials: true });
  assert.deepEqual(repositoryAddress("ssh://git@host/rules"), { text: "ssh://host/rules", invalidCredentials: false });
  assert.equal(repositoryAddress("https://example@host/rules").invalidCredentials, true);
});

// Changing the recipient must not let a local-only entry leave its source computer.
test("guidance sharing respects the selected agent’s host", async () => {
  const { shareableWith } = await import("../client/view/guidance-data.js");
  const entry = { sourceKind: "repo", repoScope: "local", sourceHostEnvironmentId: "home" };
  const other = { environmentId: "work" };
  assert.equal(shareableWith(entry, { environmentId: "home" }), true);
  assert.equal(shareableWith(entry, other), false);
  assert.equal(shareableWith({ ...entry, repoScope: "sync" }, other), true);
  assert.equal(shareableWith({ sourceKind: "native" }, other), true);
});

// A local-only home override must not hide the lower layer active on another computer.
test("work preview uses the effective entry and provenance of the work host", async () => {
  const { activeEntries, previewEntries } = await import("../client/view/guidance-data.js");
  const bundled = { id: "default", kind: "instruction", name: "Review", sourceKind: "bundled", instructions: "Review every diff." };
  const home = { ...bundled, id: "home", sourceKind: "repo", repoScope: "local", instructions: "Home only." };
  const why = { role: "work", deliveryMode: "always", sourceKind: "bundled" };
  const data = { entries: [home], workPreview: { entries: [bundled], activeIds: [bundled.id], why: { [bundled.id]: why } } };
  assert.deepEqual(previewEntries(data, false, activeEntries(data, false)), [{ ...bundled, why }]);
  assert.deepEqual(activeEntries({ entries: [home], workPreview: { activeIds: [home.id] } }, false), [home]);
});

// A dual-role skill delivered as a rule must keep its explanation and text before unlock.
test("guidance preview matches provenance by delivery mode", async () => {
  const { contactSnapshot, previewEntries } = await import("../client/view/guidance-data.js");
  const why = { role: "work", deliveryMode: "always", sourceKind: "repo", matchedHost: "work" };
  const row = { name: "Review", instructions: "Review every diff." };
  const data = contactSnapshot({ preview: JSON.stringify({ instructions: [row], skills: [] }),
    entries: [{ kind: "skill", name: row.name, active: true, why }] });
  assert.equal(data.entries[0].instructions, row.instructions);
  assert.deepEqual(previewEntries(data, false, data.entries), [{ ...row, why }]);
});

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
  assert.deepEqual(messages[0].answers, [{ question: "Color?", answer: "Red", fileIds: [file.id] }]);
  assert.equal(messages[0].files[0].ref.messageId, message.messageId);
  assert.equal(messages[0].files[0].id, file.id);
  projection.visibleTurnItems.shift();
  assert.doesNotMatch(transcript(projection, "host").messages[0].text, /userdata/);
  // A synchronous reply still needs its sender ID without changing its navigation target.
  projection.visibleTurnItems = [{ sourceThreadId: thread.id, sourceItemId: "question-item", item: { ...question, updatedAt: at } }];
  const [reply] = transcript(projection, "host").messages;
  assert.equal(reply.id, "question-item");
  assert.equal(reply.answerMessageId, message.messageId);
});

// A matter check the home sends to Tet must never show as the person's message.
test("a matter check stays out of the visible conversation and Tet's reply stays", () => {
  const thread = { id: "tet", modelSelection: { model: "test" } };
  const items = [{ type: "user_message", messageId: "tet-event:check", text: "[Matter check from the home, not a message from the person]" },
    { type: "assistant_message", messageId: "reply", text: "Pomocnik nie uwzględnił nowego adresu, poprawiam to." }];
  const projection = { thread, runs: [], runtimeRequests: [], messages: [], turnItems: items,
    visibleTurnItems: items.map(item => ({ sourceThreadId: thread.id, item: { ...item, updatedAt: "2026-01-01T00:00:00Z" } })) };
  assert.deepEqual(transcript(projection, "home").messages.map(m => m.id), ["reply"]);
});

// A command left running after the turn made the thread look idle, with no way to stop it.
test("work left running after a turn stays visible until a new turn starts", () => {
  const thread = { id: "local", modelSelection: { model: "test" } };
  const runs = [{ id: "done", threadId: thread.id, status: "completed" }];
  const view = () => transcript({ thread, runs, runtimeRequests: [], messages: [], turnItems: [], visibleTurnItems: [],
    providerThreads: [{ appThreadId: thread.id, pendingBackgroundTasks: [{ taskId: "ci", kind: "command", description: "Wait for CI" }] },
      { appThreadId: "helper", pendingBackgroundTasks: [{ taskId: "other", description: "Other" }] }] }, "host");
  assert.equal(view().running, false);
  assert.deepEqual(view().backgroundWork, { description: undefined }, "command arguments stay private");
  runs.push({ id: "next", threadId: thread.id, status: "running" });
  assert.equal(view().backgroundWork, undefined);
});

// Opening the live tail must not expand earlier tools or the settled turn.
test("commentary separates work groups and the live group keeps its own disclosure", () => {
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
    return buildTimelineRows(all, open, activeTurn);
  };
  const [clock, first] = rows();
  assert.equal(clock.createdAt, at);
  assert.equal(first.entry.label, "python3 file");
  items[0].status = "completed";
  items.push({ type: "command_execution", input: "git diff" },
    { type: "assistant_message", messageId: "progress", phase: "commentary", text: "Checking" },
    { type: "reasoning", text: "Checking token usage" }, { type: "dynamic_tool", toolName: "check", status: "running" });
  const [, earlier, progress, live] = rows();
  assert.equal(earlier.id, first.id);
  assert.equal(earlier.kind, "work-toggle");
  assert.equal(summarizeToolGroup(earlier.entries, (_, pl) => pl).label, "Wykonano 2 polecenia");
  assert.equal(progress.text, "Checking");
  assert.equal(live.thought.label, "Checking token usage");
  assert.equal(live.entry.label, "check");
  const open = new Set([live.id]);
  assert.equal(rows(open)[1].expanded, false);
  assert.deepEqual(rows(open)[4].entries, live.entries);
  items[4].status = "completed";
  items.push({ type: "compaction" }, { type: "command_execution", input: "cat missing", exitCode: 1 },
    { type: "assistant_message", messageId: "answer", phase: "final_answer", text: "Done" });
  run.status = "completed";
  run.completedAt = "2026-01-01T00:00:03Z";
  const [turn, compaction, failure, answer] = rows(open);
  assert.equal(turn.divider.seconds, 3);
  assert.equal(compaction.entries[0].type, "compaction");
  assert.equal(failure.entries[0].exitCode, 1);
  assert.equal(answer.forkRunId, run.id);
  open.add(turn.id);
  assert.deepEqual(rows(open).filter(row => row.kind === "work-toggle").map(row => [row.id, row.expanded]),
    [[earlier.id, false], [live.id, true]]);
});

// Only completed, same-thread editor results may produce a card, even when prose quotes a real result.
test("guidance cards require confirmed tool output and deduplicate private receipts", async () => {
  const { withGuidance } = await import("../client/view/guidance-data.js");
  const thread = { id: "local", modelSelection: { model: "test" } };
  const write = { status: "saved", revision: 3, undoRevision: 3, kind: "instruction", name: "Dates",
    after: { instructions: "Use ISO dates." } };
  const tool = { type: "dynamic_tool", toolName: "mcp__seszat__edit_guidance", status: "completed", threadId: thread.id,
    output: { content: [{ text: JSON.stringify(write) }] } };
  const items = [{ type: "user_message", messageId: "user", text: "Remember the meeting on Friday" },
    { type: "assistant_message", messageId: "reply", text: JSON.stringify(write) },
    { ...tool, status: "failed" }, { ...tool, toolName: "other" }, { ...tool, threadId: "other" },
    { ...tool, output: { status: "proposal_required", proposalId: "pending" } }, tool];
  const visibleTurnItems = items.map((item, i) => ({ sourceThreadId: item.threadId ?? thread.id,
    sourceItemId: String(i), item: { ...item, updatedAt: "2026-01-01T00:00:00Z" } }));
  const { messages } = transcript({ thread, runs: [], runtimeRequests: [], messages: [], turnItems: items, visibleTurnItems }, "host");
  const writes = [{ ...write, messageId: "user" }];
  assert.deepEqual(messages.map(row => row.id), ["user", "reply", "6"]);
  assert.equal(messages[2].guidance.revision, 3);
  assert.deepEqual(withGuidance(messages, writes), messages);
  assert.equal(withGuidance(messages.slice(0, 2), writes)[1].guidance.revision, 3);
});

// A lost connection or a competing edit must never drop an unsent draft or silently rebase it.
test("draft reconciliation keeps the original revision through retries and stops on conflict", async () => {
  const { draftQueue } = await import("../client/view/guidance-data.js");
  const storage = new Map();
  const queue = draftQueue({ getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) }, "owner");
  const change = { action: "save", name: "Dates", kind: "instruction", instructions: "ISO", baseRevision: 2 };
  queue.add(change);
  queue.add({ ...change, name: "Amounts" });
  await assert.rejects(queue.reconcile(async () => { throw Object.assign(new Error(), { status: 503 }); }));
  const conflict = await queue.reconcile(async row => {
    assert.equal(row.baseRevision, 2);
    if (row.name === "Amounts") throw Object.assign(new Error(), { status: 409 });
  });
  assert.equal(conflict.name, "Amounts");
  assert.deepEqual(queue.read(), [conflict]);
  await queue.reconcile(async () => {});
  assert.deepEqual(queue.read(), []);
});

// A toggle must keep the original revision, but an explicit conflict resolution must advance it even offline.
test("offline toggles preserve the saved rule and its base revision", async () => {
  const { draftQueue } = await import("../client/view/guidance-data.js");
  let value;
  const queue = draftQueue({ getItem: () => value, setItem: (_, next) => { value = next; },
    removeItem: () => { value = null; } }, "owner");
  const rule = { kind: "instruction", name: "Dates", forRoles: { tet: "skill", work: false } };
  queue.add({ ...rule, action: "save", instructions: "ISO", baseRevision: 2 });
  queue.add({ ...rule, action: "disable", baseRevision: 3 });
  const conflict = await queue.reconcile(async edit => {
    assert.equal(edit.baseRevision, 2);
    assert.equal(edit.instructions, "ISO");
    assert.equal(edit.enabled, false);
    throw Object.assign(new Error(), { status: 409 });
  });
  queue.add({ ...conflict, baseRevision: 4 });
  const sent = [];
  await queue.reconcile(async edit => sent.push(edit));
  assert.deepEqual(sent, [{ ...rule, action: "save", instructions: "ISO", enabled: false,
    purpose: undefined, files: undefined, baseRevision: 4 }]);
});

// The engine's raw error used to look like Tet's reply, and only the last failed turn may send the person's message again.
test("a failed Tet turn is marked with its cause and offers only the last message again", () => {
  const thread = { id: "tet", applicationAgent: { agentId: "tet" }, modelSelection: { model: "test" } };
  const at = "2026-01-01T00:00:00Z";
  const turn = n => ({
    run: { id: "run-" + n, threadId: "tet", status: "failed", userMessageId: "ask-" + n },
    items: [{ type: "user_message", messageId: "ask-" + n, text: "Hi", attachments: [] },
      { type: "error", status: "failed", failure: { class: "usage_limit", message: "Raw " + n, code: null, resetAt: at } }]
      .map((item, i) => ({ sourceThreadId: "tet", sourceItemId: `item-${n}-${i}`, item: { ...item, threadId: "tet", runId: "run-" + n, updatedAt: at } })),
  });
  const turns = [turn(1), turn(2)];
  const show = (extra = [], target = thread) => {
    const visibleTurnItems = turns.flatMap(t => t.items);
    return transcript({ thread: target, runs: [...turns.map(t => t.run), ...extra], messages: [], runtimeRequests: [],
      visibleTurnItems, turnItems: visibleTurnItems.map(row => row.item) }, "home").messages.filter(m => m.role === "system");
  };
  const error = { runId: "run-1", cause: "usage_limit", resetAt: at };
  assert.deepEqual(show().map(m => [m.text, m.error]),
    [["Raw 1", error], ["Raw 2", { ...error, runId: "run-2", retryMessageId: "ask-2" }]]);
  assert.equal(show([{ id: "run-3", threadId: "tet", status: "running", userMessageId: "ask-3" }])[1].error.retryMessageId, undefined);
  assert.equal(show([], { ...thread, applicationAgent: undefined })[1].error, undefined);
});

// Rewinding a second time must skip discarded turns without crossing another person's prompt.
test("edit targets use the preceding surviving turn and only the sender's own prompts", () => {
  const runs = [1, 2, 3].map(ordinal => ({ id: `run${ordinal}`, ordinal, threadId: "thread", providerThreadId: "provider",
    userMessageId: `msg${ordinal}`, activeAttemptId: `attempt${ordinal}`, status: ordinal === 2 ? "rolled_back" : "completed" }));
  const projection = { thread: { id: "thread", activeProviderThreadId: "provider" }, runs,
    messages: runs.map(r => ({ id: r.userMessageId, threadId: "thread", role: "user", createdBy: "user",
      senderSubject: r.ordinal === 1 ? "other" : "me" })),
    providerThreads: [{ id: "provider", providerSessionId: "session" }],
    providerSessions: [{ id: "session", capabilities: { threads: { canRollbackThread: true },
      checkpointing: { providerRollbackReturnsSnapshot: true, providerCanRollbackConversation: true } } }],
    providerTurns: [{ providerThreadId: "provider", runAttemptId: "attempt1" }],
    checkpointScopes: [{ id: "root", threadId: "thread", kind: "root_run" }],
    checkpoints: [0, 1, 2].map(n => ({ id: `cp${n}`, scopeId: "root", status: "ready", ordinalWithinScope: n, appRunOrdinal: n })) };
  assert.deepEqual([...rewindTargets(projection, "me")], [["msg3", { runId: "run3", latestRunId: "run3",
    checkpointId: "cp1", scopeId: "root", files: false }]]);
  projection.thread.activeRunId = "new";
  assert.equal(rewindTargets(projection, "me").size, 0);
});

// A message held after a restart kept its thread busy for a day, with nothing to stop and no way to send it.
test("a held message leaves the thread idle and stays in the owner's queue", () => {
  const thread = { id: "thread", modelSelection: { model: "test" } };
  const message = { id: "ask", threadId: "thread", role: "user", createdBy: "user", text: "Hi", attachments: [],
    createdAt: "2026-01-01T00:00:00Z" };
  const show = (queueHeld, subject) => transcript({ thread, messages: [message], runtimeRequests: [], visibleTurnItems: [], turnItems: [],
    runs: [{ id: "run", threadId: "thread", status: "queued", userMessageId: "ask", queueHeld }] }, "home", subject);
  const held = show(true, null), queued = show(undefined, null);
  assert.deepEqual([held.running, held.activity, held.messages[0].queuedRunId, held.messages[0].held], [false, undefined, "run", true]);
  assert.deepEqual([queued.running, queued.activity, queued.messages[0].queuedRunId, queued.messages[0].held], [true, "queued", "run", undefined]);
  assert.equal(show(true, "guest").messages[0].queuedRunId, undefined);
});

// A message sent into a running turn stood in the conversation at once and jumped down when the agent read it.
test("an unread message waits by the composer, ahead of the queue, until the agent reads it", () => {
  const thread = { id: "thread", modelSelection: { model: "test" } };
  const at = second => `2026-01-01T00:00:0${second}Z`;
  const sent = (id, second, runId, inputIntent, status, ordinal, extra) => ({ id: "item-" + id, messageId: id, type: "user_message",
    threadId: "thread", runId, ordinal, text: id, attachments: [], createdBy: "user", creationSource: "web",
    startedAt: at(second), updatedAt: at(second), inputIntent, status, ...extra });
  const reply = { id: "item-reply", messageId: "reply", type: "assistant_message", threadId: "thread", runId: "work", ordinal: 3,
    text: "Reply", attachments: [], startedAt: at(4), updatedAt: at(4), status: "completed", streaming: false };
  const show = ({ steer = "pending", run = "running", visible = true, later = [], extra, arrived = true } = {}) => {
    const items = [sent("ask", 1, "work", "turn_start", "completed", 1), reply,
      sent("second", 3, "work", "steer", steer, steer === "pending" ? 2.5 : 5, extra), sent("first", 2, "work", "steer", steer, steer === "pending" ? 2 : 4, extra)]
      .sort((a, b) => a.ordinal - b.ordinal);
    const messages = [...items.map(item => ({ id: item.messageId, threadId: "thread", role: item === reply ? "assistant" : "user", text: item.text,
      attachments: [], createdBy: item.createdBy ?? "assistant", createdAt: item.startedAt })),
      { id: "queued", threadId: "thread", role: "user", createdBy: "user", text: "queued", attachments: [], createdAt: at(1) }];
    if (!arrived) messages.push({ ...messages[0], id: "third", text: "third", runId: "work", createdAt: at(6) });
    const view = transcript({ thread, messages, runtimeRequests: [], turnItems: items,
      visibleTurnItems: items.filter(item => visible || item.status !== "pending").map(item => ({ item, sourceThreadId: "thread", sourceItemId: item.id, visibility: "local" })),
      runs: [{ id: "work", ordinal: 1, threadId: "thread", status: run, userMessageId: "ask", startedAt: at(1) }, ...later,
        { id: "next", ordinal: 9, threadId: "thread", status: "queued", userMessageId: "queued" }] }, "home", null);
    const waiting = view.messages.filter(m => m.waitsForAgent);
    assert.ok(waiting.every(m => !m.queuedRunId && !m.promoteToRunId && !m.rewind && !m.retryRunId));
    return [view.messages.filter(m => !m.waitsForAgent && !m.queuedRunId).map(m => m.id), waiting.map(m => m.id)];
  };
  const waits = [["ask", "reply"], ["first", "second"]];
  assert.deepEqual(show(), waits);
  // A long wait pushes the message out of the loaded history.
  assert.deepEqual(show({ visible: false }), waits);
  // A message can come one update before its item. It must not flash in the conversation.
  assert.deepEqual(show({ arrived: false }), waits);
  // The run ended; the host has yet to send the message on or say that Stop dropped it.
  for (const run of ["completed", "interrupted", "failed"]) assert.deepEqual(show({ run }), waits);
  assert.deepEqual(show({ steer: "completed" }), [["ask", "reply", "first", "second"], []]);
  assert.deepEqual(show({ steer: "cancelled", run: "interrupted" }), [["ask", "reply", "first", "second"], []]);
  // It never waits for ever: once the thread went on, it is history.
  const later = [{ id: "later", ordinal: 2, threadId: "thread", status: "completed", userMessageId: "x", startedAt: at(5) }];
  assert.deepEqual(show({ run: "failed", later }), [["ask", "first", "second", "reply"], []]);
  // Another agent's message keeps its place in the conversation.
  assert.deepEqual(show({ extra: { createdBy: "agent" } }), [["ask", "first", "second", "reply"], []]);
});

test("Send now targets the active provider turn and never skips compaction", () => {
  const thread = { id: "thread", modelSelection: { model: "test" } };
  const active = { id: "run", threadId: thread.id, status: "running", activeAttemptId: "attempt", rootNodeId: "root", userMessageId: "ask" };
  const queued = { id: "next", threadId: thread.id, status: "queued", userMessageId: "later" };
  const prompt = { id: "ask", threadId: thread.id, role: "user", createdBy: "user", text: "Hi", attachments: [],
    createdAt: "2026-01-01T00:00:00Z" };
  const turn = { id: "turn", nodeId: "root", runAttemptId: active.activeAttemptId, status: "running" };
  const turns = { supportsActiveSteering: true };
  const projection = { thread, runs: [active, queued], messages: [prompt, { ...prompt, id: "later", text: "Update" }],
    runtimeRequests: [], visibleTurnItems: [], turnItems: [], providerTurns: [turn],
    providerSessions: [{ id: "session", capabilities: { turns } }] };
  const target = subject => transcript(projection, "home", subject).messages.find(m => m.id === "later")?.promoteToRunId;
  assert.equal(target(), "run");
  assert.equal(target("guest"), undefined);
  turns.supportsActiveSteering = false;
  assert.equal(target(), undefined);
  Object.assign(turns, { supportsInterrupt: true, supportsSteeringByInterruptRestart: true });
  assert.equal(target(), "run");
  turn.inputAccepted = false;
  assert.equal(target(), undefined);
  turn.inputAccepted = true;
  projection.turnItems.push({ type: "compaction", status: "running", runId: active.id, providerTurnId: "other" });
  assert.equal(target(), "run");
  projection.turnItems[0].providerTurnId = turn.id;
  assert.equal(target(), undefined);
  projection.turnItems[0].status = "completed";
  assert.equal(target(), "run");
  prompt.text = "/compact";
  assert.equal(target(), undefined);
  active.status = "starting";
  assert.equal(target(), undefined);
  prompt.text = "Hi";
  assert.equal(target(), "run");
  queued.freshContext = true;
  assert.equal(target(), undefined);
});

test("a rejected promotion keeps the original queue entry and a stale click cannot target another turn", async t => {
  const { workspace } = await import("../build/seszat/client/workspace.mjs");
  const thread = { id: "thread" }, environmentId = "home", commands = [];
  const host = { environmentId, ready: true, generation: 1, controller: new AbortController(), projects: [],
    threads: new Map([[thread.id, thread]]), config: { environment: { capabilities: {} }, providers: [], settings: {} },
    client: { threads: { async dispatch(command) { commands.push(command); throw new Error("Rejected"); } } } };
  let update;
  const app = workspace({ hosts: new Map([[environmentId, host]]), native: true, emit() {},
    followThread(_, threadId, focus, handle) {
      update = handle;
      return { threadId, stop() {}, promptSuggestion() {}, projection: () => ({ thread, runs: [] }) };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId, threadId: thread.id });
  const row = { id: "later", ref: { environmentId, threadId: thread.id }, queuedRunId: "queued", promoteToRunId: "active",
    files: [{ id: "file", name: "notes.txt" }] };
  const messages = [{ ...row, id: "first", queuedRunId: "first-run", files: [] }, row];
  const original = structuredClone(messages);
  update({ messages });
  const send = activeRunId => app.call("view", "promoteQueued", { messageId: row.id, targetRunId: "queued", activeRunId });
  await assert.rejects(send("previous"), { status: 409 });
  await assert.rejects(send("active"), /Rejected/);
  assert.deepEqual(commands, [{ type: "queued-message.promote-to-steer", commandId: commands[0].commandId,
    threadId: thread.id, queuedRunId: "queued", targetRunId: "active" }]);
  assert.deepEqual(messages, original);
});

// A steer carries no model, so the choice has to reach the thread before it.
test("steering an Auto turn keeps the model only when the person picked it", async t => {
  const { workspace } = await import("../build/seszat/client/workspace.mjs");
  const environmentId = "home", modelSelection = { instanceId: "codex", model: "astra" };
  const thread = { id: "thread", projectId: null, runtimeMode: "full-access", modelSelection, autoModelTier: "standard" };
  const calls = [];
  const config = { environment: { capabilities: {} },
    settings: { defaultRuntimeMode: "full-access", providerInstances: { codex: { driver: "codex", enabled: true } } },
    providers: [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
      auth: { status: "authenticated" }, models: [{ slug: "astra", name: "Astra" }] }] };
  const host = { environmentId, ready: true, operate: true, generation: 1, controller: new AbortController(), projects: [],
    threads: new Map([[thread.id, thread]]), config, client: { getConfig: async () => config, threads: {
      async setModelSelection(id, model) { calls.push(["pick", id, model]); },
      async send(id, { delivery, modelSelection }) { calls.push([delivery, id, modelSelection]); } } } };
  let update, state;
  const app = workspace({ hosts: new Map([[environmentId, host]]), native: async () => {}, emit(type, { update } = {}) { if (type === "view" && update.state) state = { ...state, ...update.state }; },
    followThread(_, threadId, focus, handle) {
      update = handle;
      return { threadId, stop() {}, promptSuggestion() {},
        projection: () => ({ thread, runs: [{ id: "run", threadId, status: "running" }] }) };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId, threadId: thread.id });
  update({ messages: [], projectId: null, modelSelection, activeModel: modelSelection, running: true, activeRunId: "run", steerRunId: "run" });
  const steer = text => app.call("view", "send", { text, targetRunId: "run" });
  await steer("Also check the dates");
  assert.deepEqual(calls.splice(0), [["steer", thread.id, undefined]]);
  await app.call("view", "chooseModel", { id: state.modelOptions[0].id });
  await steer("And the prices");
  assert.deepEqual(calls, [["pick", thread.id, modelSelection], ["steer", thread.id, undefined]]);
});

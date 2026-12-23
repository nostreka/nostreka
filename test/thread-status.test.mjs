// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { threadStatus } from "../build/seszat/client/thread-status.mjs";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

const at = minute => new Date(Date.UTC(2099, 0, 1, 0, minute)).toISOString();

function projection(resetAt = at(60)) {
  return {
    thread: { id: "main", title: "Main", modelSelection: { instanceId: "codex", model: "test" }, activeProviderThreadId: "now" },
    runs: [{ id: "run", threadId: "main", rootNodeId: "root", status: "failed", userMessageId: "ask",
      requestedAt: at(0), startedAt: at(0), completedAt: at(5) }],
    turnItems: [{ id: "limit", threadId: "main", runId: "run", nodeId: "root", type: "error", status: "failed", updatedAt: at(5),
      failure: { class: "usage_limit", message: "Limit reached.", resetAt } }],
    attempts: [], providerTurns: [], providerThreads: [{ id: "now", appThreadId: "main", updatedAt: at(1) }],
    messages: [{ id: "ask", threadId: "main", role: "user", createdBy: "user", text: "Go", attachments: [], createdAt: at(0) }],
    visibleTurnItems: [], runtimeRequests: [], subagents: [], checkpoints: [],
  };
}

// Catches a limit that offers to resume without a renewal time, a control that names another run or time than Seszat
// expects, and a goal control the provider refuses.
test("limit and goal controls reach the host only where it accepts them", async t => {
  assert.equal(threadStatus(projection(null)).limit, undefined);
  assert.equal(threadStatus(projection(at(3))).limit, undefined);
  const source = projection();
  source.providerThreads[0].goal = { objective: "Ship it", status: "paused" };
  const provider = { instanceId: "codex", driver: "claudeAgent", slashCommands: [{ name: "compact" }] };
  const calls = [];
  const threads = { dispatch: async ({ commandId, ...command }) => { calls.push(command); },
    get: async () => source, send: async (id, { text, freshContext }) => { calls.push([id, text, freshContext]); } };
  const host = { ready: true, environmentId: "laptop", name: "Laptop", generation: 1, url: "http://127.0.0.1:1",
    projects: [], controller: new AbortController(), pools: null, client: { threads },
    config: { settings: {}, providers: [provider], environment: { capabilities: { freshContext: true } } },
    threads: new Map([["main", { id: "main", title: "Main" }]]) };
  const shown = Promise.withResolvers();
  const app = workspace({ hosts: new Map([["laptop", host]]),
    emit(type, { update }) { if (type === "view" && update.state?.limit) shown.resolve(update.state); },
    followThread(_, threadId, focus, update) {
      setTimeout(() => update({ ...transcript(source, "laptop"), ...threadStatus(source) }));
      return { threadId, stop() {}, projection: () => source };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "laptop", threadId: "main" });
  const { limit, goal, commands } = await shown.promise;
  assert.deepEqual(commands, { compact: true, clear: true, goal: true });
  assert.deepEqual([goal.canPause, goal.canResume, goal.canClear], [false, false, true]);
  await app.call("view", "limitRecovery", { ...limit, autoResume: true });
  await assert.rejects(app.call("view", "limitRecovery", { ...limit, runId: "old", snooze: true }), { status: 409 });
  await assert.rejects(app.call("view", "threadCommand", { command: "/goal resume" }), { status: 409 });
  await app.call("view", "threadCommand", { command: "/goal clear" });
  assert.deepEqual(calls, [
    { type: "thread.metadata.update", threadId: "main", limitRecovery: { runId: "run", resetAt: at(60), autoResume: true } },
    ["main", "/goal clear", undefined],
  ]);
});

// Catches a meter that still counts what a compaction, a rewind or a new session removed from the context.
test("context counts only what the current session still holds", () => {
  const source = projection();
  source.providerThreads.push({ id: "old", appThreadId: "main", updatedAt: at(9) });
  source.runs.unshift({ id: "undone", threadId: "main", status: "rolled_back" });
  source.attempts = [{ id: "undone-try", runId: "undone" }];
  const turn = (providerThreadId, usedTokens, minute, runAttemptId = null) =>
    ({ providerThreadId, runAttemptId, tokenUsage: { usedTokens, maxTokens: 1000, updatedAt: at(minute) } });
  source.providerTurns = [turn("now", 920, 2), turn("old", 500, 8), turn("now", 700, 7, "undone-try")];
  assert.deepEqual(threadStatus(source).context, { used: 920, max: 1000, nearlyFull: true });
  source.turnItems.push({ type: "compaction", status: "completed", completedAt: at(4), afterTokenCount: 100 });
  assert.deepEqual(threadStatus(source).context, { used: 100, max: 1000, nearlyFull: false });
});

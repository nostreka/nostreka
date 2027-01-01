// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { scheduledTasks } from "../build/seszat/client/scheduled-tasks.mjs";

const base = { projectId: "project", threadId: "thread", threadMode: "continue", prompt: "Check", enabled: true,
  workspaceStrategy: { type: "root" }, modelSelection: { instanceId: "auto", model: "auto", complexity: "standard" },
  runtimeMode: "auto", interactionMode: "default", creationSource: "mcp", ownerSubject: null,
  nextRunAt: null, lastRunAt: null, lastRunStatus: "never", lastRunError: null, runCount: 0 };
const hook = { ...base, id: "hook", title: "Hook",
  schedule: { type: "webhook", signature: { header: "x-signature", encoding: "hex", prefix: "" } },
  webhook: { path: "/hooks/address", url: "https://host.invalid/hooks/address", hasSecret: true } };

function host(tasks, person) {
  const calls = [];
  return { calls, name: "Host", person, controller: new AbortController(), client: {
    async *subscribe(method, input) { calls.push([method, input]); yield { tasks, timeZone: "UTC" }; },
    async rpc(method, input) { calls.push([method, input]); return { task: hook }; },
  } };
}

// A list or an action's reply that carries the webhook address would let any reader start the agent.
// An edit that misses a field would silently reset the model, project or source of the task.
test("clients never receive a webhook address and an edit keeps the rest of the task", async () => {
  const target = host([hook]);
  const listed = await scheduledTasks(target, { op: "list" });
  const edited = await scheduledTasks(target, { op: "edit", id: "hook", title: "Renamed", background: true });
  assert.equal(listed.tasks[0].title, "Hook");
  assert.equal(listed.tasks[0].background, undefined);
  assert.doesNotMatch(JSON.stringify([listed, edited]), /address|signature|hasSecret/);
  const { projectId, prompt, enabled, workspaceStrategy, modelSelection, runtimeMode, interactionMode, creationSource } = base;
  assert.deepEqual(target.calls.at(-1), ["scheduledTasks.upsert", { id: "hook", requireExisting: true, title: "Renamed",
    schedule: hook.schedule, projectId, prompt, enabled, workspaceStrategy, modelSelection, runtimeMode, interactionMode, creationSource }]);
  assert(target.calls.filter(([method]) => method === "scheduledTasks.subscribe").every(([, input]) => !input.includeSignals));
});

test("the schedule editor can turn background runs on and off without changing the schedule", async () => {
  for (const background of [undefined, true]) {
    const target = host([{ ...hook, background }]);
    target.config = { environment: { capabilities: { scheduledTaskBackground: true } } };
    assert.equal((await scheduledTasks(target, { op: "list" })).tasks[0].background, !!background);
    await scheduledTasks(target, { op: "edit", id: hook.id, title: hook.title, background: !background });
    const [method, input] = target.calls.at(-1);
    assert.equal(method, "scheduledTasks.upsert");
    assert.equal(input.background, !background);
    assert.deepEqual(input.schedule, hook.schedule);
  }
});

test("opening the last background run does not bind the next one to it", async () => {
  const target = host([{ ...hook, threadMode: "new_thread", threadId: null, background: true, lastRunThreadId: "last" }]);
  target.config = { environment: { capabilities: { scheduledTaskBackground: true } } };
  const [task] = (await scheduledTasks(target, { op: "list" })).tasks;
  assert.equal(task.lastRunThreadId, "last");
  assert.equal(task.threadId, null);
  await scheduledTasks(target, { op: "edit", id: task.id, title: "Next" });
  assert.equal(target.calls.at(-1)[1].threadId, undefined);
});

// On a shared computer the engine lists everyone's tasks. A guest must not read or change another person's.
test("a person on a shared computer only reaches their own tasks", async () => {
  const guest = { subject: "guest", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const target = host([hook, { ...hook, id: "own", ownerSubject: "guest" }], guest);
  assert.deepEqual((await scheduledTasks(target, { op: "list" })).tasks.map(task => task.id), ["own"]);
  await assert.rejects(scheduledTasks(target, { op: "delete", id: "hook" }), { status: 404 });
  assert(target.calls.every(([method]) => method === "scheduledTasks.subscribe"));
});

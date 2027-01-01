// SPDX-License-Identifier: MPL-2.0
import { reportedScheduledRunStatus, WS_METHODS } from "@seszat/contracts";
import { viewer } from "./hosts.mjs";
import { fail, granted } from "../shared/seszat.mjs";

const deliveryLimit = 10;

// A webhook's address starts agents. It stays on the host with its signature settings.
function row({ id, title, prompt, enabled, schedule, threadId, nextRunAt, lastRunAt, lastRunError, blockedByPolicy, ...task }, supportsBackground) {
  return { id, title, prompt, enabled, ...(supportsBackground && { background: task.background === true }),
    threadId, ...(task.lastRunThreadId && { lastRunThreadId: task.lastRunThreadId }), nextRunAt, lastRunAt, lastRunError, blockedByPolicy,
    schedule: schedule.type === "webhook" ? { type: "webhook" } : schedule,
    status: reportedScheduledRunStatus(task) };
}

// Conversation access is enough. Tet's reminders and recurring work are signals, which the
// engine lists only on request, so they stay in Tet.
export async function scheduledTasks(host, { op, id, ...params }, cancel) {
  const signal = AbortSignal.any([host.controller.signal, AbortSignal.timeout(op === "list" ? 15_000 : 60_000), ...(cancel ? [cancel] : [])]);
  const rpc = (method, input) => host.client.rpc(method, input, signal);

  async function read() {
    for await (const { tasks, timeZone } of host.client.subscribe(WS_METHODS.scheduledTasksSubscribe, {}, { signal })) {
      const person = viewer(host);
      return { timeZone, tasks: tasks.filter(task => !person || task.ownerSubject === person) };
    }
    signal.throwIfAborted();
    fail(503, host.name + " is offline.");
  }

  async function run() {
    const { tasks, timeZone } = await read();
    const supportsBackground = host.config?.environment.capabilities.scheduledTaskBackground === true;
    if (op === "list") return { timeZone, tasks: tasks.map(task => row(task, supportsBackground)) };
    const task = tasks.find(task => task.id === id);
    if (!task) fail(404, "This task no longer exists.");
    switch (op) {
      case "enable": return rpc(WS_METHODS.scheduledTasksSetEnabled, { id, enabled: params.enabled });
      case "run": return rpc(WS_METHODS.scheduledTasksRunNow, { id });
      case "delete": return rpc(WS_METHODS.scheduledTasksDelete, { id });
      case "edit": {
        const { prompt, enabled, projectId, workspaceStrategy, modelSelection, runtimeMode, interactionMode, creationSource } = task;
        const { title, schedule = task.schedule } = params;
        if (schedule.type !== task.schedule.type) fail(409, "This task changed. Refresh before saving.");
        // Fields left out keep what the host stores, including the thread, the webhook secret and the gate script.
        return rpc(WS_METHODS.scheduledTasksUpsert, { id, requireExisting: true, title, schedule,
          ...(supportsBackground && typeof params.background === "boolean" && { background: params.background }),
          prompt, enabled, projectId, workspaceStrategy, modelSelection, runtimeMode, interactionMode, creationSource });
      }
      case "deliveries": {
        const { deliveries } = await rpc(WS_METHODS.scheduledTasksListWebhookDeliveries, { id, acceptAnyOutcome: true });
        return deliveries.slice(0, deliveryLimit).map(({ receivedAt, outcome, error }) => ({ receivedAt, outcome, error }));
      }
      default: fail(400, "Unknown scheduled task action.");
    }
  }

  try {
    const result = await run();
    signal.throwIfAborted();
    if (!granted(host)) fail(403, "Access to this computer ended.");
    // Changes answer with the whole task, including a webhook's address.
    return ["list", "deliveries"].includes(op) ? result : null;
  } catch (error) {
    // The engine explains a refusal, such as an archived thread or a time in the past.
    if (error?._tag === "ScheduledTaskError") fail(409, error.message);
    throw error;
  }
}

// SPDX-License-Identifier: MPL-2.0
// What a thread announces, on the phone (connect/notifier.mjs), the computer and
// the web alike: a question, an approval, a failed run or a finished one.
import { isDeepStrictEqual } from "node:util";
import { answerText, pendingRequests } from "./transcript.mjs";
import { commandDisplayText } from "./t3/commandLabel.mjs";
import { notificationText, notificationWindow } from "../shared/notify.mjs";
import { ownsThread } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;
const holdsCompletion = tasks => tasks.some(task => task.awaited === true || task.kind === "subagent" || task.kind === "background_task");

export const subagent = thread => thread.lineage?.relationshipToParent === "subagent";
// Tet's own threads and work another environment delegated reach the phone through their source.
const hidden = ({ id, deletedAt, lineage, delegatedFrom, applicationAgent }) => !!deletedAt || lineage?.sideChat === true ||
  lineage?.workflowStep === true || id.startsWith("maintenance-work:") || delegatedFrom != null || applicationAgent != null;

// The event a thread's shell announces, with the phase rules of projectThreadAwarenessV2
// in Seszat's shared/agentAwareness.ts. `key` tells one wait or run from the next.
// `parent` is the shell of the thread that started a subagent.
export function threadEvent(thread, parent) {
  const { pendingRuntimeRequest: request } = thread;
  if (hidden(thread)) return null;
  const approval = request && !["user_input", "auth_refresh"].includes(request.kind) ?
    { kind: "approval", key: request.id, requestId: request.id, at: time(request.createdAt) } : null;
  // The parent agent answers a subagent's questions and reads its result. Only an approval needs the person.
  if (subagent(thread)) return parent && !parent.archivedAt && !hidden(parent) && !subagent(parent) ? approval : null;
  if (request?.kind === "user_input") return { kind: "question", key: request.id, requestId: request.id, at: time(request.createdAt) };
  if (approval) return approval;
  const tasks = thread.pendingBackgroundTasks ?? [];
  // The newest mark wins, as subagentUserWait keys it, so a re-mark is a new wait.
  let mark = null;
  for (const task of tasks) {
    if (task.needsUserAction !== true) continue;
    const at = task.needsUserActionAt ?? "";
    if (!mark || at > mark.at || (at === mark.at && task.taskId > mark.taskId)) mark = { taskId: task.taskId, at };
  }
  if (mark) return { kind: "question", key: `background:${mark.taskId}@${mark.at}`, at: time(mark.at) || time(thread.updatedAt) };
  const status = thread.activityRunStatus ?? thread.status;
  const settled = thread.settledOverride === "settled" && !holdsCompletion(tasks);
  const at = time(thread.latestRunCompletedAt) || time(thread.updatedAt);
  if (status === "failed" && !settled) return { kind: "failed", key: thread.latestRunId, at };
  // A stopped run, or a scheduled check that said nothing, has no result to announce.
  if (status !== "completed" || settled || thread.latestRunStopRequested === true || thread.latestRunQuiet === true ||
      holdsCompletion(tasks)) return null;
  // A monitor's progress wake leaves the agent waiting on the monitor.
  if (thread.latestRunBackgroundWake === true &&
      tasks.some(task => task.kind === "monitor" && !task.taskId.startsWith("pull-request-watch:"))) return null;
  return { kind: "finished", key: thread.latestRunId, at };
}

// What a notification says when it may not show the content.
const plain = { question: "Waiting for your answer.", approval: "Approval needed.", failed: "The agent run failed.",
  finished: "The agent finished." };

// The text under the thread title. Null when the request is no longer pending.
export async function describeThread(client, thread, event) {
  const fallback = plain[event.kind];
  if (event.kind === "failed") return thread.lastError || fallback;
  if (event.kind === "finished") {
    const message = thread.latestVisibleMessage;
    return message?.role === "assistant" ? message.text : fallback;
  }
  if (!event.requestId) return fallback;
  const { projection } = await client.threads.getSnapshot(thread.id, { bounded: true });
  const request = projection.runtimeRequests?.find(row => row.id === event.requestId);
  if (request && request.status !== "pending") return null;
  const card = pendingRequests(projection).find(row => row.id === event.requestId);
  if (card?.kind === "question") return card.questions.map(row => row.question).join("\n") || card.prompt;
  if (card?.kind === "approval") return [card.prompt, card.detail].filter(Boolean).join("\n");
  return fallback;
}

// One line about what a thread is doing or how it ended, and the request it waits on. The list of threads has neither.
export async function peekThread(client, threadId) {
  const { projection } = await client.threads.getSnapshot(threadId, { bounded: true });
  const run = projection.runs.findLast(row => row.threadId === threadId && row.status !== "queued");
  const items = projection.turnItems.filter(item => item.threadId === threadId && run && item.runId === run.id);
  const said = projection.messages.findLast(row => row.threadId === threadId && row.role === "assistant" && row.text.trim());
  const answered = said && !(run && time(said.createdAt) < time(run.requestedAt));
  const failure = run?.status === "failed" && items.findLast(item => item.type === "error")?.failure?.message;
  // An agent that has not said anything in this run yet is best described by its last command.
  const command = items.findLast(item => item.type === "command_execution" && item.input?.trim())?.input;
  const line = failure || (answered || !command ? said && answerText(said.id, said.text) : commandDisplayText(command));
  return { line: line && notificationText(line.replace(/\*\*|`|^\s*(?:#+|>|[-*])\s+/gm, "").replace(/\s+/g, " "), 300),
    question: pendingRequests(projection)[0] };
}

// The browser starts a moment before this process does, and starts it again after a crash.
const started = Date.now() - 60_000;

// Adds `notices` to the rows of one connected host: what each of the person's threads announces now.
// A subagent's approval belongs to the thread that started it. A result stays until the thread is opened,
// so what was answered or read on another device leaves the list.
export function threadNotices(host, notify) {
  const { client, controller: { signal } } = host;
  const texts = new Map();
  let shells = new Map(), previous = new Map();

  async function read(id, thread, event) {
    texts.set(id, undefined);
    const text = await describeThread(client, thread, event).catch(() => plain[event.kind]);
    if (signal.aborted || !texts.has(id)) return;
    texts.set(id, text);
    refresh();
  }

  function refresh(threads, updates) {
    if (threads) shells = new Map(threads.map(thread => [thread.id, thread]));
    const next = new Map(), current = new Set();
    for (const thread of shells.values()) {
      const child = subagent(thread);
      const parent = shells.get(thread.lineage?.parentThreadId);
      const shown = child ? parent : thread;
      const event = shown && ownsThread(host, thread) && ownsThread(host, shown) ? threadEvent(thread, parent) : null;
      if (!event || event.at < Date.now() - notificationWindow) continue;
      const { kind, at } = event;
      if ((kind === "failed" || kind === "finished") && !host.threads.get(thread.id)?.unread) continue;
      const id = [thread.id, kind, event.key ?? at].join(":");
      current.add(id);
      // No client announces what is older than itself, so only a new event is worth reading.
      if (!texts.has(id)) {
        if (at < started) texts.set(id, plain[kind]);
        else void read(id, thread, event);
      }
      const text = texts.get(id);
      if (!text) continue;
      const body = notificationText(child ? `${thread.title}\n${text}` : text, 300);
      if (!next.has(shown.id)) next.set(shown.id, []);
      next.get(shown.id).push({ id, kind, at, body, plain: plain[kind] });
    }
    for (const id of texts.keys()) if (!current.has(id)) texts.delete(id);
    const present = new Set(updates?.map(row => row.id)), extra = [];
    for (const id of new Set([...previous.keys(), ...next.keys(), ...present])) {
      const row = host.threads.get(id);
      if (!row) continue;
      if (isDeepStrictEqual(previous.get(id), next.get(id))) row.notices = previous.get(id);
      else {
        row.notices = next.get(id);
        if (!present.has(id)) extra.push(row);
      }
    }
    previous = next;
    if (updates) updates.push(...extra);
    else if (extra.length) notify(extra);
  }
  return { refresh };
}

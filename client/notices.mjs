// SPDX-License-Identifier: MPL-2.0
// What a thread announces, on the phone (connect/notifier.mjs), the computer and
// the web alike: a question, an approval, a failed run or a finished one.
import { isDeepStrictEqual } from "node:util";
import { answerText, pendingRequests } from "./transcript.mjs";
import { commandDisplayText } from "./t3/commandLabel.mjs";
import { notificationText, notificationWindow } from "../shared/notify.mjs";
import { pageLost, pageSite, pageStep } from "./view/integration.js";
import { ownsThread } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;
const holdsCompletion = tasks => tasks.some(task => task.awaited === true || task.kind === "subagent" || task.kind === "background_task");

export const subagent = thread => thread.lineage?.relationshipToParent === "subagent";
// Tet's own threads and work another environment delegated reach the phone through their source.
export const hidden = ({ id, deletedAt, lineage, delegatedFrom, applicationAgent, background }) => background === true || !!deletedAt || lineage?.sideChat === true ||
  lineage?.workflowStep === true || id.startsWith("maintenance-work:") || delegatedFrom != null || applicationAgent != null;

const announcedBy = parent => parent && !parent.archivedAt && !hidden(parent) && !subagent(parent);

// The event a thread's shell announces, with the phase rules of projectThreadAwarenessV2
// in Seszat's shared/agentAwareness.ts. `key` tells one wait or run from the next.
// `parent` is the shell of the thread that started a subagent.
export function threadEvent(thread, parent) {
  const { pendingRuntimeRequest: request } = thread;
  if (hidden(thread)) return null;
  const approval = request && !["user_input", "auth_refresh"].includes(request.kind) ?
    { kind: "approval", key: request.id, requestId: request.id, at: time(request.createdAt) } : null;
  const question = request?.kind === "user_input" ? { kind: "question", key: request.id, requestId: request.id, at: time(request.createdAt),
    ...(request.userOnly && { userOnly: true }) } : null;
  // The parent agent answers a subagent's questions and reads its result. Only what no agent may answer needs the person.
  // The shell names only one request, so one for the person can wait behind (`behind`) a question for the parent.
  if (subagent(thread)) return announcedBy(parent) ? approval ?? (question && !question.userOnly ? { ...question, behind: true } : question) : null;
  if (question) return question;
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

// What a subagent asks the person. Its parent agent answers everything else.
export const forPerson = card => card.kind === "approval" || !!card.page || pageLost(card);

// The event of a subagent's newest request for the person that its shell does not name, or null.
export async function eventBehind(client, threadId) {
  const { projection } = await client.threads.getSnapshot(threadId, { bounded: true });
  const rows = new Map(projection.runtimeRequests.map(row => [row.id, row]));
  const [event] = pendingRequests(projection).filter(forPerson).map(({ id, kind }) =>
    ({ kind, key: id, requestId: id, at: time(rows.get(id).createdAt), ...(kind === "question" && { userOnly: true }) }))
    .sort((a, b) => b.at - a.at);
  return event ?? null;
}

// What a notification says when it may not show the content.
const plain = { question: "Waiting for your answer.", approval: "Approval needed.", failed: "The agent run failed.",
  finished: "The agent finished." };

// A page request is told only by its site and a fixed text, wherever it is announced. The agent's own words, a path or
// a title of the page could carry what belongs to nobody else. While its page is unknown, not even the thread is named
// (`bare`). `tag` stays the same for every request about one tab.
export const pageNotice = ({ tabId, origin, step }, environmentId) => ({ title: pageSite(origin), body: pageStep(step),
  page: { step, site: pageSite(origin) }, tag: JSON.stringify(["page", environmentId, tabId]) });

// The text under the thread title, or the page a request asks for. Null when there is nothing for the person any more.
export async function describeThread(client, thread, event) {
  const fallback = { text: plain[event.kind] };
  if (event.kind === "failed") return { text: thread.lastError || fallback.text };
  if (event.kind === "finished") {
    const message = thread.latestVisibleMessage;
    return message?.role === "assistant" ? { text: message.text } : fallback;
  }
  if (!event.requestId) return fallback;
  const { projection } = await client.threads.getSnapshot(thread.id, { bounded: true });
  const request = projection.runtimeRequests?.find(row => row.id === event.requestId);
  if (request && request.status !== "pending") return null;
  const card = pendingRequests(projection).find(row => row.id === event.requestId);
  if (card?.page) return { page: card.page };
  // The request came without its question, so nobody can tell yet what it is.
  if (!card && event.kind === "question") return { ...fallback, bare: true, partial: true };
  // Without its page nobody knows what the agent's words reveal.
  if (card?.kind === "question" && pageLost(card)) return { ...fallback, bare: true };
  // Any other card of a subagent shows only in its own conversation.
  if (event.kind === "question" && subagent(thread)) return null;
  if (card?.kind === "question") return { text: card.questions.map(row => row.question).join("\n") || card.prompt };
  if (card?.kind === "approval") return { text: [card.prompt, card.detail].filter(Boolean).join("\n") };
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
  const plain = text => text.replace(/\*\*|`|^\s*(?:#+|>|[-*])\s+/gm, "");
  const short = line && notificationText(plain(line).replace(/\s+/g, " "), 300);
  const [question] = pendingRequests(projection);
  // A question often stands on a report that came just before it.
  const whole = question && answered && plain(answerText(said.id, said.text)).trim();
  return { line: short, question, ...(whole && whole.replace(/\s+/g, " ") !== short && { said: whole.slice(0, 8000) }) };
}

// The browser starts a moment before this process does, and starts it again after a crash.
const started = Date.now() - 60_000;

// Adds `notices` to the rows of one connected host: what each of the person's threads announces now.
// A subagent's approval belongs to the thread that started it. A result stays until the thread is opened,
// so what was answered or read on another device leaves the list.
// `complete` is for a state instead of announcements: it has the words of older events, and a question however old.
export function threadNotices(host, notify, { complete = false } = {}) {
  const { client, controller: { signal } } = host;
  const texts = new Map();
  // The last event of each subagent. Its shell can name another request, or be behind, so only reading it ends that event.
  const behind = new Map();
  let shells = new Map(), previous = new Map();

  function childEvent(thread, event, announced) {
    const known = behind.get(thread.id);
    if (event ? !event.behind : !announced || !known?.event) {
      event ? behind.set(thread.id, { event }) : behind.delete(thread.id);
      return event;
    }
    const at = event?.requestId + ":" + time(thread.updatedAt);
    if (known?.at === at) return known.event;
    const next = { at, event: known?.event ?? null };
    behind.set(thread.id, next);
    void eventBehind(client, thread.id).then(found => {
      if (signal.aborted || behind.get(thread.id) !== next) return;
      next.event = found;
      refresh();
      // Only the next change to the subagent or some time reads it again.
    }, () => setTimeout(() => {
      if (signal.aborted || behind.get(thread.id) !== next) return;
      delete next.at;
      refresh();
    }, 5000).unref());
    return next.event;
  }

  async function read(id, thread, event) {
    if (!texts.has(id)) texts.set(id, undefined);
    // What failed is read again with a later change. Only a page request is marked for the person alone.
    const text = await describeThread(client, thread, event).catch(() => ({ text: plain[event.kind],
      ...(event.userOnly && { bare: true, partial: true }) }));
    if (signal.aborted || !texts.has(id)) return;
    if (text?.partial) text.retryAt = Date.now() + 30_000;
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
      const said = shown && ownsThread(host, thread) && ownsThread(host, shown) ? threadEvent(thread, parent) : null;
      const event = child ? childEvent(thread, said, shown && !hidden(thread) && announcedBy(parent)) : said;
      if (!event) continue;
      const { kind, at } = event, result = kind === "failed" || kind === "finished";
      if (at < Date.now() - notificationWindow && (result || !complete)) continue;
      if (result && !host.threads.get(thread.id)?.unread) continue;
      const id = [thread.id, kind, event.key ?? at].join(":");
      current.add(id);
      // No client announces what is older than itself, so only a new event is worth reading. The lists also say
      // what a page is needed for.
      if (!texts.has(id)) {
        if (at < started && !event.userOnly && !complete) texts.set(id, { text: plain[kind] });
        else void read(id, thread, event);
      }
      const known = texts.get(id);
      if (!known) continue;
      const { text, page, bare, retryAt } = known;
      if (retryAt <= Date.now()) {
        known.retryAt = Infinity;
        void read(id, thread, event);
      }
      if (!next.has(shown.id)) next.set(shown.id, []);
      next.get(shown.id).push({ id, kind, at, plain: plain[kind], ...(page ? { ...pageNotice(page, host.environmentId), requestId: event.requestId } :
        bare ? { title: "Nostreka", body: text } : { body: notificationText(child ? `${thread.title}\n${text}` : text, 300) }) });
    }
    for (const id of texts.keys()) if (!current.has(id)) texts.delete(id);
    for (const id of behind.keys()) if (!shells.has(id)) behind.delete(id);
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

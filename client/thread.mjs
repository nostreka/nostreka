// SPDX-License-Identifier: MPL-2.0
import { applyThreadHistoryPage } from "@seszat/sdk";
import { expandTranscript, transcript } from "./transcript.mjs";
import { expandable, stepId, workSections } from "./work-detail.mjs";
import { fail, granted } from "../shared/seszat.mjs";

const time = date => Date.parse(date?.toJSON?.() ?? date) || 0;

// Use only the projection on screen. A newer shell can arrive before its
// messages, and inherited messages belong to the original thread.
function reading({ thread, runs }, messages, cursor, page) {
  const visited = time(thread.lastVisitedAt);
  const last = messages.findLast(m => m.ref.threadId === thread.id && m.role === "assistant" && !m.streaming);
  let through = time(last?.createdAt);
  // A later queue entry can be withdrawn before the active turn finishes.
  for (const run of runs) {
    if (run.threadId !== thread.id || !run.completedAt) continue;
    if (run.status === "cancelled" && !run.startedAt && !run.workStartedAt) continue;
    through = Math.max(through, time(run.completedAt));
  }
  if (through <= visited) return;
  const first = messages.find(m => m.ref.threadId === thread.id);
  if (!first) return cursor ? { earlier: page + 1 } : undefined;
  const earlier = cursor && time(first.createdAt) > visited;
  // Resuming at hidden commentary would open the entire work log.
  const unread = messages.find(m => m.ref.threadId === thread.id && m.role === "assistant" &&
    !m.fold && time(m.createdAt) > visited);
  return { at: new Date(through).toISOString(), earlier: earlier ? page + 1 : undefined, first: unread?.id };
}

export function follow(host, threadId, focusId, update) {
  const controller = new AbortController();
  const { signal } = controller;
  const { client, environmentId, generation } = host;
  const pages = new Map();
  let details = new Map();
  let timer;
  let current;
  let latest;
  let rendering;
  let focus = focusId;
  let suggestion;

  function invalidate() {
    clearTimeout(timer);
    timer = undefined;
    pages.clear();
    // Retire the map too, so reads already in flight cannot repopulate it.
    details = new Map();
    latest = null;
  }
  signal.addEventListener("abort", invalidate, { once: true });

  async function suggestions() {
    for await (const next of client.subscribe("orchestration.subscribePromptSuggestion", { threadId }, { signal })) {
      if (signal.aborted) return;
      if (!next && !suggestion) continue;
      suggestion = next;
      if (current) update({});
    }
  }

  function promptSuggestion() {
    if (!suggestion || !current || !host.config?.settings.promptSuggestionsEnabled) return;
    const shell = host.threads.get(threadId);
    if (!shell || shell.activeRunId || shell.pendingRuntimeRequest) return;
    const runs = current.projection.runs;
    const last = runs.find(run => run.id === shell.latestRunId);
    // A queued message can be cancelled before the provider ever sees it.
    const run = last?.status === "cancelled" && !last.startedAt
      ? runs.findLast(r => r.startedAt) : last;
    if (run?.status === "completed" && run.id === suggestion.runId) return suggestion;
  }

  async function workDetail(id) {
    // The view supplies only an opaque key. Resolve it again after the read in
    // case a rewind, disconnect or access change removed the step in flight.
    function visible() {
      if (signal.aborted || !host.ready || !granted(host) || host.generation !== generation ||
          !host.threads.has(threadId)) return;
      return current?.projection.visibleTurnItems.find(row =>
        stepId(row) === id && expandable(row, threadId))?.item;
    }
    try {
      const step = visible();
      if (!step) throw new Error();
      const { item } = await client.threads.getTurnItem(threadId, step.id);
      const live = visible();
      if (!live || !item || item.threadId !== threadId || item.id !== step.id ||
          item.type !== live.type || item.runId !== live.runId || item.toolName !== live.toolName ||
          item.fileName !== live.fileName) throw new Error();
      return workSections(id, item);
    } catch {
      fail(404, "Work details unavailable.");
    }
  }

  function withHistory(state) {
    const seen = new Set();
    while (state.historyCursor && pages.has(state.historyCursor)) {
      const cursor = state.historyCursor;
      if (seen.has(cursor)) fail(502, "Incomplete conversation history.");
      seen.add(cursor);
      const page = pages.get(cursor);
      state = applyThreadHistoryPage(state, cursor, page);
      const { projection } = state;
      const messages = new Map(projection.messages.map(message => [message.id, message]));
      for (const row of page.messages ?? []) if (!messages.has(row.id)) messages.set(row.id, row);
      state = { ...state, projection: { ...projection, messages: [...messages.values()] } };
    }
    return state;
  }

  async function older() {
    const cursor = current?.historyCursor;
    if (!cursor) return false;
    const cache = details;
    const page = await client.threads.getHistoryPage(threadId, { cursor, throughEntryId: focus || undefined });
    signal.throwIfAborted();
    if (cache !== details) return false;
    if (page.detached || page.nextCursor === cursor) fail(409, "History changed. Reopen this conversation.");
    pages.set(cursor, page);
    current = withHistory(current);
    render();
    return true;
  }

  async function paint() {
    // Limit expensive expansion and IPC to the most recent stream state.
    while (latest && !signal.aborted) {
      const state = latest;
      latest = null;
      const cache = details;
      const projection = await expandTranscript(client, state.projection, undefined, cache);
      if (signal.aborted || !host.ready || !granted(host) || host.generation !== generation) return;
      if (cache !== details) continue;
      const mapped = transcript(projection, environmentId, host.person?.subject);
      if (!host.canReact) for (const message of mapped.messages) message.canReact = false;
      const located = focus && mapped.messages.some(message =>
        message.id === focus && message.ref.threadId === threadId);
      const read = host.config?.environment.capabilities.threadVisitedTracking &&
        reading(projection, mapped.messages, state.historyCursor, pages.size);
      update({ ...mapped, reading: read, hasOlder: !!state.historyCursor, focusId: located ? focus : undefined });
      if (located) focus = undefined;
      if (focus && !latest && state.historyCursor) await older();
      else if (focus && !state.historyCursor) {
        focus = undefined;
        update({ error: "The linked message is no longer available." });
      }
    }
  }

  function render() {
    clearTimeout(timer);
    timer = undefined;
    if (!current?.projection || signal.aborted) return;
    latest = current;
    if (!rendering) {
      rendering = paint().catch(() => {
        if (!signal.aborted) update({ error: "Couldn’t load the whole conversation." });
      }).finally(() => {
        rendering = null;
        if (latest) render();
      });
    }
  }

  async function stream() {
    const options = { signal, acceptBoundedSnapshot: true, acceptCompactTurnItems: true, acceptDedupedBodies: true };
    for await (const { item, state } of client.threads.subscribe(threadId, options)) {
      if (signal.aborted) return;
      // The completion marker repeats the last projection, including its entire transcript.
      if (!state.projection || item.kind === "synchronized") continue;
      if (state.projection.thread.id !== threadId || state.projection.thread.deletedAt) {
        controller.abort();
        update({ removed: true });
        return;
      }
      const { event } = item;
      if (item.kind === "snapshot" || event?.type === "checkpoint.rollback-requested" ||
          state.sequence < current?.sequence) invalidate();
      const streaming = (item.kind === "text-delta" && !item.done) ||
        (["message.updated", "turn-item.updated"].includes(event?.type) && event.payload.streaming);
      const defer = current && !focus && streaming;
      current = withHistory(state);
      if (defer) timer ??= setTimeout(render, 40);
      else render();
    }
  }
  stream().catch(() => {
    if (!signal.aborted) update({ error: "Conversation unavailable. Reopen it to try again.", readOnly: true });
    controller.abort();
  });
  const enabled = host.config?.settings.promptSuggestionsEnabled === true;
  if (enabled) suggestions().catch(() => {});
  return { threadId, older, workDetail, promptSuggestion, projection: () => current?.projection,
    stop: () => controller.abort(), focus(id) { focus = id; render(); } };
}

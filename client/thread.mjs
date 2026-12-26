// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from "node:timers/promises";
import { ORCHESTRATION_V2_WS_METHODS } from "@seszat/contracts";
import { applyThreadHistoryPage, applyThreadStreamItem, initialThreadStreamState, isEnvironmentAuthorizationError } from "@seszat/sdk";
import { personalState, viewer } from "./hosts.mjs";
import { childOf } from "./inspection.mjs";
import { expandTranscript, transcript } from "./transcript.mjs";
import { threadStatus } from "./thread-status.mjs";
import { expandable, stepId, workSections } from "./work-detail.mjs";
import { fail, granted } from "../shared/seszat.mjs";

const time = date => Date.parse(date?.toJSON?.() ?? date) || 0;

// Use only the projection on screen. A newer shell can arrive before its
// messages, and inherited messages belong to the original thread.
function reading(host, { thread, runs }, messages, cursor, page) {
  const visited = time(personalState(host, thread)?.lastVisitedAt);
  const last = messages.findLast(m => m.ref.threadId === thread.id && (m.incoming || (m.role === "assistant" && !m.streaming)));
  let through = time(last?.createdAt);
  // A later queue entry can be withdrawn before the active turn finishes.
  for (const run of runs) {
    if (run.threadId !== thread.id || !run.completedAt) continue;
    if (run.status === "cancelled" && !run.startedAt && !run.workStartedAt) continue;
    through = Math.max(through, time(run.completedAt));
  }
  if (through <= visited) return;
  const first = messages.find(m => m.ref.threadId === thread.id);
  // A page of steps alone can't mark a visit, but the view still needs to know what was new on arrival.
  if (!first) return cursor ? { since: visited, until: new Date(through).toISOString(), earlier: page + 1 } : undefined;
  const earlier = cursor && time(first.createdAt) > visited;
  return { at: new Date(through).toISOString(), since: visited, earlier: earlier ? page + 1 : undefined };
}

const threadScope = (host, threadId) => JSON.stringify([host.environmentId, host.url, host.routeId, host.person?.subject, threadId]);

// A copy from the disk, before its computer answers. Whatever it does not hold in full stays as it was saved.
export async function savedThread(host, { base, details }) {
  const offline = { threads: { getTurnItem() { throw new Error("Offline."); } } };
  const projection = await expandTranscript(offline, base.projection, undefined, new Map(details)).catch(() => base.projection);
  const mapped = transcript(projection, host.environmentId, viewer(host));
  for (const message of mapped.messages) message.canReact = false;
  return { ...mapped, ...threadStatus(projection, personalState(host, projection.thread)), hasOlder: !!base.historyCursor, reconnecting: true };
}

// `resume` is a checkpoint, or the promise of a saved one, which shows at once.
export function follow(host, threadId, focusId, update, resume, parentThreadId) {
  const controller = new AbortController();
  const { signal } = controller;
  const { client, environmentId, generation } = host;
  const scope = threadScope(host, threadId);
  const copy = resume instanceof Promise ? resume : undefined;
  if (resume?.scope !== scope) resume = undefined;
  const pages = resume?.pages ?? new Map();
  let base = resume?.base ?? initialThreadStreamState;
  let details = new Map(resume?.details);
  let timer;
  let current;
  let latest;
  let rendering;
  let focus = focusId;
  let suggestion;
  let trouble, shown = !!base.projection;

  // A read often fails just before the connection does, and usually the next attempt works. Once there
  // is something to read, only a lasting problem is worth a message.
  function warn(values) {
    if (!shown) return update(values);
    trouble ??= setTimeout(() => update(values), 45_000);
  }
  function recovered() {
    clearTimeout(trouble);
    trouble = undefined;
    shown = true;
  }

  function invalidate(keepHistory = false) {
    clearTimeout(timer);
    timer = undefined;
    if (!keepHistory) pages.clear();
    // Retire the map too, so reads already in flight cannot repopulate it.
    details = new Map();
    latest = null;
  }
  signal.addEventListener("abort", () => {
    invalidate();
    clearTimeout(trouble);
  }, { once: true });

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
    const shell = host.readThread?.(threadId) ?? host.threads.get(threadId);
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
          !(host.readThread?.(threadId) ?? host.threads.get(threadId))) return;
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
      if (seen.has(cursor)) fail(502, "Incomplete thread history.");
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
    if (page.detached || page.nextCursor === cursor) fail(409, "History changed. Reopen this thread.");
    pages.set(cursor, page);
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
      const mapped = transcript(projection, environmentId, viewer(host));
      if (!host.canReact) for (const message of mapped.messages) message.canReact = false;
      const located = focus && mapped.messages.some(message =>
        message.id === focus && message.ref.threadId === threadId);
      const read = host.config?.environment.capabilities.threadVisitedTracking &&
        reading(host, projection, mapped.messages, state.historyCursor, pages.size);
      recovered();
      update({ ...mapped, ...threadStatus(projection, personalState(host, projection.thread)), error: undefined, reconnecting: undefined, reading: read, hasOlder: !!state.historyCursor, focusId: located ? focus : undefined });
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
    if (!base.projection || signal.aborted || !base.synchronized) return;
    try { latest = current = withHistory(base); }
    catch {
      invalidate();
      update({ error: "Couldn’t load the whole thread." });
      return;
    }
    if (!rendering) {
      rendering = paint().catch(() => {
        if (!signal.aborted) warn({ error: "Couldn’t load the whole thread." });
      }).finally(() => {
        rendering = null;
        if (latest) render();
      });
    }
  }

  async function stream() {
    let mismatches = 0, backoff = 500;
    const saved = copy && await copy;
    const value = saved?.scope === scope && await savedThread(host, saved).catch(() => null);
    if (signal.aborted) return;
    if (value) {
      ({ base } = saved);
      details = new Map(saved.details);
      shown = true;
      update(value);
    }
    reconnect: while (!signal.aborted) {
      // The SDK's cursor-only subscription starts with no projection. Apply the
      // replay to the exact unpaged state that committed this cursor instead.
      base = { ...base, synchronized: false };
      const input = { threadId, requestCompletionMarker: true, acceptBoundedSnapshot: true,
        acceptCompactTurnItems: true, acceptDedupedBodies: true, acceptTextDeltas: mismatches < 2,
        ...(base.projection && { afterSequence: base.sequence }) };
      try {
        for await (const item of client.subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, input, { signal })) {
          if (signal.aborted) return;
          const next = applyThreadStreamItem(base, item);
          if (item.kind === "text-delta" && item.sequence > base.sequence && next === base) {
            // A bad offset invalidates this entire tail, including its completion marker.
            mismatches++;
            invalidate();
            current = undefined;
            base = initialThreadStreamState;
            if (mismatches <= 2) continue reconnect;
            break;
          }
          if (next === base) continue;
          const { event } = item;
          if (item.kind === "snapshot" || event?.type === "checkpoint.rollback-requested") invalidate();
          base = next;
          if (!base.projection) continue;
          const { thread } = base.projection;
          // Only the host's projection can confirm the relationship, never a task or tab ID.
          if (thread.id !== threadId || thread.deletedAt ||
              (parentThreadId ? !childOf(thread, parentThreadId) : thread.lineage?.relationshipToParent === "subagent")) {
            controller.abort();
            update({ removed: true });
            return;
          }
          if (!base.synchronized) continue;
          backoff = 500;
          const streaming = (item.kind === "text-delta" && !item.done) ||
            (["message.updated", "turn-item.updated"].includes(event?.type) && event.payload.streaming);
          if (current && !focus && streaming) timer ??= setTimeout(render, 40);
          else render();
        }
        if (signal.aborted) return;
      } catch (error) {
        if (signal.aborted) return;
        if (isEnvironmentAuthorizationError(error) || [401, 403, 404].includes(error?.status)) {
          controller.abort();
          update({ removed: true });
          return;
        }
      }
      invalidate(true);
      base = { ...base, synchronized: false };
      update({ reconnecting: true });
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(10000, backoff * 2);
    }
  }
  void stream();
  const enabled = host.config?.settings.promptSuggestionsEnabled === true;
  if (enabled) suggestions().catch(() => {});
  return { threadId, older, workDetail, promptSuggestion, projection: () => current?.projection,
    checkpoint: () => !signal.aborted && base.projection ? { scope, base, details, pages: new Map(pages) } : undefined,
    stop: () => controller.abort(), focus(id) { focus = id; render(); } };
}

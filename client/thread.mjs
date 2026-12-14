// SPDX-License-Identifier: MPL-2.0
import { applyThreadHistoryPage } from "@seszat/sdk";
import { expandTranscript, transcript } from "./transcript.mjs";
import { expandable, stepId, workSections } from "./work-detail.mjs";
import { fail, granted } from "../shared/seszat.mjs";

export function follow(host, threadId, focusId, update) {
  const controller = new AbortController();
  const { signal } = controller;
  const { client, environmentId, generation } = host;
  const pages = new Map();
  let current;
  let latest;
  let rendering;
  let focus = focusId;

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
    const page = await client.threads.getHistoryPage(threadId, { cursor, throughEntryId: focus || undefined });
    signal.throwIfAborted();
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
      const projection = await expandTranscript(client, state.projection);
      if (signal.aborted || !host.ready) return;
      const mapped = transcript(projection, environmentId);
      if (!host.canReact) for (const message of mapped.messages) message.canReact = false;
      const located = focus && mapped.messages.some(message =>
        message.id === focus && message.ref.threadId === threadId);
      update({ ...mapped, hasOlder: !!state.historyCursor, focusId: located ? focus : undefined });
      if (located) focus = undefined;
      if (focus && !latest && state.historyCursor) await older();
      else if (focus && !state.historyCursor) {
        focus = undefined;
        update({ error: "The linked message is no longer available." });
      }
    }
  }

  function render() {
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
    for await (const { state } of client.threads.subscribe(threadId, { signal, acceptBoundedSnapshot: true })) {
      if (signal.aborted) return;
      if (!state.projection) continue;
      if (state.projection.thread.id !== threadId || state.projection.thread.deletedAt) {
        controller.abort();
        update({ removed: true });
        return;
      }
      current = withHistory(state);
      render();
    }
  }
  stream().catch(() => {
    if (!signal.aborted) update({ error: "Conversation unavailable. Reopen it to try again.", readOnly: true });
    controller.abort();
  });
  return { threadId, older, workDetail, stop: () => controller.abort(), focus(id) { focus = id; render(); } };
}

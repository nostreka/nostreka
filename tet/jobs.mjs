// SPDX-License-Identifier: MPL-2.0
import { AuthOrchestrationReadScope, isListedThreadLineage, sessionGrantsScope } from "@seszat/contracts";
import { granted } from "../shared/seszat.mjs";

const MAX_HISTORY_PAGES = 50;
const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const CANCELLED_STATUSES = new Set(["cancelled", "interrupted", "rolled_back"]);

function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 &&
    value.trim() === value && !/[\p{Cc}]/u.test(value);
}

// SDK reads do not accept an AbortSignal. Stop waiting immediately on abort
// and recheck the signal and host access before trusting any result.
async function interruptible(read, signal) {
  if (!signal) return read;
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([read, aborted]); }
  finally { signal.removeEventListener("abort", stop); }
}

function unknown(runId = null) {
  return { runId: validId(runId) ? runId : null, status: "unknown" };
}

async function verifyAccess(host, expectedGeneration, signal) {
  if (signal?.aborted || !host?.ready || !granted(host) || !validId(host.environmentId) || !host.client) {
    return null;
  }
  const { client, environmentId } = host;
  const checks = [interruptible(client.getState(), signal), interruptible(client.getSessionState(), signal)];
  if (expectedGeneration === undefined) checks.push(interruptible(client.getDescriptor(), signal));
  const [state, session, descriptor] = await Promise.all(checks);
  if (signal?.aborted || !host.ready || !granted(host)) return null;
  if (state?.phase !== "connected" || state.environmentId !== environmentId) return null;
  if (host.generation != null && state.generation !== host.generation) return null;
  if (expectedGeneration !== undefined && state.generation !== expectedGeneration) return null;
  if (expectedGeneration === undefined && descriptor?.environmentId !== environmentId) return null;
  if (!session || !sessionGrantsScope(session, AuthOrchestrationReadScope)) return null;
  return state.generation;
}

function runWaiting(projection, threadId, run) {
  if (run.status === "waiting") return true;
  const pending = (projection.runtimeRequests ?? []).filter(request =>
    request?.status === "pending" && request.responseCapability?.type !== "not_resumable");
  if (!pending.length) return false;
  const nodes = new Set((projection.nodes ?? []).filter(node => node?.runId === run.id).map(node => node.id));
  if (run.rootNodeId) nodes.add(run.rootNodeId);
  const turns = new Set((projection.providerTurns ?? []).filter(turn => turn?.runId === run.id).map(turn => turn.id));
  const itemRequests = new Set((projection.turnItems ?? [])
    .filter(item => item?.threadId === threadId && item.runId === run.id &&
      (item.type === "approval_request" || item.type === "user_input_request") && item.requestId)
    .map(item => item.requestId));
  return pending.some(request =>
    itemRequests.has(request.id) || (request.nodeId && nodes.has(request.nodeId)) ||
    (request.providerTurnId && turns.has(request.providerTurnId)));
}

function prependUnique(older, newer) {
  const seen = new Set(newer.map(row => row.sourceItemId));
  return [...older.filter(row => !seen.has(row.sourceItemId)), ...newer];
}

function localRows(items, threadId) {
  return (items ?? []).filter(row => row?.sourceThreadId === threadId && row.item?.threadId === threadId);
}

async function resolveAssistantText(client, threadId, runId, row, messagesById, signal) {
  const { sourceItemId, item } = row;
  const message = messagesById.get(item.messageId);
  if (message) {
    if (message.role !== "assistant" || message.runId !== runId || message.streaming) return null;
    if (typeof message.text === "string") return message.text;
  }
  if (!item.textOmitted) {
    return typeof item.text === "string" ? item.text : null;
  }
  const detail = (await interruptible(client.threads.getTurnItem(threadId, sourceItemId), signal))?.item;
  if (!detail || detail.threadId !== threadId || detail.id !== sourceItemId ||
      detail.type !== "assistant_message" || detail.messageId !== item.messageId || detail.runId !== runId ||
      detail.status !== "completed" || detail.streaming || detail.textOmitted || typeof detail.text !== "string") {
    return null;
  }
  return detail.text;
}

export function jobSummary(result) {
  const running = result?.status === "working" || result?.status === "waiting";
  const status = result?.status === "waiting" ? "Waiting for you" :
    result?.status === "working" ? "Working" : (result?.status ?? "unknown");
  return { runId: result?.runId ?? null, running, status };
}

export async function workResult(host, target = {}, signal) {
  const { source, environmentId, threadId, messageId } = target ?? {};
  if ((source !== undefined && source !== "seszat") ||
      (environmentId !== undefined && environmentId !== host?.environmentId) ||
      !validId(threadId) || !validId(messageId)) {
    return unknown();
  }
  try {
    const generation = await verifyAccess(host, undefined, signal);
    if (generation === null) return unknown();
    const { client } = host;
    const snapshot = await interruptible(client.threads.getSnapshot(threadId, { bounded: true }), signal);
    const projection = snapshot?.projection;
    if (!projection || projection.thread?.id !== threadId || projection.thread.deletedAt != null ||
        !Array.isArray(projection.runs)) {
      return unknown();
    }
    const matches = projection.runs.filter(run => run?.threadId === threadId && run.userMessageId === messageId);
    if (matches.length !== 1 || !validId(matches[0].id)) return unknown();
    const run = matches[0];
    let status;
    if (run.status === "waiting" || (ACTIVE_STATUSES.has(run.status) && runWaiting(projection, threadId, run))) {
      status = "waiting";
    } else if (ACTIVE_STATUSES.has(run.status)) {
      status = "working";
    } else if (run.status === "failed") {
      status = "failed";
    } else if (CANCELLED_STATUSES.has(run.status)) {
      status = "cancelled";
    } else if (run.status !== "completed") {
      return unknown(run.id);
    }
    if (target.statusOnly && run.status === "completed") status = "completed";
    if (status) {
      if (await verifyAccess(host, generation, signal) === null) return unknown();
      if (target.statusOnly) {
        const { archivedAt, lineage, title } = projection.thread;
        if (archivedAt || !isListedThreadLineage(lineage)) return unknown();
        return { runId: run.id, status, title };
      }
      return { runId: run.id, status };
    }

    // Load older pages when newer runs pushed this completed run out of the bounded window.
    let rows = localRows(projection.visibleTurnItems, threadId);
    const messagesById = new Map((projection.messages ?? [])
      .filter(message => message?.threadId === threadId)
      .map(message => [message.id, message]));
    const earlierRunIds = new Set(projection.runs
      .filter(candidate => candidate?.threadId === threadId && candidate.ordinal < run.ordinal)
      .map(candidate => candidate.id));
    let cursor = snapshot.hasMoreHistory ? snapshot.historyCursor : null;
    const visited = new Set();
    let pages = 0;
    const reachedStart = () => rows.some(row =>
      (row.item.type === "user_message" && row.item.runId === run.id && row.item.messageId === messageId) ||
      (row.item.runId && earlierRunIds.has(row.item.runId)));
    if (snapshot.hasMoreHistory && !cursor && !reachedStart()) return unknown(run.id);
    while (cursor && !reachedStart()) {
      if (pages >= MAX_HISTORY_PAGES || visited.has(cursor)) return unknown(run.id);
      visited.add(cursor);
      pages += 1;
      const page = await interruptible(client.threads.getHistoryPage(threadId, { cursor, throughEntryId: messageId }), signal);
      if (!page || !Array.isArray(page.items) || page.detached || page.nextCursor === cursor) return unknown(run.id);
      if (page.hasMoreHistory && !page.nextCursor) return unknown(run.id);
      rows = prependUnique(localRows(page.items, threadId), rows);
      for (const message of page.messages ?? []) {
        if (message?.threadId === threadId && !messagesById.has(message.id)) messagesById.set(message.id, message);
      }
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    if (cursor && !reachedStart()) return unknown(run.id);

    const runRows = rows.filter(row => row.item.runId === run.id);
    const hasUserMessage = messagesById.get(messageId)?.role === "user" ||
      runRows.some(row => row.item.type === "user_message" && row.item.messageId === messageId);
    if (!hasUserMessage) return unknown(run.id);

    const turnAssistantItems = (projection.turnItems ?? [])
      .filter(item => item?.threadId === threadId && item.runId === run.id && item.type === "assistant_message");
    const runAssistantRows = runRows.filter(row => row.item.type === "assistant_message");
    const runAssistantMessages = [...messagesById.values()]
      .filter(message => message.role === "assistant" && message.runId === run.id);

    // A completed run with still-streaming assistant output is incomplete.
    if (runAssistantRows.some(({ item }) => item.streaming || item.status === "running" || item.status === "pending") ||
        turnAssistantItems.some(item => item.streaming || item.status === "running" || item.status === "pending") ||
        runAssistantMessages.some(message => message.streaming)) {
      return unknown(run.id);
    }

    const eligible = runAssistantRows.filter(({ item }) =>
      item.status === "completed" && !item.streaming && item.delivery !== "async" &&
      (item.phase == null || item.phase === "final_answer"));
    const finals = eligible.filter(({ item }) => item.phase === "final_answer");
    const ordered = finals.length
      ? [...finals.toReversed(), ...eligible.filter(row => row.item.phase !== "final_answer").toReversed()]
      : eligible.toReversed();

    for (const row of ordered) {
      if (!validId(row.item.messageId)) return unknown(run.id);
      const text = await resolveAssistantText(client, threadId, run.id, row, messagesById, signal);
      if (text === null) return unknown(run.id);
      if (text.trim()) {
        if (await verifyAccess(host, generation, signal) === null) return unknown();
        return { runId: run.id, status: "completed", answer: text, messageId: row.item.messageId };
      }
    }

    const itemizedIds = new Set([
      ...runAssistantRows.map(row => row.item.messageId),
      ...turnAssistantItems.map(item => item.messageId),
    ]);
    for (const message of runAssistantMessages.toReversed()) {
      if (itemizedIds.has(message.id)) continue;
      if (typeof message.text !== "string") return unknown(run.id);
      if (message.text.trim() && validId(message.id)) {
        if (await verifyAccess(host, generation, signal) === null) return unknown();
        return { runId: run.id, status: "completed", answer: message.text, messageId: message.id };
      }
    }

    if (await verifyAccess(host, generation, signal) === null) return unknown();
    return { runId: run.id, status: "completed" };
  } catch {
    return unknown();
  }
}

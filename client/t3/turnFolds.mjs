// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/session-logic.ts
// and apps/web/src/components/chat/MessagesTimeline.logic.ts. See seszat/T3-LICENSE.

export const activeRunStatuses = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const time = date => Date.parse(typeof date === "string" ? date : date.toJSON());

// Only send the disclosure key. Provider identities and attempt metadata stay on the host.
export function supersededWork({ attempts, nodes, thread, runs, visibleTurnItems }) {
  const work = new Map();
  if (!attempts?.some(a => a.status === "superseded")) return work;
  const roots = new Map(attempts.map(a => [a.rootNodeId, a]));
  const byId = new Map(nodes?.map(node => [node.id, node]));
  const failed = new Set(runs.filter(r => r.status === "failed").map(r => r.id));
  function resolveAttempt(item) {
    const seen = new Set();
    for (let id = item.nodeId; id && !seen.has(id);) {
      seen.add(id);
      const node = byId.get(id);
      const attempt = roots.get(id) ?? roots.get(node?.rootNodeId);
      if (attempt?.runId === item.runId) return attempt;
      id = node?.parentNodeId;
    }
  }
  const groups = new Map();
  for (const { item, sourceThreadId } of visibleTurnItems) {
    if (sourceThreadId !== thread.id || !item.runId) continue;
    if (item.status === "failed" || item.exitCode) failed.add(item.runId);
    if (["user_message", "notification", "system_notice", "subagent", "compaction", "handoff"].includes(item.type)) continue;
    const attempt = resolveAttempt(item);
    if (attempt?.status !== "superseded") continue;
    if (!groups.has(attempt)) groups.set(attempt, []);
    groups.get(attempt).push(item);
  }
  for (const [attempt, entries] of groups) {
    const last = entries.at(-1);
    if (failed.has(attempt.runId) || entries.some(item => item.phase === "final_answer") ||
        (last.type === "assistant_message" && !last.phase && last.status === "completed" && last.completedAt &&
          attempt.completedAt && time(last.completedAt) < time(attempt.completedAt))) continue;
    const fold = { id: "attempt-" + attempt.id, superseded: true };
    for (const item of entries) work.set(item, fold);
  }
  return work;
}

// Only hide interim messages once we know which answer ended the turn.
export function turnFolds({ thread, runs, visibleTurnItems }, byId, latest) {
  const local = new Map(runs.filter(r => r.threadId === thread.id).map(r => [r.id, r]));
  const items = visibleTurnItems.filter(row => row.sourceThreadId === thread.id && local.has(row.item.runId));
  const folds = new Map();
  for (const [id, rows] of Map.groupBy(items, row => row.item.runId)) {
    const run = local.get(id);
    if (activeRunStatuses.has(run.status) || (id === latest?.id && !run.completedAt)) continue;
    if (rows.some(({ item }) => item.type === "assistant_message" && item.streaming)) continue;
    const stop = rows.findLast(({ item }) =>
      item.type === "run_interrupt_result" || item.type === "run_interrupt_request")?.item;
    // The explicit stop event stays itemized until the next run starts.
    if (stop && id === latest?.id) continue;
    const stopped = !!stop || run.status === "interrupted";
    const lastCompaction = rows.findLast(({ item }) => item.type === "compaction")?.item;
    const finish = run.completedAt ?? stop?.completedAt ?? stop?.updatedAt;
    const end = run.status !== "completed" || !finish || !run.startedAt ? -1 :
      rows.findLastIndex(({ item }) => item.type === "assistant_message" &&
        item.delivery !== "async" && item.phase !== "commentary" && item.status === "completed" &&
        (byId.get(item.messageId)?.text ?? item.text)?.trim());
    const segment = (key, start, continued) => ({ id: "turn-" + key, runId: run.id, continued,
      stopped: stopped && !continued,
      seconds: finish && start ? Math.max(0, Math.round((time(finish) - time(start)) / 1000)) : undefined });
    let fold = segment(id, run.startedAt, false);
    for (const [index, { item }] of rows.entries()) {
      if (item.type === "user_message") {
        if (item.messageId !== run.userMessageId) fold = segment(item.id, item.startedAt ?? item.updatedAt, true);
        continue;
      }
      if (item.type === "assistant_message" && (index >= end || item.status !== "completed")) continue;
      if (item === lastCompaction || item.exitCode || item.status === "failed" ||
          (end >= 0 && index > end && (item.status === "running" || item.status === "pending" || item.status === "waiting")) ||
          item.type === "notification" || item.type === "subagent" || item.delivery === "async" ||
          item.phase === "final_answer" || item.phase === "partial_answer" || item.reaction) continue;
      folds.set(item, fold);
    }
  }
  return folds;
}

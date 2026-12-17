// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/MessagesTimeline.logic.ts.
// See seszat/T3-LICENSE.

// The host has already split out failed calls, agent links and decisions.
// The live row shares its expansion key with the completed turn.
export function buildTimelineRows(rows, timelineEntries, expanded, turn) {
  const boundary = rows.findLastIndex(row => row.role === "user" && !row.agent);
  const index = rows.findLastIndex(row => row.divider?.runId === turn.id);
  if (index > boundary) {
    const { divider } = rows[index];
    const end = timelineEntries.at(-1);
    // A user message, visible failure, notification or commentary ends the
    // activity preview. Never describe an old command as still running.
    if (end?.fold?.id === divider.id && end.entries?.length) {
      const entries = timelineEntries.flatMap(row => row.fold?.id === divider.id && row.entries || []);
      const plan = entries.findLastIndex(entry => entry.type === "todo_list");
      const tail = end.entries.slice(end.entries.findLastIndex(entry =>
        entry.type === "todo_list" || entry.type === "compaction") + 1);
      const tool = tail.findLast(entry => entry.type !== "reasoning" && entry.status === "running") ??
        tail.findLast(entry => entry.type !== "reasoning");
      const summary = tail.findLast(entry => entry.type === "reasoning");
      const live = {
        kind: "work-live", id: divider.id, entry: tool, summary,
        beforePlan: plan > 0 && entries.slice(0, plan).findLast(entry => entry.type === "reasoning"),
        hasPlan: plan >= 0, expanded: expanded.has(divider.id), steps: divider.steps,
      };
      rows[index] = live;
      // Preserve the actual order of open work, and keep the collapsed
      // activity adjacent to the latest update instead of jumping above it.
      if (!live.expanded && index < rows.length - 1) rows.push(...rows.splice(index, 1));
    }
  }
  const header = boundary >= 0 ? boundary + 1 : index >= 0 ? index : rows.length;
  rows.splice(header, 0, { kind: "working", id: "working:" + turn.id, createdAt: turn.startedAt });
  return rows;
}

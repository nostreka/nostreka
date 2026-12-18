// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/MessagesTimeline.logic.ts.
// See seszat/T3-LICENSE.

import { foldWork } from "../view/details.js";

const tools = new Set(["reasoning", "command_execution", "dynamic_tool", "file_change", "file_search", "web_search"]);

function grouped(entry) {
  return tools.has(entry.type) && !entry.exitCode && entry.status !== "failed";
}

// The host anchors work to messages. Cards, plans and failures also break a tool group.
export function buildTimelineRows(timeline, open, turn) {
  const rows = foldWork(timeline, open, true);
  const result = [];
  let latestPlan;
  for (const [index, row] of rows.entries()) {
    if (!row.entries || row.ref) {
      result.push(row);
      continue;
    }
    for (let start = 0; start < row.entries.length;) {
      const first = row.entries[start];
      if (!grouped(first)) {
        const step = { id: first.id, entries: [first] };
        if (turn && row.runId === turn.id && first.type === "todo_list") latestPlan = step;
        result.push(step);
        start++;
        continue;
      }
      let end = start + 1;
      while (end < row.entries.length && grouped(row.entries[end])) end++;
      const entries = row.entries.slice(start, end);
      start = end;
      const live = turn && !row.attempt && row.runId === turn.id && index === rows.length - 1 && end === row.entries.length;
      if (!live && entries.length === 1) {
        result.push({ id: first.id, entries });
        continue;
      }
      const id = "group-" + first.id;
      const expanded = open.has(id);
      if (live) {
        // A later step supersedes a streaming thought, even before its status catches up.
        const last = entries.at(-1);
        const entry = entries.findLast(e => e.status === "running" && (e === last || e.type !== "reasoning")) ?? last;
        const thought = entries.findLast(e => e.type === "reasoning");
        result.push({ kind: "work-live", id, entries, entry, thought, expanded });
      } else result.push({ kind: "work-toggle", id, entries, expanded });
      if (expanded) result.push({ id: first.id, entries });
    }
  }
  if (latestPlan) latestPlan.plan = true;
  if (turn) {
    const header = result.findLastIndex(row => row.entries?.[0]?.type === "notification" ||
      (row.role === "user" && (turn.messageId ? row.id === turn.messageId : !row.agent)));
    result.splice(header + 1, 0, { kind: "working", id: "working:" + turn.id, createdAt: turn.startedAt });
  }
  return result;
}

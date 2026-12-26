// SPDX-License-Identifier: MPL-2.0
// How the work of a Space stands, ready for an agent that is asked about it. No model and no reading of threads.
const day = 86400_000;
const LONGEST = 30;
const lists = {
  waitsForPerson: ["decide", "accept"],
  working: ["working", "review", "answered", "assigned"],
  waiting: ["waiting", "check", "release", "live"],
  paused: ["paused"],
};

// `board` is what the ledger says, `threads` what the computers say about the threads of this Space.
export function spaceStatus({ projects, board, threads, caretaker, away = [], now, offset = 0 }) {
  const names = new Map(projects.map(row => [row.id, row.kataProject]));
  const open = board.tasks.filter(task => task.stage !== "done");
  const running = new Set(threads.filter(thread => thread.status === "running").map(thread => thread.threadId));
  const since = task => task.at ?? task.updatedAt;
  // The person's own matters come whole. For the rest the beginning tells enough, and the task has more.
  const short = (task, text) => lists.waitsForPerson.includes(task.stage) || !(text?.length > 300) ? text : text.slice(0, 300) + "…";
  const entry = task => ({ task: `${names.get(task.project)}#${task.ref}`, title: task.title, link: "nostreka://task/" + task.uid, stage: task.stage,
    text: short(task, task.text), next: short(task, task.next), since: since(task), ...(task.wakeAt && { wakeAt: task.wakeAt }), ...(task.priority === 0 && { first: true }),
    ...(lists.working.includes(task.stage) && { threadAtWork: !!task.threadIds?.some(id => running.has(id)) }) });
  const closed = board.tasks.filter(task => task.stage === "done" && Date.parse(task.closedAt) > now - day);
  const known = new Set(Object.values(lists).flat());
  return {
    ...Object.fromEntries(Object.entries(lists).map(([key, stages]) => {
      const rows = open.filter(task => stages.includes(task.stage))
        // What stands still the longest comes first, and what waits for something before what only needs a look.
        .sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage) || Date.parse(since(a)) - Date.parse(since(b)) || a.uid.localeCompare(b.uid));
      const tasks = rows.slice(offset, offset + LONGEST).map(entry);
      if (!offset && rows.length <= LONGEST) return [key, { tasks }];
      const byStage = {};
      for (const { stage } of rows) byStage[stage] = (byStage[stage] ?? 0) + 1;
      const next = offset + LONGEST;
      return [key, { total: rows.length, byStage, tasks, ...(next < rows.length && { nextOffset: next }) }];
    })),
    notStarted: open.filter(task => !known.has(task.stage)).length,
    closedInLastDay: { total: closed.length, titles: closed.slice(0, LONGEST).map(task => task.title) },
    threads: { total: threads.length, latest: threads.slice(0, LONGEST).map(({ threadId, title, status, caretaker }) =>
      ({ title, status, link: "t3-thread://v1/" + threadId, ...(caretaker && { caretaker }) })) },
    ...(caretaker && { caretaker }),
    // An answer built on part of the picture has to say so.
    ...((board.partial || away.length) && { incomplete: { ...(board.partial && { projects: true }), ...(away.length && { computersAway: away }) } }),
  };
}

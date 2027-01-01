// SPDX-License-Identifier: MPL-2.0
// How the work of a Space stands, ready for an agent that is asked about it. No model and no reading of threads.
const day = 86400_000;
const LONGEST = 30, CHANGED = 10;
const lists = {
  waitsForPerson: ["decide", "accept"],
  working: ["working", "review", "answered", "assigned"],
  waiting: ["waiting", "check", "release", "live"],
  paused: ["paused"],
};

export const casesOf = board => board.tasks.filter(task => task.stage !== "done" && task.children?.total);

// `board` is what the ledger says, `parts` the parts of each case by its UID, `threads` what the computers say about the threads of this Space.
export function spaceStatus({ projects, board, parts = new Map(), threads, caretaker, away = [], now, offset = 0 }) {
  const names = new Map(projects.map(row => [row.id, row.kataProject]));
  const open = board.tasks.filter(task => task.stage !== "done");
  const running = new Set(threads.filter(thread => thread.status === "running").map(thread => thread.threadId));
  const quiet = threads.filter(thread => thread.quietSince);
  const describe = ({ threadId, title, status, caretaker, quietSince }) =>
    ({ title, status, link: "t3-thread://v1/" + threadId, ...(caretaker && { caretaker }), ...(quietSince && { quietSince }) });
  const since = task => task.at ?? task.updatedAt;
  // The person's own matters come whole. For the rest the beginning tells enough, and the task has more.
  const short = (task, text) => lists.waitsForPerson.includes(task.stage) || !(text?.length > 300) ? text : text.slice(0, 300) + "…";
  const entry = task => ({ task: `${names.get(task.project)}#${task.ref}`, title: task.title, link: "nostreka://task/" + task.uid, stage: task.stage,
    text: short(task, task.text), next: short(task, task.next), ...(task.options && { options: task.options }), since: since(task), ...(task.wakeAt && { wakeAt: task.wakeAt }), ...(task.priority === 0 && { first: true }),
    ...(task.together !== undefined && { onlyWithPerson: true }),
    ...(quiet.some(thread => task.threadIds?.includes(thread.threadId)) && { noVisibleProgress: true }),
    ...(lists.working.includes(task.stage) && { threadAtWork: !!task.threadIds?.some(id => running.has(id)) }) });
  const rows = new Map(board.tasks.map(task => [task.uid, task]));
  const matter = task => {
    const mine = parts.get(task.uid), { summary } = task;
    const { total, open } = mine ? { total: mine.length, open: mine.filter(part => part.stage !== "done").length } : task.children;
    const changed = summary && mine?.filter(part => Date.parse(part.updatedAt) > Date.parse(summary.at))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    // A part of a project that is not visible here counts, but keeps its title to itself.
    const shown = changed?.filter(part => names.has(part.project)).slice(0, CHANGED).map(part => {
      const { uid, title, stage, text, updatedAt } = rows.get(part.uid) ?? part;
      return { title, link: "nostreka://task/" + uid, stage, ...(stage !== "done" && text && { text: short({ stage }, text) }), at: updatedAt };
    });
    return { task: `${names.get(task.project)}#${task.ref}`, title: task.title, link: "nostreka://task/" + task.uid, stage: task.stage,
      ...(summary ? { summary } : { text: short(task, task.text), next: short(task, task.next), since: since(task) }),
      parts: { done: total - open, total },
      ...(changed?.length && { changed: { total: changed.length, parts: shown } }), ...(!mine && { partsUnread: true }) };
  };
  const cases = casesOf(board).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const closed = board.tasks.filter(task => task.stage === "done" && Date.parse(task.closedAt) > now - day);
  const yours = open.filter(task => task.together !== undefined && !task.children?.open && ["ready", "check"].includes(task.stage))
    .sort((a, b) => (b.stage === "check") - (a.stage === "check") || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const known = new Set(Object.values(lists).flat());
  return {
    ...(cases.length && !offset && { cases: cases.map(matter) }),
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
    // Nobody but the person moves these, and no question on the task says so.
    ...(yours.length && { forPersonToLead: { total: yours.length, tasks: yours.slice(0, LONGEST).map(task => ({ ...entry(task), text: undefined, next: undefined })) } }),
    notStarted: open.filter(task => !known.has(task.stage)).length,
    closedInLastDay: { total: closed.length, titles: closed.slice(0, LONGEST).map(task => task.title) },
    threads: { total: threads.length, latest: threads.slice(0, LONGEST).map(describe),
      ...(quiet.length && { noVisibleProgress: quiet.map(describe) }) },
    ...(caretaker && { caretaker }),
    // An answer built on part of the picture has to say so.
    ...((board.partial || away.length) && { incomplete: { ...(board.partial && { projects: true }), ...(away.length && { computersAway: away }) } }),
  };
}

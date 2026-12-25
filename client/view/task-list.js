// SPDX-License-Identifier: MPL-2.0
// Which tasks a board shows and what a change does to them. The page itself is in task-board.js.
export const settings = ["priority", "paused", "involve", "deep"];

// A home newer than this page may name a stage that the page does not know.
const known = ["ready", "assigned", "working", "review", "waiting", "check", "live", "release", "decide", "accept", "answered", "blocked", "paused", "done"];
export const stageOf = task => known.includes(task.stage) ? task.stage : "assigned";
export const involvement = task => task.involve ?? "report";

const plain = text => text.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");
const inTab = { all: () => true, open: task => task.stage !== "done", watch: task => !!task.watch, done: task => task.stage === "done" };
const orders = {
  recent: () => 0,
  priority: (a, b) => (a.priority ?? 9) - (b.priority ?? 9),
  oldest: (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
};

// The home sends tasks with the first in line on top and then the ones changed last.
export function visibleTasks(tasks, { tab, query = "", project, stage, priority, involve, sort = "recent" }, projectName) {
  const words = plain(query).split(/\s+/).filter(Boolean);
  return tasks.filter(task => {
    if (!inTab[tab](task) || (project && task.project !== project) || (stage && stageOf(task) !== stage)) return false;
    if (priority && String(task.priority ?? "none") !== priority) return false;
    if (involve && (involve === "deep" ? !task.deep : task.stage === "done" || involvement(task) !== involve)) return false;
    if (!words.length) return true;
    const name = projectName(task.project) ?? "";
    const text = plain([task.title, name + "#" + task.ref, task.text, task.next, ...task.labels ?? []].filter(Boolean).join(" "));
    return words.every(word => text.includes(word));
  }).sort(orders[sort]);
}

export const countTab = (tasks, tab) => tasks.filter(inTab[tab]).length;

const read = (task, key) => key === "involve" ? involvement(task) : key === "priority" ? task.priority ?? null : !!task[key];

// The setting that all these tasks share. Undefined when they differ.
export function common(tasks, key) {
  const [first, ...rest] = tasks.map(task => read(task, key));
  return rest.every(value => value === first) ? first : undefined;
}

// The changes for the tasks that `set` changes in fact, with the ones that take them back.
export function changesFor(tasks, set) {
  const changed = tasks.map(task => [task, Object.keys(set).filter(key => read(task, key) !== set[key])]).filter(([, keys]) => keys.length);
  const of = value => changed.map(([task, keys]) => ({ project: task.project, ref: task.ref, set: Object.fromEntries(keys.map(key => [key, value(task, key)])) }));
  return { changes: of((_, key) => set[key]), undo: of(read) };
}

export const taskKey = ({ project, ref }) => project + "#" + ref;

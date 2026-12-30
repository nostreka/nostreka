// SPDX-License-Identifier: MPL-2.0
// Which tasks a board shows and what a change does to them. The page itself is in task-board.js.
export const settings = ["priority", "paused", "involve", "deep"];

// A home newer than this page may name a stage that the page does not know.
const known = ["ready", "assigned", "working", "review", "waiting", "check", "live", "release", "decide", "accept", "answered", "blocked", "paused", "done"];
export const stageOf = task => known.includes(task.stage) ? task.stage : "assigned";
// Under a plan that is worked on only with the person, `together` is the title of the plan, or empty when this
// person may not see it, and is changed there.
export const planOf = task => typeof task.together === "string" ? task.together : undefined;
// Under a plan that the person handed over, `trust` is the title of that plan in the same way. A task there can still
// have its own `involve`.
export const trustedPlanOf = task => typeof task.trust === "string" ? task.trust : undefined;
export const involvement = task => task.together !== undefined ? "together" : task.involve ?? (task.trust !== undefined ? "trust" : "report");

const plain = text => text.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");
const inTab = { all: () => true, open: task => task.stage !== "done", watch: task => !!task.watch, done: task => task.stage === "done" };
const orders = {
  recent: () => 0,
  priority: (a, b) => (a.priority ?? 9) - (b.priority ?? 9),
  oldest: (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
};

// The home sends tasks with the first in line on top and then the ones changed last.
export function visibleTasks(tasks, { tab, query = "", project, stage, priority, involve, today, sort = "recent" }, projectName) {
  const day = today && new Date().toDateString();
  const words = plain(query).split(/\s+/).filter(Boolean);
  return tasks.filter(task => {
    if (!inTab[tab](task) || (project && task.project !== project) || (stage && stageOf(task) !== stage)) return false;
    if (today && (task.stage !== "done" || new Date(task.closedAt).toDateString() !== day)) return false;
    if (priority && String(task.priority ?? "none") !== priority) return false;
    if (involve === "trust") {
      // A subtask can still need acceptance even when its plan is handed over.
      if (task.trust === undefined) return false;
    } else if (involve && (involve === "deep" ? !task.deep : task.stage === "done" || involvement(task) !== involve)) return false;
    if (!words.length) return true;
    const name = projectName(task.project) ?? "";
    const text = plain([task.title, name + "#" + task.ref, task.text, task.next, ...task.labels ?? []].filter(Boolean).join(" "));
    return words.every(word => text.includes(word));
  }).sort(orders[sort]);
}

export const countTab = (tasks, tab) => tasks.filter(inTab[tab]).length;

const read = (task, key) => key === "involve" ? involvement(task) : key === "priority" ? task.priority ?? null : !!task[key];
// What the task itself says, without the trust it has from a plan. The home knows no own setting as "report".
const own = (task, key) => key === "involve" && trustedPlanOf(task) !== undefined ? task.involve ?? "report" : read(task, key);

// The setting that all these tasks share. Undefined when they differ.
export function common(tasks, key) {
  const [first, ...rest] = tasks.map(task => read(task, key));
  return rest.every(value => value === first) ? first : undefined;
}

// The changes for the tasks that `set` changes in fact, with the ones that take them back.
export function changesFor(tasks, set) {
  const changed = tasks.map(task => [task, Object.keys(set).filter(key =>
    !(key === "paused" && task.inheritedPause) && read(task, key) !== set[key] && own(task, key) !== set[key] && !(key === "involve" && planOf(task) !== undefined))]).filter(([, keys]) => keys.length);
  const of = value => changed.map(([task, keys]) => ({ project: task.project, ref: task.ref, set: Object.fromEntries(keys.map(key => [key, value(task, key)])) }));
  return { changes: of((_, key) => set[key]), undo: of(own) };
}

export const taskKey = ({ project, ref }) => project + "#" + ref;

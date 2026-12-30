// SPDX-License-Identifier: MPL-2.0
// All tasks of a Space or a project: what is going on, what waits for the person and how much they want to take part.
import { pendingReplies, quickReply, taskAnswer, trustLabel } from "./quick-reply.js";
import { getReplyDraft, setReplyDraft } from "./task-drafts.js";
import { changesFor, common, countTab, involvement, planOf, settings, stageOf, taskKey, trustedPlanOf, visibleTasks } from "./task-list.js";
import { button, dialog, el, icon, locale, notice, report, request, t, tool } from "./ui.js";

const stages = {
  ready: [t("Ready", "Do podjęcia"), "ready"], assigned: [t("Assigned", "Przypisane"), "account"],
  working: [t("In progress", "W toku"), "inProgress", "blue"], review: [t("In review", "W recenzji"), "preview", "purple"],
  waiting: [t("Waiting for a result", "Czeka na wynik"), "background", "orange"], check: [t("To verify", "Do sprawdzenia"), "search", "purple"],
  live: [t("Live", "Wdrożone"), "closed", "green"], release: [t("To release", "Do wydania"), "send", "orange"], decide: [t("Your decision", "Do decyzji"), "waiting", "rose"],
  accept: [t("To accept", "Do odbioru"), "smile", "blue"], answered: [t("Decided", "Ustalono"), "closed", "green"],
  blocked: [t("Blocked", "Zablokowane"), "failed", "red"], paused: [t("Paused", "Wstrzymane"), "pause", "orange"],
  done: [t("Closed", "Zamknięte"), "closed", "green"],
};
const involvements = {
  trust: [trustLabel, t("Agents decide on their own and write down what they chose. They ask only about what they may not or cannot do without you.",
    "Agenci sami podejmują decyzje i zapisują, co wybrali. Zapytają tylko o to, czego bez Ciebie nie wolno im zrobić albo nie potrafią.")],
  report: [t("When it’s done", "Po zakończeniu"), t("You get a summary once everything works.", "Gdy wszystko zadziała, dostaniesz podsumowanie.")],
  accept: [t("To accept the result", "Przy odbiorze"), t("The task closes only after you accept it. Tasks that build on it wait for that too.", "Zadanie zamkniemy dopiero po Twojej akceptacji. Poczekają na nią też zadania, które od niego zależą.")],
  decide: [t("For important decisions", "Przy ważnych decyzjach"), t("Agents bring options and wait for your choice.", "Agenci przedstawią opcje i poczekają na Twój wybór.")],
  together: [t("Only with me", "Tylko ze mną"), t("Agents work on it only in a conversation with you. The caretaker leaves it and its subtasks alone.",
    "Agenci pracują nad tym tylko w rozmowie z Tobą. Opiekun nie rusza ani tego, ani podzadań.")],
};
// An older home does not know "trust".
const involvementsFor = (canTrust, value) => Object.entries(involvements).filter(([key]) => key !== "trust" || canTrust || value === "trust");
const priorities = [["0", t("First in line", "Pierwszeństwo")], ["1", "P1"], ["2", "P2"], ["3", "P3"], ["4", "P4"], ["none", t("No priority", "Bez priorytetu")]];
const deepLabel = t("Deeper analysis", "Pogłębiona analiza");
const tabs = [["open", t("Open", "Otwarte")], ["done", t("Closed", "Zamknięte")], ["all", t("All", "Wszystkie")]];
const columns = [["ref", "ID"], ["title", t("Task", "Zadanie")], ["stage", t("Stage", "Stan")],
  ["priority", t("Priority", "Priorytet")], ["updatedAt", t("Updated", "Zmiana")]];

const plural = new Intl.PluralRules(locale);
const countOf = n => t(n + (n === 1 ? " task" : " tasks"), n + " " + ({ one: "zadanie", few: "zadania" }[plural.select(n)] ?? "zadań"));
const hour = new Intl.DateTimeFormat(locale, { timeStyle: "short" }), day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
const full = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
function time(iso, className) {
  const at = new Date(iso);
  const node = el("time", className, (at.toDateString() === new Date().toDateString() ? hour : day).format(at));
  node.dateTime = iso;
  node.title = full.format(at);
  return node;
}

function stageInfo(task) {
  if (task.consulting && task.stage === "waiting") return [t("Waiting for case owner", "Czeka na opiekuna sprawy"), "background", "orange"];
  return stages[stageOf(task)];
}

export function stageMark(task) {
  const [label, symbol, tone] = stageInfo(task);
  return el("span", "task-stage " + (tone ?? ""), icon(symbol), label);
}

function options(select, rows, value) {
  // Rebuilding an open list would close it.
  const next = JSON.stringify(rows);
  if (select.dataset.options !== next) {
    select.dataset.options = next;
    select.replaceChildren(...rows.map(([key, label]) => new Option(label, key)));
  }
  select.value = value;
}

function picker(label, rows, value, change) {
  const select = el("select");
  select.ariaLabel = label;
  options(select, rows, value);
  select.onchange = () => change(select.value);
  return select;
}

// Sends changes and offers to take them back. `use` gets the tasks as the home has them now.
async function changeTasks({ changes, undo }, use) {
  if (!changes.length) return;
  const { tasks, failed } = await request("changeTasks", { changes });
  use(tasks);
  if (failed.length) {
    const lost = new Set(failed.map(taskKey));
    undo = undo.filter(row => !lost.has(taskKey(row)));
  }
  const saved = changes.length - failed.length;
  const message = [saved && t(`Changed ${countOf(saved)}.`, `Zmieniono ${countOf(saved)}.`),
    failed.length && t(`Couldn’t change ${countOf(failed.length)}. Try again.`, `Nie udało się zmienić: ${countOf(failed.length)}. Spróbuj ponownie.`)].filter(Boolean).join(" ");
  notice(message, ...(undo.length ? [button(t("Undo", "Cofnij"), async () => {
    const back = await request("changeTasks", { changes: undo });
    use(back.tasks);
    notice(back.failed.length ? t("Some tasks couldn’t be changed back.", "Części zadań nie udało się przywrócić.") : undefined);
  }, "accent")] : []));
}

// How the person wants to work on these tasks. An undefined value means that the tasks differ.
function settingsForm(values, change, { canTrust, plan, trustedPlan } = {}) {
  const group = "involve-" + Math.random().toString(36).slice(2);
  const choices = involvementsFor(canTrust, values.involve).map(([key, [label, hint]]) => {
    const input = Object.assign(el("input"), { type: "radio", name: group, checked: values.involve === key,
      // Clearing the setting would just follow the plan again.
      disabled: plan !== undefined || (key === "report" && trustedPlan !== undefined && values.involve === "trust") });
    input.onchange = () => change("involve", key);
    return el("label", "option", input, el("span", "grow", el("strong", "", label), el("small", "", hint)));
  });
  const flag = (key, label, hint) => {
    const input = Object.assign(el("input"), { type: "checkbox", checked: !!values[key], indeterminate: values[key] === undefined });
    input.onchange = () => change(key, input.checked);
    return el("label", "option", input, el("span", "grow", el("strong", "", label), el("small", "", hint)));
  };
  const mixed = values.priority === undefined;
  const priority = picker(t("Priority", "Priorytet"), [...(mixed ? [["", t("Different", "Różne")]] : []), ...priorities],
    mixed ? "" : String(values.priority ?? "none"), value => { if (value) change("priority", value === "none" ? null : Number(value)); });
  return el("div", "task-settings", el("fieldset", "", el("legend", "", t("When do you want to step in?", "Kiedy chcesz się włączyć?")),
    plan !== undefined && el("small", "", plan ? t(`Set for the whole plan “${plan}”. You can change it there.`, `Ustawione dla całego planu „${plan}”. Tam możesz to zmienić.`) :
      t("Set for a whole plan in another project. You can change it there.", "Ustawione dla całego planu w innym projekcie. Tam możesz to zmienić.")),
    trustedPlan !== undefined && el("small", "", trustedPlan ? t(`The whole plan “${trustedPlan}” is left to agents. You can choose differently for this task.`, `Cały plan „${trustedPlan}” jest zostawiony agentom. Dla tego zadania możesz wybrać inaczej.`) :
      t("A whole plan in another project is left to agents. You can choose differently for this task.", "Cały plan w innym projekcie jest zostawiony agentom. Dla tego zadania możesz wybrać inaczej.")), ...choices),
    el("div", "task-options",
      el("label", "option", el("span", "grow", el("strong", "", t("Priority", "Priorytet")),
        el("small", "", t("Agents take the first in line before anything else.", "Agenci biorą zadania z pierwszeństwem przed resztą."))), priority),
      flag("deep", deepLabel, t("Agents compare solutions and check assumptions.", "Agenci porównają rozwiązania i sprawdzą założenia.")),
      values.inheritedPause ? el("small", "", t("Resume the parent task to lift this pause.", "Aby zdjąć tę pauzę, wznów zadanie nadrzędne.")) :
      flag("paused", t("Paused", "Wstrzymane"), t("Agents leave it alone until you resume it.", "Agenci nie ruszą tego, dopóki nie wznowisz."))));
}

function valuesOf(tasks) {
  const editable = tasks.filter(task => !task.inheritedPause);
  return { ...Object.fromEntries(settings.map(key => [key, common(key === "paused" ? editable : tasks, key)])),
    inheritedPause: !editable.length };
}

// What the details of a task say about the work, with everything the person can do there. `reread` gets the task anew.
export function taskWork(task, { changed, start, caretaker, close, reread, canTrust, replies = pendingReplies() }) {
  const node = el("div", "stack task-work");
  const adopt = next => {
    Object.assign(task, { text: undefined, next: undefined, options: undefined, at: undefined, asked: undefined, children: undefined, priority: undefined, watch: undefined, deep: undefined,
      paused: undefined, inheritedPause: undefined, consulting: undefined, involve: undefined, together: undefined, trust: undefined }, next);
    draw();
    changed();
  };
  async function change(set) {
    const { changes } = changesFor([task], set);
    if (!changes.length) return;
    const { tasks: [next], failed } = await request("changeTasks", { changes });
    if (next) adopt(next);
    if (failed.length) throw new Error(t("Couldn’t change the task. Try again.", "Nie udało się zmienić zadania. Spróbuj ponownie."));
  }
  // One change at a time, in the order the person made them.
  let queue = Promise.resolve();
  const enqueue = action => queue = queue.then(action).catch(error => {
    report(error);
    if (node.isConnected) draw();
  });
  const set = (key, value) => enqueue(() => change({ [key]: value }));
  let refused, previousDraft;
  const answer = async (question, action, text) => {
    refused = undefined;
    // A failure of the last try would stay beside an answer that got through.
    const failure = node.closest("dialog")?.querySelector(":scope > [role=alert]");
    if (failure) failure.textContent = "";
    const draft = getReplyDraft(question);
    let next;
    try {
      // `asked` names what is on the screen, so the answer cannot land on anything newer.
      const reply = taskAnswer(question, action, text);
      if (action === "trust") {
        next = await sendAfterUndoWindow(reply);
        if (!next) return;
      } else {
        void replies.flush();
        next = await request(reply.method, reply.params);
      }
    } catch (error) {
      if (error.status !== 409) throw error;
      const now = await reread();
      refused = action === "accept" && now.asked === question.asked && now.children?.open ? t("The task still has open subtasks.", "Zadanie ma jeszcze otwarte podzadania.") :
        t("The task changed in the meantime. This is how it stands now.", "Zadanie zmieniło się w międzyczasie. Tak wygląda teraz.");
      return adopt(now);
    }
    if (getReplyDraft(question) === draft) setReplyDraft(question, "");
    previousDraft = askedAt = undefined;
    if (action === "accept") {
      close();
      changed();
      return notice(t("Accepted and closed: ", "Odebrane i zamknięte: ") + task.title);
    }
    adopt(next);
  };
  // The dialog stays open during the same undo window as the queue. Leaving sends the answer early.
  function sendAfterUndoWindow(reply) {
    return new Promise(resolve => {
      const box = node.closest("dialog");
      const cancel = replies.hold(reply, () => {
        const sent = request(reply.method, reply.params);
        restore();
        resolve(sent);
        return sent;
      });
      const undo = button(t("Undo", "Cofnij"), () => {
        cancel();
        restore();
        asked.querySelector(".reply-trust")?.focus();
        resolve();
      }, "accent");
      const pending = el("div", "row", el("span", "grow", trustLabel), undo);
      pending.role = "status";
      node.insertBefore(pending, asked);
      asked.hidden = true;
      undo.focus();
      box?.addEventListener("close", replies.flush);
      window.addEventListener("pagehide", replies.flush);
      function restore() {
        box?.removeEventListener("close", replies.flush);
        window.removeEventListener("pagehide", replies.flush);
        asked.hidden = false;
        draw();
      }
    });
  }
  function asks(question) {
    if (task.stage === "decide" || task.stage === "accept") return quickReply(question, {
      answer: (action, text) => enqueue(() => { if (question === askedAt) return answer(question, action, text); }) });
    if (task.stage === "answered" && caretaker && task.together === undefined) return el("small", "", t("The caretaker takes this up in a moment.", "Opiekun zaraz się tym zajmie."));
    // Nothing wakes the agent that worked on this, so the next step is right here.
    if (task.stage === "answered" && start) return el("div", "row end", el("small", "grow", caretaker ? t("Your answer is on the task. Go on in the conversation that asked, or hand it to an agent.", "Odpowiedź jest przy zadaniu. Wróć do rozmowy, która pytała, albo przekaż je agentowi.") :
      t("An agent takes this up when you hand it over.", "Agent zajmie się tym, gdy mu to przekażesz.")),
      button(t("Hand to an agent", "Przekaż agentowi"), () => start(task), "primary", "threads"));
  }
  // What the person types here stays through every other change, until the task itself moves on.
  let asked, askedAt;
  function draw() {
    const open = task.stage !== "done";
    if (askedAt?.stage !== task.stage || askedAt?.asked !== task.asked ||
        (!task.asked && askedAt?.updatedAt !== task.updatedAt)) {
      if (askedAt && asked?.querySelector("textarea")) previousDraft = getReplyDraft(askedAt);
      askedAt = { ...task };
      asked = asks(askedAt);
    }
    const watch = button(task.watch ? t("Watching", "Obserwuję") : t("Watch", "Obserwuj"), () => set("watch", !task.watch), "secondary", "bookmark");
    watch.ariaPressed = String(!!task.watch);
    const next = task.next && el("div", "task-next", el("h3", "", task.stage === "decide" ? t("Your decision", "Twoja decyzja") :
      task.stage === "accept" ? t("What to try", "Co wypróbować") : t("Next step", "Następny krok")), el("p", "passage", task.next));
    const form = el("details", "", el("summary", "", t("How we work on it", "Jak pracujemy"), el("small", "", [involvements[involvement(task)][0],
      task.deep && deepLabel, task.priority !== undefined && priorities[task.priority]?.[1]].filter(Boolean).join(" · "))),
      settingsForm(valuesOf([task]), set, { canTrust: task.canTrust || canTrust, plan: planOf(task), trustedPlan: trustedPlanOf(task) }));
    form.open = !!node.querySelector("details")?.open;
    const controls = "input,select,button,textarea";
    const kept = [...node.querySelectorAll(controls)].indexOf(document.activeElement);
    const alert = refused && el("p", "warning", refused);
    if (alert) alert.role = "alert";
    node.replaceChildren(...[alert,
      el("div", "row wrap", stageMark(task), task.at && time(task.at, "muted"), el("span", "grow"), watch,
        open && task.stage !== "answered" && start && button(t("Hand to an agent", "Przekaż agentowi"), () => start(task), "secondary", "threads")),
      task.text && el("p", "passage", task.text),
      !task.text && open && el("p", "muted", task.stage === "ready" ? t("Nobody has taken this on yet.", "Nikt jeszcze tego nie podjął.") :
        t("Nobody has written down how it stands.", "Nikt jeszcze nie zapisał, jak to stoi.")),
      next, asked,
      // Never submit the previous draft as an answer to a new question.
      previousDraft && el("label", "stack", t("Previous draft", "Poprzedni szkic"),
        Object.assign(el("textarea"), { rows: 3, readOnly: true, value: previousDraft })),
      open && form].filter(Boolean));
    if (kept >= 0) node.querySelectorAll(controls)[kept]?.focus({ preventScroll: true });
  }
  draw();
  return node;
}

const updated = task => Date.parse(task.updatedAt);
const collator = new Intl.Collator(locale, { numeric: true });

function ordered(tasks, view, nameOf, folded) {
  const { sort, asc, tree, query } = view;
  const base = visibleTasks(tasks, { ...view, query: tree ? "" : query, sort: "recent" }, nameOf)
    .filter(task => !view.watch || task.watch);
  const value = task => sort === "stage" ? stageInfo(task)[0] : sort === "priority" ? task.priority ?? 9 : task[sort];
  function compare(a, b) {
    const diff = sort === "updatedAt" ? a.time - b.time : sort === "priority" ? value(a.task) - value(b.task) :
      collator.compare(value(a.task), value(b.task));
    return (asc ? diff : -diff) || updated(b.task) - updated(a.task);
  }
  const rows = base.map(task => ({ task, time: updated(task) }));
  if (!tree) return rows.sort(compare);

  // Only a parent in the current scope can collect children. A search keeps the path to each hit.
  const matches = query && new Set(visibleTasks(base, { tab: "all", query }, nameOf));
  const byId = new Map(rows.map(row => [row.task.uid, row]));
  const roots = [];
  for (const row of rows) {
    const parent = row.task.parent && byId.get(row.task.parent);
    if (parent) (parent.children ??= []).push(row);
    else roots.push(row);
  }
  const seen = new Set();
  function visit(row, keep = false) {
    if (seen.has(row)) return false;
    seen.add(row);
    keep ||= !matches || matches.has(row.task);
    row.children = (row.children ?? []).filter(child => visit(child, keep)).sort(compare);
    for (const child of row.children) row.time = Math.max(row.time, child.time);
    return keep || row.children.length > 0;
  }
  const branches = roots.filter(root => visit(root));
  // Even cyclic links must leave every task reachable.
  for (const row of rows) if (!seen.has(row) && visit(row)) branches.push(row);
  const result = [];
  function show(row, depth) {
    const expanded = row.children.length ? !folded.has(taskKey(row.task)) : undefined;
    result.push({ task: row.task, depth, expanded });
    if (expanded) for (const child of row.children) show(child, depth + 1);
  }
  for (const row of branches.sort(compare)) show(row, 0);
  return result;
}

// `place` is where the person left the board.
export function taskBoard({ keyed, openTask, newTask, place }) {
  const fresh = () => ({ tab: "open", query: "", project: "", stage: "", priority: "", involve: "", sort: "updatedAt", asc: false });
  let { tasks, projects = [], partial = false, canTrust = false, view = fresh() } = place ?? {}, failure, shown = [], last;
  const folded = new Set(place?.folded);
  const selected = new Set();
  // Counts changes and reads, so a slow answer never replaces a newer one.
  let version = 0;
  const nameOf = id => projects.find(project => project.id === id)?.name;

  const search = Object.assign(el("input"), { type: "search", autocomplete: "off", value: view.query });
  search.oninput = () => {
    folded.clear();
    view.query = search.value;
    draw();
  };
  search.onkeydown = event => { if (event.key === "Escape" && search.value) { event.preventDefault(); search.value = ""; search.oninput(); } };
  const tabBar = el("div", "space-tabs");
  tabBar.role = "group";
  tabBar.ariaLabel = t("Tasks", "Zadania");
  const mode = el("div", "task-mode", ...[t("List", "Lista"), t("Tree", "Drzewo")].map((label, index) =>
    button(label, () => { view.tree = !!index; draw(); })));
  const scope = el("div", "row wrap", tabBar, el("span", "grow"), mode);
  const filterButton = button(t("Filters", "Filtry"), () => { filters.hidden = !filters.hidden; draw(); }, "secondary", "filter");
  const filters = el("div", "task-filters");
  filters.hidden = !place?.filters;
  const filter = (key, label) => picker(label, [], "", value => { view[key] = value; draw(); });
  const projectFilter = filter("project", t("Project", "Projekt")), stageFilter = filter("stage", t("Stage", "Stan"));
  const priorityFilter = filter("priority", t("Priority", "Priorytet")), involveFilter = filter("involve", t("Your part", "Twój udział"));
  const watchOnly = Object.assign(el("input"), { type: "checkbox" });
  watchOnly.onchange = () => { view.watch = watchOnly.checked; draw(); };
  const clear = button(t("Clear", "Wyczyść"), () => {
    view = { ...fresh(), tab: view.tab, tree: view.tree, asc: view.asc, sort: view.sort };
    search.value = "";
    folded.clear();
    draw();
    search.focus();
  }, "accent");
  const todayOnly = Object.assign(el("input"), { type: "checkbox" });
  todayOnly.onchange = () => { view.today = todayOnly.checked; draw(); };
  const todayFilter = el("label", "row", todayOnly, t("Closed today", "Zamknięte dzisiaj"));
  filters.append(stageFilter, priorityFilter, involveFilter, el("label", "row", watchOnly, t("Watching", "Obserwuję")), todayFilter, clear);
  const find = el("label", "task-find", icon("search"), search);
  const newLabel = t("New task", "Nowe zadanie");
  const create = newTask && button(el("span", "", newLabel), () => newTask(view.project, projects), "primary", "add");
  if (create) {
    create.hidden = true;
    create.ariaLabel = create.title = newLabel;
  }
  const controls = el("div", "task-controls", find, projectFilter, filterButton, create);
  const all = Object.assign(el("input"), { type: "checkbox", ariaLabel: t("Select all shown tasks", "Zaznacz wszystkie widoczne zadania") });
  all.onchange = () => {
    last = undefined;
    if (all.checked) for (const task of shown) selected.add(taskKey(task));
    else selected.clear();
    draw();
  };
  const summary = el("span", "grow");
  summary.role = "status";
  function order(key) {
    view.asc = key === view.sort ? !view.asc : key !== "updatedAt";
    view.sort = key;
    draw();
  }
  const headers = columns.map(([key, label]) => button(label, () => order(key), "task-sort"));
  const sort = picker(t("Order", "Kolejność"), columns.flatMap(([key, label]) =>
    [[key + "-", label + " ↓"], [key + "+", label + " ↑"]]), "", value => {
    view.sort = value.slice(0, -1);
    view.asc = value.endsWith("+");
    draw();
  });
  const resultCount = el("span", "grow");
  const head = el("div", "ticket-grid ticket-heading", el("label", "ticket-check", all),
    ...headers, el("div", "ticket-mobile", resultCount, sort));
  const watchAll = button("", () => {
    const rows = chosen();
    return changeTasks(changesFor(rows, { watch: !rows.every(task => task.watch) }), adopt);
  }, "", "bookmark");
  const edit = button(t("Edit", "Edytuj"), editSelected, "primary");
  const none = tool(t("Clear selection", "Wyczyść zaznaczenie"), "close", () => { selected.clear(); last = undefined; draw(); all.focus(); });
  const bar = el("div", "task-bar wrap", summary, watchAll, edit, none);
  const rows = keyed(row);
  const note = el("p", "muted");
  const retry = button(t("Retry", "Spróbuj ponownie"), load, "accent");
  const toolbar = el("div", "ticket-toolbar", scope, controls, filters, bar);
  const node = el("div", "task-board", toolbar, head, rows.list, note, retry);
  // Holding Shift selects everything between two checkboxes.
  rows.list.addEventListener("click", event => {
    const box = event.target.closest("input[type=checkbox]");
    if (!box) return;
    const key = box.closest("[data-key]").dataset.key;
    const from = shown.findIndex(task => taskKey(task) === last), to = shown.findIndex(task => taskKey(task) === key);
    const range = event.shiftKey && from >= 0 ? shown.slice(Math.min(from, to), Math.max(from, to) + 1) : [shown[to]];
    for (const task of range) selected[box.checked ? "add" : "delete"](taskKey(task));
    last = key;
    // The click has yet to settle on the box that this would replace.
    queueMicrotask(draw);
  });

  const chosen = () => tasks.filter(task => selected.has(taskKey(task)));

  function row({ task, name, picked, depth, expanded }) {
    const box = Object.assign(el("input"), { type: "checkbox", checked: picked, ariaLabel: t("Select: ", "Zaznacz: ") + task.title });
    const ref = "#" + task.ref;
    const project = name ?? task.project;
    const id = button(el("span", "truncate", ref, el("small", "truncate", project)), () => openTask(task), "ticket-id");
    id.tabIndex = -1;
    id.title = project + ref;
    const meta = el("span", "ticket-mobile", stageMark(task), el("span", "truncate", project + ref), time(task.updatedAt));
    const extra = [task.children && t(`${task.children.total - task.children.open} of ${task.children.total} subtasks`,
      `podzadania ${task.children.total - task.children.open}/${task.children.total}`),
      task.stage !== "done" && { accept: t("You accept", "Odbiór"), decide: t("You decide", "Decyduję"),
        together: t("Only with you", "Tylko ze mną"), trust: involvements.trust[0] }[involvement(task)], task.deep && deepLabel].filter(Boolean).join(" · ");
    const subject = el("span", "grow", el("span", "truncate", task.title), meta, extra && el("small", "truncate", extra));
    const open = button(subject, () => openTask(task), "ticket-open");
    open.title = project + ref + " · " + task.title;
    open.ariaLabel = [open.title, stageInfo(task)[0], extra].filter(Boolean).join(" · ");
    let fold;
    if (expanded !== undefined) {
      fold = tool((expanded ? t("Collapse subtasks", "Zwiń podzadania") : t("Expand subtasks", "Rozwiń podzadania")) + " " + ref,
        "back", () => { folded[expanded ? "add" : "delete"](taskKey(task)); draw(); });
      fold.ariaExpanded = String(expanded);
    }
    const subjectCell = el("div", "ticket-subject", fold, open);
    if (depth !== undefined) subjectCell.style.paddingInlineStart = `min(${Math.min(depth, 8) * 14 + (fold ? 0 : 22)}px, 30%)`;
    const priority = task.priority;
    const bars = priority !== undefined && el("span", "ticket-bars", ...[1, 2, 3, 4].map(n => el("i", n <= 5 - priority ? "filled" : "")));
    const pr = el("span", "ticket-priority" + (priority === 0 ? " task-first" : ""), bars, priority === undefined ? "—" : "P" + priority);
    if (task.stage !== "done") {
      const current = String(priority ?? "none");
      const select = picker(t("Priority ", "Priorytet ") + project + ref, priorities, current, async value => {
        if (select.ariaBusy === "true") return;
        select.ariaBusy = "true";
        try { await changeTasks(changesFor([task], { priority: value === "none" ? null : Number(value) }), adopt); }
        catch (error) { report(error); }
        finally { select.value = current; select.ariaBusy = "false"; }
      });
      pr.append(select);
    }
    const watch = tool((task.watch ? t("Stop watching: ", "Przestań obserwować: ") : t("Watch: ", "Obserwuj: ")) + task.title, "bookmark",
      () => changeTasks(changesFor([task], { watch: !task.watch }), adopt));
    watch.ariaPressed = String(!!task.watch);
    return el("div", "ticket-grid ticket-record" + (picked ? " picked" : ""), el("label", "ticket-check", box),
      id, subjectCell, stageMark(task), pr, time(task.updatedAt), watch);
  }

  function adopt(changedTasks) {
    version++;
    const next = new Map(changedTasks.map(task => [taskKey(task), task]));
    tasks = tasks.map(task => next.get(taskKey(task)) ?? task);
    draw();
  }

  function editSelected() {
    const rows = chosen().filter(task => task.stage !== "done");
    if (!rows.length) return;
    const set = {}, before = valuesOf(rows);
    const count = el("small", "grow");
    count.role = "status";
    const save = button(t("Save changes", "Zapisz zmiany"), async () => {
      await changeTasks(changesFor(rows, set), adopt);
      box.close();
      selected.clear();
      draw();
    }, "primary");
    const update = () => {
      const { length } = changesFor(rows, set).changes;
      save.disabled = !length;
      count.textContent = length ? t(`Changes ${length} of ${countOf(rows.length)}`, `Zmiany w ${length} z ${rows.length} ${rows.length === 1 ? "zadania" : "zadań"}`) : "";
    };
    const names = el("details", "", el("summary", "", countOf(rows.length)), ...rows.map(task => el("small", "", task.title)));
    const box = dialog(t("Edit tasks", "Edytuj zadania"), names, settingsForm(before, (key, value) => { set[key] = value; update(); }, { canTrust }),
      el("div", "row end", count, button(t("Cancel", "Anuluj"), () => box.close()), save));
    box.classList.add("task-details");
    update();
  }

  function draw() {
    const loaded = !!tasks;
    toolbar.hidden = head.hidden = !loaded;
    if (loaded) {
      search.placeholder = search.ariaLabel = t("Search by title or #ID", "Szukaj po tytule lub #ID");
      const inTab = tasks.filter(task => view.tab === "all" || (task.stage === "done") === (view.tab === "done"));
      const present = new Set(inTab.map(stageOf));
      const projectOptions = projects.map(({ id, name }) => [id, name]);
      if (view.project && !nameOf(view.project)) projectOptions.push([view.project, t("Unavailable project", "Niedostępny projekt")]);
      options(projectFilter, [["", t("Every project", "Każdy projekt")], ...projectOptions], view.project);
      projectFilter.hidden = projects.length < 2 && !view.project;
      options(stageFilter, [["", t("Every stage", "Każdy stan")], ...Object.entries(stages).filter(([key]) => present.has(key) || key === view.stage).map(([key, [label]]) => [key, label])], view.stage);
      options(priorityFilter, [["", t("Every priority", "Każdy priorytet")], ...priorities], view.priority);
      options(involveFilter, [["", t("Your part", "Twój udział")], ...involvementsFor(canTrust, view.involve).map(([key, [label]]) => [key, label]), ["deep", deepLabel]], view.involve);
      const orderedRows = ordered(tasks, view, nameOf, folded);
      shown = orderedRows.map(row => row.task);
      const visible = new Set(shown.map(taskKey));
      for (const key of selected) if (!visible.has(key)) selected.delete(key);
      if (!visible.has(last)) last = undefined;
      const activeFilters = ["project", "stage", "priority", "involve", "watch", "today"].filter(key => view[key]).length;
      filterButton.lastChild.data = t("Filters", "Filtry") + (activeFilters ? " · " + activeFilters : "");
      filterButton.ariaExpanded = String(!filters.hidden);
      filterButton.ariaPressed = String(!!activeFilters);
      clear.hidden = !activeFilters && !view.query;
      watchOnly.checked = !!view.watch;
      todayOnly.checked = !!view.today;
      todayFilter.hidden = view.tab === "open";
      for (const [i, toggle] of [...mode.children].entries()) toggle.ariaPressed = String(!!view.tree === !!i);
      const held = [...tabBar.children].indexOf(document.activeElement);
      tabBar.replaceChildren(...tabs.map(([key, label]) => {
        const choice = button(label, () => {
          view.tab = key;
          if (key === "open") view.today = false;
          if ((key === "done" && view.stage !== "done") || (key === "open" && view.stage === "done")) view.stage = "";
          draw();
        });
        choice.append(el("small", "", countTab(tasks, key)));
        choice.ariaPressed = String(view.tab === key);
        return choice;
      }));
      if (held >= 0) tabBar.children[held]?.focus({ preventScroll: true });
      const n = selected.size;
      all.checked = !!n && n === shown.length;
      all.indeterminate = !!n && n < shown.length;
      all.disabled = !shown.length;
      summary.textContent = t(`${n} selected`, `Wybrano ${n}`);
      resultCount.textContent = countOf(shown.length);
      sort.value = view.sort + (view.asc ? "+" : "-");
      headers.forEach((header, i) => {
        const [key, label] = columns[i];
        const active = view.sort === key;
        header.textContent = label + (key === "title" && (view.query || activeFilters) ? " · " + shown.length : "");
        header.ariaPressed = String(active);
        if (active) header.append(icon(view.asc ? "send" : "down"));
        header.ariaLabel = t("Sort by ", "Sortuj według ") + label + (active ?
          (view.asc ? t(", ascending", ", rosnąco") : t(", descending", ", malejąco")) : "");
      });
      bar.hidden = !n;
      edit.hidden = !chosen().some(task => task.stage !== "done");
      watchAll.lastChild.data = n && chosen().every(task => task.watch) ? t("Stop watching", "Nie obserwuj") : t("Watch", "Obserwuj");
      rows.sync(orderedRows.map(({ task, depth, expanded }) => ({ key: taskKey(task), task, name: nameOf(task.project),
        picked: selected.has(taskKey(task)), depth, expanded })));
    }
    note.textContent = failure?.status === 403 ? t("Update Nostreka AI on the computer with Tet to see all tasks here.",
      "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć tu wszystkie zadania.") : failure ? t("Couldn’t load the tasks.", "Nie udało się wczytać zadań.") : !loaded ? t("Loading tasks…", "Wczytuję zadania…") :
      [!shown.length && (view.watch && !view.query ? t("Use the bookmark on a task to keep an eye on it here.", "Zaznacz zakładkę przy zadaniu, żeby mieć je tu na oku.") : t("No matching tasks.", "Brak pasujących zadań.")),
        view.tab !== "open" && !view.today && t("Closed in the last 7 days.", "Zamknięte w ostatnich 7 dniach."),
        partial && t("Some projects couldn’t be loaded.", "Nie udało się wczytać części projektów.")].filter(Boolean).join(" ");
    note.hidden = !note.textContent;
    retry.hidden = !failure || failure.status === 403;
  }

  async function load() {
    const mine = ++version;
    try {
      const answer = await request("taskBoard");
      if (mine !== version) return;
      ({ tasks, projects, partial, canTrust = false } = answer);
      if (create) create.hidden = !answer.canCreate || !projects.length;
      failure = undefined;
    } catch (error) {
      if (error.name === "AbortError" || mine !== version) return;
      failure = error;
    }
    draw();
  }

  draw();
  return { node, load,
    filter({ stage = "", project = "", tab = "open", today = false } = {}) {
      view = { ...fresh(), tab, project, stage, today };
      search.value = "";
      filters.hidden = !stage && !today;
      selected.clear();
      folded.clear();
      last = undefined;
      draw();
    },
    // A project that left the Space takes its tasks along.
    keep(inside) {
      if (!tasks || projects.every(project => inside.has(project.id))) return;
      if (view.project && !inside.has(view.project)) view.project = "";
      projects = projects.filter(project => inside.has(project.id));
      tasks = tasks.filter(task => inside.has(task.project));
      draw();
    },
    place: () => ({ tasks, projects, partial, canTrust, view, folded: [...folded], filters: !filters.hidden }) };
}

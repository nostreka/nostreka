// SPDX-License-Identifier: MPL-2.0
// All tasks of a Space or a project: what is going on, what waits for the person and how much they want to take part.
import { changesFor, common, countTab, involvement, settings, stageOf, taskKey, visibleTasks } from "./task-list.js";
import { button, dialog, el, icon, locale, notice, report, request, t, tool } from "./ui.js";

const stages = {
  ready: [t("Ready", "Do podjęcia"), "ready"], assigned: [t("Assigned", "Przypisane"), "account"],
  working: [t("In progress", "W toku"), "inProgress", "blue"], review: [t("In review", "W recenzji"), "preview", "purple"],
  waiting: [t("Waiting for a result", "Czeka na wynik"), "background", "orange"], check: [t("To verify", "Do sprawdzenia"), "search", "purple"],
  live: [t("Live", "Wdrożone"), "closed", "green"], release: [t("To release", "Do wydania"), "send", "orange"], decide: [t("Your decision", "Do decyzji"), "waiting", "rose"],
  accept: [t("Ready for you to try", "Do wypróbowania"), "smile", "blue"], answered: [t("Decided", "Ustalono"), "closed", "green"],
  blocked: [t("Blocked", "Zablokowane"), "failed", "red"], paused: [t("Paused", "Wstrzymane"), "pause", "orange"],
  done: [t("Closed", "Zamknięte"), "closed", "green"],
};
const involvements = {
  report: [t("When it’s done", "Po zakończeniu"), t("You get a summary once everything works.", "Gdy wszystko zadziała, dostaniesz podsumowanie.")],
  accept: [t("To accept the result", "Przy odbiorze"), t("The task closes only after you accept it.", "Zadanie zamkniemy dopiero po Twojej akceptacji.")],
  decide: [t("For important decisions", "Przy ważnych decyzjach"), t("Agents bring options and wait for your choice.", "Agenci przedstawią opcje i poczekają na Twój wybór.")],
};
const priorities = [["0", t("First in line", "Pierwszeństwo")], ["1", "P1"], ["2", "P2"], ["3", "P3"], ["4", "P4"], ["none", t("No priority", "Bez priorytetu")]];
const deepLabel = t("Deeper analysis", "Pogłębiona analiza");
const tabs = [["open", t("Open", "Otwarte")], ["watch", t("Watching", "Obserwuję")], ["done", t("Closed", "Zamknięte")]];
const orders = [["recent", t("Recently changed", "Ostatnio zmienione")], ["priority", t("By priority", "Według priorytetu")], ["oldest", t("Longest untouched", "Najdawniej zmienione")]];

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

export function stageMark(task) {
  const [label, symbol, tone] = stages[stageOf(task)];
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
function settingsForm(values, change) {
  const group = "involve-" + Math.random().toString(36).slice(2);
  const choices = Object.entries(involvements).map(([key, [label, hint]]) => {
    const input = Object.assign(el("input"), { type: "radio", name: group, checked: values.involve === key });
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
  return el("div", "task-settings", el("fieldset", "", el("legend", "", t("When do you want to step in?", "Kiedy chcesz się włączyć?")), ...choices),
    el("div", "task-options",
      el("label", "option", el("span", "grow", el("strong", "", t("Priority", "Priorytet")),
        el("small", "", t("Agents take the first in line before anything else.", "Agenci biorą zadania z pierwszeństwem przed resztą."))), priority),
      flag("deep", deepLabel, t("Agents compare solutions and check assumptions.", "Agenci porównają rozwiązania i sprawdzą założenia.")),
      flag("paused", t("Paused", "Wstrzymane"), t("Agents leave it alone until you resume it.", "Agenci nie ruszą tego, dopóki nie wznowisz."))));
}

const valuesOf = tasks => Object.fromEntries(settings.map(key => [key, common(tasks, key)]));

// What the details of a task say about the work, with everything the person can do there.
export function taskWork(task, { changed, start, caretaker, close }) {
  const node = el("div", "stack task-work");
  const adopt = next => {
    Object.assign(task, { text: undefined, next: undefined, at: undefined, priority: undefined, watch: undefined, deep: undefined,
      paused: undefined, involve: undefined }, next);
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
  const set = (key, value) => { queue = queue.then(() => change({ [key]: value })).catch(error => { report(error); if (node.isConnected) draw(); }); };
  const answer = async (action, text) => {
    const next = await request("answerTask", { project: task.project, ref: task.ref, action, text });
    if (next.stage === "done") {
      close();
      changed();
      return notice(t("Accepted and closed: ", "Odebrane i zamknięte: ") + task.title);
    }
    adopt(next);
  };
  // The words stay in the field until the home has them.
  function reply(label, placeholder, note, extra) {
    const input = Object.assign(el("textarea"), { rows: 3, placeholder, ariaLabel: placeholder });
    const send = button(label, () => answer("answer", input.value.trim()), "primary");
    send.disabled = true;
    input.oninput = () => { send.disabled = !input.value.trim(); };
    return el("div", "stack", input, el("div", "row end", el("small", "grow", note), extra, send));
  }
  function asks() {
    if (task.stage === "decide") return reply(t("Save decision", "Zapisz decyzję"), t("What do you decide?", "Jak ma być?"),
      t("It stays on the task for agents.", "Zostanie przy zadaniu dla agentów."));
    if (task.stage === "answered" && caretaker) return el("small", "", t("The caretaker takes this up in a moment.", "Opiekun zaraz się tym zajmie."));
    // Nothing wakes the agent that worked on this, so the next step is right here.
    if (task.stage === "answered" && start) return el("div", "row end", el("small", "grow", t("An agent takes this up when you hand it over.", "Agent zajmie się tym, gdy mu to przekażesz.")),
      button(t("Hand to an agent", "Przekaż agentowi"), () => start(task), "primary", "threads"));
    if (task.stage !== "accept") return;
    const place = el("div", "row end");
    place.append(button(t("Not yet", "Jeszcze nie"), () => {
      const form = reply(t("Send back", "Oddaj do poprawy"), t("What still needs to change?", "Co trzeba jeszcze poprawić?"), "");
      place.replaceWith(form);
      form.querySelector("textarea").focus();
    }), button(t("Accept", "Akceptuję"), () => answer("accept"), "primary"));
    return el("div", "", place);
  }
  // What the person types here stays through every other change, until the task itself moves on.
  let asked, askedAt;
  function draw() {
    const open = task.stage !== "done";
    if (askedAt !== task.stage) [asked, askedAt] = [asks(), task.stage];
    const watch = button(task.watch ? t("Watching", "Obserwuję") : t("Watch", "Obserwuj"), () => change({ watch: !task.watch }), "secondary", "bookmark");
    watch.ariaPressed = String(!!task.watch);
    const next = task.next && el("div", "task-next", el("h3", "", task.stage === "decide" ? t("Your decision", "Twoja decyzja") :
      task.stage === "accept" ? t("What to try", "Co wypróbować") : t("Next step", "Następny krok")), el("p", "passage", task.next));
    const form = el("details", "", el("summary", "", t("How we work on it", "Jak pracujemy"), el("small", "", [involvements[involvement(task)][0],
      task.deep && deepLabel, task.priority !== undefined && priorities[task.priority]?.[1]].filter(Boolean).join(" · "))),
      settingsForm(valuesOf([task]), set));
    form.open = !!node.querySelector("details")?.open;
    const kept = document.activeElement?.closest?.(".task-work") === node && [...node.querySelectorAll("input,select,button")].indexOf(document.activeElement);
    node.replaceChildren(...[
      el("div", "row wrap", stageMark(task), task.at && time(task.at, "muted"), el("span", "grow"), watch,
        open && task.stage !== "answered" && start && button(t("Hand to an agent", "Przekaż agentowi"), () => start(task), "secondary", "threads")),
      task.text && el("p", "passage", task.text),
      !task.text && open && el("p", "muted", task.stage === "ready" ? t("Nobody has taken this on yet.", "Nikt jeszcze tego nie podjął.") :
        t("Nobody has written down how it stands.", "Nikt jeszcze nie zapisał, jak to stoi.")),
      next, asked, open && form].filter(Boolean));
    if (kept >= 0) node.querySelectorAll("input,select,button")[kept]?.focus({ preventScroll: true });
  }
  draw();
  return node;
}

// `place` is where the person left the board.
export function taskBoard({ keyed, openTask, place }) {
  const fresh = () => ({ tab: "open", query: "", project: "", stage: "", priority: "", involve: "", sort: "recent" });
  let { tasks, projects = [], partial = false, view = fresh() } = place ?? {}, failure, shown = [], last;
  const selected = new Set();
  // Counts changes and reads, so a slow answer never replaces a newer one.
  let version = 0;
  const nameOf = id => projects.find(project => project.id === id)?.name;

  const search = Object.assign(el("input"), { type: "search", autocomplete: "off", value: view.query });
  search.oninput = () => {
    // Closed work is part of what somebody looks for.
    if (!view.query && search.value) view.tab = "all";
    if (!search.value && view.tab === "all") view.tab = "open";
    view.query = search.value;
    draw();
  };
  search.onkeydown = event => { if (event.key === "Escape" && search.value) { event.preventDefault(); search.value = ""; search.oninput(); } };
  const focus = el("div", "task-focus");
  const tabBar = el("div", "space-tabs");
  tabBar.role = "group";
  tabBar.ariaLabel = t("Tasks", "Zadania");
  const filterButton = button(t("Filters", "Filtry"), () => { filters.hidden = !filters.hidden; draw(); }, "secondary", "filter");
  const filters = el("div", "task-filters");
  filters.hidden = !place?.filters;
  const filter = (key, label) => {
    const select = picker(label, [], "", value => { view[key] = value; draw(); });
    filters.append(select);
    return select;
  };
  const projectFilter = filter("project", t("Project", "Projekt")), stageFilter = filter("stage", t("Stage", "Stan"));
  const priorityFilter = filter("priority", t("Priority", "Priorytet")), involveFilter = filter("involve", t("Your part", "Twój udział"));
  const clear = button(t("Clear", "Wyczyść"), () => {
    view = { ...fresh(), sort: view.sort };
    search.value = "";
    draw();
  }, "accent");
  filters.append(clear);
  const all = Object.assign(el("input"), { type: "checkbox", ariaLabel: t("Select all shown tasks", "Zaznacz wszystkie widoczne zadania") });
  all.onchange = () => {
    if (all.checked) for (const task of shown) selected.add(taskKey(task));
    else selected.clear();
    draw();
  };
  const summary = el("span", "grow");
  summary.role = "status";
  const sort = picker(t("Order", "Kolejność"), orders, view.sort, value => { view.sort = value; draw(); });
  const watchAll = button("", () => {
    const rows = chosen();
    return changeTasks(changesFor(rows, { watch: !rows.every(task => task.watch) }), adopt);
  }, "", "bookmark");
  const edit = button(t("Edit", "Edytuj"), editSelected, "primary");
  const none = tool(t("Clear selection", "Wyczyść zaznaczenie"), "close", () => { selected.clear(); draw(); all.focus(); });
  const bar = el("div", "task-bar", all, summary, sort, watchAll, edit, none);
  const rows = keyed(row);
  const note = el("p", "muted");
  const retry = button(t("Retry", "Spróbuj ponownie"), load, "accent");
  const node = el("div", "task-board", search, focus, el("div", "space-pick", tabBar, filterButton), filters, bar, rows.list, note, retry);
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

  function row({ task, name, picked }) {
    const box = Object.assign(el("input"), { type: "checkbox", checked: picked, ariaLabel: t("Select: ", "Zaznacz: ") + task.title });
    const first = task.priority === 0;
    const meta = el("span", "task-meta", name && el("span", "", name), time(task.closedAt ?? task.updatedAt),
      task.children && el("span", "", t(`${task.children.total - task.children.open} of ${task.children.total} subtasks`, `podzadania ${task.children.total - task.children.open}/${task.children.total}`)),
      task.priority !== undefined && el("span", first ? "task-first" : "", first ? priorities[0][1] : "P" + task.priority),
      task.stage !== "done" && task.involve && el("span", "accent", task.involve === "accept" ? t("You accept", "Odbiór") : t("You decide", "Decyduję")),
      task.deep && el("span", "accent", deepLabel));
    const say = view.stage === "accept" || view.stage === "decide" ? task.next : undefined;
    const open = button(el("span", "task-text", el("strong", "", task.title), stageMark(task), meta, say && el("span", "task-say", say)), () => openTask(task), "task-open");
    open.title = (nameOf(task.project) ?? "") + "#" + task.ref;
    const watch = tool((task.watch ? t("Stop watching: ", "Przestań obserwować: ") : t("Watch: ", "Obserwuj: ")) + task.title, "bookmark",
      () => changeTasks(changesFor([task], { watch: !task.watch }), adopt));
    watch.ariaPressed = String(!!task.watch);
    return el("div", "task-item" + (picked ? " picked" : ""), el("label", "task-check", box), open, watch);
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
      count.textContent = length ? t(`Changes ${length} of ${countOf(rows.length)}`, `Zmiany w ${length} z ${rows.length} zadań`) : "";
    };
    const names = el("details", "", el("summary", "", countOf(rows.length)), ...rows.map(task => el("small", "", task.title)));
    const box = dialog(t("Edit tasks", "Edytuj zadania"), names, settingsForm(before, (key, value) => { set[key] = value; update(); }),
      el("div", "row end", count, button(t("Cancel", "Anuluj"), () => box.close()), save));
    box.classList.add("task-details");
    update();
  }

  function spots() {
    if (view.tab !== "open" || view.query || view.project || view.stage || view.priority || view.involve || !filters.hidden) return [];
    const spot = (stage, label, one, many) => {
      const found = tasks.filter(task => task.stage === stage);
      if (!found.length) return [];
      const show = () => found.length === 1 ? openTask(found[0]) : (view.stage = stage, draw());
      return [button(el("span", "grow", el("small", "", label), el("strong", "", found.length === 1 ? one(found[0]) : many(found.length))), show, "", stages[stage][1])];
    };
    return [...spot("decide", t("Your decision", "Twoja decyzja"), task => task.next ?? task.title, n => t(countOf(n) + " wait for your decision", countOf(n) + " do decyzji")),
      ...spot("accept", t("Ready for you to try", "Do wypróbowania"), task => task.title, n => t(countOf(n) + " to try", countOf(n) + " do wypróbowania"))];
  }

  function draw() {
    const loaded = !!tasks;
    for (const part of [search, tabBar.parentNode, bar]) part.hidden = !loaded;
    if (loaded) {
      search.placeholder = search.ariaLabel = t(`Search ${countOf(tasks.length)}`, `Szukaj w ${tasks.length} zadaniach`);
      const inTab = tasks.filter(task => view.tab === "all" || (view.tab === "watch" ? task.watch : (task.stage === "done") === (view.tab === "done")));
      const present = new Set(inTab.map(stageOf));
      if (view.project && !nameOf(view.project)) view.project = "";
      options(projectFilter, [["", t("Every project", "Każdy projekt")], ...projects.map(({ id, name }) => [id, name])], view.project);
      projectFilter.hidden = projects.length < 2;
      options(stageFilter, [["", t("Every stage", "Każdy stan")], ...Object.entries(stages).filter(([key]) => present.has(key) || key === view.stage).map(([key, [label]]) => [key, label])], view.stage);
      options(priorityFilter, [["", t("Every priority", "Każdy priorytet")], ...priorities], view.priority);
      options(involveFilter, [["", t("Your part", "Twój udział")], ...Object.entries(involvements).map(([key, [label]]) => [key, label]), ["deep", deepLabel]], view.involve);
      shown = visibleTasks(tasks, view, nameOf);
      const visible = new Set(shown.map(taskKey));
      for (const key of selected) if (!visible.has(key)) selected.delete(key);
      const active = ["project", "stage", "priority", "involve"].filter(key => view[key]).length;
      filterButton.lastChild.data = t("Filters", "Filtry") + (active ? " · " + active : "");
      filterButton.ariaExpanded = String(!filters.hidden);
      filterButton.ariaPressed = String(!!active);
      clear.hidden = !active && !view.query;
      const found = spots();
      focus.replaceChildren(...found);
      focus.hidden = !found.length;
      const held = [...tabBar.children].indexOf(document.activeElement);
      tabBar.replaceChildren(...[...(view.query ? [["all", t("All", "Wszystkie")]] : []), ...tabs].map(([key, label]) => {
        const choice = button(label, () => { view.tab = key; if (key !== "open") view.stage = ""; draw(); tabBar.querySelector("[aria-pressed=true]")?.focus(); });
        choice.append(el("small", "", countTab(tasks, key)));
        choice.ariaPressed = String(view.tab === key);
        return choice;
      }));
      if (held >= 0) tabBar.children[held]?.focus({ preventScroll: true });
      const n = selected.size;
      all.checked = !!n && n === shown.length;
      all.indeterminate = !!n && n < shown.length;
      summary.textContent = n ? t(`${n} selected`, `Wybrano ${n}`) : shown.length === inTab.length ? countOf(shown.length) : t(`${shown.length} of ${countOf(inTab.length)}`, `${shown.length} z ${inTab.length} zadań`);
      sort.hidden = !!n;
      for (const part of [watchAll, edit, none]) part.hidden = !n;
      edit.hidden ||= !chosen().some(task => task.stage !== "done");
      watchAll.lastChild.data = n && chosen().every(task => task.watch) ? t("Stop watching", "Nie obserwuj") : t("Watch", "Obserwuj");
      bar.hidden = !shown.length;
      rows.sync(shown.map(task => ({ key: taskKey(task), task, name: projects.length > 1 ? nameOf(task.project) : undefined, picked: selected.has(taskKey(task)), say: view.stage })));
    }
    note.textContent = failure?.status === 403 ? t("Update Nostreka AI on the computer with Tet to see all tasks here.",
      "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć tu wszystkie zadania.") : failure ? t("Couldn’t load the tasks.", "Nie udało się wczytać zadań.") : !loaded ? t("Loading tasks…", "Wczytuję zadania…") :
      [!shown.length && (view.tab === "watch" && !view.query ? t("Use the bookmark on a task to keep an eye on it here.", "Zaznacz zakładkę przy zadaniu, żeby mieć je tu na oku.") : t("No matching tasks.", "Brak pasujących zadań.")),
        view.tab === "done" && t("Closed in the last 7 days.", "Zamknięte w ostatnich 7 dniach."),
        partial && t("Some projects couldn’t be loaded.", "Nie udało się wczytać części projektów.")].filter(Boolean).join(" ");
    note.hidden = !note.textContent;
    retry.hidden = !failure || failure.status === 403;
  }

  async function load() {
    const mine = ++version;
    try {
      const answer = await request("taskBoard");
      if (mine !== version) return;
      ({ tasks, projects, partial } = answer);
      failure = undefined;
    } catch (error) {
      if (error.name === "AbortError" || mine !== version) return;
      failure = error;
    }
    draw();
  }

  draw();
  return { node, load,
    // A project that left the Space takes its tasks along.
    keep(inside) {
      if (!tasks || projects.every(project => inside.has(project.id))) return;
      projects = projects.filter(project => inside.has(project.id));
      tasks = tasks.filter(task => inside.has(task.project));
      draw();
    },
    place: () => ({ tasks, projects, partial, view, filters: !filters.hidden }) };
}

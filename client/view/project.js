// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, icon, report, request, reset, t, tool } from "./ui.js";
import { storageView } from "./storage.js";
import { spaceFiles } from "./space-files.js";
import { currentSpace, projectList } from "./spaces.js";

const groups = {
  inProgress: t("In progress", "W toku"),
  ready: t("Ready to start", "Gotowe do podjęcia"),
  closed: t("Recently closed", "Ostatnio zamknięte"),
};

async function threadLinks(tasks) {
  const ids = [...new Set(tasks.flatMap(task => task.threadIds ?? []))];
  if (!ids.length) return;
  const threads = await request("taskThreads", { ids });
  for (const task of tasks) {
    task.links = task.threadIds?.flatMap(id => threads.filter(thread => thread.threadId === id).map(thread =>
      button(el("span", "truncate", thread.title || t("Untitled", "Bez tytułu")),
        () => request("openTaskThread", thread), "task-thread", "threads")));
  }
}

function proposal({ id, reason, evidence, duplicate }, reload) {
  const heading = duplicate ? t("Close as a duplicate of #", "Zamknąć jako duplikat #") + duplicate + "?" :
    reason === "done" ? t("Close as completed?", "Zamknąć jako wykonane?") :
      t("Close as obsolete?", "Zamknąć jako nieaktualne?");
  const keep = button(t("Keep open", "Zostaw otwarte"), () => resolve("keep"));
  const close = button(t("Close task", "Zamknij zadanie"), () => resolve("close"), "primary");
  async function resolve(action) {
    keep.disabled = close.disabled = true;
    try {
      await request("resolveTaskProposal", { id, action });
      keep.closest("dialog")?.close();
      await reload();
    } catch (error) {
      if (error.name === "AbortError") return;
      keep.disabled = close.disabled = error.status === 409;
      throw new Error(error.status === 409 ?
        t("This proposal is out of date. Reopen the task.", "Propozycja jest nieaktualna. Otwórz zadanie ponownie.") :
        t("Couldn’t save your decision. Check the task in Kata.", "Nie udało się zapisać decyzji. Sprawdź zadanie w Kata."));
    }
  }
  return el("section", "stack task-proposal", el("h3", "", heading), el("p", "passage", evidence),
    el("div", "row end", keep, close));
}

async function details(ref, message, current, reload) {
  const task = await request("projectTasks", { issue: ref }).catch(error => {
    if (error.name === "AbortError") throw error;
    throw new Error(t("Couldn’t open this task.", "Nie udało się otworzyć zadania."));
  });
  if (!current()) return;
  await threadLinks([task]);
  if (!current()) return;
  const box = dialog(task.title, el("small", "", "Kata · #" + ref, task.owner && " · " + task.owner),
    task.proposal && proposal(task.proposal, reload),
    ...(task.links ?? []), el("p", "passage", task.body), message && el("section", "stack",
      el("h3", "", t("Closing message", "Potwierdzenie zamknięcia")), el("p", "passage", message)));
  box.classList.add("task-details");
}

function row(group, { title, ref, owner, message, links }, open) {
  const entry = button(el("span", "grow", el("span", "task-name", title, el("small", "", "#" + ref)),
    group === "inProgress" && el("small", "accent", owner),
    message && el("small", "", message)), () => open(ref, message, entry), "task-row " + group);
  entry.prepend(icon(group));
  return links?.length ? el("div", "linked-task", entry, ...links) : entry;
}

function section(group, tasks, open, heading = groups[group]) {
  return el("section", "", el("h2", "row", heading, el("small", "", tasks.length)),
    ...tasks.map(task => row(group, task, open)));
}

// A conversation's Tasks tab lists only the tasks it and its subagents touched.
function threadSections(tasks, open) {
  const sections = [
    ["ready", t("Open", "Otwarte"), tasks.filter(task => !task.closed)],
    ["closed", t("Closed", "Zamknięte"), tasks.filter(task => task.closed)],
  ].filter(([, , rows]) => rows.length).map(([group, heading, rows]) => section(group, rows, open, heading));
  return sections.length ? sections : [el("p", "muted", t("No tasks to show.", "Brak zadań do wyświetlenia."))];
}

export function projectView(main) {
  const content = el("div", "");
  const documents = el("div", "project-documents");
  const projects = el("div", "");
  const title = el("h1", "grow");
  const storage = storageView();
  const refresh = tool(t("Refresh Space", "Odśwież Space"), "refresh", () => {
    void storage.refresh();
    return load();
  });
  const compose = button(t("New thread", "Nowy wątek"), () => request("newThread", { spaceId }), "accent", "add");
  const page = el("div", "project-page", el("header", "row", title, compose, refresh), storage.bar,
    el("div", "project-columns", content, documents), projects);
  main.append(el("div", "scroll", page));
  let revision, files, tasksAvailable, listed, spaceId;

  let selection = 0;
  async function open(ref, message, entry) {
    const id = ++selection;
    const current = () => id === selection && entry.isConnected;
    try { await details(ref, message, current, load); }
    catch (error) { if (current()) throw error; }
  }

  async function load() {
    if (!files || refresh.disabled) return;
    refresh.disabled = true;
    const before = revision;
    const listing = files();
    try {
      if (!tasksAvailable) return;
      const tasks = await request("projectTasks");
      if (before !== revision) return;
      await threadLinks(Object.keys(groups).flatMap(key => tasks[key]));
      if (before !== revision) return;
      const sections = Object.keys(groups).filter(key => tasks[key].length).map(key => section(key, tasks[key], open));
      content.replaceChildren(...sections);
      if (!sections.length) content.append(el("p", "muted", t("No tasks to show.", "Brak zadań do wyświetlenia.")));
      if (tasks.truncated) content.append(el("p", "muted", t("Kata returned a partial list.", "Kata zwróciła niepełną listę.")));
    } catch (error) {
      if (before === revision && error.name !== "AbortError")
        content.replaceChildren(el("p", "warning", t("Couldn’t load tasks from Kata.", "Nie udało się pobrać zadań z Kata.")));
    } finally {
      await listing;
      if (before === revision) refresh.disabled = false;
    }
  }

  const resume = () => { if (!document.hidden) void load(); };
  document.addEventListener("visibilitychange", resume);
  return {
    dispose() { storage.dispose(); document.removeEventListener("visibilitychange", resume); },
    update(state) {
      const space = currentSpace(state);
      const available = !!space && !state.offline;
      spaceId = space?.id;
      const linked = state.threadTasks;
      const next = JSON.stringify([state.accessRevision, space, available, state.folder, linked,
        state.spaces.map(s => [s.id, s.visibleToOthers])]);
      // Projects come and go without touching the open files.
      const inside = JSON.stringify(available && !linked && [state.activeProjects, state.spaces.filter(s => s.parentId === space.id)]);
      if (listed !== inside) {
        listed = inside;
        const open = projects.querySelector("details")?.open;
        const list = available && !linked && projectList(state, space);
        projects.replaceChildren(...(list ? [el("h2", "", t("Projects", "Projekty")), list] : []));
        const fold = projects.querySelector("details");
        if (open && fold) fold.open = true;
      }
      if (revision === next) return storage.update(state);
      selection++;
      revision = next;
      tasksAvailable = available && !!space.kataProject && !space.archived;
      content.hidden = available && !tasksAvailable;
      documents.replaceChildren();
      files = available && !linked && spaceFiles(documents, space, state.folder, state.fileList, storage.refresh);
      reset();
      storage.update(state);
      storage.bar.hidden = !!linked;
      title.textContent = space?.name || "Space";
      refresh.hidden = !available || !!linked;
      compose.hidden = refresh.hidden || space.archived;
      refresh.disabled = false;
      content.replaceChildren(el("p", "muted", available ? t("Loading…", "Wczytywanie…") :
        t("Space unavailable.", "Space jest niedostępny.")));
      if (available) {
        if (!linked) void load();
        else if (tasksAvailable) content.replaceChildren(...threadSections(linked, open));
        if (tasksAvailable && state.issue) void open(state.issue, null, page).catch(report);
      }
    },
  };
}

// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, icon, report, request, reset, t, tool } from "./ui.js";
import { storageView } from "./storage.js";
import { currentSpace } from "./spaces.js";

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

function row(group, { title, ref, owner, message, links }, reload) {
  const entry = button(el("span", "grow", el("span", "task-name", title, el("small", "", "#" + ref)),
    group === "inProgress" && el("small", "accent", owner),
    message && el("small", "", message)), () => details(ref, message, () => entry.isConnected, reload), "task-row " + group);
  entry.prepend(icon(group));
  return links?.length ? el("div", "linked-task", entry, ...links) : entry;
}

function section(group, tasks, reload) {
  return el("section", "", el("h2", "row", groups[group], el("small", "", tasks.length)),
    ...tasks.map(task => row(group, task, reload)));
}

export function projectView(main) {
  const content = el("div", "");
  const documents = el("div", "project-documents");
  const title = el("h1", "grow");
  const storage = storageView();
  const refresh = tool(t("Refresh Space", "Odśwież Space"), "refresh", () => {
    void storage.refresh();
    return load();
  });
  const page = el("div", "project-page", el("header", "row", title, refresh), storage.bar,
    el("div", "project-columns", content, documents));
  main.append(el("div", "scroll", page));
  let revision, active, spaceId;

  async function load() {
    if (!active || refresh.disabled) return;
    refresh.disabled = true;
    const before = revision;
    const files = request("projectDocuments").then(names => {
      if (before !== revision) return;
      documents.replaceChildren();
      if (names.length) documents.append(el("section", "", el("h2", "row", t("Documents", "Dokumenty"),
        el("small", "", names.length)), ...names.map(({ name }) => button(name,
        () => request("openSpace", { spaceId, document: { name } }), "project-file", "file"))));
    }).catch(error => {
      if (before === revision && error.name !== "AbortError")
        documents.replaceChildren(el("p", "warning", t("Couldn’t load documents.", "Nie udało się pobrać dokumentów.")));
    });
    try {
      const tasks = await request("projectTasks");
      if (before !== revision) return;
      await threadLinks(Object.keys(groups).flatMap(key => tasks[key]));
      if (before !== revision) return;
      const sections = Object.keys(groups).filter(key => tasks[key].length).map(key => section(key, tasks[key], load));
      content.replaceChildren(...sections);
      if (!sections.length) content.append(el("p", "muted", t("No tasks to show.", "Brak zadań do wyświetlenia.")));
      if (tasks.truncated) content.append(el("p", "muted", t("Kata returned a partial list.", "Kata zwróciła niepełną listę.")));
    } catch (error) {
      if (before === revision && error.name !== "AbortError")
        content.replaceChildren(el("p", "warning", t("Couldn’t load tasks from Kata.", "Nie udało się pobrać zadań z Kata.")));
    } finally {
      await files;
      if (before === revision) refresh.disabled = false;
    }
  }

  const resume = () => { if (!document.hidden) void load(); };
  document.addEventListener("visibilitychange", resume);
  return {
    dispose() { storage.dispose(); document.removeEventListener("visibilitychange", resume); },
    update(state) {
      const space = currentSpace(state);
      const available = !!space?.kataProject && !space.archived && !state.offline;
      const next = JSON.stringify([state.accessRevision, space?.kataProject, available, space?.seesOthers,
        state.spaces.map(s => [s.id, s.visibleToOthers])]);
      if (revision === next) return storage.update(state);
      revision = next;
      active = available;
      spaceId = state.spaceId;
      documents.replaceChildren();
      reset();
      storage.update(state);
      title.textContent = space?.name || "Space";
      refresh.hidden = !available;
      refresh.disabled = false;
      content.replaceChildren(el("p", "muted", available ? t("Loading…", "Wczytywanie…") :
        t("Project unavailable.", "Projekt jest niedostępny.")));
      if (available) {
        void load();
        if (state.issue) void details(state.issue, null, () => page.isConnected && revision === next, load).catch(report);
      }
    },
  };
}

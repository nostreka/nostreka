// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, icon, report, request, reset, t, tool } from "./ui.js";
import { currentSpace } from "./spaces.js";

const groups = {
  inProgress: t("In progress", "W toku"),
  ready: t("Ready to start", "Gotowe do podjęcia"),
  closed: t("Recently closed", "Ostatnio zamknięte"),
};

async function details(ref, message, current) {
  const task = await request("projectTasks", { issue: ref }).catch(error => {
    if (error.name === "AbortError") throw error;
    throw new Error(t("Couldn’t open this task.", "Nie udało się otworzyć zadania."));
  });
  if (!current()) return;
  const box = dialog(task.title, el("small", "", "Kata · #" + ref, task.owner && " · " + task.owner),
    el("p", "passage", task.body), message && el("section", "stack",
      el("h3", "", t("Closing message", "Potwierdzenie zamknięcia")), el("p", "passage", message)));
  box.classList.add("task-details");
}

function row(group, { title, ref, owner, message }) {
  const entry = button(el("span", "grow", el("span", "task-name", title, el("small", "", "#" + ref)),
    group === "inProgress" && el("small", "accent", owner),
    message && el("small", "", message)), () => details(ref, message, () => entry.isConnected), "task-row " + group);
  entry.prepend(icon(group));
  return entry;
}

function section(group, tasks) {
  return el("section", "", el("h2", "row", groups[group], el("small", "", tasks.length)),
    ...tasks.map(task => row(group, task)));
}

export function projectView(main) {
  const content = el("div", "");
  const documents = el("div", "project-documents");
  const title = el("h1", "grow");
  const refresh = tool(t("Refresh Space", "Odśwież Space"), "refresh", load);
  const page = el("div", "project-page", el("header", "row", title, refresh), el("div", "project-columns", content, documents));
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
      const sections = Object.keys(groups).filter(key => tasks[key].length).map(key => section(key, tasks[key]));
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
    dispose() { document.removeEventListener("visibilitychange", resume); },
    update(state) {
      const space = currentSpace(state);
      const available = !!space?.kataProject && !space.archived && !state.offline;
      const next = JSON.stringify([state.accessRevision, space?.kataProject, available]);
      if (revision === next) return;
      revision = next;
      active = available;
      spaceId = state.spaceId;
      documents.replaceChildren();
      reset();
      title.textContent = space?.name || "Space";
      refresh.hidden = !available;
      refresh.disabled = false;
      content.replaceChildren(el("p", "muted", available ? t("Loading…", "Wczytywanie…") :
        t("Project unavailable.", "Projekt jest niedostępny.")));
      if (available) {
        void load();
        if (state.issue) void details(state.issue, null, () => page.isConnected && revision === next).catch(report);
      }
    },
  };
}

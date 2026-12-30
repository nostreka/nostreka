// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, icon, request, reset, t } from "./ui.js";
import { currentSpace } from "./spaces.js";
import { sourceRow } from "./document-links.js";
import { pendingReplies } from "./quick-reply.js";
import { taskWork } from "./task-board.js";

async function threadLinks({ threadIds = [], caseOwner }) {
  const ids = [...new Set([...threadIds, caseOwner].filter(Boolean))];
  if (!ids.length) return [];
  const threads = await request("taskThreads", { ids });
  return ids.flatMap(id => {
    const matches = threads.filter(thread => thread.threadId === id);
    if (!matches.length && id === caseOwner) return el("small", "muted",
      t("Case owner conversation unavailable", "Rozmowa opiekuna sprawy jest niedostępna"));
    return matches.map(thread => {
      const title = thread.title || t("Untitled", "Bez tytułu");
      return button(el("span", "truncate", id === caseOwner ? t(`Case owner: ${title}`, `Opiekun sprawy: ${title}`) : title),
        () => request("openTaskThread", thread), "task-thread", "threads");
    });
  });
}

function proposal({ id, reason, evidence, duplicate }, project, reload) {
  const heading = duplicate ? t("Close as a duplicate of #", "Zamknąć jako duplikat #") + duplicate + "?" :
    reason === "done" ? t("Close as completed?", "Zamknąć jako wykonane?") :
      t("Close as obsolete?", "Zamknąć jako nieaktualne?");
  const keep = button(t("Keep open", "Zostaw otwarte"), () => resolve("keep"));
  const close = button(t("Close task", "Zamknij zadanie"), () => resolve("close"), "primary");
  async function resolve(action) {
    keep.disabled = close.disabled = true;
    try {
      await request("resolveTaskProposal", { id, action, project });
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

// `project` names the project when the page belongs to the Space that holds it. `start` hands the task to a new thread.
// `canTrust` tells whether the home lets the person leave a task to agents.
export async function details({ ref, message, project }, current, reload, { start, caretaker, canTrust, replies }) {
  const read = () => request("projectTasks", { issue: ref, project }).catch(error => {
    if (error.name === "AbortError") throw error;
    throw new Error(t("Couldn’t open this task.", "Nie udało się otworzyć zadania."));
  });
  const task = await read();
  if (!current()) return;
  const links = await threadLinks(task);
  if (!current()) return;
  const { owner, comments = [], body, stage } = task;
  // An older home sends only the task itself.
  const described = el("p", "passage", body);
  described.hidden = !body;
  const reread = async () => {
    const next = await read();
    described.textContent = next.body;
    described.hidden = !next.body;
    return next;
  };
  const work = stage && taskWork(task, { reread, changed: () => void reload(), start, caretaker, canTrust, replies, close: () => box.close() });
  const box = dialog(task.title, el("small", "", "#" + ref, owner && " · " + owner), task.source && sourceRow(task.source, () => box.close()),
    task.proposal && proposal(task.proposal, project, reload), work,
    ...links, described, message && el("section", "stack",
      el("h3", "", t("Closing message", "Potwierdzenie zamknięcia")), el("p", "passage", message)),
    comments.length > 0 && el("details", "task-history", el("summary", "", t("Latest comments", "Ostatnie komentarze"), el("small", "", String(comments.length))),
      ...comments.toReversed().map(({ author, body, createdAt }) => el("section", "", el("small", "", [author, date(createdAt)].filter(Boolean).join(" · ")), el("p", "passage", body)))));
  box.classList.add("task-details");
  return box;
}

function row(group, { title, ref }, open) {
  const entry = button(el("span", "grow", el("span", "task-name", title, el("small", "", "#" + ref))),
    () => open(ref, entry), "task-row " + group);
  entry.prepend(icon(group));
  return entry;
}

function section(group, tasks, open, heading) {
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

// The Tasks tab of a conversation. The page of a Space or a project is in space-page.js.
export function projectView(main) {
  const replies = pendingReplies();
  const content = el("div", "");
  const title = el("h1", "grow");
  main.append(el("div", "scroll", el("div", "project-page", el("header", "row", title), content)));
  let revision, selection = 0;
  async function open(ref, entry) {
    const id = ++selection;
    const current = () => id === selection && entry.isConnected;
    try { await details({ ref }, current, () => {}, { replies }); }
    catch (error) { if (current()) throw error; }
  }
  return {
    flushDraft: replies.flush,
    dispose: replies.flush,
    update(state) {
      const space = currentSpace(state);
      const available = !!space?.kataProject && !state.offline;
      const next = JSON.stringify([state.accessRevision, space, available, state.threadTasks]);
      if (revision === next) return;
      revision = next;
      selection++;
      reset();
      title.textContent = space?.name || "Space";
      content.replaceChildren(...(available ? threadSections(state.threadTasks, open) :
        [el("p", "muted", t("Space unavailable.", "Space jest niedostępny."))]));
    },
  };
}

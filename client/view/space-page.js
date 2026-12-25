// SPDX-License-Identifier: MPL-2.0
import { buildPendingUserInputAnswers, togglePendingUserInputOptionSelection } from "../t3/pendingUserInput";
import { submitOnEnter } from "./composer.jsx";
import { place as tellPlace } from "./bridge.js";
import { caretaker } from "./caretaker.js";
import { heldSpaces, pageLost, pageNeed, pageSite } from "./integration.js";
import { details } from "./project.js";
import { spaceFiles } from "./space-files.js";
import { currentSpace } from "./spaces.js";
import { storageView } from "./storage.js";
import { taskBoard } from "./task-board.js";
import { threadKey, threadLines } from "./thread-lines.js";
import { button, el, icon, locale, noConfirmation, notice, report, request, reset, run, t, tool } from "./ui.js";

const tabs = [
  ["inProgress", t("In progress", "W pracy"), t("Nobody is working on a task right now.", "Nikt teraz nad niczym nie pracuje.")],
  ["ready", t("Ready", "Do wzięcia"), t("Nothing is waiting for an agent.", "Nic nie czeka na agenta.")],
  ["closed", t("Done", "Zrobione"), t("Nothing was closed in the last 30 days.", "W ostatnich 30 dniach nic nie zamknięto.")],
];
const statuses = {
  waiting: t("Waiting for you", "Czeka na Ciebie"), running: t("Working", "W toku"), background: t("In the background", "W tle"),
  failed: t("Failed", "Nieudane"), limit: t("Limit reached", "Limit osiągnięty"),
};
const plural = new Intl.PluralRules(locale);
const openCount = n => t(n + " open", n + (["one", "few"].includes(plural.select(n)) ? " otwarte" : " otwartych"));
const updateHome = t("Update Nostreka AI on the computer with Tet to see tasks and recent documents here.",
  "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć tu zadania i ostatnie dokumenty.");
// Only one choice among ready answers fits here. Everything else is answered in the thread.
const quick = ({ kind, questions, id }) => kind === "question" && !pageLost({ id, questions }) && questions.length === 1 && !questions[0].multiSelect && questions[0].options?.length > 0;

// Where the person left each Space: the tab and filter, and with unchanged access also what was on the page, the scroll
// position and the row they left from. A reload starts fresh.
const places = new Map();
export const forgetSpacePages = () => places.clear();

// A row is a button itself or holds several.
const buttonsOf = row => row.matches("button") ? [row] : [...row.querySelectorAll("button")];

// Rows keep their elements while nothing in them changed, so an update never takes the focus, the text or the scroll position.
function keyed(build) {
  const list = el("div", "space-list");
  let rows = new Map();
  return { list, sync(items) {
    const active = document.activeElement;
    const place = list.contains(active) && active.closest("[data-key]");
    const controls = row => [...buttonsOf(row), ...row.querySelectorAll("input")];
    const part = place && controls(place).indexOf(active);
    const next = new Map();
    for (const item of items) {
      const signature = JSON.stringify(item);
      const old = rows.get(item.key);
      const node = old?.signature === signature ? old.node : build(item);
      node.dataset.key = item.key;
      next.set(item.key, { node, signature });
    }
    for (const [key, { node }] of rows) if (next.get(key)?.node !== node) node.remove();
    let before = list.firstChild;
    for (const { node } of next.values()) {
      if (node === before) before = before.nextSibling;
      else list.insertBefore(node, before);
    }
    rows = next;
    if (!place || document.activeElement === active) return;
    const node = next.get(place.dataset.key)?.node;
    if (node) (controls(node)[part] ?? buttonsOf(node)[0])?.focus({ preventScroll: true });
  } };
}

function section(label) {
  const count = el("small", "");
  const heading = el("h2", "", label, count);
  const node = el("section", "", heading);
  heading.id = "space-" + Math.random().toString(36).slice(2);
  node.setAttribute("aria-labelledby", heading.id);
  node.hidden = true;
  return { node, count(text) { count.textContent = text ?? ""; } };
}

function mark({ status, unread }) {
  const label = [statuses[status], unread && t("Unread", "Nieprzeczytany")].filter(Boolean).join(", ") || t("Finished", "Zakończony");
  const node = el("span", "thread-mark " + (status || (unread ? "unread" : "finished")),
    status === "running" ? el("span", "ring") : status ? icon(status) : el("span", "dot"));
  node.role = "img";
  node.ariaLabel = label;
  return node;
}

export function spacePage(main) {
  // `isProject` has a ledger of its own. Usually a Space holds it and `parentId` names that Space.
  let state, space, revision, isProject, selection = 0, generation = 0, refreshing = false;
  // `showing` is what stands in for the overview: the files, the task board or nothing.
  let tab = "inProgress", filter = "", limit = 5, tasks, taskError, documents, files, board, boardPlace, showing = "", entered = "";
  // `left` is the row the person used last, `back` the place to return to, `closed` the thread whose Undo is on offer.
  let left, back, opened, closed, awaited;
  const done = new Set(), closing = new Set();
  // A computer from before this page does not know the request. Its rows show the status alone.
  const lines = threadLines((environmentId, threadIds) => request("peekThreads", { environmentId, threadIds }),
    () => { if (page.isConnected) threads(); }, () => document.hidden);

  // Starting a thread. The text stays until the shell shows the new thread.
  const input = el("textarea");
  input.rows = 1;
  input.placeholder = input.ariaLabel = t("Ask, decide or hand something over", "Zapytaj, zdecyduj albo zleć coś");
  const send = tool(t("Start thread", "Zacznij wątek"), "send", start);
  send.classList.add("primary");
  const compose = el("form", "space-compose", input, send);
  compose.onsubmit = event => { event.preventDefault(); void run(send, start); };
  // The shell keeps the text with the Space, like any other draft, until it is sent or deleted.
  let saving;
  function flushDraft() {
    if (!saving) return;
    saving = clearTimeout(saving);
    request("draft", { text: input.value }).catch(report);
  }
  // `starting` while this page waits for an answer, `sending` as long as the shell says that the text is on its way.
  let starting = false, sending = false;
  const fieldNote = el("p", "muted space-note");
  fieldNote.role = "status";
  // The question asked most, for a Space with work to tell about. It goes the way of a typed text.
  const ask = button(t("How do things stand?", "Jak stoimy?"), () => {
    // An agent that starts with nothing else has to know what this is about.
    input.value = t(`How do things stand in the Space ${space.name}?`, `Jak stoimy w Space ${space.name}?`);
    input.oninput();
    return start();
  }, "secondary space-ask");
  let tellable = false;
  function drawField() {
    const busy = starting || sending;
    ask.hidden = !tellable || busy || !!input.value;
    input.readOnly = busy;
    send.disabled = busy || !input.value.trim();
    fieldNote.textContent = busy ? t("Sending…", "Wysyłam…") : state?.unconfirmed && input.value ? noConfirmation(false) : "";
  }
  function write(text) {
    input.value = text;
    drawField();
  }
  input.oninput = () => {
    drawField();
    clearTimeout(saving);
    saving = setTimeout(flushDraft, 250);
  };
  send.disabled = ask.hidden = true;
  input.onkeydown = event => {
    if (!submitOnEnter(event)) return;
    event.preventDefault();
    void run(send, start);
  };
  async function start() {
    const text = input.value.trim();
    if (!text || starting || sending) return;
    flushDraft();
    starting = true;
    drawField();
    // The shell clears the draft once the computer has the text. A lost reply is told by the note.
    try { await request("startThread", { spaceId: space.id, text }); }
    catch (error) { if (!state.unconfirmed) throw error; }
    finally {
      starting = false;
      drawField();
    }
  }

  const crumbs = el("nav", "row space-crumbs");
  crumbs.ariaLabel = t("Path", "Ścieżka");
  const title = el("h1", "grow");
  const manage = tool(t("Edit in Spaces", "Edytuj w Spaces"), "more", () => request("openSpaces", { spaceId: space.parentId ?? space.id, section: "spaces" }));
  const lead = el("p", "muted");
  const storage = storageView();
  const refresh = tool(t("Refresh files", "Odśwież pliki"), "refresh", () => { void storage.refresh(); return files(); });
  const turn = section(t("Your turn", "Twoja kolej"));
  const work = section(t("Agents at work", "Agenci pracują"));
  const status = el("p", "muted");
  status.role = "status";
  const care = caretaker();
  const taskSection = section(t("Tasks", "Zadania"));
  const recent = section(t("Recent documents", "Ostatnie dokumenty"));
  const projects = section(t("Projects", "Projekty"));
  const update = el("p", "muted");
  const allFiles = button(t("All files", "Wszystkie pliki"), () => browse("files"), "space-more", "folder");
  const pair = el("div", "space-pair", el("div", "", recent.node, allFiles), projects.node);
  const overview = el("div", "", compose, ask, fieldNote, turn.node, work.node, status, care.node, taskSection.node, update, pair);
  const fileArea = el("div", "project-documents");
  const boardArea = el("div", "");
  const page = el("div", "space-page", crumbs, el("header", "row", title, refresh, manage), lead, storage.bar, overview, fileArea, boardArea);
  const scroller = el("div", "scroll", page);
  main.append(scroller);
  page.addEventListener("click", event => {
    const row = event.target.closest("[data-key]"), used = event.target.closest("button");
    awaited = undefined;
    left = row && used ? { list: lists().indexOf(row.parentNode), key: row.dataset.key, part: buttonsOf(row).indexOf(used) } : undefined;
  }, true);
  // Any other place takes the row's part. A dialog is outside the page and gives the focus back to the row.
  page.addEventListener("focusin", event => {
    if (left && event.target.closest("[data-key]")?.dataset.key !== left.key) left = undefined;
  });
  const lists = () => [...page.querySelectorAll(".space-list")];
  function focusLeft() {
    const row = left && [...lists()[left.list]?.children ?? []].find(node => node.dataset.key === left.key);
    if (!row) return false;
    const fold = row.closest("details");
    if (fold) fold.open = true;
    (buttonsOf(row)[left.part] ?? buttonsOf(row)[0]).focus({ preventScroll: true });
    return true;
  }

  const turnRows = keyed(row => row.issue ? decisionRow(row) : row.title !== undefined && row.waiting ? waitingRow(row) : threadRow(row));
  const workRows = keyed(threadRow);
  turn.node.append(turnRows.list);
  work.node.append(workRows.list);

  // Threads
  function threadRow({ thread, line, question, busy }) {
    const { environmentId, threadId, status } = thread;
    const ref = { environmentId, threadId };
    const name = thread.title || t("Untitled", "Bez tytułu");
    const first = question?.questions?.[0];
    // A subagent's question is not in what was read, but the list knows what it is about.
    const page = question?.page ? { step: question.page.step, site: pageSite(question.page.origin) } : thread.page;
    const text = page ? pageNeed(page, t) : question?.kind === "approval" ? question.prompt : first?.question;
    const link = button(text || name, () => request("openListedThread", { ...ref, requestId: thread.requestId }), "space-link");
    // How it ended comes first in the person's language, then the message as the agent gave it.
    const note = text ? name : status === "waiting" ? statuses.waiting :
      ["failed", "limit"].includes(status) ? [statuses[status], line].filter(Boolean).join(" · ") : line || statuses[status];
    const body = el("div", "grow", link, note && el("p", text ? "muted" : "muted space-line", note));
    if (text && question && !page && quick(question)) {
      const options = el("div", "space-answers", ...first.options.map((option, index) => {
        const choice = button(option.label, () => answer(ref, question, first, option), index ? "secondary" : "primary");
        if (option.description) choice.title = choice.ariaDescription = option.description;
        choice.disabled = !!busy;
        return choice;
      }));
      options.role = "group";
      options.ariaLabel = first.question;
      body.append(options);
    }
    const close = thread.closable && tool(t("Done, close thread", "Gotowe, zamknij wątek") + " · " + name, "done", () => closeThread(ref, name));
    return el("div", "space-item" + (thread.unread ? " unread" : ""), mark(thread), body, close);
  }

  function waitingRow({ waiting, title, page }) {
    return el("div", "space-item", mark({ status: "waiting" }), el("div", "grow",
      button(title || t("Open thread", "Otwórz wątek"), () => request("openWaiting", { key: waiting, spaceId: space.id }), "space-link"),
      el("p", "muted", page ? pageNeed(page, t) : statuses.waiting)));
  }

  function decisionRow({ issue, project, name, title, accept, archived }) {
    const entry = button(title || t("Task", "Zadanie") + " #" + issue, () => openTask({ ref: issue, project }), "space-link");
    return el("div", "space-item", mark({ status: "waiting" }), el("div", "grow", entry,
      el("p", "muted", (archived && !space.archived ? t("Archived.", "W archiwum.") + " " : "") + (accept ? t(`A task in the project ${name} is ready for you to try.`, `Zadanie w projekcie ${name} jest gotowe do wypróbowania.`) :
        t(`A task in the project ${name} is waiting for your decision.`, `Zadanie w projekcie ${name} czeka na Twoją decyzję.`)))));
  }

  async function answer(ref, question, first, option) {
    const answers = buildPendingUserInputAnswers([first], { [first.id]: togglePendingUserInputOptionSelection(first, {}, option.value ?? option.label) });
    if (!answers) return request("openListedThread", ref);
    const entry = lines.get(ref);
    entry.busy = true;
    threads();
    try {
      await request("answerThread", { ...ref, requestId: question.id, answers });
      notice(t("Answer sent: ", "Odpowiedź wysłana: ") + option.label);
    } catch (error) {
      // The question may have changed or been answered elsewhere. Read it again.
      if (lines.get(ref) === entry) lines.forget(ref);
      threads();
      throw error;
    }
  }

  // The row that took the place of a closed one, or the first section that is left.
  function focusNext(index) {
    const { children } = turnRows.list, row = children[Math.min(index, children.length - 1)];
    if (row) return buttonsOf(row)[0].focus();
    const heading = [...page.querySelectorAll("section")].find(node => !node.hidden)?.querySelector("h2");
    if (heading) heading.tabIndex = -1;
    (heading ?? input).focus();
  }

  async function closeThread(ref, name) {
    const key = threadKey(ref), index = [...turnRows.list.children].findIndex(node => node.dataset.key === key);
    // The list can change before the reply comes, and more than once.
    const seen = { key };
    closing.add(seen);
    let tab;
    try { ({ tab } = await request("closeThread", ref) ?? {}); }
    finally { closing.delete(seen); }
    if (seen.back) return threads();
    done.add(key);
    const undo = button(t("Undo", "Cofnij"), async () => {
      await request("closeThread", { ...ref, settled: false, tab });
      closed = undefined;
      awaited = key;
      done.delete(key);
      notice();
      threads();
    }, "accent");
    closed = { key, undo };
    threads();
    notice(t("Thread closed: ", "Wątek zamknięty: ") + name, undo);
    undo.nextElementSibling.addEventListener("click", () => focusNext(index));
    undo.focus({ preventScroll: true });
  }

  function threads() {
    const { threads: rows = [], decisions = [], waiting = [], loading } = (!space.parentId && state.activity) || {};
    const listed = new Set(rows.map(threadKey));
    // Closed here a moment ago. The list may still name it until the computer reports back.
    for (const key of done) if (!listed.has(key)) done.delete(key);
    for (const row of rows) if (!row.closable) done.delete(threadKey(row));
    const shown = rows.filter(row => !done.has(threadKey(row)));
    for (const seen of closing) {
      const row = rows.find(row => threadKey(row) === seen.key);
      if (!row) seen.gone = true;
      else if (seen.gone || !row.closable) seen.back = true;
    }
    // Back at work, or open again elsewhere. Undo must not reopen it after somebody closes it once more.
    if (closed && listed.has(closed.key) && !done.has(closed.key)) {
      if (document.activeElement === closed.undo) awaited = closed.key;
      if (closed.undo.isConnected) notice();
      closed = undefined;
    }
    lines.sync(shown);
    const describe = ({ time: _time, line, ...thread }) => {
      const entry = lines.get(thread);
      return { key: threadKey(thread), thread, line: line ?? entry?.line, question: thread.status === "waiting" ? entry?.question : undefined, busy: entry?.busy };
    };
    const busy = shown.filter(row => row.status === "running" || row.status === "background");
    const mine = shown.filter(row => !busy.includes(row));
    const questions = mine.filter(row => row.status === "waiting");
    const items = [...questions.map(describe), ...waiting.map(row => ({ key: row.key, waiting: row.key, title: row.title ?? "", page: row.page })),
      ...decisions.map(row => ({ key: row.project + "#" + row.issue, ...row })), ...mine.filter(row => !questions.includes(row)).map(describe)];
    turnRows.sync(items);
    workRows.sync(busy.map(describe));
    turn.count(items.length);
    work.count(busy.length);
    turn.node.hidden = !items.length;
    work.node.hidden = !busy.length;
    status.textContent = loading && !rows.length ? t("Loading threads…", "Wczytuję wątki…") : "";
    status.hidden = !status.textContent;
    // The thread that Undo brought back takes the focus that its button had.
    const returned = awaited && lists().flatMap(list => [...list.children]).find(row => row.dataset.key === awaited);
    if (!returned) return;
    awaited = undefined;
    if (document.activeElement === document.body) buttonsOf(returned)[0].focus();
  }

  // Tasks
  const held = () => heldSpaces(state.spaces, space);
  // A decision can also wait in a project that is folded away in the archive.
  const inside = id => state.spaces.some(s => s.id === id && s.parentId === space.id);
  async function openTask(task, direct = false) {
    // An older home shows a project's task only on the page of that project.
    if (task.project && taskError === "update") return request("openSpace", { spaceId: task.project, document: { issue: task.ref } });
    const id = ++selection;
    const current = () => id === selection && page.isConnected && (!task.project || inside(task.project));
    try {
      const box = await details(task, current, () => Promise.all([load(), showing === "tasks" && board.load()]), canStart() ? handOver : undefined, care.on);
      if (!box) return;
      opened = { box, project: task.project, title: box.ariaLabel, direct };
      drawPath();
      box.addEventListener("close", () => {
        opened = undefined;
        if (page.isConnected) drawPath();
        focusLeft();
      });
    } catch (error) { if (current()) throw error; }
  }

  // An unconfirmed text in the field keeps the thread it is meant for, so nothing else may start from here.
  const canStart = () => !space.parentId && !starting && !sending && !state.unconfirmed;
  const handOver = ({ project, ref, title }) => request("startThread", { spaceId: space.id,
    text: t("Take on the task ", "Zajmij się zadaniem ") + `${state.spaces.find(s => s.id === project)?.kataProject}#${ref}: ${title}` });

  const segments = tabs.map(([key, label]) => {
    const choice = el("button", "", label);
    choice.type = "button";
    choice.onclick = () => { tab = key; limit = 5; drawTasks(); };
    return [key, choice];
  });
  const segment = el("div", "space-tabs", ...segments.map(([, choice]) => choice));
  segment.role = "group";
  segment.ariaLabel = t("Task status", "Stan zadań");
  const select = el("select");
  select.ariaLabel = t("Project", "Projekt");
  select.onchange = () => { filter = select.value; limit = 5; drawTasks(); };
  const taskRows = keyed(task => {
    const entry = button(el("span", "grow", task.title), () => openTask(task), "space-row");
    if (task.name) entry.append(el("small", "truncate", task.name));
    return entry;
  });
  const taskNote = el("p", "muted");
  const more = button(t("Show more", "Pokaż więcej"), () => {
    const next = limit;
    limit += 20;
    drawTasks();
    taskRows.list.children[next]?.focus();
  }, "space-more");
  const retry = button(t("Retry", "Spróbuj ponownie"), load, "accent");
  const allTasks = button(t("All tasks", "Wszystkie zadania"), () => browse("tasks"), "space-more", "inProgress");
  taskSection.node.append(el("div", "space-pick", segment, select), taskRows.list, taskNote, more, retry, allTasks);

  function drawTasks() {
    const shown = held();
    const rows = (tasks?.projects ?? []).filter(row => shown.has(row.id));
    if (opened?.project && !inside(opened.project)) opened.box.close();
    board?.keep(shown);
    const all = rows.some(row => tabs.some(([key]) => row[key].length));
    const any = isProject || shown.size > 1;
    // The caretaker rests while the Space is archived.
    care.show(any && !isProject && !space.archived);
    tellable = any && !isProject;
    drawField();
    taskSection.node.hidden = !any || taskError === "update" || (!!tasks && !all && !tasks.partial && !rows.some(row => row.open));
    if (filter && tasks && !rows.some(row => row.id === filter)) filter = "";
    const chosen = filter ? rows.filter(row => row.id === filter) : rows;
    const open = chosen.map(row => row.open).filter(Number.isSafeInteger);
    taskSection.count(open.length ? openCount(open.reduce((sum, n) => sum + n, 0)) : "");
    segment.parentNode.hidden = !tasks;
    update.textContent = taskError === "update" ? updateHome : "";
    update.hidden = !update.textContent;
    for (const [key, choice] of segments) choice.ariaPressed = String(key === tab);
    const named = !isProject && rows.length > 1;
    select.hidden = !named;
    const options = [["", t("All projects", "Wszystkie projekty")], ...rows.map(row => [row.id, row.name])];
    // Rebuilding an open list would close it.
    if (JSON.stringify(options) !== select.dataset.options) {
      select.dataset.options = JSON.stringify(options);
      select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    }
    select.value = filter;
    // One from each project in turn, so a busy one does not push the others off the page.
    const list = [];
    for (let i = 0; chosen.some(row => row[tab][i]); i++) {
      for (const row of chosen) if (row[tab][i]) list.push({ ...row[tab][i], project: isProject ? undefined : row.id,
        name: named && !filter ? row.name : undefined });
    }
    taskRows.sync(list.slice(0, limit).map(({ ref, title, message, project, name }) => ({ key: (project ?? "") + "#" + ref, ref, title, message, project, name })));
    more.hidden = list.length <= limit;
    retry.hidden = !taskError || taskError === "update";
    taskNote.textContent = [taskError && taskError !== "update" ? taskError : !tasks ? t("Loading tasks…", "Wczytuję zadania…") :
      !list.length && tabs.find(([key]) => key === tab)[2],
    tasks?.partial && t("Some projects couldn’t be loaded.", "Nie udało się wczytać części projektów."),
    !more.hidden || !chosen.some(row => row.truncated) ? "" : t("Only the first 100 tasks of a project are listed.", "Lista pokazuje pierwsze 100 zadań projektu."),
    ].filter(Boolean).join(" ");
    taskNote.hidden = !taskNote.textContent;
    drawProjects();
  }

  // Projects
  function projectRow({ key, name, description, archived, open }) {
    const entry = button(el("span", "grow", name), () => request("openSpace", { spaceId: key }), "space-row");
    entry.append(el("small", "truncate", archived ? t("Archived", "W archiwum") : open ? openCount(open) : ""));
    if (description) entry.title = description;
    return entry;
  }
  const projectRows = keyed(projectRow), quietRows = keyed(projectRow);
  const quietLabel = el("summary", "");
  const quiet = el("details", "", quietLabel, quietRows.list);
  projects.node.append(projectRows.list, quiet);
  function drawProjects() {
    const inside = isProject ? [] : state.spaces.filter(s => s.parentId === space.id);
    projects.node.hidden = !inside.length;
    const counts = new Map(tasks?.projects.map(row => [row.id, row.open]));
    const active = new Set(state.activeProjects);
    // Quiet are the ones without open tasks. Before the tasks arrive, the ones no thread or decision touches.
    const calm = p => (p.archived && !space.archived) || (counts.has(p.id) ? !counts.get(p.id) : !tasks && !active.has(p.id));
    const line = ({ id, name, description, archived }) => ({ key: id, name, description, archived: !!archived && !space.archived, open: counts.get(id) });
    const byName = (a, b) => a.name.localeCompare(b.name);
    const rest = inside.filter(calm).sort((a, b) => a.archived - b.archived || byName(a, b));
    projectRows.sync(inside.filter(p => !calm(p)).sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0) || byName(a, b)).map(line));
    quietRows.sync(rest.map(line));
    quiet.hidden = !rest.length;
    quietLabel.textContent = (rest.some(p => p.archived && !space.archived) ?
      t("Quiet and archived projects", "Projekty nieaktywne i w archiwum") : t("Quiet projects", "Nieaktywne projekty")) + ` (${rest.length})`;
  }

  // Documents
  const documentRows = keyed(({ spaceId, name, source }) => {
    const entry = button(el("span", "truncate grow", name), () => request("openSpace", { spaceId, document: { name } }), "space-row");
    if (source) entry.append(el("small", "truncate", source));
    entry.title = name;
    return entry;
  });
  recent.node.append(documentRows.list);
  function drawDocuments() {
    const names = new Map(state.spaces.map(s => [s.id, s.name]));
    const inside = held();
    const rows = (documents ?? []).filter(row => inside.has(row.spaceId)).slice(0, 5);
    documentRows.sync(rows.map(({ spaceId, name }) => ({ key: spaceId + "/" + name, spaceId, name,
      source: isProject || spaceId === space.id ? undefined : names.get(spaceId) })));
    recent.node.hidden = !rows.length;
  }

  async function readDocuments() {
    if (!isProject) return (await request("spaceDocuments")).documents;
    const { entries } = await request("spaceFilesList", { path: "" });
    return entries.filter(entry => entry.kind === "file" && !entry.conflict).sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(({ name }) => ({ spaceId: space.id, name }));
  }

  async function readTasks() {
    if (!isProject) return request("spaceTasks");
    const row = await request("projectTasks");
    return { projects: [{ id: space.id, name: space.name, ...row }], partial: false };
  }

  // Both answers draw as soon as they arrive. What was shown before stays until then.
  async function load() {
    if (refreshing || !space || state.offline) return;
    refreshing = true;
    const current = generation;
    const settle = async (read, use) => {
      let value, failure;
      try { value = await read(); } catch (error) { failure = error; }
      if (current === generation && failure?.name !== "AbortError") use(value, failure);
    };
    await Promise.all([
      settle(readTasks, (value, failure) => {
        if (value) tasks = value;
        taskError = !failure ? undefined : failure.status === 403 && !isProject ? "update" :
          t("Couldn’t load the tasks.", "Nie udało się wczytać zadań.");
        drawTasks();
      }),
      !isProject && !space.archived && care.load(),
      settle(readDocuments, value => { if (value) { documents = value; drawDocuments(); } }),
    ]);
    if (current === generation) refreshing = false;
  }

  // To the scroll position and the row that the person left.
  function goBack() {
    left = back?.left;
    const found = focusLeft();
    scroller.scrollTop = back?.scroll ?? 0;
    back = undefined;
    return found;
  }

  const placeName = () => showing === "files" ? t("Files", "Pliki") : showing === "tasks" ? t("Tasks", "Zadania") : "";
  // The way to this place: the Space, its project and the part of the page. A task opens on top of it.
  function drawPath() {
    const holder = space.parentId && state.spaces.find(s => s.id === space.parentId);
    const steps = [holder && [holder.name, () => request("openSpace", { spaceId: holder.id })], showing && [space.name, () => browse("")]].filter(Boolean);
    if (JSON.stringify(steps.map(([name]) => name)) !== JSON.stringify([...crumbs.children].map(step => step.textContent)))
      crumbs.replaceChildren(...steps.map(([name, go]) => button(name, go, "space-crumb")));
    crumbs.hidden = !steps.length;
    const task = opened?.title;
    tellPlace([holder?.name, space.name, placeName(), task].filter(Boolean),
      task ?? [placeName(), space.name, holder?.name].filter(Boolean).join(" · "), showing !== entered || !!opened && !opened.direct);
  }

  // The files or the board take the place of the overview.
  function browse(place, focus = true) {
    const from = showing;
    showing = place;
    const isFiles = place === "files", isBoard = place === "tasks";
    const created = isFiles && !files;
    if (created) files = spaceFiles(fileArea, space, state.folder, state.fileList, storage.refresh);
    const newBoard = isBoard && !board;
    if (newBoard) {
      board = taskBoard({ keyed, openTask: task => openTask(isProject ? { ref: task.ref } : task), place: boardPlace });
      boardPlace = undefined;
      boardArea.replaceChildren(board.node);
    }
    fileArea.hidden = !isFiles;
    boardArea.hidden = !isBoard;
    overview.hidden = lead.hidden = !!place;
    lead.hidden ||= !lead.textContent;
    refresh.hidden = !isFiles;
    manage.hidden = !!place;
    page.classList.toggle("files", isFiles);
    page.classList.toggle("board", isBoard);
    title.textContent = placeName() || space.name;
    drawPath();
    if (focus && place) {
      back = { scroll: scroller.scrollTop };
      scroller.scrollTop = 0;
      crumbs.lastElementChild.focus();
    } else if (focus) {
      if (!goBack()) (from === "tasks" ? allTasks : allFiles).focus({ preventScroll: true });
      if (from === "tasks") void load();
    }
    if (created || (isFiles && focus)) void files();
    if (newBoard || (isBoard && focus)) void board.load();
  }

  const resume = () => {
    if (document.hidden) return;
    // On the desktop the page waits in its own tab. A click does not focus a button everywhere.
    if (document.activeElement === document.body) focusLeft();
    lines.refresh();
    void load();
    if (showing === "tasks") void board.load();
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("pagehide", flushDraft, true);
  const timers = [
    setInterval(() => { if (!document.hidden && !document.querySelector("dialog[open]")) { void load(); if (showing === "tasks") void board.load(); } }, 60_000),
    setInterval(() => { lines.refresh(); }, 15_000),
  ];

  return {
    flushDraft,
    // The browser's Back, before it leaves the page. A task the page was opened for goes with it.
    back() {
      if (opened && !opened.direct) opened.box.close();
      else browse(entered);
    },
    // Another tab of this Space changed the text.
    draft(next) {
      if (saving) return;
      if (!next.text) sending = false;
      write(next.text ?? "");
    },
    dispose() {
      generation++;
      clearTimeout(saving);
      window.removeEventListener("pagehide", flushDraft, true);
      const known = lines.stop();
      if (space) places.set(space.id, { access: revision, tab, filter, limit, tasks, taskError, documents, known, care: care.place(),
        board: showing === "tasks" ? { ...board.place(), scroll: scroller.scrollTop } : undefined, back: showing ? back : left && { scroll: scroller.scrollTop, left } });
      timers.forEach(clearInterval);
      storage.dispose();
      document.removeEventListener("visibilitychange", resume);
    },
    update(next) {
      state = next;
      const previous = space;
      let place;
      space = currentSpace(state);
      const available = !!space && !state.offline;
      const access = JSON.stringify([state.accessRevision, space?.id, available, space?.archived, space?.kataProject, space?.parentId, space?.visibleToOthers]);
      if (!available) {
        space = previous;
        if (revision !== access) {
          revision = access;
          generation++;
          refreshing = false;
          reset();
          title.textContent = space?.name || "Space";
          overview.hidden = fileArea.hidden = boardArea.hidden = crumbs.hidden = manage.hidden = refresh.hidden = true;
          lead.hidden = false;
          lead.textContent = t("Space unavailable.", "Space jest niedostępny.");
        }
        return storage.update(state);
      }
      isProject = !!space.kataProject;
      if (revision !== access) {
        const first = revision === undefined;
        revision = access;
        generation++;
        selection++;
        refreshing = false;
        tasks = taskError = documents = files = board = undefined;
        care.reset();
        lines.restart();
        fileArea.replaceChildren();
        boardArea.replaceChildren();
        reset();
        compose.hidden = !!space.parentId;
        if (state.folder !== undefined && first) showing = "files";
        if (first) {
          if (state.draft?.text) write(state.draft.text);
          place = places.get(space.id);
          if (place) ({ tab, filter } = place);
          // With other access it may name what the person can no longer see.
          if (place?.access !== access) place = undefined;
          else {
            ({ limit, tasks, taskError, documents, back, board: boardPlace } = place);
            if (boardPlace) showing = "tasks";
            care.reset(place.care);
            lines.restart(place.known);
          }
          entered = showing;
        }
        void load();
        if (isProject && state.issue) openTask({ ref: state.issue }, true).catch(report);
      }
      lead.textContent = [space.archived && t("Archived.", "W archiwum."), space.description || (space.parentId &&
        t("A project where agents keep the tasks and documents of this repository.", "Projekt, w którym agenci trzymają zadania i dokumenty tego repo."))].filter(Boolean).join(" ");
      sending = !!state.sending;
      drawField();
      browse(showing, false);
      threads();
      drawTasks();
      drawDocuments();
      storage.update(state);
      if (showing === "tasks" && place?.board) scroller.scrollTop = place.board.scroll;
      else if (place?.back && !showing) goBack();
    },
  };
}

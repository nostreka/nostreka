// SPDX-License-Identifier: MPL-2.0
import { submitOnEnter } from "./composer.jsx";
import { place as tellPlace } from "./bridge.js";
import { caretaker } from "./caretaker.js";
import { allSpaces, heldSpaces, pageLost, pageNeed, pageSite, threadKey, threadLines } from "./integration.js";
import { details } from "./project.js";
import { projectHome } from "./project-home.js";
import { groupProjects, nameHas, nearSpaces } from "./project-list.js";
import { unseenSpaces } from "./file-finder.js";
import { forgetFilePlaces, spaceFiles } from "./space-files.js";
import { spaceTopics } from "./space-topics.js";
import { currentSpace, newProjectDialog } from "./spaces.js";
import { storageView } from "./storage.js";
import { stageMark, taskBoard } from "./task-board.js";
import { createTask } from "./task-create.js";
import { clearReplyDrafts } from "./task-drafts.js";
import { spaceQueue } from "./space-queue.js";
import { spaceDelivery } from "./space-delivery.js";
import { spaceLines } from "./space-lines.js";
import { spaceReports } from "./space-reports.js";
import { button, dialog, el, icon, locale, noConfirmation, notice, report, request, reset, run, t, tool } from "./ui.js";

const tabs = [
  ["inProgress", t("In progress", "W pracy"), t("Nobody is working on a task right now.", "Nikt teraz nad niczym nie pracuje.")],
  ["ready", t("Ready", "Do wzięcia"), t("Nothing is waiting for an agent.", "Nic nie czeka na agenta.")],
  ["closed", t("Done", "Zrobione"), t("Nothing was closed in the last 30 days.", "W ostatnich 30 dniach nic nie zamknięto.")],
];
const statuses = {
  waiting: t("Waiting for you", "Czeka na Ciebie"), running: t("Working", "W toku"), background: t("In the background", "W tle"),
  failed: t("Failed", "Nieudane"), limit: t("Limit reached", "Limit osiągnięty"),
};
const plural = new Intl.PluralRules(locale), collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
const dayMonth = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
const openCount = n => t(n + " open", n + (["one", "few"].includes(plural.select(n)) ? " otwarte" : " otwartych"));
const updateHome = t("Update Nostreka AI on the computer with Tet to see tasks and recent documents here.",
  "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć tu zadania i ostatnie dokumenty.");
// A page to take over and an approval are answered in the thread.
const answerable = question => question?.kind === "question" && !question.page && !pageLost(question);

// Where the person left each Space: the tab and filter, and with unchanged access also what was on the page, the scroll
// position and the row they left from. A reload starts fresh.
const places = new Map();
export function forgetSpacePages() { places.clear(); forgetFilePlaces(); clearReplyDrafts(); }

const moreSpaces = "more";

// A row is a button itself or holds several.
const buttonsOf = row => row.matches("button") ? [row] : [...row.querySelectorAll("button")];

// Rows keep their elements while nothing in them changed, so an update never takes the focus, the text or the scroll position.
function keyed(build) {
  const list = el("div", "space-list");
  let rows = new Map();
  return { list, sync(items) {
    const active = document.activeElement;
    const place = list.contains(active) && active.closest("[data-key]");
    const controls = row => [...buttonsOf(row), ...row.querySelectorAll("input"), ...row.querySelectorAll("select")];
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
  // `all` is the page of every Space at once. It keeps the place and the draft of Personal.
  let state, space, all, revision, isProject, selection = 0, generation = 0, refreshing = false;
  // The empty place is Start.
  let tab = "inProgress", filter = "", limit = 5, tasks, taskError, documents, files, topicsView, topicsPlace, board, boardPlace, showing = "", entered = "", wantedFile, fromThread, parentCareMode, parentWork;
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
  const target = el("select", "compose-space");
  target.ariaLabel = t("Space of the new thread", "Space nowego wątku");
  // The Space chosen for a text is kept with it. One that is gone never turns into another by itself.
  let startIn = "personal";
  target.onchange = () => {
    startIn = target.value;
    input.oninput();
    flushDraft();
  };
  function drawTarget() {
    const rows = state.spaces.filter(s => !s.parentId && !s.archived), lost = !rows.some(s => s.id === startIn);
    const options = [...lost ? [[t("Choose a Space", "Wybierz Space"), ""]] : [], ...rows.map(s => [s.name, s.id])];
    // Rebuilding an open list would close it.
    if (JSON.stringify(options) !== target.dataset.options) {
      target.dataset.options = JSON.stringify(options);
      target.replaceChildren(...options.map(option => new Option(...option)));
    }
    target.value = lost ? "" : startIn;
  }
  const compose = el("form", "space-compose", input, target, send);
  compose.onsubmit = event => { event.preventDefault(); void run(send, start); };
  // The shell keeps the text with the Space, like any other draft, until it is sent or deleted.
  let saving;
  function flushDraft() {
    if (!saving) return;
    saving = clearTimeout(saving);
    request("draft", { text: input.value, spaceId: all ? startIn : undefined }).catch(report);
  }
  // `starting` while this page waits for an answer, `sending` as long as the shell says that the text is on its way.
  let starting = false, sending = false;
  const fieldNote = el("p", "muted space-note");
  fieldNote.role = "status";
  // The question asked most, for a Space with work to tell about. It goes the way of a typed text.
  const ask = button(t("How do things stand?", "Jak stoimy?"), () => {
    // An agent that starts with nothing else has to know what this is about.
    input.value = all ? t("How do things stand in all my Spaces?", "Jak stoimy we wszystkich Spaces?") :
      t(`How do things stand in the Space ${space.name}?`, `Jak stoimy w Space ${space.name}?`);
    input.oninput();
    return start();
  }, "secondary space-ask");
  let tellable = false;
  function drawField() {
    const busy = starting || sending;
    const nowhere = all && !target.value;
    ask.hidden = !tellable || busy || nowhere || !!input.value;
    input.readOnly = busy;
    send.disabled = busy || nowhere || !input.value.trim();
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
    if (!text || starting || sending || (all && !target.value)) return;
    flushDraft();
    starting = true;
    drawField();
    // The shell clears the draft once the computer has the text. A lost reply is told by the note.
    try {
      const targetSpaceId = all ? target.value : (space.parentId ?? space.id);
      await request("startThread", { spaceId: targetSpaceId, ...(space.parentId && { spaceProjectId: space.id }), text });
    }
    catch (error) { if (!state.unconfirmed) throw error; }
    finally {
      starting = false;
      drawField();
    }
  }

  const crumbs = el("nav", "row space-crumbs");
  crumbs.ariaLabel = t("Path", "Ścieżka");
  const title = el("h1", "grow");
  // The Spaces stand where the name of the one on screen would. Another one opens at the same part of the page.
  const switcher = el("div", "space-switch");
  switcher.role = "group";
  switcher.ariaLabel = "Spaces";
  const go = (id, show = { tab: showing }) => request("openSpace", { ...(id === allSpaces ? { all: true } : { spaceId: id }), show });
  // Every Space by name, for more of them than fit in a row.
  function chooseFromAll() {
    const search = Object.assign(el("input", "project-find"), { type: "search", autocomplete: "off" });
    search.ariaLabel = search.placeholder = t("Find a Space", "Znajdź Space");
    const none = el("p", "muted", t("No Space matches.", "Żaden Space nie pasuje."));
    none.role = "status";
    const list = el("div", "space-list");
    const box = dialog("Spaces", search, list, none);
    const draw = () => {
      const rows = state.spaces.filter(s => !s.parentId && nameHas(s.name, search.value)).sort((a, b) => !!a.archived - !!b.archived || collator.compare(a.name, b.name));
      none.hidden = rows.length > 0;
      list.replaceChildren(...rows.map(s => {
        const waiting = state.activity?.counts?.[s.id];
        const choice = button(el("span", "grow", s.name), () => { box.close(); return s.id === space.id && !all ? browse("") : go(s.id); }, "space-row");
        choice.append(el("small", "", [s.archived && t("Archived", "W archiwum"), waiting && t(waiting + " waiting for you", "czeka na Ciebie: " + waiting)].filter(Boolean).join(" · ")));
        if (!state.projectHome || state.readOnly || s.archived) return choice;
        const pin = tool((s.pinned ? t("Unpin ", "Odepnij ") : t("Pin ", "Przypnij ")) + s.name, "bookmark", async () => {
          await request("editSpace", { id: s.id, pinned: !s.pinned });
          pin.ariaPressed = String(s.pinned = !s.pinned);
        });
        pin.ariaPressed = String(!!s.pinned);
        return el("div", "project-row", choice, pin);
      }));
    };
    search.oninput = draw;
    draw();
    search.focus();
  }
  let switched;
  function drawSwitcher() {
    const counts = state.activity?.counts ?? {}, sum = Object.values(counts).reduce((a, b) => a + b, 0);
    const open = all ? allSpaces : space.id;
    const every = state.spaces.filter(s => !s.parentId && (!s.archived || counts[s.id] || s.id === open)).sort((a, b) => !!a.archived - !!b.archived);
    const near = nearSpaces(every, open), rest = every.length - near.length;
    const rows = [[allSpaces, t("All", "Wszystkie"), sum], ...near.map(s => [s.id, s.name, counts[s.id] ?? 0]),
      ...rest ? [[moreSpaces, t("More", "Więcej") + " (" + rest + ")", every.filter(s => !near.includes(s)).reduce((n, s) => n + (counts[s.id] ?? 0), 0)]] : []];
    switcher.hidden = !!space.parentId;
    title.classList.toggle("spoken", !switcher.hidden);
    const next = JSON.stringify([open, rows]);
    if (switched === next) return;
    switched = next;
    const at = [...switcher.children].indexOf(document.activeElement);
    switcher.replaceChildren(...rows.map(([id, name, n]) => {
      const choice = button(name, () => id === moreSpaces ? chooseFromAll() : id === open ? browse("") : go(id));
      if (n) choice.append(el("span", "space-count", n > 99 ? "99+" : String(n)));
      choice.ariaLabel = n ? name + " · " + t(n + " waiting for you", "czeka na Ciebie: " + n) : name;
      if (id === moreSpaces) choice.ariaHasPopup = "dialog";
      else choice.ariaPressed = String(id === open);
      return choice;
    }));
    if (at >= 0) switcher.children[at]?.focus({ preventScroll: true });
  }
  const manage = tool(t("Manage Spaces", "Zarządzaj Spaces"), "more", () => request("openSpaces", { spaceId: space.parentId ?? space.id, section: "spaces" }));
  const lead = el("p", "muted");
  const storage = storageView();
  const refresh = tool(t("Refresh files", "Odśwież pliki"), "refresh", () => { void storage.refresh(); return files.load(); });
  const turn = section(t("Your turn", "Twoja kolej"));
  const work = section(t("Agents at work", "Agenci pracują"));
  const status = el("p", "muted");
  status.role = "status";
  const care = caretaker(undefined, false, undefined, () => updateReportsContext());
  const taskSection = section(t("Tasks", "Zadania"));
  const recent = section(t("Recent documents", "Ostatnie dokumenty"));
  const projects = section(t("Projects", "Projekty"));
  const update = el("p", "muted");
  const outdated = el("p", "warning", t("Update Nostreka AI on the computer with Tet to see all Spaces on one page. This is the page of Personal.",
    "Zaktualizuj Nostreka AI na komputerze z Tetem, żeby zobaczyć wszystkie Spaces na jednej stronie. To jest strona Personal."));
  const allFiles = button(t("All files", "Wszystkie pliki"), () => browse("files"), "space-more", "folder");
  const browseTopics = button(t("Browse topics", "Przeglądaj tematy"), () => {
    if (isProject && space.parentId) {
      return request("openSpace", { spaceId: space.parentId, show: { tab: "topics", projectFilter: space.id } });
    }
    return browse("topics");
  }, "space-more");
  const pair = el("div", "space-pair", el("div", "", recent.node, el("div", "row wrap space-doc-links", browseTopics, allFiles)), projects.node);
  const areas = { "": t("Home", "Start"), tasks: t("Tasks", "Zadania"), prs: t("PRs", "PR-y"),
    releases: t("Releases", "Wydania"), topics: t("Topics", "Tematy"), files: t("Files", "Pliki") };
  const boardAreas = new Set(["tasks", "prs", "releases"]);
  const nav = el("nav", "space-nav");
  const count = el("span", "");
  const links = Object.entries(areas).map(([key, name]) => {
    const link = button(name, () => browse(key));
    if (key === "tasks") link.append(count);
    nav.append(link);
    return [key, link];
  });
  const taskLink = task => openTask(isProject ? { ref: task.ref } : task);
  const holderOf = id => state.spaces.find(s => s.id === id)?.parentId ?? id;
  const cared = task => all ? across.on(holderOf(task.project)) : care.on;
  const queue = spaceQueue({ openTask: taskLink, changed: answered, refresh: () => load(true), automatic: cared,
    placeOf: item => all ? state.spaces.find(s => s.id === (item.spaceId ?? holderOf(item.project))) : undefined });
  const across = spaceLines((id, show) => go(id, show ?? { tab: "" }));
  const delivery = spaceDelivery({ openTask: taskLink, browse });
  const reports = spaceReports({
    openTask: task => {
      if (isProject && task.projectId === space.id) return openTask({ ref: task.ref });
      if (inside(task.projectId)) return openTask({ project: task.projectId, ref: task.ref });
      if (task.projectId) return request("openSpace", { spaceId: task.projectId, document: { issue: task.ref } });
      if (task.uid) return request("openTask", { uid: task.uid });
    },
    openSource: source => {
      if (source?.kind === "thread" && source.environmentId && source.threadId)
        return request("openTaskThread", { environmentId: source.environmentId, threadId: source.threadId });
      if (source?.kind === "tet")
        return request("openTet", { spaceId: source.spaceId || space.id, ...(source.threadId && { threadId: source.threadId }) });
    },
    openSpace: (id, show) => go(id, show),
    spaceName: id => state?.spaces?.find(s => s.id === id)?.name ?? "",
    isProject: () => isProject,
    readOnly: () => !!state?.readOnly,
  });
  function updateReportsContext() {
    if (!state || !space) return;
    const spaces = state.spaces.filter(s => !s.parentId && !s.archived);
    let mode;
    const work = all ? [] : isProject ? parentWork : care.place()?.work;
    if (all) mode = undefined;
    else if (isProject) {
      const parent = space.parentId && state.spaces.find(s => s.id === space.parentId);
      mode = space.archived || parent?.archived ? "none" : parentCareMode;
    } else {
      mode = space.archived ? "none" : care.mode;
    }
    const visibility = JSON.stringify(state.spaces
      .map(s => [s.id, s.parentId ?? "", !!s.archived, s.visibleToOthers !== false, s.seesOthers !== false, s.kataProject ?? ""])
      .sort((a, b) => a[0].localeCompare(b[0])));
    reports.setContext({ all, spaces, mode, work, visibility });
  }
  const home = projectHome({ keyed, section, browse });
  const summary = el("div", "space-totals");
  care.node.append(summary);
  const columns = el("div", "space-columns", care.node, across.node, delivery.summary);
  const quickFilters = el("section", "space-filters"), reportArea = el("div", "", reports.node);
  const overview = el("div", "space-overview", el("div", "space-start", compose, ask), fieldNote,
    home.state, home.empty, queue.node, status, work.node, turn.node, home.decisions, home.documents, columns, quickFilters, taskSection.node, update, reportArea, pair, home.closed);
  const extraAreas = { prs: delivery.prs, releases: delivery.releases };
  let newBox, taskVersion = 0, lastTotals;
  function showTasks(criteria) {
    browse("tasks");
    board.filter(criteria);
  }
  function newTask(project, projects) {
    newBox = createTask(project, projects, async task => {
      board.filter({ project: task.project });
      await board.load();
      return taskLink(task);
    });
  }
  function answered(row) {
    if (!tasks?.tasks) return;
    taskVersion++;
    tasks.tasks = tasks.tasks.map(task => task.project === row.project && task.ref === row.ref ? row : task);
    drawTasks();
    threads();
    void load(true);
  }
  function syncNav(hasBoard) {
    const showNav = !isProject || hasBoard;
    for (const [key, link] of links) {
      if (boardAreas.has(key)) link.hidden = !hasBoard;
      else if (key === "topics") link.hidden = isProject;
    }
    if (nav.hidden === showNav) {
      nav.hidden = !showNav;
      title.textContent = nav.hidden && placeName() || pageName();
      drawPath();
    }
  }
  function resetOverview() {
    newBox?.close();
    queue.reset();
    delivery.reset();
    across.reset();
    reports.reset();
    home.reset();
    parentCareMode = parentWork = undefined;
    summary.replaceChildren();
    lastTotals = undefined;
    reportArea.hidden = false;
    nav.hidden = quickFilters.hidden = delivery.summary.hidden = across.node.hidden = true;
    delivery.prs.hidden = delivery.releases.hidden = true;
  }
  function totals(rows, partial) {
    const number = stage => rows.filter(task => task.stage === stage).length;
    const open = rows.length - number("done");
    const day = new Date().toDateString();
    const closed = rows.filter(task => task.stage === "done" && new Date(task.closedAt).toDateString() === day).length;
    const stages = ["ready", "check", "waiting", "paused"];
    const counts = JSON.stringify([open, closed, number("release"), partial, ...stages.map(number)]);
    if (lastTotals === counts) return;
    lastTotals = counts;
    count.textContent = String(open);
    const line = (stage, title, n, symbol) => button(el("span", "row grow", el("span", "grow", title), el("small", "", String(n))),
      () => showTasks(stage === "done" ? { tab: "done", today: true } : { stage }), "space-row", symbol);
    summary.replaceChildren(line("check", t("To verify", "Do sprawdzenia"), number("check"), "search"),
      line("release", t("To release", "Do wydania"), number("release"), "send"),
      line("done", t("Closed today", "Zamknięte dzisiaj"), closed, "closed"));
    const heading = el("div", "row", el("h2", "grow", areas.tasks, el("small", "", t("Quick filters", "Szybkie filtry"))),
      button(openCount(open), () => showTasks({}), "accent"));
    quickFilters.replaceChildren(heading, el("div", "space-counts", ...stages.map(stage =>
      button(el("span", "row", stageMark({ stage }), String(number(stage))), () => showTasks({ stage })))));
    if (partial) quickFilters.append(el("small", "", t("Some projects couldn’t be loaded.", "Nie udało się wczytać części projektów.")));
  }
  // With an older home a project keeps its page of tasks and recent documents.
  const onProjectHome = () => !!space.parentId && !!state.projectHome;
  resetOverview();
  const fileArea = el("div", "project-documents");
  const topicsArea = el("div", "space-topics-area");
  const boardArea = el("div", "");
  const page = el("div", "space-page", crumbs, el("header", "row", title, switcher, nav, refresh, manage), outdated, lead, storage.bar, overview, fileArea, topicsArea, boardArea, delivery.prs, delivery.releases);
  const scroller = el("div", "scroll", page);
  // An open file is read beside the page, or over it where both do not fit.
  const pane = el("div", "file-pane");
  pane.hidden = true;
  main.append(el("div", "space-body", scroller, pane));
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

  const turnRows = keyed(threadRow);
  const workRows = keyed(threadRow);
  turn.node.append(turnRows.list);
  work.node.append(workRows.list);

  // Threads
  function threadRow({ thread, line, place }) {
    const { environmentId, threadId, status } = thread;
    const ref = { environmentId, threadId };
    const name = thread.title || t("Untitled", "Bez tytułu");
    // How it ended comes first in the person's language, then the message as the agent gave it.
    const note = ["failed", "limit"].includes(status) ? [statuses[status], line].filter(Boolean).join(" · ") : line || statuses[status];
    const body = el("div", "grow", button(name, () => request("openListedThread", { ...ref, requestId: thread.requestId }), "space-link"),
      note && el("p", "muted space-line-text", note));
    const where = place && el("span", "space-tag", place.name);
    if (where) where.style.setProperty("--hue", place.hue ?? 215);
    const close = thread.closable && tool(t("Done, close thread", "Gotowe, zamknij wątek") + " · " + name, "done", () => closeThread(ref, name));
    return el("div", "space-item" + (thread.unread ? " unread" : ""), mark(thread), body, where, close);
  }

  // What a thread asks, for the queue. What cannot be answered here opens there.
  function asking(thread) {
    const { environmentId, threadId } = thread;
    const { line, said, question } = lines.get(thread) ?? {};
    const page = question?.page ? { step: question.page.step, site: pageSite(question.page.origin) } : thread.page;
    const item = { uid: threadKey(thread), ref: threadId, thread: true, spaceId: thread.spaceId, stage: "decide", title: thread.title || t("Untitled", "Bez tytułu"),
      asked: thread.ask ?? question?.id ?? "", at: thread.time ? new Date(thread.time).toISOString() : undefined };
    const open = () => request("openListedThread", { environmentId, threadId, requestId: thread.requestId });
    if (page || !answerable(question)) return Object.assign(item, { open,
      need: page ? pageNeed(page, t) : question?.kind === "approval" ? question.prompt : question?.questions?.[0]?.question ?? "" });
    return Object.assign(item, { open, text: line === question.questions[0].question ? undefined : line, said, questions: question.questions,
      message: answers => ({ method: "answerThread", params: { environmentId, threadId, requestId: question.id, answers } }),
      // The question may have changed or been answered elsewhere. Read it again.
      refused() {
        lines.forget(thread);
        threads();
      } });
  }
  // An integration, a sign-in or a helper of Tet, and a task that the board cannot answer.
  const elsewhere = ({ key, title, page, spaceId }) => ({ uid: key, spaceId, stage: "decide", title: title || t("Open thread", "Otwórz wątek"), asked: key,
    need: page ? pageNeed(page, t) : "", open: () => request("openWaiting", { key, spaceId }) });
  const offBoard = ({ project, spaceId, issue, name, title, accept, archived }) => ({ uid: project + "#" + issue, spaceId, stage: accept ? "accept" : "decide",
    title: title || t("Task", "Zadanie") + " #" + issue, asked: issue, open: () => openTask({ ref: issue, project }),
    need: (archived && !space.archived ? t("Archived.", "W archiwum.") + " " : "") + (accept ? t(`A task in the project ${name} is ready for you to try.`, `Zadanie w projekcie ${name} jest gotowe do wypróbowania.`) :
      t(`A task in the project ${name} is waiting for your decision.`, `Zadanie w projekcie ${name} czeka na Twoją decyzję.`)) });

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
    const { threads: rows = [], decisions = [], waiting = [], loading } = ((!space.parentId || state.projectHome) && state.activity) || {};
    drawSwitcher();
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
    const describe = ({ time: _time, line, ...thread }) => ({ key: threadKey(thread), thread, line: line ?? lines.get(thread)?.line,
      place: all ? state.spaces.find(s => s.id === thread.spaceId) : undefined });
    const busy = shown.filter(row => row.status === "running" || row.status === "background");
    const mine = shown.filter(row => !busy.includes(row));
    // The board has what it can answer. The rest is a task it leaves out or one that an agent proposes to close.
    const stages = new Map(tasks?.tasks?.map(task => [task.project + "#" + task.ref, task.stage]));
    const known = tasks || taskError ? decisions.filter(row => !["decide", "accept", "answered", "done"].includes(stages.get(row.project + "#" + row.issue))) : [];
    const asked = [...mine.filter(row => row.status === "waiting").sort((a, b) => a.time - b.time).map(asking), ...waiting.map(elsewhere), ...known.map(offBoard)];
    queue.update(tasks?.tasks ?? [], tasks?.tasks ? tasks.projects : [], asked);
    // Among all Spaces only what the person has not seen yet is news. A Space lists every thread that is still open.
    const items = mine.filter(row => row.status !== "waiting" && (!all || row.unread)).map(describe);
    turnRows.sync(items);
    workRows.sync(busy.map(describe));
    turn.node.querySelector("h2").firstChild.data = all ? t("Finished, not read yet", "Skończone, nieprzeczytane") : t("Open threads", "Otwarte wątki");
    turn.count(items.length);
    work.count(busy.length);
    turn.node.hidden = !items.length;
    work.node.hidden = !busy.length;
    if (onProjectHome()) home.threads(state.activity, asked.length + items.length + busy.length);
    status.textContent = loading && !rows.length ? t("Loading threads…", "Wczytuję wątki…") : "";
    status.hidden = !status.textContent;
    // The thread that Undo brought back takes the focus that its button had.
    const returned = awaited && lists().flatMap(list => [...list.children]).find(row => row.dataset.key === awaited);
    if (!returned) return;
    awaited = undefined;
    if (document.activeElement === document.body) buttonsOf(returned)[0].focus();
  }

  // Tasks
  const held = () => all ? new Set(state.spaces.filter(s => !s.archived).map(s => s.id)) : heldSpaces(state.spaces, space);
  // A decision can also wait in a project that is folded away in the archive.
  const inside = id => state.spaces.some(s => s.id === id && s.parentId && (all || s.parentId === space.id));
  async function openTask(task, direct = false) {
    // An older home shows a project's task only on the page of that project.
    if (task.project && taskError === "update") return request("openSpace", { spaceId: task.project, document: { issue: task.ref } });
    const id = ++selection;
    const current = () => id === selection && page.isConnected && (!task.project || inside(task.project));
    try {
      const box = await details(task, current, () => Promise.all([load(), showing === "tasks" && board.load()]), {
        start: canStart() ? handOver : undefined, caretaker: cared(task), canTrust: tasks?.canTrust || board?.place().canTrust, replies: queue.replies,
      });
      if (!box) return;
      opened = { box, project: task.project, title: box.ariaLabel, direct };
      drawPath();
      box.addEventListener("close", () => {
        opened = undefined;
        if (page.isConnected) { drawPath(); drawTasks(); }
        focusLeft();
      });
    } catch (error) { if (current()) throw error; }
  }

  // An unconfirmed text in the field keeps the thread it is meant for, so nothing else may start from here.
  const canStart = () => (!space.parentId || state?.projectsVersion === 1) && !starting && !sending && !state.unconfirmed;
  const handOver = ({ project, ref, title }) => {
    const projectSpace = state.spaces.find(s => s.id === (project ?? space.id));
    const spaceProjectId = projectSpace?.parentId ? projectSpace.id : undefined;
    return request("startThread", { spaceId: holderOf(project ?? space.id),
      ...(spaceProjectId && { spaceProjectId }),
      text: t("Take on the task ", "Zajmij się zadaniem ") + `${state.spaces.find(s => s.id === project)?.kataProject}#${ref}: ${title}` });
  };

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
    const listed = !tasks?.tasks && rows.some(row => tabs.some(([key]) => row[key].length));
    const any = isProject || shown.size > 1;
    // The caretaker rests while the Space is archived.
    care.show(!isProject && !space.archived && !all);
    updateReportsContext();
    tellable = any && !isProject;
    drawField();
    if (tasks?.tasks) {
      const current = tasks.tasks.filter(row => shown.has(row.project));
      tasks.projects = rows;
      tasks.tasks = current;
      for (const project of rows) project.open = current.filter(row => row.project === project.id && row.stage !== "done").length;
      if (newBox?.open && [...newBox.querySelectorAll("option[data-project]")].some(option => !shown.has(option.value))) newBox.close();
      syncNav(any);
      taskSection.node.hidden = true;
      delivery.summary.hidden = !any;
      quickFilters.hidden = !any || all;
      across.node.hidden = !all;
      if (all) across.update(state.spaces, current, state.activity?.threads ?? []);
      update.hidden = !taskError;
      update.textContent = taskError ?? "";
      totals(current, tasks.partial);
      delivery.update(current, rows, tasks.partial);
      // A project may never have a task or a pull request. Then nothing on its page speaks of them.
      if (onProjectHome() && !tasks.partial) {
        quickFilters.hidden = reportArea.hidden = !current.length;
        delivery.summary.hidden = !delivery.count;
        for (const [key, link] of links) if (key === "prs" || key === "releases") link.hidden = !delivery.count && showing !== key;
      }
      threads();
      drawProjects();
      return;
    }
    taskSection.node.hidden = !any || taskError === "update" || (!!tasks && !listed && !tasks.partial && !rows.some(row => row.open));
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
    syncNav(false);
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
  const newProjectButton = button(t("New project", "Nowy projekt"), () => newProjectDialog(state, space.id, created => request("openSpace", { spaceId: created.id })), "space-more", "add");

  // With a home that knows when a project was last used and which ones are pinned.
  const find = Object.assign(el("input", "project-find"), { type: "search", autocomplete: "off" });
  find.ariaLabel = find.placeholder = t("Find a project", "Znajdź projekt");
  find.oninput = () => drawProjects();
  const noProject = el("p", "muted", t("No project matches.", "Żaden projekt nie pasuje."));
  noProject.role = "status";
  function groupedRow({ key, name, description, archived, open, pinned, at }) {
    const entry = button(el("span", "grow", name), () => request("openSpace", { spaceId: key }), "space-row");
    entry.append(el("small", "truncate", [archived && t("Archived", "W archiwum"), open && openCount(open), at && dayMonth.format(at)].filter(Boolean).join(" · ")));
    if (description) entry.title = description;
    if (state.readOnly) return entry;
    const pin = archived ? tool(t("Restore ", "Przywróć ") + name, "history", () => request("editSpace", { id: key, archived: false })) :
      tool((pinned ? t("Unpin ", "Odepnij ") : t("Pin ", "Przypnij ")) + name, "bookmark", () => request("editSpace", { id: key, pinned: !pinned }));
    if (!archived) pin.ariaPressed = String(!!pinned);
    return el("div", "project-row", entry, pin);
  }
  const group = (label, folded) => {
    const rows = keyed(groupedRow), count = el("small", ""), heading = el(folded ? "summary" : "h3", "", label, count);
    const node = el(folded ? "details" : "div", "project-group", heading, rows.list);
    return { node, sync(items) {
      rows.sync(items);
      count.textContent = folded ? String(items.length) : "";
      node.hidden = !items.length;
    } };
  };
  const groups = { found: group(t("Found", "Znalezione")), pinned: group(t("Pinned", "Przypięte")), recent: group(t("Recently used", "Ostatnio używane")),
    all: group(t("All projects", "Wszystkie projekty"), true), archived: group(t("Archive", "Archiwum"), true) };
  const grouped = el("div", "project-groups", find, noProject, ...Object.values(groups).map(row => row.node));
  grouped.hidden = true;
  projects.node.append(projectRows.list, quiet, grouped, newProjectButton);
  function drawProjectHome(inside, counts) {
    projectRows.list.hidden = quiet.hidden = true;
    grouped.hidden = !inside.length;
    // A few are all in sight already.
    find.hidden = inside.length <= 6 && !find.value;
    const query = find.hidden ? "" : find.value;
    const lists = groupProjects(inside, { query, talked: state.activity?.talked, archivedSpace: !!space.archived, compare: collator.compare });
    // What the two groups above already show in full needs no second list.
    if (lists.all?.length === lists.pinned?.length + lists.recent?.length) lists.all = [];
    for (const [name, { sync }] of Object.entries(groups)) sync((lists[name] ?? []).map(({ id, name, description, archived, pinned, at }) =>
      ({ key: id, name, description, archived, pinned, at, open: counts.get(id) })));
    noProject.hidden = !lists.found || lists.found.length > 0;
  }
  function drawProjects() {
    // On the page of all Spaces the line of each one leads to its projects.
    const inside = isProject || all ? [] : state.spaces.filter(s => s.parentId === space.id);
    const canCreateProject = !isProject && !all && !space.archived && state.projectsVersion === 1;
    newProjectButton.hidden = !canCreateProject;
    projects.node.hidden = !inside.length && !canCreateProject;
    const counts = new Map(tasks?.projects.map(row => [row.id, row.open]));
    if (onProjectHome()) home.tasks(counts.get(space.id));
    if (state.projectHome) return drawProjectHome(inside, counts);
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
    recent.node.hidden = !rows.length || onProjectHome();
    allFiles.hidden = onProjectHome();
  }

  async function readDocuments() {
    if (!isProject) return (await request("spaceDocuments")).documents;
    const { entries } = await request("spaceFilesList", { path: "" });
    return entries.filter(entry => entry.kind === "file" && !entry.conflict).sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(({ name }) => ({ spaceId: space.id, name }));
  }

  async function readTasks() {
    if (isProject || held().size > 1) {
      try {
        const board = await request("taskBoard");
        if (board?.tasks) return board;
      } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
      }
    }
    if (!isProject) return request("spaceTasks");
    const row = await request("projectTasks");
    return { projects: [{ id: space.id, name: space.name, ...row }], partial: false };
  }

  // Both answers draw as soon as they arrive. What was shown before stays until then.
  async function load(force = false) {
    if ((refreshing && !force) || !space || state.offline) return;
    const version = ++taskVersion;
    refreshing = true;
    const current = generation;
    const settle = async (read, use) => {
      let value, failure;
      try { value = await read(); } catch (error) { failure = error; }
      if (current === generation && failure?.name !== "AbortError") use(value, failure);
    };
    await Promise.all([
      !(showing === "tasks" && board && tasks?.tasks) && settle(readTasks, (value, failure) => {
        if (version !== taskVersion) return;
        if (value) {
          if (tasks?.tasks && !value.tasks) resetOverview();
          tasks = value;
        }
        taskError = !failure ? undefined : failure.status === 403 && !isProject ? "update" :
          t("Couldn’t load the tasks.", "Nie udało się wczytać zadań.");
        drawTasks();
        if (!tasks?.tasks) threads();
      }),
      all ? across.load() : !isProject && !space.archived ? care.load() : isProject && space.parentId && !space.archived && settle(
        () => request("caretaker", { spaceId: space.parentId }),
        (value, failure) => {
          parentCareMode = value?.mode ?? (failure && (failure.status === 403 || failure.status === 404) ? "none" : undefined);
          parentWork = value?.work;
          updateReportsContext();
        },
      ),
      onProjectHome() ? home.load() : settle(readDocuments, value => { if (value) { documents = value; drawDocuments(); } }),
    ]);
    if (current === generation) reports.refresh();
    if (current === generation && version === taskVersion) refreshing = false;
  }

  // To the scroll position and the row that the person left.
  function goBack() {
    left = back?.left;
    const found = focusLeft();
    scroller.scrollTop = back?.scroll ?? 0;
    back = undefined;
    return found;
  }

  const placeName = () => showing && areas[showing];
  const pageName = () => all ? "Spaces" : space.name;
  // The way to this place: the Space, its project and the part of the page. A task opens on top of it.
  function drawPath() {
    const holder = space.parentId && state.spaces.find(s => s.id === space.parentId);
    // From the files of a project the way up is the files of its Space.
    const up = () => request("openSpace", { spaceId: holder.id, show: showing === "files" ? { tab: "files" } : undefined });
    const steps = [holder && [holder.name, up], showing && nav.hidden && [pageName(), () => browse("")]].filter(Boolean);
    if (JSON.stringify(steps.map(([name]) => name)) !== JSON.stringify([...crumbs.children].map(step => step.textContent)))
      crumbs.replaceChildren(...steps.map(([name, go]) => button(name, go, "space-crumb")));
    crumbs.hidden = !steps.length;
    const task = opened?.title ?? files?.reading;
    tellPlace([holder?.name, pageName(), placeName(), task].filter(Boolean),
      task ?? [placeName(), pageName(), holder?.name].filter(Boolean).join(" · "), showing !== entered || !!files?.reading || !!opened && !opened.direct);
  }

  // Keep the Space navigation in place while changing tabs.
  function browse(place, focus = true) {
    const from = showing;
    showing = place;
    const isFiles = place === "files", isTopics = place === "topics", isBoard = place === "tasks";
    const created = isFiles && !files;
    if (created) files = spaceFiles(fileArea, space, { folder: state.folder, fileList: state.fileList, pane, refreshStorage: storage.refresh, moved: drawPath,
      projects: () => state.spaces.filter(s => s.parentId === space.id && (space.archived || !s.archived)),
      all: all && (() => state.spaces.filter(s => !s.archived)), about: () => storage.about(), keepsDeliveries: state.keepsDeliveries, copiesFiles: state.copiesFiles, searches: state.searchesFiles,
      parent: space.parentId && state.spaces.find(s => s.id === space.parentId), thread: () => fromThread, access: revision,
      holder: id => state.spaces.find(s => s.id === id)?.parentId ?? id,
      unseen: () => unseenSpaces(all ? "personal" : space.id, state.spaces) });
    if (!isFiles) files?.close();
    const newTopics = isTopics && !topicsView;
    if (newTopics && all) {
      topicsView = {
        load: async () => {},
        apply: () => {},
        place: () => ({}),
        focusTopic: () => false,
        isOrganizing: () => false,
        exitOrganize: () => {},
      };
      topicsArea.replaceChildren(...state.spaces.filter(s => !s.parentId && !s.archived).map(s =>
        button(el("span", "grow", s.name), () => go(s.id, { tab: "topics" }), "space-row")));
    } else if (newTopics) {
      const initial = topicsPlace ?? {};
      topicsPlace = undefined;
      topicsView = spaceTopics({
        space,
        readOnly: !!state.readOnly,
        initialPlace: initial,
        openDocument: (topic, current) => request("openSpace", {
          spaceId: topic.targetSpaceId,
          document: {
            name: topic.targetPath,
            ...(topic.anchor ? { anchor: topic.anchor } : {}),
            returnTo: { spaceId: space.id, tab: "topics", ...current, scroll: scroller.scrollTop },
          },
        }),
        openFiles: () => browse("files"),
      });
      topicsArea.replaceChildren(topicsView.node);
    }
    const newBoard = isBoard && !board;
    if (newBoard) {
      board = taskBoard({ keyed, openTask: taskLink, newTask: state.readOnly ? undefined : newTask, place: boardPlace });
      boardPlace = undefined;
      boardArea.replaceChildren(board.node);
    }
    for (const [key, area] of Object.entries(extraAreas)) area.hidden = key !== showing;
    for (const [key, link] of links) link.ariaPressed = String(key === showing);
    fileArea.hidden = !isFiles;
    topicsArea.hidden = !isTopics;
    boardArea.hidden = !isBoard;
    overview.hidden = lead.hidden = !!place;
    lead.hidden ||= !lead.textContent;
    refresh.hidden = !isFiles;
    page.classList.toggle("files", isFiles);
    page.classList.toggle("topics", isTopics);
    page.classList.toggle("board", isBoard);
    title.textContent = nav.hidden && placeName() || pageName();
    drawPath();
    if (focus && place) {
      if (!from) back = { scroll: scroller.scrollTop };
      scroller.scrollTop = 0;
      (nav.hidden ? crumbs.lastChild : links.find(([key]) => key === showing)[1])?.focus({ preventScroll: true });
    } else if (focus) {
      if (!goBack()) (nav.hidden ? from === "tasks" ? allTasks : from === "topics" ? browseTopics : allFiles : links[0][1]).focus({ preventScroll: true });
      if (from === "tasks") void load(true);
    }
    if (from === "tasks" && focus && place && !isBoard) void load(true);
    if (created || (isFiles && focus)) {
      void files.load(wantedFile);
      wantedFile = undefined;
    }
    if (newTopics || (isTopics && focus)) {
      const pendingTopic = topicsView.place().topicId;
      void topicsView.load().then(() => {
        if (pendingTopic && showing === "topics") topicsView.focusTopic(pendingTopic);
      });
    }
    if (newBoard || (isBoard && focus)) void board.load();
  }

  const resume = () => {
    if (document.hidden) return void queue.flush();
    // On the desktop the page waits in its own tab. A click does not focus a button everywhere.
    if (document.activeElement === document.body) focusLeft();
    lines.refresh();
    void load();
    if (showing === "tasks") void board.load();
  };
  document.addEventListener("visibilitychange", resume);
  // Whatever still waits to be sent or saved goes out before the page does.
  function flushAll() {
    flushDraft();
    void queue.flush();
  }
  window.addEventListener("pagehide", flushAll, true);
  const timers = [
    setInterval(() => { if (!document.hidden && !document.querySelector("dialog[open]")) { void load(); if (showing === "tasks") void board.load(); } }, 60_000),
    setInterval(() => { lines.refresh(); }, 15_000),
  ];

  return {
    flushDraft: flushAll,
    show({ tab, file, thread, stage, view, category, projectFilter, query, topicId, scroll, reports: openReports } = {}) {
      if (tab === "topics") {
        const next = { view, category, projectFilter, query, topicId };
        if (topicsView) topicsView.apply(next);
        else topicsPlace = { ...topicsPlace, ...next };
      }
      if (tab === "files" && file && files && showing === "files") void files.load(file);
      else if (tab === "files") {
        wantedFile = file;
        fromThread = thread ?? fromThread;
        files?.drawScope();
      }
      if (tab !== undefined && areas[tab] !== undefined && tab !== showing) browse(tab, tab === "files" && !!files);
      if (tab === "topics" && typeof scroll === "number") scroller.scrollTop = scroll;
      if (stage) board?.filter({ stage });
      if (openReports) reports.expand();
    },
    // The browser's Back, before it leaves the page. A task the page was opened for goes with it.
    back() {
      if (opened && !opened.direct) opened.box.close();
      else if (files?.reading) files.close();
      else if (showing === "topics" && topicsView?.isOrganizing()) topicsView.exitOrganize();
      else browse(entered);
    },
    // Another tab of this Space changed the text.
    draft(next) {
      if (saving) return;
      if (!next.text) sending = false;
      if (next.spaceId && all) {
        startIn = next.spaceId;
        drawTarget();
      }
      write(next.text ?? "");
    },
    dispose() {
      flushAll();
      generation++;
      window.removeEventListener("pagehide", flushAll, true);
      const known = lines.stop();
      if (space) places.set(all ? allSpaces : space.id, { access: revision, tab, filter, limit, tasks, taskError, documents, known, care: care.place(),
        topics: showing === "topics" && topicsView ? { ...topicsView.place(), scroll: scroller.scrollTop } : undefined,
        board: showing === "tasks" ? { ...board.place(), scroll: scroller.scrollTop } : undefined, back: showing ? back : left && { scroll: scroller.scrollTop, left } });
      resetOverview();
      reports.dispose();
      files?.dispose();
      timers.forEach(clearInterval);
      storage.dispose();
      document.removeEventListener("visibilitychange", resume);
    },
    update(next) {
      state = next;
      const previous = space;
      let place, first = false;
      all = !!state.all;
      space = currentSpace(state);
      const available = !!space && !state.offline;
      const access = JSON.stringify([state.accessRevision, all, space?.id, available, space?.archived, space?.kataProject, space?.parentId, space?.visibleToOthers]);
      if (!available) {
        space = previous;
        if (revision !== access) {
          revision = access;
          generation++;
          refreshing = false;
          reset();
          title.textContent = space?.name || "Space";
          resetOverview();
          overview.hidden = fileArea.hidden = topicsArea.hidden = boardArea.hidden = crumbs.hidden = switcher.hidden = manage.hidden = refresh.hidden = true;
          title.classList.remove("spoken");
          lead.hidden = false;
          lead.textContent = t("Space unavailable.", "Space jest niedostępny.");
        }
        return all ? undefined : storage.update(state);
      }
      isProject = !!(space.kataProject || space.parentId);
      if (revision !== access) {
        first = revision === undefined;
        revision = access;
        generation++;
        selection++;
        refreshing = false;
        files?.close();
        files?.dispose();
        tasks = taskError = documents = files = topicsView = board = undefined;
        if (!first) showing = entered = "";
        resetOverview();
        care.reset();
        lines.restart();
        fileArea.replaceChildren();
        topicsArea.replaceChildren();
        boardArea.replaceChildren();
        reset();
        compose.hidden = !!space.parentId && state.projectsVersion !== 1;
        browseTopics.textContent = isProject ? t("Project topics", "Tematy projektu") : t("Browse topics", "Przeglądaj tematy");
        browseTopics.hidden = isProject && !space.parentId;
        manage.hidden = false;
        target.hidden = !all;
        if (state.folder !== undefined && first) showing = "files";
        if (first) {
          if (state.draft?.spaceId) startIn = state.draft.spaceId;
          if (state.draft?.text) write(state.draft.text);
          place = places.get(all ? allSpaces : space.id);
          if (place) ({ tab, filter } = place);
          // With other access it may name what the person can no longer see.
          if (place?.access !== access) place = undefined;
          else {
            ({ limit, tasks, taskError, documents, back, board: boardPlace, topics: topicsPlace } = place);
            if (boardPlace) showing = "tasks";
            else if (topicsPlace) showing = "topics";
            care.reset(place.care);
            lines.restart(place.known);
          }
          if (state.show?.tab !== undefined) {
            showing = state.show.tab;
            wantedFile = state.show.file;
            fromThread = state.show.thread;
            if (showing === "topics") {
              topicsPlace = {
                ...topicsPlace,
                ...(state.show.view !== undefined && { view: state.show.view }),
                ...(state.show.category !== undefined && { category: state.show.category }),
                ...(state.show.projectFilter !== undefined && { projectFilter: state.show.projectFilter }),
                ...(state.show.query !== undefined && { query: state.show.query }),
                ...(state.show.topicId !== undefined && { topicId: state.show.topicId }),
              };
            }
          }
          entered = showing;
        }
        if (onProjectHome()) home.update(space, !!state.readOnly);
        void load();
        if (isProject && state.issue) openTask({ ref: state.issue }, true).catch(report);
      }
      if (onProjectHome()) home.update(space, !!state.readOnly);
      outdated.hidden = !state.allUnavailable;
      lead.textContent = all ? "" : [space.archived && t("Archived.", "W archiwum."), space.description || (space.parentId && state.projectsVersion !== 1 &&
        t("A project where agents keep the tasks and documents of this repository.", "Projekt, w którym agenci trzymają zadania i dokumenty tego repo."))].filter(Boolean).join(" ");
      sending = !!state.sending;
      if (all) drawTarget();
      drawField();
      browse(showing, false);
      updateReportsContext();
      if (first && state.show?.stage) board?.filter({ stage: state.show.stage });
      if (first && state.show?.reports) reports.expand();
      if (!tasks?.tasks) threads();
      drawTasks();
      drawDocuments();
      if (!all) storage.update(state);
      if (showing === "tasks" && place?.board) scroller.scrollTop = place.board.scroll;
      else if (showing === "topics" && (typeof state.show?.scroll === "number" || typeof place?.topics?.scroll === "number")) {
        scroller.scrollTop = typeof state.show?.scroll === "number" ? state.show.scroll : place.topics.scroll;
      } else if (place?.back && !showing) goBack();
    },
  };
}

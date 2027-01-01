// SPDX-License-Identifier: MPL-2.0
import { applyViewDelta, bind, forgetGuidance, publish } from "./bridge.js";
import { fileDraft, fileDraftKey, forgetSessionDrafts, savedTheme } from "./profile.js";
import { addChosen, snoozeChoices, allSpaces, freshNotices, groupOpenThreads, isListedThread, isWorkingMoveError, jobKey, jobRequest, moveByPlan, moveChangesAccess, movedNote, moveReviewLines, noticeDefault, noticeKinds, noticeText, pageNeed, pageRequestOf, saidLine, sees, spaceActivity, spaceFoldSummary, spaceLabel, tetOfflineMoveNote, threadLines, waitingAction, waitingBySpace, waitingCount, workingMoveNote } from "./integration.js";
import { continuationDeleted, jobPages, normalize, remoteAddress, searchTerms, waitingRows, waitingTabs } from "./exchange.js";
import { button, confirm, dialog, el, field, flash, icon, locale, noBrowserAccess, noConfirmation, notice, notSent, openSpaceButton, passphraseField, report, reset, t, tool } from "./ui.js";

const query = new URLSearchParams(location.search);
const callback = query.has("state") && (query.has("code") || query.has("error"));
if (callback) {
  history.replaceState(null, "", location.pathname);
  const channel = new BroadcastChannel("nostreka-sign-in");
  channel.postMessage({ state: query.get("state"), code: query.get("code") ?? undefined,
    iss: query.get("iss") ?? undefined, error: query.get("error") ?? undefined });
  channel.close();
  window.close();
}

const get = id => document.getElementById(id);
const remoteTabsLabel = t("Remote tabs", "Zdalne karty");
const tabsPage = el("section");
tabsPage.id = "remote-tabs";
tabsPage.ariaLabel = remoteTabsLabel;
tabsPage.tabIndex = -1;
tabsPage.hidden = true;
document.querySelector("main").after(tabsPage);
// What each Browser last said, only while the list is open.
const tabLists = new Map();
let tabsRead = 0, tabChoice = 0, tabsSignature, tabsTimer, tabsReading = 0;
let closingUnused = false;
// The page on screen here, instead of the list. `alone` means that no conversation is open behind it.
let shownTab = null, alone = false;
// Viewers opened here. The bridge sends their calls to Browser and not to a conversation.
const tabViewers = new Set(), tabThread = "remote-tab";
// A tab whose opening nobody confirmed. Asking again with the same ID returns it and never opens a second one.
let unconfirmedTab;
let app;
const loadApp = () => app ??= import("./app.js").catch(error => { app = null; throw error; });
const narrow = matchMedia("(width < 670px)");
const threads = t("Threads", "Wątki");
const compose = t("New thread", "Nowy wątek");
const archived = t("Archived", "Archiwum");
const listLimits = new Map();
const foldedSpaces = new Set();
let lastTopSpaces = [];
let shownGroupHeadIds = new Set();
let currentTopSpaces = [];
let draggedRow = null, rowDrag = null;
let spaceTray = null;
let spaceDropTarget = null;
let trayTimer;
let slot = "nostreka.web";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const isPortal = !!document.querySelector('meta[name="portal"]');
get("documents").firstElementChild.textContent = t("Licenses and source", "Licencje i kod źródłowy");
// Connect and the sign-in page share an origin. Keep routes, pending
// sends and drafts private to the unlocked document.
const memory = Object.create(null);
const temporary = {
  getItem: name => memory[name] ?? null,
  setItem(name, value) { memory[name] = String(value); },
  removeItem(name) { delete memory[name]; },
};
const localStorage = isPortal ? temporary : window.localStorage;
const sessionStorage = isPortal ? temporary : window.sessionStorage;
// The theme and model choices last as long as access on this browser or tab.
// When they can't be saved, they last as long as the page.
const choices = isPortal ? {
  getItem: name => temporary.getItem(name) ?? portal.choice(name),
  setItem(name, value) {
    if (portal.saveChoice(name, value)) temporary.removeItem(name);
    else temporary.setItem(name, value);
  },
} : localStorage;
const sessionKeys = () => Object.keys(isPortal ? memory : sessionStorage);
const drafts = new Map();
const opening = el("p", "empty muted", t("Loading…", "Wczytywanie…"));
opening.role = "status";
opening.hidden = true;
document.querySelector("main").before(opening);
let key = isPortal ? null : sessionStorage.getItem(slot);
let login;
let sessionExpires;
let fileDraftIO = Promise.resolve();
let draftTab;

// Duplicating a tab also copies its sessionStorage. Only the original keeps the draft slot.
async function fileDraftTab() {
  const name = "nostreka.file-tab";
  let id = window.sessionStorage.getItem(name);
  while (true) {
    id ??= crypto.randomUUID();
    const ready = Promise.withResolvers();
    navigator.locks.request(name + "." + id, { ifAvailable: true }, lock => {
      ready.resolve(!!lock);
      if (lock) return new Promise(resolve => window.addEventListener("pagehide", resolve, { once: true }));
    }).catch(ready.reject);
    if (await ready.promise) {
      window.sessionStorage.setItem(name, id);
      return id;
    }
    id = null;
  }
}
let view, nav, current, portal, choosingHost = false, opened = false;
let generation = 0;
let loginTimer;
let lastThread;
let search;
// The search field is open, so an empty one lists every thread.
let searching = false;
const selectedSpaces = new Set();
let waiting = false;
const selectedActions = new Set();
let expiryTimer;
const filterLabel = t("Filter threads", "Filtruj wątki");
const spaceFilter = tool(filterLabel, "filter", chooseSpaces);
let threadSignature, shortcutSignature, listSignature;
// What the agents said is read only for the rows on screen, and kept until their thread changes.
const lines = threadLines(async (environmentId, threadIds) =>
  (await post("call", { id: view.id, method: "peekThreads", params: { environmentId, threadIds } })).value,
() => { for (const { fill } of lineRows.values()) fill(); }, () => document.hidden);
const lineRows = new Map(), seenRows = new Map();
const sight = new IntersectionObserver(changes => {
  for (const { target, isIntersecting } of changes) {
    if (isIntersecting) seenRows.set(target, lineRows.get(target).row);
    else seenRows.delete(target);
  }
  lines.sync([...seenRows.values()], true);
}, { root: get("recent") });

function watchLine(node, { environmentId, threadId, waiting, running, background, outcome, notices, timestamp }, fill) {
  const status = waiting ? "waiting" : running ? "running" : outcome || (background ? "background" : "");
  const ask = notices?.find(notice => ["question", "approval"].includes(notice.kind))?.id;
  lineRows.set(node, { row: { environmentId, threadId, status, ask, time: timestamp }, fill });
  fill();
  sight.observe(node);
}

function clearList() {
  sight.disconnect();
  lineRows.clear();
  seenRows.clear();
  get("recent").replaceChildren();
}
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;
root.dataset.theme = (isPortal ? savedTheme() : localStorage.getItem("nostreka.theme")) || "";

function gate(title, detail, ...controls) {
  get("desk").hidden = true;
  get("gate").hidden = false;
  get("heading").textContent = title;
  get("description").textContent = detail;
  // Remote tabs work while every computer sleeps.
  const remote = portal?.remoteTabs()?.browsers.length && button(remoteTabsLabel, showTabs, "secondary", "globe");
  get("actions").replaceChildren(...controls, ...(remote ? [remote] : []));
}

function resetView() {
  clearTimeout(loginTimer);
  ++generation;
  opening.hidden = true;
  // Flush the last keystrokes while the old view still owns the draft. Revocation
  // removes the record first, so a late editor update cannot recreate it.
  if (portal && view && drafts.has(view.draft)) publish({ type: "flushDraft" });
  view?.controller.abort();
  view = nav = current = null;
  closeTabs();
  selectedSpaces.clear();
  selectedActions.clear();
  clearTimeout(expiryTimer);
  waiting = false;
  threadSignature = shortcutSignature = listSignature = undefined;
  publish({ type: "clear", temporary: !!portal });
  reset();
  document.title = "Nostreka AI";
  clearList();
  lines.restart();
  listLimits.clear();
  foldedSpaces.clear();
  visited.clear();
  lastTopSpaces = [];
  shownGroupHeadIds = new Set();
  currentTopSpaces = [];
  endRowDrag();
  get("shortcuts").replaceChildren();
  get("account").querySelector("small").textContent = "";
  get("actions").replaceChildren();
  lastThread = null;
  browse(false);
  get("filter").value = "";
  get("desk").hidden = true;
}

function clear(message = "") {
  resetView();
  const session = sessionStorage.getItem(slot + ".login");
  if (session) fileDraftIO = fileDraftIO.then(() => forgetSessionDrafts(session)).catch(() => {});
  sessionStorage.removeItem(slot + ".login");
  login = sessionExpires = undefined;
  forgetSends();
  delete get("actions").dataset.request;
  if (key && localStorage.getItem(slot) === key) localStorage.removeItem(slot);
  sessionStorage.removeItem(slot);
  sessionStorage.removeItem(slot + ".route");
  for (const name of sessionKeys()) {
    if (name.startsWith(slot + ".draft.") || name.startsWith("nostreka.guidance.")) sessionStorage.removeItem(name);
  }
  key = null;
  drafts.clear();
  const start = button(t("Request access", "Poproś o dostęp"), () => signIn(true), "primary");
  gate(message || t("Open this computer", "Otwórz ten komputer"),
    t("Approve this browser on the computer to read threads and run agents.", "Zatwierdź tę przeglądarkę na komputerze, żeby czytać wątki i uruchamiać agentów."), start);
}

async function post(action, data = {}, signal, keepalive = false) {
  // Only the computer that should run the thread knows whether the text of a Space's page arrived.
  if (action === "call" && data.method === "sendOutcome" && data.id === view?.id && view.route.mode === "space")
    return { value: await sendFromSpace(view, data) };
  if (portal) return portal.post(action, data, signal);
  const credential = key;
  const response = await fetch("/api/" + action, {
    method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal, keepalive,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify(data), referrerPolicy: "same-origin",
  });
  if (response.status === 401) {
    if (credential === key) clear(t("Access ended", "Dostęp zakończony"));
    throw new DOMException("Access ended", "AbortError");
  }
  let result;
  if (response.ok && data.method === "threadMediaRead" && response.headers.has("Nostreka-Metadata-Length")) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const length = Number(response.headers.get("Nostreka-Metadata-Length"));
    result = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    if (result.value.message.size !== bytes.length - length) throw new Error("Incomplete frame.");
    result.value.message.bytes = bytes.subarray(length);
  } else if (response.ok && data.method === "spaceFilesDownloadChunk") {
    result = { value: { bytes: new Uint8Array(await response.arrayBuffer()), etag: response.headers.get("etag") } };
  } else result = await response.json();
  if (credential !== key) throw new DOMException("Session changed", "AbortError");
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

async function leave() {
  if (portal) return portal.leave();
  await post("logout");
  clear(t("Disconnected", "Rozłączono"));
}

// Keep project names and the authenticated route out of the URL.
function spaceRoute() {
  const match = /^#space\/(all|personal|kata-[a-z0-9]{26}|[a-f0-9-]{36})$/.exec(location.hash);
  if (match) return pageOf(match[1]);
}

// The page of all Spaces belongs to Personal, but has an address of its own.
const pageOf = id => id === allSpaces ? { mode: "space", spaceId: "personal", all: true } : { mode: "space", spaceId: id };
const spaceHash = ({ all, spaceId }) => "#space/" + (all ? allSpaces : spaceId);
// The conversations beside a Space in the history, by entry. Only a random key goes into the entry.
const visited = new Map();

// A Space opened over a thread gets an entry of its own, and whatever opens next takes the entry it finds.
function recordVisit(route, last, from) {
  const url = location.pathname + location.search;
  const space = location.hash.startsWith("#space/");
  const mark = shown => {
    const key = visited.has(history.state?.visit) ? history.state.visit : crypto.randomUUID();
    visited.set(key, shown);
    history.replaceState({ visit: key }, "", space ? url : "");
  };
  if (route.mode !== "space" && from && last?.mode === "space") {
    // What opens from Files keeps the entry of Files, so Back leads to the same place in it.
    const key = crypto.randomUUID(), next = crypto.randomUUID();
    visited.set(key, { ...last, show: from }).set(next, route);
    history.replaceState({ visit: key }, "", url + spaceHash(last));
    history.pushState({ visit: next }, "", url);
  } else if (route.mode !== "space") {
    if (space || history.state?.visit) mark(route);
  } else if (last && (last.threadId || last.originRef) && !space) {
    mark(last);
    history.pushState(null, "", url + spaceHash(route));
  } else history.replaceState(null, "", url + spaceHash(route));
}

function savedRoute() {
  const space = spaceRoute();
  const saved = JSON.parse(sessionStorage.getItem(slot + ".route") || "{}");
  if (space && (saved.mode !== "space" || spaceHash(saved) !== spaceHash(space))) return space;
  return saved;
}

async function signIn(begin) {
  clearTimeout(loginTimer);
  try {
    key ??= crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
    sessionStorage.setItem(slot, key);
    const session = await post(begin ? "begin" : "session");
    if (session.approved) {
      login = session.id;
      sessionStorage.setItem(slot + ".login", login);
      sessionExpires = session.expires;
      loginTimer = setTimeout(() => clear(t("Access ended", "Dostęp zakończony")), sessionExpires - Date.now());
      const route = savedRoute();
      try { return await open(route); }
      catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        return await open({});
      }
    }
    if (get("actions").dataset.request !== session.id) {
      const command = "./nostreka-ai web approve " + session.id;
      const copy = button(t("Copy", "Kopiuj"), async () => {
        await navigator.clipboard.writeText(command);
        copy.textContent = t("Copied", "Skopiowano");
      }, "secondary");
      gate(t("Approve this browser", "Zatwierdź tę przeglądarkę"),
        t("On the computer, run this command to allow threads and agent work for 24 hours.",
          "Uruchom to polecenie na komputerze, żeby zezwolić na wątki i pracę agentów przez 24 godziny."),
        el("div", "command row", el("code", "grow", command), copy),
        el("small", "", t("Waiting for approval until ", "Oczekiwanie na zatwierdzenie do ") + new Date(session.expires).toLocaleTimeString(locale, {
          hour: "2-digit", minute: "2-digit",
        }) + "."), button(t("Cancel", "Anuluj"), leave));
      get("actions").dataset.request = session.id;
    }
    loginTimer = setTimeout(() => signIn(false), 2000);
  } catch (error) {
    if (error.name === "AbortError") return;
    delete get("actions").dataset.request;
    const title = t("Couldn’t open this computer", "Nie udało się otworzyć tego komputera");
    const detail = error.status ? error.message : t("Check the connection to your private network.", "Sprawdź połączenie z prywatną siecią.");
    // Trying again must not take the focus from these buttons.
    if (get("gate").hidden || get("heading").textContent !== title || get("description").textContent !== detail) {
      gate(title, detail, button(t("Try again", "Spróbuj ponownie"), () => signIn(false), "primary"),
        button(t("Start over", "Zacznij od nowa"), () => clear()));
    }
    // The computer may only be restarting.
    if (!error.status || error.status === 503) loginTimer = setTimeout(() => signIn(false), 2000);
  }
}

// An imported chat has one draft, unconfirmed send and set of files, wherever it is open: at the home or in the thread that continues it.
const importedChat = ({ mode, archive, originRef }) => !!portal && mode !== "tet" && (archive ?? originRef);
const filled = d => !!d && !!(d.text || d.files?.length || d.quote || d.source || d.point || d.reply);

function draftKey(route) {
  const chat = importedChat(route);
  if (chat) return slot + ".draft." + JSON.stringify(["chat", chat.source, chat.environmentId, chat.threadId, portal.homeGrant()]);
  // Keep the existing Personal draft for Tet, including its pending send.
  const tet = route.mode === "tet";
  const origin = tet ? undefined : route.originRef;
  const space = tet ? "personal" : route.threadId ? null : route.spaceId || "personal";
  return slot + ".draft." + JSON.stringify([route.mode || "thread", route.environmentId,
    origin?.source, tet ? null : origin?.threadId ?? route.threadId ?? null, space,
    ...(portal ? [route.operator, route.grant] : []),
    ...(route.contact ? [route.contact] : [])]);
}

function draft(key = view.draft) {
  const saved = drafts.get(key);
  if (saved) return saved.content;
  if (portal) return { text: "" };
  const { files, point, reply, quote, source, spaceId } = JSON.parse(sessionStorage.getItem(key + ".context") || "{}");
  return { files, point, reply, quote, source, spaceId, text: sessionStorage.getItem(key) || "" };
}

function moveDraft(from, to, route) {
  if (from === to || filled(drafts.get(to)?.content) || sessionStorage.getItem(sendKey({ draft: to, route }))) return;
  drafts.set(to, drafts.get(from));
  drafts.delete(from);
  const pending = sessionStorage.getItem(sendKey({ draft: from, route }));
  if (!pending) return;
  sessionStorage.setItem(sendKey({ draft: to, route }), pending);
  sessionStorage.removeItem(sendKey({ draft: from, route }));
}

function clearDraft(key) {
  drafts.delete(key);
  sessionStorage.removeItem(key);
  sessionStorage.removeItem(key + ".context");
}

function edit(next) {
  if (view.pending && !view.pending.edited) saveSend(view, { ...view.pending, edited: true });
  storeDraft(next);
}

function storeDraft(next) {
  // Tet has one composer. Keep its original storage key and bind the destination to the unfinished message.
  const tetSpaceId = view.route.mode === "tet" && filled(next) ? view.route.spaceId || "personal" : undefined;
  const spaceProjectId = !view.route.threadId && filled(next) ? view.route.spaceProjectId : undefined;
  drafts.set(view.draft, { tetSpaceId, spaceProjectId, content: next, choice: view.choice, runtimeMode: view.runtimeMode, grant: view.route.grant,
    answers: view.answers, cursor: view.cursor });
  if (portal) {
    sealReply(view);
    return;
  }
  if (next.text) sessionStorage.setItem(view.draft, next.text);
  else sessionStorage.removeItem(view.draft);
  if (tetSpaceId || spaceProjectId !== undefined || (next.text && next.spaceId) || next.point || next.reply || next.quote || next.source || next.files?.length || view.choice || view.runtimeMode) {
    // Keep File objects in this page only. A reload must not silently send without them.
    const files = next.files?.map(({ id, name, mime }) => ({ id, name, mime, missing: true }));
    sessionStorage.setItem(view.draft + ".context", JSON.stringify({
      tetSpaceId, spaceProjectId, spaceId: next.spaceId, point: next.point, reply: next.reply, quote: next.quote, source: next.source, files, choice: view.choice, runtimeMode: view.runtimeMode,
    }));
  } else sessionStorage.removeItem(view.draft + ".context");
}

// An unsent reply to an imported chat and the text in the field of a Space survive a reload of a trusted browser, sealed
// like a Space document.
// Only an answer from the engine that this exact text arrived removes it and its unconfirmed send.
function sealReply({ sealed, draft, pending }) {
  if (!sealed) return;
  const { text, spaceId } = drafts.get(draft)?.content ?? {};
  void replyDraft(draft, text ? { text, spaceId, pending } : null);
}

function replyDraft(scope, value) {
  draftTab ??= fileDraftTab();
  const result = fileDraftIO.then(async () => fileDraft(await fileDraftKey(login), scope, "", value, { tab: await draftTab }));
  fileDraftIO = result.catch(() => {});
  return fileDraftIO;
}

function browse(show, find = false) {
  const drawer = show && (narrow.matches || get("desk").classList.contains("browse") || !get("side").offsetWidth);
  if (!show && get("desk").classList.contains("browse")) waiting = false;
  get("desk").classList.toggle("browse", drawer);
  if (!show) leaveSearch();
  document.querySelector("main").inert = tabsPage.inert = drawer;
  get("shortcuts").inert = drawer && narrow.matches;
  if (show) {
    compact(false);
    if (!find) return get("recent").focus({ preventScroll: true });
    get("filter").focus();
    get("filter").select();
    get("filter").onfocus();
  }
}

function compact(enabled) {
  get("desk").classList.toggle("compact", enabled);
  if (enabled) {
    waiting = false;
    clearSearch();
  }
  const control = get("collapse");
  control.title = control.ariaLabel = enabled ? t("Expand sidebar", "Rozwiń panel") : t("Collapse sidebar", "Zwiń panel");
  if (!enabled && nav && current) recent();
}

function age(timestamp) {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return t("now", "teraz");
  if (minutes < 60) return minutes + t("m", " min");
  if (minutes < 1440) return Math.floor(minutes / 60) + t("h", " godz.");
  return Math.floor(minutes / 1440) + t("d", " d");
}

function marker(space) {
  const label = el("span", "space-marker truncate", spaceLabel(space, t));
  label.style.setProperty("--hue", space.hue ?? 215);
  return label;
}

function chooseSpaces() {
  const asks = Object.assign(el("input"), { type: "checkbox", checked: waiting });
  asks.onchange = () => {
    waiting = asks.checked;
    recent();
  };
  const choices = nav.spaces.filter(s => !s.parentId).sort((a, b) => !!a.archived - !!b.archived).map(space => {
    const check = Object.assign(el("input"), { type: "checkbox", checked: selectedSpaces.has(space.id) });
    check.onchange = () => {
      if (check.checked) selectedSpaces.add(space.id);
      else selectedSpaces.delete(space.id);
      recent();
    };
    return el("div", "row", el("label", "row choice grow", check, marker(space)),
      openSpaceButton(space, () => open({ mode: "space", spaceId: space.id })));
  });
  const box = dialog(filterLabel, el("div", "choices", el("label", "row choice", asks, t("Waiting for you", "Czeka na Ciebie")), ...choices), button(t("All Spaces", "Wszystkie Spaces"), () => {
    selectedSpaces.clear();
    waiting = false;
    recent();
    box.close();
  }, "accent"));
}

const inChosenSpaces = row => !selectedSpaces.size || selectedSpaces.has(holder(row.spaceId ?? "personal"));
const included = row => (!waiting || row.waiting) && inChosenSpaces(row);

function taskThreads(ids) {
  const reader = current.all || nav.spaces.find(s => s.id === current.spaceId);
  return nav.threads.flatMap(row => {
    const { environmentId, spaceId, space, title } = row;
    const threadId = row.threadId || row.liveThreadId;
    if (!nav.environments.some(h => h.environmentId === environmentId && h.ready)) return [];
    if (!threadId || !space || !reader || !(current.all || sees(reader, space))) return [];
    const result = ids.includes(threadId) ? [{ environmentId, threadId, spaceId, title }] : [];
    for (const agent of row.agents ?? []) {
      if (ids.includes(agent.threadId)) result.push({ ...agent, environmentId, spaceId, parentThreadId: threadId });
    }
    return result;
  });
}

function drawing(line) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", line);
  svg.append(path);
  return svg;
}

function clearSpaceDrop() {
  spaceDropTarget?.classList.remove("drop");
  spaceDropTarget = null;
}

function endRowDrag() {
  clearTimeout(trayTimer);
  trayTimer = undefined;
  clearSpaceDrop();
  spaceTray?.remove();
  spaceTray = null;
  draggedRow = null;
  rowDrag?.mover.close();
  rowDrag = null;
}

const dropHint = t("Drop on a Space", "Upuść na Space");

// Says what a drop here changes while the person can still choose another Space.
async function showDropReach(row, spaceId, name) {
  const drag = rowDrag, note = spaceTray?.querySelector("small");
  if (note) note.textContent = dropHint;
  if (!drag || !nav?.home || row.running || row.waiting || row.stoppable) return;
  if (!drag.looks.has(spaceId)) drag.looks.set(spaceId, drag.mover.preview(spaceId).then(plan => ({ plan }), () => undefined));
  const look = await drag.looks.get(spaceId);
  if (!look || rowDrag !== drag || spaceDropTarget?.dataset.spaceDrop !== spaceId) return;
  const lines = moveReviewLines(look.plan, name, t);
  if (lines.length) {
    if (!spaceTray) get("side").append(spaceTray = el("div", "space-tray", el("small")));
    spaceTray.querySelector("small").textContent = lines.join(" · ");
  }
  look.shown = true;
}

function showSpaceTray(row) {
  if (draggedRow !== row) return;
  // An archived Space stays out of this quick choice. “Move to…” offers it.
  const rest = currentTopSpaces.filter(s => !s.archived && !shownGroupHeadIds.has(s.id) && s.id !== row.spaceId);
  if (!rest.length) return;
  spaceTray?.remove();
  const chips = rest.map(space => {
    const chip = el("span", "", space.name);
    chip.dataset.spaceDrop = space.id;
    return chip;
  });
  spaceTray = el("div", "space-tray", el("small", "", dropHint), el("div", "", ...chips));
  get("side").append(spaceTray);
}

function startRowDrag(event, row) {
  endRowDrag();
  draggedRow = row;
  rowDrag = { mover: rowMover(row), looks: new Map() };
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", row.title || "");
  clearTimeout(trayTimer);
  trayTimer = setTimeout(() => showSpaceTray(row), 0);
}

// The way to move a listed thread. The hosted portal asks the home itself, a computer's own page needs a view of the thread.
function rowMover(row) {
  const portalLive = !!portal && !!row.threadId;
  const isCurrent = !portalLive && current?.mode === "thread" &&
    ((row.threadId && row.threadId === (current.parentThreadId || current.threadId) && row.environmentId === current.environmentId) ||
     (row.originRef && row.originRef.threadId === view?.route.originRef?.threadId));
  let opened;
  async function call(method, params) {
    if (portalLive) return method === "move" ? portal.move(row, params.spaceId, params.preview) : portal.previewMove(row, params.spaceId);
    if (!isCurrent && !opened) {
      const route = rowRoute(row);
      portal?.target(route);
      opened = post("open", route).then(({ value }) => value.id);
    }
    const id = isCurrent ? view.id : await opened;
    return (await post("call", { id, method, params })).value;
  }
  return {
    preview: spaceId => call("previewMove", { spaceId }),
    move: (spaceId, preview) => call("move", { spaceId, preview }),
    close() {
      opened?.then(id => post("close", { id })).catch(() => {});
      opened = undefined;
    },
  };
}

// `drag` holds the plans read while the row passed over each Space, and which of them the person has seen.
async function moveRowToSpace(row, targetSpaceId, drag) {
  const mover = drag?.mover ?? rowMover(row);
  const target = nav.spaces.find(s => !s.parentId && s.id === targetSpaceId);
  const workingNote = workingMoveNote(t);
  const explain = error => isWorkingMoveError(error) ? new Error(workingNote) :
    error?.status === 503 && /tet/i.test(error.message || "") ? new Error(tetOfflineMoveNote(t)) : error;
  let asking = false;
  try {
    if (!target || row.spaceId === targetSpaceId) return;
    if (!nav?.home) return report(new Error(tetOfflineMoveNote(t)));
    if (row.running || row.waiting || row.stoppable) return report(new Error(workingNote));
    const look = await drag?.looks.get(targetSpaceId);
    const move = async plan => {
      const { moved, changed } = await moveByPlan(plan, () => mover.preview(targetSpaceId), preview => mover.move(targetSpaceId, preview));
      if (changed) return ask(changed);
      foldedSpaces.delete(targetSpaceId);
      listSignature = undefined;
      recent();
      const there = { ...row, spaceId: targetSpaceId, space: target };
      notice(movedNote(spaceLabel(target, t), plan, t), button(t("Undo", "Cofnij"), () => undoRowMove(there, row.spaceId, moved.undo)));
    };
    const ask = plan => {
      asking = true;
      const box = confirm(t("Move to ", "Przenieść do ") + spaceLabel(target, t) + "?",
        moveReviewLines(plan, target.name, t).map(text => el("p", "warning", text)), t("Move", "Przenieś"), async () => {
          try { await move(plan); } catch (error) { throw explain(error); }
        });
      box.addEventListener("close", mover.close, { once: true });
    };
    const plan = look?.plan ?? await mover.preview(targetSpaceId);
    // A quick drop can come before the person sees what the move changes.
    if (!look?.shown && moveChangesAccess(plan, target.name)) return ask(plan);
    await move(plan);
  } catch (error) {
    report(explain(error));
  } finally {
    if (!asking) mover.close();
  }
}

async function undoRowMove(row, spaceId, undo) {
  if (!undo) return moveRowToSpace(row, spaceId);
  const mover = rowMover(row);
  try {
    await mover.move(spaceId, undo);
    listSignature = undefined;
    recent();
    flash(t("Move undone", "Cofnięto przeniesienie"));
  } catch (error) {
    if (error.status !== 409 || isWorkingMoveError(error)) throw isWorkingMoveError(error) ? new Error(workingMoveNote(t)) : error;
    // Access changed since the move. The person decides about the way back as it is now.
    await moveRowToSpace(row, spaceId);
  } finally {
    mover.close();
  }
}

function recent() {
  const desk = get("desk");
  if (desk.hidden || (narrow.matches ? !desk.classList.contains("browse") : desk.classList.contains("compact"))) {
    if (!listSignature) clearList();
    return;
  }
  if (!waiting) selectedActions.clear();
  const filtered = selectedSpaces.size + waiting;
  spaceFilter.ariaPressed = String(!!filtered);
  spaceFilter.title = spaceFilter.ariaLabel = filtered ? filterLabel + " · " + filtered : filterLabel;
  spaceFilter.replaceChildren(icon("filter"), filtered || "");
  const query = get("filter").value.trim();
  if (query) return showSearch(query);
  if (search) endSearch();
  const list = get("recent");
  const { loading, offline } = portal?.threadSources() ??
    { offline: nav.environments.filter(host => !host.ready).map(host => host.name) };
  const signature = JSON.stringify([loading, offline, waiting, searching, [...selectedSpaces], [...foldedSpaces],
    current.mode, current.spaceId, current.all, current.threadId, current.parentThreadId, current.environmentId, view.route.originRef?.threadId]);
  if (listSignature === signature && list.childElementCount) return;
  listSignature = signature;
  const focusedFold = document.activeElement?.closest?.("#recent .space-head .fold")?.dataset.fold;
  get("thread-head").querySelector("h2").textContent = list.ariaLabel = searching ? t("All threads", "Wszystkie wątki") : threads;
  clearList();
  if (searching) {
    // Every thread, also while the list behind the search shows only what waits.
    shownGroupHeadIds = new Set();
    appendThreads(list, nav.threads.filter(row => inChosenSpaces(row) && !row.scheduledInBackground && !row.hiddenHelper), { key: "all" });
  } else if (waiting) {
    shownGroupHeadIds = new Set();
    currentTopSpaces = [];
    appendThreads(list, nav.waiting.filter(row => included(row) && (!row.action || row.action.status === "pending" || selectedActions.has(row.action.id))), { key: "waiting" });
  } else {
    const openRows = nav.threads.filter(row => included(row) && isListedThread(row, selectedSpaces.has(holder(row.spaceId ?? "personal"))));
    const { topSpaces, pinned, groups, singles, spaceOfRow, showPinnedSpace, showSingleSpace } =
      groupOpenThreads(openRows, nav.spaces?.length ? nav.spaces : lastTopSpaces);
    const groupIds = new Set(groups.map(g => g.space.id));
    for (const id of [...foldedSpaces]) if (!groupIds.has(id)) foldedSpaces.delete(id);
    shownGroupHeadIds = groupIds;
    currentTopSpaces = topSpaces;
    for (const row of pinned) {
      const inlineSpace = showPinnedSpace(row);
      appendThreads(list, [row], { grouped: !inlineSpace, inlineSpace, spaceOfRow });
    }
    groups.forEach(({ space, rows }, idx) => {
      const shut = foldedSpaces.has(space.id);
      const fold = el("button", "fold", drawing("m9 6 6 6-6 6"));
      fold.type = "button";
      fold.dataset.fold = space.id;
      fold.ariaExpanded = String(!shut);
      fold.title = fold.ariaLabel = (shut ? t("Expand ", "Rozwiń ") : t("Collapse ", "Zwiń ")) + space.name;
      fold.onclick = () => { foldedSpaces.has(space.id) ? foldedSpaces.delete(space.id) : foldedSpaces.add(space.id); recent(); };
      const name = button(spaceLabel(space, t), () => open({ mode: "space", spaceId: space.id }), "name");
      name.title = name.textContent;
      const summary = shut && spaceFoldSummary(rows, r => !!r.waiting, t);
      const sum = summary ? el("span", "sum" + (summary.waiting ? " ask" : ""), summary.text) : null;
      const plus = Object.assign(tool(t("New thread · ", "Nowy wątek · ") + space.name, "add", () => newConversation(space.id)), { className: "plus" });
      const head = el("div", "space-head" + (current.mode === "space" && !current.all && current.spaceId === space.id ? " on" : ""), fold, name, sum, plus);
      head.dataset.spaceDrop = space.id;
      if (!pinned.length && !idx) head.dataset.first = "";
      const groupEl = el("div", "space-group", head);
      if (!shut) appendThreads(groupEl, rows, { grouped: true, spaceOfRow, key: "space:" + space.id });
      list.append(groupEl);
    });
    if (groups.length && singles.length) list.append(Object.assign(el("div", "space-gap"), { role: "separator" }));
    if (singles.length) appendThreads(list, singles, { grouped: !showSingleSpace, inlineSpace: showSingleSpace, spaceOfRow, key: "singles" });
  }
  if (focusedFold) list.querySelector(`.space-head .fold[data-fold="${CSS.escape(focusedFold)}"]`)?.focus({ preventScroll: true });
  const asks = waiting && !searching;
  if (asks && nav.decisionsPartial) list.append(el("p", "muted", t("Some Kata tasks may be missing.", "Może brakować części zadań z Kata.")));
  if (!list.childElementCount) {
    const note = loading ? t("Loading threads…", "Wczytuję wątki…") :
      asks && selectedSpaces.size ? t("Nothing is waiting for you in the chosen Spaces.", "W wybranych Spaces nic na Ciebie nie czeka.") :
      asks ? t("Nothing is waiting for you.", "Nic na Ciebie nie czeka.") :
      !nav.environments.length && !offline.length ? executorHelp() : searching ? t("No threads yet.", "Brak wątków.") : t("No open threads.", "Brak otwartych wątków.");
    list.append(el("p", "muted", note + (!loading && offline.length ? " Offline: " + offline.join(", ") + "." : "")));
  }
}

// A link to a remote tab carries its random ID and nothing else. Only the person's own devices can open it.
const tabLink = () => /^#tab\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/.exec(location.hash)?.[1];
function setHash(hash) {
  if (location.hash !== hash) history.replaceState(history.state, "", location.pathname + location.search + hash);
}
const forgetTabLink = () => tabLink() && setHash(view?.route.mode === "space" ? spaceHash(view.route) : "");

function showTabs() {
  browse(false);
  leaveTab();
  alone = !view;
  // A conversation that is still opening would close this page. The portal opens it again afterwards.
  if (alone) ++generation;
  tabsPage.hidden = false;
  get("gate").hidden = true;
  get("desk").hidden = false;
  get("desk").classList.add("remote-tabs");
  get("desk").classList.toggle("alone", alone);
  clearInterval(tabsTimer);
  tabsTimer = setInterval(() => { if (!document.hidden && !tabsReading) void readTabs(false); }, 10_000);
  if (current) refreshSelection();
  tabsPage.focus();
  return readTabs();
}

function closeTabs() {
  if (tabsPage.hidden) return;
  leaveTab();
  forgetTabLink();
  clearInterval(tabsTimer);
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  tabsPage.hidden = true;
  get("desk").classList.remove("remote-tabs", "alone");
  ++tabChoice;
  ++tabsRead;
  tabsReading = 0;
  tabsFilter.value = "";
  tabLists.clear();
  tabsSignature = undefined;
  tabsPage.replaceChildren();
  if (alone) {
    alone = false;
    if (!view) {
      get("desk").hidden = true;
      get("gate").hidden = false;
      // Whoever closed it can have a conversation to open first.
      queueMicrotask(() => { if (!view) portal.resume(); });
    }
  }
  if (nav && current) refreshSelection();
}

async function listTabs(source, id, background = false) {
  try {
    const [tabs, { personalTabs }] = await Promise.all([source.list(id, background), source.capabilities(id, background)]);
    return { tabs, personal: personalTabs };
  } catch (error) {
    return { problem: error.code === "browser-access" ? noBrowserAccess :
      error.status === 426 ? t("Update Browser in Fleet in Nostreka on a computer.", "Zaktualizuj Browser we Flocie w Nostrece na komputerze.") :
        t("Browser is unavailable.", "Usługa Browser jest niedostępna.") };
  }
}

// `fresh` means that the person asked. A regular look never cancels what they just chose.
async function readTabs(fresh = true) {
  const source = portal?.remoteTabs();
  if (tabsPage.hidden) return;
  if (fresh) ++tabChoice;
  const read = tabsReading = ++tabsRead;
  renderTabs();
  await Promise.all(source?.browsers.map(async ({ id }) => {
    const list = await listTabs(source, id, !fresh);
    if (read !== tabsRead) return;
    tabLists.set(id, list);
    renderTabs();
  }) ?? []);
  if (read !== tabsRead) return;
  tabsReading = 0;
  if (shownTab) return followTab(shownTab);
  const linked = tabLink();
  if (!linked) return;
  for (const [id, { tabs }] of tabLists) {
    const tab = tabs?.find(row => row.remote.tab === linked);
    if (tab) return showTab(id, tab);
  }
  // A Browser that is away can still have it.
  if (!tabLists.size || [...tabLists.values()].some(list => list.problem)) return;
  forgetTabLink();
  flash(tabGone);
}

const tabGone = t("This tab is no longer open.", "Ta karta nie jest już otwarta.");
// The page itself. Inviting an agent changes the thread it belongs to and nothing else.
const remoteTabKey = ({ remote: { browser, worker, tab } }) => JSON.stringify([browser, worker, tab]);
const liveTab = (tabs, tab) => tabs?.find(row => remoteTabKey(row) === remoteTabKey(tab));

// Browser confirms that the tab is still there before it shows. Another tab never stands in for it.
async function openRemoteTab(id, tab) {
  const choice = ++tabChoice, source = portal.remoteTabs(), started = generation;
  const list = source && await listTabs(source, id);
  if (!list || tabsPage.hidden || choice !== tabChoice || started !== generation) return;
  tabLists.set(id, list);
  renderTabs();
  if (list.problem) return;
  const live = liveTab(list.tabs, tab);
  if (!live) return flash(tabGone);
  const { row, reason } = source.places([live])[0], follow = waitingTabs(portal.navigation())(live);
  // Only the thread knows what the agent asks for on this page.
  if (follow && row && !reason) return open({ ...rowRoute(row), follow });
  return showTab(id, live);
}

function showTab(browser, tab) {
  leaveTab();
  shownTab = { browser, tab, controller: new AbortController() };
  setHash("#tab/" + tab.remote.tab);
  renderTabs();
  tabsPage.focus();
  return mountTab(shownTab);
}

// Closing the view leaves the page, and whoever controls it, as they are.
function leaveTab() {
  const shown = shownTab;
  if (!shown) return;
  shownTab = null;
  unmountTab(shown);
  shown.controller.abort();
}

function unmountTab(shown) {
  shown.viewer?.close();
  shown.viewer = null;
}

async function mountTab(shown) {
  let load;
  try { load = await loadApp(); }
  catch (error) { if (shownTab === shown) backToTabs(); throw error; }
  if (shownTab !== shown || shown.viewer) return;
  const node = el("div", "remote-view");
  tabsPage.querySelector(".remote-view").replaceWith(node);
  shown.viewer = load.remoteTab(node);
  shown.viewer.show(tabProps(shown));
}

function viewerTab({ remote, title, origin }) {
  return { kind: "preview", tabId: remote.tab, title: title || remoteTabsLabel, origin: origin || undefined, remoteBrowser: remote };
}

function tabProps(shown) {
  const tab = viewerTab(shown.tab);
  return { tab, state: { threadId: tabThread, platform: "web", threadTabs: [tab], directBrowser: true, browserAccess: portal.browserAccess() },
    // The page opened another one, or a window it opened has finished.
    open: ({ next }) => shownTab === shown && openNext(shown, next),
    close: () => { if (shownTab === shown) backToTabs(); } };
}

async function openNext(shown, id) {
  const list = await listTabs(portal.remoteTabs(), shown.browser);
  if (shownTab !== shown) return;
  tabLists.set(shown.browser, list);
  const next = list.tabs?.find(row => row.remote.tab === id);
  if (next) return showTab(shown.browser, next);
  backToTabs();
}

function backToTabs() {
  const from = shownTab && remoteTabKey(shownTab.tab);
  leaveTab();
  forgetTabLink();
  renderTabs();
  (tabsPage.querySelector(`button[data-tab="${CSS.escape(from ?? "")}"]`) ?? tabsPage).focus({ preventScroll: true });
  void readTabs(false);
}

// Another device can invite an agent to this page or detach it. Its viewer then opens again under the new thread.
function followTab(shown) {
  const live = liveTab(tabLists.get(shown.browser)?.tabs, shown.tab);
  if (!live || shown.binding) return;
  const { peer, thread } = shown.tab.remote, moved = live.remote.peer !== peer || live.remote.thread !== thread ||
    live.environmentId !== shown.tab.environmentId;
  shown.tab = live;
  renderTabs();
  if (!moved) return;
  unmountTab(shown);
  return mountTab(shown);
}

// What the viewer asks for. Its own Browser connection answers, whatever happens to the computers with threads.
async function tabCall(method, params) {
  const source = portal?.remoteTabs(), shown = shownTab;
  if (method === "threadMediaClose") tabViewers.delete(params.id);
  if (!source) throw Object.assign(new Error(noBrowserAccess), { status: 403, code: "browser-access" });
  if (method === "threadTabOpened") return { tab: { tabId: params.tabId } };
  if (params.id) {
    const value = await source.media(method, params);
    // The page may only have moved to another thread.
    if (method === "threadMediaRead" && value.message?.type === "closed" && value.message.code === 4404) void readTabs(false);
    return value;
  }
  if (!shown) throw new DOMException("View changed", "AbortError");
  const { browser, tab } = shown;
  if (method === "threadMediaOpen") {
    const value = await source.open(browser, tab, shown.controller.signal);
    tabViewers.add(value.id);
    return value;
  }
  if (method === "threadSessionClose") return source.end(browser, tab);
  const again = await source.reopen(browser, tab);
  const opened = (await source.list(browser)).find(row => row.remote.tab === again);
  return opened ? { tab: viewerTab(opened) } : {};
}

const tabReasons = {
  tet: t("The thread is available when Tet is online.", "Wątek będzie dostępny, gdy Tet będzie online."),
  access: t("This device has no access to the computer with its thread.", "To urządzenie nie ma dostępu do komputera z jej wątkiem."),
  offline: t("The computer hosting this thread is offline.", "Komputer obsługujący wątek jest offline."),
  loading: t("Connecting to the computer with its thread…", "Łączenie z komputerem z jej wątkiem…"),
  thread: t("Its thread isn’t available here.", "Jej wątek nie jest tu dostępny."),
  closed: t("The thread is finished or archived.", "Wątek jest zakończony lub w archiwum."),
};
const tabControllers = {
  agent: t("Agent has control", "Steruje agent"),
  you: t("You have control", "Ty sterujesz"),
  "another-viewer": t("Another device has control", "Steruje inne urządzenie"),
};
const untitled = t("Untitled", "Bez tytułu");

// What the list and the header may say about a tab. One from a hidden Space keeps its name to itself.
function tabNames({ title, origin, private: signingIn }, { own, row, space, agent, concealed }) {
  const secret = concealed || signingIn, site = !secret && origin && new URL(origin).host;
  const name = secret ? t("Private tab", "Prywatna karta") : title || site || untitled;
  const thread = own ? t("Only you", "Tylko Ty") : concealed ? row && t("Private thread", "Prywatny wątek") :
    row && [row.title || untitled, agent?.title].filter(Boolean).join(" › ");
  return { name, secret, where: [site !== name && site, thread,
    !concealed && portal.navigation().spaces.length > 1 && space && spaceLabel(space, t)].filter(Boolean).join(" · ") };
}

function remoteTabRow(browser, tab, place, asks) {
  const { controller, edited, idle } = tab, { name, secret, where } = tabNames(tab, place);
  const state = [tabControllers[controller], !secret && edited && t("Unsaved changes", "Niezapisane zmiany"),
    idle >= 60 && age(Date.now() - idle * 1000)].filter(Boolean).join(" · ");
  const node = button(el("span", "remote-tab", el("strong", "truncate", el("bdi", "", name)), where && el("small", "truncate", where),
    asks && el("small", "warning", t("Waiting for you", "Czeka na Ciebie")), el("small", "", state)), () => openRemoteTab(browser, tab));
  node.dataset.tab = remoteTabKey(tab);
  return el("li", "", node);
}

const tabsFilter = field(t("Search remote tabs", "Szukaj w zdalnych kartach"));
tabsFilter.type = "search";
tabsFilter.oninput = () => renderTabs();

const status = text => Object.assign(el("p", "muted", text), { role: "status" });
const link = (label, href) => Object.assign(el("a", "", label), { href, target: "_blank", rel: "noopener noreferrer" });
const introduction = t("Open a page here and go on with the same one on another device, also while your other computers sleep. You can invite an agent to it.",
  "Otwórz tu stronę i wróć do tej samej na innym urządzeniu, także gdy pozostałe komputery śpią. Możesz zaprosić do niej agenta.");

// Connect does not say whether the person has no Browser or this device only has no access to it.
const tabsSetup = () => el("section", "tabs-setup", el("h2", "", t("Browse on one device, go on from another", "Zacznij na jednym urządzeniu, wróć na innym")),
  el("p", "", introduction),
  el("p", "muted", t("Remote tabs run in your own Browser on a server. They don’t get the sign-ins of this browser. A page can close after a long break or a restart.",
    "Zdalne karty działają w Twojej usłudze Browser na serwerze. Nie dostają logowań z tej przeglądarki. Strona może się zamknąć po dłuższej przerwie lub restarcie.")),
  el("h3", "", t("You already have Browser", "Masz już usługę Browser")), el("p", "", noBrowserAccess),
  portal && button(t("Open Fleet", "Otwórz Flotę"), () => fleetSettings(), "secondary"),
  el("h3", "", t("You don’t have it yet", "Jeszcze jej nie masz")),
  el("p", "", t("Install it on a Linux computer that stays on, then pair it in Fleet.",
    "Zainstaluj ją na stale włączonym komputerze z Linuksem, a potem sparuj we Flocie.")),
  portal && button(t("Add remote browser", "Dodaj zdalną przeglądarkę"), () => fleetSettings("add-browser"), "primary"),
  link(t("Installation guide", "Instrukcja instalacji"), "https://github.com/nostreka/nostreka/blob/main/HOST.md#browse-with-an-agent"));

async function closeUnusedTabs(source, pages) {
  if (closingUnused) return;
  const started = generation;
  closingUnused = true;
  renderTabs();
  try {
    const results = await Promise.all([...Map.groupBy(pages, page => page.remote.browser)].map(
      ([id, group]) => source.closeUnused(id, group).catch(() => ({ closed: 0 }))));
    const closed = results.reduce((sum, result) => sum + result.closed, 0);
    if (started === generation && closed < pages.length)
      flash(t(`Closed ${closed} of ${pages.length} tabs.`, `Zamknięto ${closed} z ${pages.length} kart.`));
  } finally {
    closingUnused = false;
    if (started === generation && !tabsPage.hidden) await readTabs(false);
  }
}

function renderTabs() {
  if (tabsPage.hidden) return;
  const source = portal?.remoteTabs();
  if (!source) return closeTabs();
  const { browsers } = source;
  // A withdrawn Browser takes its tabs along.
  for (const id of tabLists.keys()) if (!browsers.some(browser => browser.id === id)) tabLists.delete(id);
  if (!tabsPage.firstChild) tabsPage.append(el("header", "row top"), el("div", "scroll", el("div", "column")), el("div", "remote-view"));
  tabsPage.querySelector(".scroll").hidden = !!shownTab;
  tabsPage.querySelector(".remote-view").hidden = !shownTab;
  if (shownTab) return renderTabHeader(source);
  const waits = waitingTabs(portal.navigation()), words = searchTerms(tabsFilter.value);
  const groups = browsers.map(({ id, name }) => {
    const { tabs, problem, personal } = tabLists.get(id) ?? {}, places = tabs && source.places(tabs);
    const rows = tabs?.map((tab, i) => ({ tab: { ...tab, idle: Math.floor(tab.idle / 60) * 60 }, place: places[i], asks: waits(tab) }))
      .filter(({ tab, place }) => {
        const { name, where } = tabNames(tab, place), text = normalize(name + " " + where);
        return words.every(word => text.includes(word));
      }).sort((a, b) => !!b.asks - !!a.asks || a.tab.idle - b.tab.idle);
    return { id, name, problem, personal, count: tabs?.length, rows };
  });
  // Threads change all the time. Draw again only for what the list shows, so a click never loses its button.
  const signature = JSON.stringify([browsers, words, closingUnused, portal.navigation().spaces.length, groups.map(({ rows, ...group }) =>
    [group, rows?.map(({ tab, asks, place: { own, row, space, agent, concealed } }) =>
      [tab, asks, own, !!row, row?.title, space && spaceLabel(space, t), agent?.title, concealed])])]);
  if (signature === tabsSignature) return;
  tabsSignature = signature;
  const focused = tabsPage.contains(document.activeElement) && (document.activeElement.dataset.tab || document.activeElement === tabsFilter);
  const { scrollTop } = tabsPage.querySelector(".scroll");
  const count = groups.reduce((sum, group) => sum + (group.count ?? 0), 0);
  // Every Browser that answered is from before a person could open a tab.
  const outdated = groups.some(({ personal }) => personal === false) && !groups.some(({ personal }) => personal);
  const opener = Object.assign(button(t("New remote tab", "Nowa zdalna karta"), () => newRemoteTab(), "primary", "add"), { disabled: outdated });
  opener.dataset.tab = "new";
  const unused = groups.flatMap(({ rows }) => rows?.filter(({ tab, asks }) => tab.canCloseUnused && !asks).map(({ tab }) => tab) ?? []);
  const cleanup = unused.length > 0 && button(t("Close unused agent tabs", "Zamknij nieużywane karty agentów") +
    ` (${unused.length})`, () => closeUnusedTabs(source, unused), "secondary");
  if (cleanup) {
    cleanup.dataset.tab = "cleanup";
    cleanup.disabled = closingUnused;
  }
  const content = !browsers.length ? [tabsSetup()] : [
    el("div", "row wrap tabs-tools", count > 0 && el("label", "grow", tabsFilter), opener, cleanup),
    outdated && el("p", "muted", t("To open your own tabs, update Browser in Fleet in Nostreka on a computer.",
      "Żeby otwierać własne karty, zaktualizuj Browser we Flocie w Nostrece na komputerze.")),
    ...groups.every(group => group.count === 0) ? [status(t("No remote tabs are open.", "Nie ma otwartych zdalnych kart.")), el("p", "muted", introduction)] :
      groups.map(({ id, name, problem, count, rows }) => el("section", "", browsers.length > 1 && el("h2", "", name),
        problem ? el("div", "row wrap", status(problem), button(t("Try again", "Spróbuj ponownie"), readTabs, "secondary")) :
          !rows ? status(t("Loading…", "Wczytywanie…")) : !count ? status(t("No open tabs.", "Brak otwartych kart.")) :
            !rows.length ? status(t("No matching tabs.", "Brak pasujących kart.")) :
              el("ul", "", ...rows.map(({ tab, place, asks }) => remoteTabRow(id, tab, place, asks)))))];
  tabsPage.querySelector("header").replaceChildren(el("h1", "grow", remoteTabsLabel, count > 0 && el("small", "muted", " " + count)),
    tool(t("Refresh", "Odśwież"), "refresh", readTabs), tool(t("Close", "Zamknij"), "close", closeTabs));
  tabsPage.querySelector(".column").replaceChildren(...content.filter(Boolean));
  tabsPage.querySelector(".scroll").scrollTop = scrollTop;
  if (focused === true) tabsFilter.focus({ preventScroll: true });
  else if (focused) (tabsPage.querySelector(`button[data-tab="${CSS.escape(focused)}"]`) ?? tabsPage).focus({ preventScroll: true });
}

function renderTabHeader(source) {
  const { tab, binding } = shownTab, [place] = source.places([tab]), { name, where } = tabNames(tab, place);
  const { row, reason, own } = place;
  const signature = JSON.stringify(["tab", remoteTabKey(tab), name, where, reason, own, tab.personal, binding, !!document.fullscreenElement]);
  if (signature === tabsSignature) return;
  tabsSignature = signature;
  const focused = tabsPage.contains(document.activeElement) && document.activeElement.dataset.tab;
  const named = (node, label, id, line) => {
    node.title = node.ariaLabel = label;
    node.dataset.tab = id;
    if (line) node.replaceChildren(drawing(line));
    return node;
  };
  const wide = (label, action, symbol, id) => named(button(el("span", "", label), action, "secondary", symbol), label, id);
  const full = document.fullscreenElement ? t("Exit full screen", "Zamknij pełny ekran") : t("Full screen", "Pełny ekran");
  tabsPage.querySelector("header").replaceChildren(...[
    named(tool("", "back", backToTabs), t("All remote tabs", "Wszystkie zdalne karty"), "back"),
    el("div", "grow tab-name", el("h1", "truncate", el("bdi", "", name)), el("small", "truncate", reason ? tabReasons[reason] : where)),
    row && !reason && wide(t("Open with thread", "Otwórz z wątkiem"), () => open(rowRoute(row), { showTab: tab.remote }), "split", "thread"),
    tab.personal && Object.assign(own ? wide(t("Invite agent", "Zaproś agenta"), inviteAgent, "add", "invite") :
      wide(t("Detach agent", "Odłącz agenta"), detachAgent, "close", "invite"), { disabled: !!binding }),
    named(tool("", "attach", copyTabLink), t("Copy link for your devices", "Kopiuj link dla swoich urządzeń"), "link",
      "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"),
    document.fullscreenEnabled && named(tool("", "open", () => document.fullscreenElement ? document.exitFullscreen() :
      document.documentElement.requestFullscreen()), full, "full",
      document.fullscreenElement ? "M9 3v6H3M15 3v6h6M9 21v-6H3M15 21v-6h6" : "M3 9V3h6M21 9V3h-6M3 15v6h6M21 15v6h-6"),
    named(tool("", "close", closeTabs), t("Close", "Zamknij"), "close"),
  ].filter(Boolean));
  if (focused) (tabsPage.querySelector(`header button[data-tab="${CSS.escape(focused)}"]`) ?? tabsPage).focus({ preventScroll: true });
}

async function copyTabLink() {
  await navigator.clipboard.writeText(location.origin + location.pathname + "#tab/" + shownTab.tab.remote.tab);
  flash(t("Link copied. It opens only on your devices.", "Skopiowano link. Otworzysz go tylko na swoich urządzeniach."));
}

// The page and everything typed in it stay as they are. Only the thread that may see it changes, so its viewer has to
// open again. Browser refuses when the page or its controller changed since the list was read.
async function bindTab(browser, tab, target) {
  const source = portal.remoteTabs(), live = liveTab(await source.list(browser), tab);
  if (!live) throw Object.assign(new Error(tabGone), { status: 410 });
  const there = ({ remote, environmentId }) => target ? remote.peer === target.peer && remote.thread === target.thread &&
    environmentId === target.environment : remote.peer === "@personal";
  if (there(live)) return live;
  if (target && live.private) throw new Error(t("End private sign-in first.", "Najpierw zakończ prywatne logowanie."));
  try { return await source.invite(browser, live, target, crypto.randomUUID()); }
  catch {
    // The reply can get lost after the change.
    const after = liveTab(await source.list(browser), tab);
    if (after && there(after)) return after;
    throw new Error(target ? t("The agent couldn’t join this page. Take control of it and try again.", "Nie udało się zaprosić agenta. Przejmij sterowanie stroną i spróbuj ponownie.") :
      t("The agent is still attached. Take control of the page and try again.", "Agent jest nadal podłączony. Przejmij sterowanie stroną i spróbuj ponownie."));
  }
}

async function bindShown(shown, target) {
  if (shownTab !== shown || shown.binding) throw new DOMException("View changed", "AbortError");
  shown.binding = true;
  // Otherwise the old viewer would call the page expired.
  unmountTab(shown);
  renderTabs();
  try { shown.tab = await bindTab(shown.browser, shown.tab, target); }
  finally {
    shown.binding = false;
    if (shownTab === shown) {
      renderTabs();
      void mountTab(shown).catch(report);
    }
  }
  void readTabs(false);
}

async function detachAgent() {
  await bindShown(shownTab, null);
  flash(t("Only you can see this page now.", "Teraz tylko Ty widzisz tę stronę."));
}

function inviteAgent() {
  const shown = shownTab, rows = portal.remoteTabs().threads(), { spaces, environments } = portal.navigation();
  const here = row => !!current && row.threadId === (current.parentThreadId || current.threadId) && row.environmentId === current.environmentId;
  rows.sort((a, b) => here(b) - here(a) || (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  const list = el("div", "choices"), search = field(t("Search threads", "Szukaj wątków"));
  search.type = "search";
  function show() {
    const words = searchTerms(search.value);
    const found = rows.filter(({ title, space }) => words.every(word => normalize(title + " " + (space?.name ?? "")).includes(word)));
    list.replaceChildren(...found.slice(0, 40).map(({ environmentId, threadId, title, space, computer }) => {
      const where = [spaces.length > 1 && space && spaceLabel(space, t), environments.length > 1 && computer].filter(Boolean).join(" · ");
      return button(el("span", "remote-tab", el("strong", "truncate", title), where && el("small", "truncate", where)), async () => {
        await bindShown(shown, portal.remoteTabs().threadTarget(environmentId, threadId));
        box.close();
        flash(t("The thread can see this page. Hand it over when the agent should use it.",
          "Wątek widzi tę stronę. Oddaj ją, gdy agent ma jej użyć."));
      }, "choice");
    }));
    if (!found.length) list.append(el("p", "muted", rows.length ? t("No matching threads.", "Brak pasujących wątków.") :
      t("No thread is available now.", "Żaden wątek nie jest teraz dostępny.")));
  }
  search.oninput = show;
  show();
  const box = dialog(t("Invite agent", "Zaproś agenta"),
    el("p", "", t("Agents in the thread will see this page, with your sign-in on it. They can use it after you hand it over. They don’t get your other tabs.",
      "Agenci z wątku zobaczą tę stronę razem z Twoim logowaniem na niej. Użyją jej, gdy oddasz im sterowanie. Nie dostaną Twoich innych kart.")),
    el("p", "muted", t("Nothing starts until you write in the thread.", "Nic się nie zacznie, dopóki nie napiszesz w wątku.")),
    environments.some(host => host.ready) && button(compose, () => {
      box.close();
      nav ??= portal.navigation();
      const { browser, tab } = shown;
      return newConversation(undefined, environmentId => open({ environmentId }, { invite: { browser, tab } }));
    }, "secondary", "add"), rows.length > 0 && search, list);
  box.classList.add("invite");
  if (rows.length) search.focus();
}

// A new thread has no ID before its first message. The page joins right after that.
function joinInvited(active, { threadId, environmentId } = {}) {
  const { invite } = active;
  if (!invite || !threadId) return;
  active.invite = null;
  Promise.try(() => bindTab(invite.browser, invite.tab, portal.remoteTabs().threadTarget(environmentId ?? active.route.environmentId, threadId)))
    .then(() => flash(t("The remote tab joined this thread.", "Zdalna karta dołączyła do tego wątku.")),
      () => notice(t("The remote tab didn’t join the thread. Invite the agent from the tab.", "Zdalna karta nie dołączyła do wątku. Zaproś agenta z poziomu karty."),
        button(remoteTabsLabel, () => { notice(); return showTabs(); }, "accent")));
}

async function openPersonal(url) {
  const source = portal.remoteTabs(), browser = source?.browsers.find(row => row.opens);
  if (!browser) throw new Error(source?.browsers.length ? t("Choose a default Browser in Fleet in Nostreka on a computer.",
    "Wybierz domyślną usługę Browser we Flocie w Nostrece na komputerze.") : noBrowserAccess);
  if (unconfirmedTab?.url !== url || unconfirmedTab.browser !== browser.id) unconfirmedTab = { url, browser: browser.id, ref: crypto.randomUUID() };
  try {
    const tab = await source.personal(browser.id, url, unconfirmedTab.ref);
    unconfirmedTab = null;
    return { browser: browser.id, tab };
  } catch (error) {
    if (error.status) unconfirmedTab = null;
    throw new Error(error.code === "browser-access" ? noBrowserAccess : error.status === 426 ?
      t("Update Browser in Fleet in Nostreka on a computer to open your own tabs.", "Żeby otwierać własne karty, zaktualizuj Browser we Flocie w Nostrece na komputerze.") :
      error.status === 503 ? t("Browser is unavailable. Try again.", "Usługa Browser jest niedostępna. Spróbuj ponownie.") :
        error.status ? t("Browser didn’t open this page. Try again in a moment.", "Browser nie otworzył tej strony. Spróbuj ponownie za chwilę.") :
          t("Couldn’t confirm that the page opened. Try again. It won’t open twice.", "Nie udało się potwierdzić otwarcia strony. Spróbuj ponownie. Nie otworzy się dwa razy."));
  }
}

function presentTab({ browser, tab }) {
  // Access can have ended since Browser answered.
  if (!portal.remoteTabs()?.browsers.some(({ id }) => id === browser)) return;
  if (tabsPage.hidden) void showTabs();
  return showTab(browser, tab);
}

function newRemoteTab() {
  const label = t("Web address", "Adres strony"), address = field("https://");
  address.ariaLabel = label;
  address.inputMode = "url";
  address.autocapitalize = "none";
  address.spellcheck = false;
  const box = confirm(t("New remote tab", "Nowa zdalna karta"), [address,
    el("p", "muted", t("Only you see it and control it. You can invite an agent later.", "Tylko Ty ją widzisz i nią sterujesz. Agenta możesz zaprosić później."))],
  t("Open", "Otwórz"), async () => {
    const url = remoteAddress(address.value);
    if (!url) {
      address.focus();
      throw new Error(t("Enter a public address that starts with https.", "Wpisz publiczny adres zaczynający się od https."));
    }
    const made = await openPersonal(url);
    // The page is open. A viewer that fails to load says so by itself, and asking again would open a second page.
    void presentTab(made)?.catch(report);
  });
  address.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) box.querySelector(".primary").click(); };
}

// The link stays where it is. Only its address goes to Browser, without this browser's cookies.
async function openRemotely(url, thread) {
  const from = view?.draft;
  notice(t("Opening the remote tab…", "Otwieranie zdalnej karty…"));
  let made;
  try { made = await openPersonal(url); }
  catch (error) { notice(); throw error; }
  let problem;
  if (thread) {
    try { made.tab = await bindTab(made.browser, made.tab, portal.remoteTabs().threadTarget(thread.environmentId, thread.threadId)); }
    catch (error) { problem = error; }
  }
  notice();
  // The person went on to another conversation. The tab waits on the list.
  if (view?.draft !== from) return;
  void presentTab(made)?.catch(report);
  if (problem) report(problem);
}

// A menu by `anchor`, where there is room, or at the pointer. An item is [label, symbol, action].
function openMenu(anchor, items, { clientX, clientY }) {
  document.querySelector(".link-menu")?.remove();
  const menu = el("div", "link-menu", ...items.filter(Boolean).map(([label, symbol, action, reason]) => {
    const node = button(label, () => { menu.hidePopover(); return action(); }, "", symbol);
    node.role = "menuitem";
    node.disabled = !!reason;
    return node;
  }));
  menu.role = "menu";
  menu.popover = "auto";
  menu.addEventListener("toggle", event => { if (event.newState === "closed") menu.remove(); });
  menu.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      menu.hidePopover();
      anchor.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const nodes = [...menu.querySelectorAll("button:enabled")];
    nodes.at((nodes.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : -1)) % nodes.length).focus();
  };
  document.body.append(menu);
  menu.showPopover();
  // The keyboard opens it without a pointer.
  const { left, top, bottom } = anchor.getBoundingClientRect(), pointer = clientX || clientY;
  const below = bottom + menu.offsetHeight + 8 <= innerHeight ? bottom : top - menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(pointer ? clientX : left, innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(pointer ? clientY : below, innerHeight - menu.offsetHeight - 8)) + "px";
  menu.querySelector("button:enabled").focus();
}

function linkMenu(link, url, event) {
  const { mode, threadId, parentThreadId, environmentId } = current;
  const thread = mode === "thread" && threadId && !current.readOnly && !current.archived && { environmentId, threadId: parentThreadId || threadId };
  openMenu(link, [
    [t("Open in a new tab", "Otwórz w nowej karcie"), "open", () => window.open(url, "_blank", "noopener,noreferrer")],
    [t("Open in a remote tab", "Otwórz w zdalnej karcie"), "globe", () => openRemotely(url)],
    thread && [t("Open remotely with this thread", "Otwórz zdalnie z tym wątkiem"), "threads", () => openRemotely(url, thread)],
    [t("Copy address", "Kopiuj adres"), "file", async () => {
      await navigator.clipboard.writeText(url);
      flash(t("Copied", "Skopiowano"));
    }],
  ], event);
}

function rowRoute({ environmentId, threadId, originRef, spaceId }) {
  return threadId ? { environmentId, threadId, archive: originRef, spaceId } : { environmentId, originRef, spaceId };
}

const openTetRow = ({ spaceId, requestId }) => open({ mode: "tet", spaceId, ...(requestId && { follow: requestId, show: true }) });
// A waiting page request goes along, so the conversation can say when it was answered meanwhile.
function openRow(row) {
  const follow = row.waiting && pageRequestOf(row);
  return open({ ...rowRoute(row), ...(follow && { follow, show: true }) });
}

function listedThread({ environmentId, threadId }) {
  return nav?.threads.find(row => row.threadId === threadId && row.environmentId === environmentId);
}

function threadActions(ref, conversation) {
  const row = listedThread(ref);
  if (!row || row.originRef || row.parentThreadId) return [];
  const { threadId, environmentId } = row;
  const host = nav.environments.find(h => h.environmentId === environmentId);
  // Older computers still supply the original move actions in the conversation.
  if (conversation && !host?.threadMenu) return [];
  const menu = host?.ready && !ref.readOnly && !ref.offline && row.menu;
  const items = [];
  const add = (name, symbol, run, reason) => items.push([reason ? name + " · " + reason : name, symbol, run, reason]);
  const send = async (action, fields) => {
    const active = current.environmentId === environmentId && current.threadId === threadId ? view : undefined;
    if (active && action === "unread") active.keepUnread = current.latestRun?.id;
    try {
      const params = { action, ...fields };
      if (active) await post("call", { id: active.id, method: "threadMenu", params }, active.controller.signal);
      else await inThread(row, call => call("threadMenu", params));
    } catch (error) {
      if (active && action === "unread") delete active.keepUnread;
      throw error;
    }
    if (active && action === "read") delete active.keepUnread;
  };
  const undoable = async (action, message, undo) => {
    await send(action);
    notice(message, button(t("Undo", "Cofnij"), async () => { await send(undo); notice(); }, "accent"));
  };
  const busy = menu && !menu.idle && t("Thread is busy", "Wątek pracuje");
  const remove = async () => {
    const { deletedNote, deleteThread } = await loadApp();
    const shown = () => current.environmentId === environmentId && current.threadId === threadId && view;
    const ask = (method, params) => {
      const active = shown();
      return active ? post("call", { id: active.id, method, params }, active.controller.signal).then(({ value }) => value) :
        inThread(row, call => call(method, params));
    };
    await deleteThread({ title: row.title, read: () => ask("threadFiles", {}), async remove(chosen) {
      const active = shown();
      if (active) active.deleting = true;
      let result;
      try { result = await ask("deleteThread", chosen); } catch (error) {
        if (active) active.deleting = false;
        throw error;
      }
      if (active && view === active) await newConversation(row.spaceId);
      notice(deletedNote(result));
    } });
  };
  if (menu && !row.archived) {
    if (row.pinned) add(t("Unpin thread", "Odepnij wątek"), "bookmark", () => send("unpin"));
    else add(t("Pin thread", "Przypnij wątek"), "bookmark", () => send("pin"));
    if (menu.edit) {
      if (row.settled) add(t("Un-settle thread", "Cofnij dokończenie wątku"), "back", () => send("unsettle"));
      else add(menu.stop ? t("Settle thread and stop its command", "Dokończ wątek i zatrzymaj polecenie") :
        t("Settle thread", "Dokończ wątek"), "done", () => undoable(menu.stop ? "settleAndStop" : "settle",
        t("Thread settled", "Dokończono wątek"), "unsettle"), !menu.stop && busy);
    }
    if (Date.parse(menu.snoozedUntil) > Date.now()) add(t("Wake thread", "Wybudź wątek"), "sun", () => send("wake"));
    else add(t("Snooze", "Uśpij"), "moon", () => snoozeDialog(host.threadMenu?.presets, until => send("snooze", { until })),
      !menu.canSnooze && t("Thread needs attention or is starting", "Wątek wymaga uwagi lub się uruchamia"));
    if (menu.edit) add(t("Rename thread", "Zmień nazwę wątku"), "file", () => {
      const title = window.prompt(t("Thread title", "Tytuł wątku"), row.title)?.trim();
      if (title && title !== row.title) return send("rename", { title });
    });
    if (menu.mark) add(row.unread ? t("Mark read", "Oznacz jako przeczytane") :
      t("Mark unread", "Oznacz jako nieprzeczytane"), "threads", () => send(row.unread ? "read" : "unread"));
  }
  add(t("Copy link", "Kopiuj link"), "attach", async () => {
    const segment = id => encodeURIComponent(id).replace(/[.!~*'()]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    await navigator.clipboard.writeText("seszat://threads/" + segment(environmentId) + "/" + segment(threadId));
    flash(t("Copied", "Skopiowano"));
  });
  if (menu?.edit && !row.archived) {
    const targets = nav.spaces.filter(space => !space.parentId && space.id !== (row.space?.parentId ?? row.spaceId));
    if (nav.home && targets.length) add(t("Move to…", "Przenieś do…"), "spaces", conversation?.move ?? (() => {
      const box = dialog(t("Move to…", "Przenieś do…"), el("div", "choices", ...targets.map(space =>
        button(spaceLabel(space, t), () => { box.close(); return moveRowToSpace(row, space.id); }, "choice", "spaces"))));
    }), busy);
    if (menu.handoff && !row.hiddenHelper && !threadHelper(nav, { ...row, mode: "thread" }) && (!conversation || conversation.handoff)) {
      const reason = conversation?.blocked || (menu.agents ? t("Subagents are working", "Podagenci pracują") :
        (busy || menu.blocked) && t("Thread is busy", "Wątek pracuje"));
      add(t("Move to another computer", "Przenieś na inny komputer") + (reason ? "" : "…"), "panel", conversation?.handoff ?? (async () => {
        if (current.environmentId !== environmentId || current.threadId !== threadId) await openRow(row);
        if (current.threadId !== threadId || current.environmentId !== environmentId) return;
        if (!current.loading && !current.moveAction) throw new Error(t("Cannot move this thread", "Nie można przenieść tego wątku"));
        publish({ type: "handoff" });
      }), reason);
    }
    add(t("Archive thread", "Zarchiwizuj wątek"), "closed", () => undoable("archive",
      t("Thread archived", "Zarchiwizowano wątek"), "unarchive"), busy);
    add(t("Delete thread…", "Usuń wątek…"), "close", remove, busy);
  } else if (menu?.edit) {
    add(t("Unarchive thread", "Przywróć wątek z archiwum"), "back", () => send("unarchive"));
    add(t("Delete thread…", "Usuń wątek…"), "close", remove);
  }
  return items;
}

function snoozeDialog(presets, send) {
  const choices = el("div", "choices");
  const until = date => { box.close(); return send(date.toISOString()); };
  for (const { label, minutes, wake } of snoozeChoices(presets ?? [], locale, document.documentElement.lang === "pl"))
    choices.append(button(label, () => until(minutes ? new Date(Date.now() + minutes * 60000) : wake), "choice"));
  choices.append(button(t("Indefinitely", "Bezterminowo"), () => until(new Date("9999-12-31T23:59:59Z")), "choice"));
  const input = field(t("Snooze until", "Uśpij do"));
  input.type = "datetime-local";
  const custom = button(t("Snooze until", "Uśpij do"), () => {
    const wake = new Date(input.value);
    if (!(wake > new Date())) throw new Error(t("Choose a future time.", "Wybierz przyszłą datę."));
    return until(wake);
  }, "primary");
  const box = dialog(t("Snooze", "Uśpij"), choices, input, custom);
}

function bindThreadMenu(node, row) {
  let timer, start, held = false;
  const cancel = () => { clearTimeout(timer); start = undefined; };
  const show = event => {
    cancel();
    const items = threadActions(row);
    if (items.length) openMenu(node, items, event);
  };
  node.addEventListener("contextmenu", event => {
    event.preventDefault();
    if (!held && !draggedRow) show(event);
  });
  node.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      show({});
    }
  });
  node.addEventListener("pointerdown", event => {
    held = false;
    if (event.pointerType !== "touch") return;
    start = event;
    timer = setTimeout(() => {
      if (!node.isConnected) return;
      held = true;
      show(event);
    }, 500);
  });
  node.addEventListener("pointermove", event => {
    if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 8) cancel();
  });
  for (const type of ["pointercancel", "pointerup", "dragstart"]) node.addEventListener(type, cancel);
  node.addEventListener("click", event => {
    if (held && event.detail) event.stopImmediatePropagation();
    held = false;
  }, true);
}

function appendThreads(list, rows, { grouped = false, inlineSpace = false, spaceOfRow, key } = {}) {
  let offset = 0;
  const initial = key ? listLimits.get(key) || 40 : 40;
  function more(count = 40) {
    const end = offset + count;
    for (const row of rows.slice(offset, end)) {
      const { environmentId, threadId, originRef, spaceId } = row;
      const space = spaceOfRow ? spaceOfRow.get(row) ?? row.space : row.space;
      if (row.action) {
        const link = button("", () =>
          open(row.tet ? { mode: "tet", focusId: "integration/" + row.action.id } :
            { environmentId, threadId, spaceId, parentThreadId: row.parentThreadId }), "accent");
        link.disabled = !environmentId && !row.tet;
        link.append(el("span", "truncate grow", link.disabled ? t("Thread unavailable", "Wątek niedostępny") :
          row.title || t("Open thread", "Otwórz wątek"), space && el("small", "truncate", spaceLabel(space, t))));
        list.append(waitingAction(row.action, link, el, t, async params => {
          const { value } = await post("call", { id: view.id, method: "resolveIntegrationAction", params }, view.controller.signal);
          return value;
        }, selectedActions, report));
        continue;
      }
      const b = button("", () => row.integration ? openIntegrations(row.integration) : row.tet ? openTetRow(row) :
        row.issue ? open({ mode: "space", spaceId, section: { issue: row.issue } }) : openRow(row));
      if ((threadId && threadId === (current.parentThreadId || current.threadId) && environmentId === current.environmentId) ||
          (originRef && originRef.threadId === view.route.originRef?.threadId)) b.ariaCurrent = "page";
      if (threadId && !originRef && !row.tet && !row.issue && !row.integration) bindThreadMenu(b, row);
      if (currentTopSpaces.length > 1 && !waiting && !row.tet && !row.issue && !row.integration && (threadId || originRef)) {
        b.draggable = true;
        b.addEventListener("dragstart", event => startRowDrag(event, row));
      }
      const host = nav.environments.find(h => h.environmentId === environmentId);
      const status = row.waiting ? t("Waiting for you", "Czeka na Ciebie") :
        row.running ? t("Working", "W toku") :
        row.outcome === "failed" ? t("Failed", "Nieudane") :
        row.outcome === "limit" ? t("Limit reached", "Limit osiągnięty") :
        row.background ? t("In the background", "W tle") : t("Finished", "Zakończone");
      const title = el("span", "truncate grow", row.title || t("Untitled", "Bez tytułu"));
      b.title = title.textContent + (space ? " · " + spaceLabel(space, t) : "") + (row.date ? " · " + new Date(row.timestamp).toLocaleString(locale) : "");
      const source = row.tet && space ? "Tet" : row.issue ? "Kata" : row.integration ? t("Sign in required", "Wymagane logowanie") : originRef?.source === "backup" ? "Nostreka" : originRef ? "ChatGPT" : nav.environments.length > 1 && host?.name;
      const page = row.waiting && (row.page ?? row.notices?.find(notice => notice.page)?.page);
      const need = page && pageNeed(page, t), apart = !grouped && !inlineSpace;
      const place = [apart && space && spaceLabel(space, t), source].filter(Boolean).join(" · ");
      if (threadId && (place || need)) {
        // Under a heading the agent's words share the line with the computer. The waiting list keeps a line for them.
        const said = el("span", "truncate grow"), end = el("span", "truncate");
        if (apart && place) title.append(el("small", "truncate", place));
        title.append(el("small", "said", said, end));
        watchLine(b, row, () => {
          const text = need || saidLine(lines.get(row), t), computer = apart ? "" : place;
          said.textContent = text || computer;
          end.textContent = text ? computer : "";
        });
      } else {
        if (place) title.append(el("small", "truncate", place));
        if (need) title.append(el("small", "truncate", need));
      }
      b.append(title);
      if (row.unread) {
        title.classList.add("unread");
        if (!row.background && !row.outcome) b.append(el("span", "dot"));
      }
      if (row.prAttention) b.append(el("span", "pr-attention", "PR !"));
      if (row.waiting) b.append(el("span", "waiting", "?"));
      else if (row.running) b.append(el("span", "working-ring"));
      else if (row.outcome) b.append(el("span", "outcome " + row.outcome, icon(row.outcome)));
      else if (row.background) b.append(el("span", "clock", icon("background"), row.unread && el("span", "dot")));
      else if (row.date && !inlineSpace) b.append(el("time", "", age(row.timestamp)));
      if (inlineSpace && space) b.append(el("span", "space-name", spaceLabel(space, t)));
      const info = [(row.waiting || row.running || row.background || row.outcome) && status,
        row.background && space?.open && row.backgroundDescription,
        row.background && !!row.lastRunEnded && t("Last run ended ", "Ostatni przebieg zakończony ") +
          new Intl.RelativeTimeFormat(document.documentElement.lang || "en", { numeric: "auto" })
            .format(-Math.max(0, Math.floor((Date.now() - row.lastRunEnded) / 60000)), "minute"),
        row.unread && t("Unread", "Nieprzeczytane"),
        row.archived && archived].filter(Boolean).join(" · ");
      if (info) {
        b.title += " · " + info;
        b.ariaDescription = info;
      }
      list.append(b);
      if (!waiting && b.ariaCurrent === "page" && (threadId || row.liveThreadId)) {
        const ids = [threadId || row.liveThreadId, ...(row.agents ?? []).map(agent => agent.threadId)];
        // One row per Space opens the tasks this thread touched there, open ones counted.
        const linked = new Map();
        for (const task of nav.taskLinks ?? []) {
          if (!ids.some(id => task.threadIds.includes(id)) ||
              (task.spaceId !== spaceId && !(space && task.title && sees(space, nav.spaces.find(s => s.id === task.spaceId) ?? {})))) continue;
          linked.set(task.spaceId, (linked.get(task.spaceId) ?? 0) + (task.closed ? 0 : 1));
        }
        for (const [taskSpace, count] of linked) {
          const other = taskSpace !== spaceId && nav.spaces.find(s => s.id === taskSpace);
          const label = [t("Tasks", "Zadania"), other && spaceLabel(other, t), count]
            .filter(Boolean).join(" · ");
          list.append(button(el("span", "truncate", label),
            () => open({ mode: "space", spaceId: taskSpace, section: { threads: ids } }), "thread-task", "ready"));
        }
      }
    }
    offset = end;
    if (offset < rows.length) {
      const next = button(t("Show more", "Pokaż więcej"), () => {
        next.remove();
        if (key) listLimits.set(key, offset + 40);
        more(40);
      }, "accent");
      list.append(next);
    }
  }
  more(initial);
}

let release;
function wake(on) {
  if (on) release ??= portal?.wake();
  else { release?.(); release = undefined; }
}

function endSearch() {
  if (!search) return;
  wake(false);
  search.abort();
  search = null;
  clearList();
}

function openSearch(on) {
  searching = on;
  get("search").classList.toggle("open", on);
}

function clearSearch() {
  openSearch(false);
  get("filter").value = "";
  endSearch();
}

function leaveSearch() {
  if (!search && !searching) return;
  clearSearch();
  if (nav && current) recent();
}

function resultKey({ source = "seszat", environmentId, threadId, messageId }) {
  return JSON.stringify([source, environmentId, threadId, messageId]);
}

function excerpt(text, query) {
  const line = text.replace(/\s+/g, " ").trim();
  const phrase = query.replace(/\s+/g, " ");
  const index = normalize(line).indexOf(normalize(phrase));
  if (index < 0) return el("span", "passage", line);
  const end = index + phrase.length;
  return el("span", "passage", index > 20 ? "…" + line.slice(index - 20, index) : line.slice(0, index),
    el("mark", "", line.slice(index, end)), line.slice(end));
}

function showSearch(query) {
  const { id } = view;
  const thread = current.mode === "thread" && current.threadId && nav.threads.find(row =>
    row.environmentId === current.environmentId && row.threadId === (current.parentThreadId || current.threadId));
  const spaceId = thread?.spaceId || holder(current.spaceId) || "personal";
  // Navigation also refreshes on ordinary polls. Keep the results and keyboard focus then.
  const scope = JSON.stringify([id, view.route.grant, spaceId, current.accessRevision, nav.threads.length, waiting, [...selectedSpaces],
    nav.home, nav.homeId, nav.split, nav.contact?.threadId,
    nav.environments.map(host => [host.environmentId, host.ready])]);
  if (search?.query === query && search.scope === scope) return;
  search?.abort();
  const controller = new AbortController();
  const { signal } = controller;
  const timer = query.length >= 2 ? setTimeout(() => { const first = messages(); if (query.length > 2) alike(first); }, 180) : undefined;
  search = { query, scope, abort() { clearTimeout(timer); controller.abort(); } };
  const list = get("recent");
  list.ariaLabel = get("thread-head").querySelector("h2").textContent = t("Search results", "Wyniki wyszukiwania");
  clearList();
  list.scrollTop = 0;
  const hosts = new Map(nav.environments.map(host => [host.environmentId, host.name]));
  const rows = new Map();
  const titles = [];
  const shown = new Set();
  const untitled = t("Untitled", "Bez tytułu");
  const terms = searchTerms(query);
  for (const row of nav.threads) {
    const key = resultKey(row.originRef || row);
    if (rows.has(key)) continue;
    rows.set(key, row);
    const live = row.liveThreadId || (row.originRef && row.threadId);
    if (live) rows.set(resultKey({ environmentId: row.environmentId, threadId: live }), row);
    if (included(row) && terms.every(term => row.searchTitle.includes(term))) {
      titles.push(row);
      shown.add(row);
    }
  }
  function result(ref, title, action, row, contact) {
    const tet = contact || ref.source === "tet";
    const source = tet ? "Tet" : ref.source === "backup" ? "Nostreka" : ref.source === "chatgpt" ? "ChatGPT" : hosts.get(ref.environmentId);
    const info = [row?.archived && t("Archived", "Archiwum"), source].filter(Boolean).join(" · ");
    const b = button("", action, "search-hit");
    b.title = title || row?.title || source || untitled;
    b.append(el("span", "truncate", b.title));
    if (row?.space) b.append(el("small", "truncate", marker(row.space), info && " · " + info));
    else if (info && info !== b.title) b.append(el("small", "truncate", info));
    return b;
  }
  if (titles.length) {
    const group = el("div", "", el("h3", "", threads));
    list.append(group);
    function more(start) {
      for (const row of titles.slice(start, start + 5)) {
        const { originRef } = row;
        group.append(result(originRef || row, row.title || untitled,
          () => open(rowRoute(row)), row));
      }
      if (titles.length > start + 5) {
        const next = button(t("More threads", "Więcej wątków"), () => {
          const last = next.previousElementSibling;
          next.remove();
          more(start + 5);
          last.nextElementSibling.focus();
        }, "accent");
        group.append(next);
      }
    }
    more(0);
  }
  if (query.length < 2) {
    list.append(el("p", "muted", t("Keep typing to search messages.", "Pisz dalej, żeby przeszukać wiadomości.")));
    return;
  }
  const heading = el("h3", "", t("Messages", "Wiadomości"));
  heading.ariaLive = "polite";
  const status = el("p", "muted", t("Searching messages…", "Szukam w wiadomościach…"));
  status.role = "status";
  const found = el("div");
  list.append(heading, status, found);
  // A repeat with `wait` also reaches computers that were asleep, and replaces the first results.
  async function messages(wait = false) {
    try {
      const { value } = await post("search", { id, query, wait }, signal);
      if (signal.aborted) return;
      const seen = new Set();
      found.replaceChildren();
      for (const hit of value.hits) {
        const key = resultKey(hit.ref);
        if (seen.has(key)) continue;
        const row = rows.get(resultKey({ ...hit.ref, messageId: undefined }));
        if ((!row && !hit.contact) || !included(row ?? { spaceId })) continue;
        seen.add(key);
        shown.add(row);
        const b = result(hit.ref, hit.title, () => resolve(hit, row), row, hit.contact);
        b.append(excerpt(hit.text, query));
        found.append(b);
      }
      heading.textContent = t("Messages", "Wiadomości") + (seen.size ? " · " + seen.size : "");
      const names = value.missed?.length ? value.missed.join(", ") : "";
      if (value.partial && !wait) {
        status.textContent = names ? t(`Waiting for ${names}…`, `Czekam na: ${names}…`) : t("Still searching…", "Szukam dalej…");
        void messages(true);
      } else if (value.partial) {
        status.textContent = names
          ? t(`Couldn’t search ${names}.`, `Nie udało się przeszukać: ${names}.`)
          : t("Some messages couldn’t be searched.", "Nie udało się przeszukać wszystkich wiadomości.");
      } else if (value.truncated) status.textContent = t("Showing the first 50 results.", "Pokazuję pierwsze 50 wyników.");
      else if (!seen.size) status.textContent = waiting
        ? t("No matching messages in Waiting for you.", "Brak pasujących wiadomości wśród czekających na Ciebie.")
        : t("No matching messages.", "Brak pasujących wiadomości.");
      else status.remove();
    } catch {
      if (!signal.aborted) status.textContent = t("Message search unavailable.", "Wyszukiwanie wiadomości jest niedostępne.");
    }
  }
  // Tet's closest threads by meaning, once typing pauses. Without them the word matches stand on their own.
  async function alike(first) {
    try {
      await pause(500);
      if (signal.aborted) return;
      const { value } = await post("search", { id, query, similar: true }, signal);
      await first;
      if (signal.aborted) return;
      const group = el("div", "", el("h3", "", t("Similar in meaning", "Podobne tematycznie")));
      for (const ref of value.refs ?? []) {
        const row = rows.get(resultKey({ ...ref, messageId: undefined }));
        if (!row || row.hiddenHelper || shown.has(row) || !included(row)) continue;
        shown.add(row);
        group.append(result(ref, row.title || untitled, () => resolve({ ref }, row), row));
        if (group.childElementCount > 5) break;
      }
      if (group.childElementCount > 1) list.append(group);
    } catch { /* Tet is offline, older or still indexing. */ }
  }
  let selected;
  // A message opens from its own Space. The one of the open conversation may not see it.
  async function resolve(hit, row) {
    selected = hit;
    const choice = generation;
    try {
      const { value } = await post("resolve", { id, ref: hit.ref,
        spaceId: hit.ref?.source === "tet" ? "personal" : !hit.contact && row?.spaceId || spaceId,
        contact: !!hit.contact }, signal);
      if (!signal.aborted && selected === hit && choice === generation) return openReference(value, signal);
    } catch {
      if (!signal.aborted && selected === hit && choice === generation) {
        throw new Error(t("Couldn’t open this message.", "Nie udało się otworzyć wiadomości."));
      }
    }
  }
}

function executorHelp() {
  if (!portal) return t("No computer is available.", "Żaden komputer nie jest dostępny.");
  return t("To reach a newly added computer, open Account → Fleet and unlock it.",
    "Żeby uzyskać dostęp do nowo dodanego komputera, otwórz Konto → Flota i ją odblokuj.");
}

// The portal's own storage is private to this document. Its choice of computer has to survive a reload.
function defaultHost() {
  return portal ? portal.defaultHost() : localStorage.getItem(slot + ".defaultHost");
}

function saveDefaultHost(environmentId) {
  if (portal) portal.saveDefaultHost(environmentId);
  else localStorage.setItem(slot + ".defaultHost", environmentId);
}

// Threads belong to Spaces, so one started from a project goes to the Space that holds it.
const holder = id => nav.spaces.find(s => s.id === id)?.parentId ?? id;

function newConversation(spaceId, start = environmentId => open({ environmentId, spaceId: holder(spaceId) })) {
  if (!nav.environments.length) return dialog(t("Connect a computer", "Podłącz komputer"), el("p", "", executorHelp()));
  const id = defaultHost() || (nav.defaultEnvironmentId === undefined ?
    nav.environments.length === 1 && nav.environments[0].environmentId : nav.defaultEnvironmentId);
  if (!id) return chooseComputer(start);
  const host = nav.environments.find(h => h.environmentId === id);
  if (!host?.ready) return dialog(t("Computer unavailable", "Komputer niedostępny"),
    el("p", "", t("The default computer is offline or access has ended. Your drafts are still here.",
      "Domyślny komputer jest offline lub dostęp wygasł. Szkice zostają tutaj.")),
    nav.environments.some(h => h.ready) && button(t("Choose a computer", "Wybierz komputer"), () => chooseComputer(start)));
  return start(id);
}

// Drafts of Spaces whose text is on its way to a computer, also while another view is open.
const starting = new Set();

// A Space's page is one more owner of a draft and its pending message. They are kept, sent and recovered like those of
// the composer. Only the way to the computer differs: a view of a new thread that is not on screen.
async function sendFromSpace(active, { method, params, operationId }) {
  const signal = AbortSignal.timeout(120_000);
  const call = async id => (await post("call", { id, method, params, operationId }, signal)).value;
  if (method === "send") return call(active.starter);
  const environmentId = (method === "sendOutcome" ? params : params.repeat)?.ref.environmentId ?? active.startOn;
  const route = { environmentId, spaceId: holder(active.pending?.spaceId ?? active.route.spaceId), ...(active.startProject && { spaceProjectId: active.startProject }) };
  portal?.target(route);
  const { value } = await post("open", { ...route, starts: true, ...modes(environmentId) }, signal);
  let kept = false;
  try {
    await loadedState(value, signal);
    const reply = await call(value.id);
    if (method === "prepareSend") {
      active.starter = value.id;
      kept = true;
    }
    return reply;
  } finally { if (!kept) post("close", { id: value.id }).catch(() => {}); }
}

// Whether the open page shows its text as being sent.
function sending() {
  const { pending } = view;
  return view.route.mode === "space" && (starting.has(view.draft) || (!!pending?.checkpoint && !pending.unconfirmed && !pending.edited));
}

function recover(active) {
  if (!continuing(active) && !starting.has(active.draft)) void recoverSend(active);
}

// Starts a thread with exactly this text. The draft of a new thread in this Space stays as it is.
async function startThread(environmentId, text, spaceId, spaceProjectId = null) {
  const active = view;
  if (starting.has(active.draft)) throw uncertain();
  starting.add(active.draft);
  active.startOn = environmentId;
  active.startIn = spaceId;
  active.startProject = spaceProjectId;
  showField();
  const earlier = active.pending?.checkpoint ? active.pending : null;
  let sent;
  try {
    sent = await submit(active, "send", { text, files: [] }, (method, params, operationId) => sendFromSpace(active, { method, params, operationId }));
  } catch (error) {
    // `submit` settles only the open page. Nothing left without a checkpoint, and a refusal says so itself.
    if (view !== active && (!active.pending?.checkpoint || (error.status >= 400 && error.status < 500 && error.status !== 410))) saveSend(active, earlier);
    throw error;
  } finally {
    starting.delete(active.draft);
    if (active.starter) post("close", { id: active.starter }).catch(() => {});
    active.starter = undefined;
    if (sent) forgetSent(active, text);
    // The person may have left and come back meanwhile. That page goes on with what this one learned.
    if (view !== active && view.draft === active.draft) {
      view.pending = active.pending;
      recover(view);
    }
    showField();
  }
  try { await openStarted(active, { environmentId: sent.environmentId, threadId: sent.threadId, spaceId: holder(spaceId) }); }
  catch (error) {
    if (error.name !== "AbortError") report(new Error(t("The thread has started. Open it from the list of threads.", "Wątek już działa. Otwórz go z listy wątków.")));
  }
}

function forgetSent(active, text) {
  if (draft(active.draft).text?.trim() !== text) return;
  if (view.draft === active.draft) {
    edit({ text: "" });
    if (opened) publish({ type: "draft", draft: draft() });
  } else {
    clearDraft(active.draft);
    if (active.sealed) void replyDraft(active.draft, null);
  }
}

function showField() {
  if (refreshActivity() && opened) publish({ type: "state", state: current });
}

// A computer announces a new thread shortly after it accepts the message.
async function openStarted(active, route) {
  for (const until = Date.now() + 10_000; ; await pause(200)) {
    if (view !== active) return;
    try { return await open({ ...route }); }
    catch (error) { if (error.status !== 404 || Date.now() > until) throw error; }
  }
}

// Without a default, ask once where imported chats and new threads run.
function chooseReplyHost() {
  return new Promise((resolve, reject) => {
    const box = dialog(t("Choose a computer", "Wybierz komputer"),
      el("p", "", t("Where should new threads run?", "Na którym komputerze chcesz prowadzić nowe wątki?")),
      ...nav.environments.filter(h => h.ready).map(h => button(h.name, () => {
        saveDefaultHost(h.environmentId);
        resolve();
        box.close();
      }, "secondary")));
    box.addEventListener("close", () => reject(new DOMException("No computer", "AbortError")), { once: true });
  });
}

function chooseComputer(start) {
  const select = el("select");
  select.ariaLabel = t("Computer", "Komputer");
  for (const host of nav.environments) {
    const option = new Option(host.name + (host.ready ? "" : " · Offline"), host.environmentId);
    option.disabled = !host.ready;
    select.add(option);
  }
  if (nav.environments.some(h => h.ready && h.environmentId === current?.environmentId)) select.value = current.environmentId;
  const remember = el("input");
  remember.type = "checkbox";
  remember.checked = !defaultHost() && !nav.defaultEnvironmentId;
  const label = el("label", "row", remember, t("Use for new threads", "Używaj dla nowych wątków"));
  confirm(t("Choose a computer", "Wybierz komputer"), [select, label], compose, () => {
    if (!nav.environments.some(h => h.ready && h.environmentId === select.value)) throw new Error(t("Computer offline.", "Komputer jest offline."));
    const environmentId = select.value;
    return Promise.resolve(start(environmentId)).then(() => {
      if (remember.checked && current.environmentId === environmentId) saveDefaultHost(environmentId);
    });
  });
}

function pruneDrafts(data) {
  // A host can revoke its grant while another host's tab stays open.
  const allowed = new Set(data.environments.map(host => host.environmentId));
  for (const name of new Set([...drafts.keys(), ...sessionKeys()])) {
    if (!name.startsWith(slot + ".draft.")) continue;
    const [mode, environment] = JSON.parse(name.slice((slot + ".draft.").length).replace(/\.context$/, ""));
    if (["tet", "space"].includes(mode) && environment === data.homeId) continue;
    if (allowed.has(environment)) continue;
    drafts.delete(name);
    sessionStorage.removeItem(name);
  }
}

function syncJobPages() {
  if (current.mode !== "tet") return;
  view.pages ??= jobPages(post, route => portal?.target(route), view.controller.signal, threadTabs => {
    current = { ...current, threadTabs };
    if (opened) publish({ type: "state", state: current });
  });
  const threadTabs = view.pages.sync(current.offline ? [] : current.jobThreads);
  if (threadTabs.length || current.threadTabs?.length) {
    current = { ...current, threadTabs };
    if (opened) publish({ type: "state", state: current });
  }
}

// Which computers and services the person was told transcribe for Tet. A borrowed browser forgets with its tab.
const voiceSlot = "nostreka.dictationTold";
const voiceStore = () => portal && !portal.trusted() ? window.sessionStorage : window.localStorage;
const voiceKey = ({ environmentId, engine }) => environmentId + ":" + engine;
function toldVoices() {
  try { return JSON.parse(voiceStore().getItem(voiceSlot)) ?? []; } catch { return []; }
}

// The choice stays in this browser. Nothing shows until the person turns it on and the browser agrees.
const noticeSlot = "nostreka.notifications";
const seenNotices = new Set(), onScreen = new Set();
// What waits now, and the notifications still on screen.
let waitingNotices = new Map();
const shownNotices = new Map();
const pageOpened = Date.now();
// Another tab can be the one the person is looking at.
const noticeTabs = new BroadcastChannel("nostreka-notices");
noticeTabs.onmessage = ({ data }) => onScreen.add(data);

function noticeChoices() {
  try { return JSON.parse(window.localStorage.getItem(noticeSlot)) ?? {}; } catch { return {}; }
}
const notifying = () => noticeChoices().on === true && window.Notification?.permission === "granted";

function announce(data) {
  const rows = (data.notices ?? []).map(notice => ({ ...notice,
    route: notice.tag ? { mode: "tet", spaceId: "personal", follow: notice.requestId } :
      { mode: "tet", focusId: notice.requestId && "integration/" + notice.requestId } }));
  for (const { environmentId, threadId, liveThreadId, spaceId, title, notices, hiddenHelper } of data.threads) {
    // A thread Tet started speaks through Tet's card.
    if (!notices || hiddenHelper !== undefined) continue;
    const route = { environmentId, threadId: threadId || liveThreadId, spaceId };
    for (const notice of notices) rows.push({ ...notice, title: notice.title || title || "Nostreka",
      route: notice.tag ? { ...route, follow: notice.requestId } : route });
  }
  waitingNotices = new Map(rows.map(row => [row.id, row]));
  for (const [id, { kind, tag, title, body, notification }] of shownNotices) {
    const row = waitingNotices.get(id);
    if (row && row.title === title && row.body === body) continue;
    // Answered or read elsewhere. Nobody reads Tet's message for the person.
    if (!row && !tag && ["tet-message", "tet-reminder"].includes(kind)) continue;
    shownNotices.delete(id);
    notification.close();
    // A Space can get hidden, and then what is on screen may say no more than a new notification would.
    if (row) showNotice(row, true);
  }
  const choices = noticeChoices();
  for (const { id, kind, route } of freshNotices(rows, seenNotices, pageOpened)) {
    if (document.hasFocus() && tabsPage.hidden && (route.mode ? current.mode === "tet" :
        current.threadId === route.threadId && current.environmentId === route.environmentId)) {
      noticeTabs.postMessage(id);
      continue;
    }
    if (!notifying() || !(choices[kind] ?? noticeDefault(kind))) continue;
    setTimeout(() => {
      // It can say less by now than half a second ago.
      if (!onScreen.has(id) && waitingNotices.has(id)) showNotice(waitingNotices.get(id));
    }, 500);
  }
}

function showNotice({ id, kind, tag, title, body, route }, silent = false) {
  // Tabs share the tag, so the browser keeps one notification.
  // A newer request about the same page takes the place of the earlier one, and is news again.
  const notification = new Notification(title, { body: noticeText(body, t), tag: tag ?? id, renotify: !!tag && !silent, silent });
  // The browser closed the earlier one with this tag itself.
  for (const [other, row] of shownNotices) if (tag && row.tag === tag) shownNotices.delete(other);
  shownNotices.set(id, { kind, tag, title, body, notification });
  notification.onclose = () => { if (shownNotices.get(id)?.notification === notification) shownNotices.delete(id); };
  notification.onclick = () => {
    window.focus();
    notification.close();
    if (view) return open({ ...route }).catch(error => {
      // Its computer is away for a moment.
      if (!portal || error.status !== 503) return report(error);
      resetView();
      portal.lead(route);
    });
    if (alone) closeTabs();
    // A Space in the address would win over it.
    if (location.hash.startsWith("#space/")) history.replaceState(null, "", location.pathname + location.search);
    // Nothing is open yet. It comes first after signing in or connecting.
    if (portal) portal.lead(route);
    else sessionStorage.setItem(slot + ".route", JSON.stringify(route));
  };
}

function openNotifications() {
  const save = next => window.localStorage.setItem(noticeSlot, JSON.stringify({ ...noticeChoices(), ...next }));
  const choice = (name, checked, change) => {
    const input = Object.assign(el("input"), { type: "checkbox", checked });
    input.onchange = () => change(input);
    return el("label", "row choice", input, name);
  };
  const hint = el("p", "muted"), kinds = el("div", "choices");
  function render() {
    hint.textContent = Notification.permission === "denied"
      ? t("This browser blocks notifications from this page. Allow them in its site settings.",
        "Ta przeglądarka blokuje powiadomienia z tej strony. Zezwól na nie w ustawieniach witryny.")
      : t("Shown while this page is open.", "Pojawiają się, gdy ta strona jest otwarta.");
    const saved = noticeChoices();
    kinds.replaceChildren(...notifying() ? noticeKinds(t).map(([kind, name]) =>
      choice(name, saved[kind] ?? noticeDefault(kind), input => save({ [kind]: input.checked }))) : []);
  }
  render();
  dialog(t("Notifications", "Powiadomienia"),
    choice(t("Notify me in this browser", "Powiadamiaj w tej przeglądarce"), notifying(), async input => {
      const { checked } = input;
      if (checked) await Notification.requestPermission();
      save({ on: checked && Notification.permission === "granted" });
      input.checked = notifying();
      render();
    }), hint, kinds);
}

function renderNav(data) {
  syncJobPages();
  announce(data);
  // A partial set of live channels is not a list of revoked grants.
  if (!portal) pruneDrafts(data);
  const hosts = data.environments.map(host => [host.environmentId, host.name]);
  const signature = JSON.stringify([hosts, data.spaces, data.threads, data.taskLinks, data.decisions, data.decisionsPartial,
    data.contactWaiting, data.waitingJobs, data.integrationActions, data.integrationSignIns, data.lookupOff]);
  if (threadSignature !== signature) {
    threadSignature = signature;
    listSignature = undefined;
    if (data.home && data.spaces?.length) lastTopSpaces = data.spaces.filter(s => !s.parentId);
    else if (!data.home && !portal?.connecting?.()) lastTopSpaces = [];
    const spaces = new Map(data.spaces.map(space => [space.id, space]));
    // A project that moved into a Space is no longer a choice.
    for (const id of selectedSpaces) if (!spaces.has(id) || spaces.get(id).parentId) selectedSpaces.delete(id);
    if (search) { search.abort(); search = null; }
    const rows = data.threads.map(row => ({ ...row, space: spaces.get(row.spaceId),
      timestamp: Date.parse(row.date) || 0,
      searchTitle: normalize(row.title || t("Untitled", "Bez tytułu")) }));
    nav = { ...data, threads: rows.sort((a, b) => b.timestamp - a.timestamp) };
    nav.waiting = waitingRows(nav, selectedActions).map(row => row.spaceId && !row.space ? { ...row, space: spaces.get(row.spaceId) } : row);
  } else nav = { ...data, threads: nav.threads, waiting: nav.waiting };
  if (portal && current.mode === "thread") {
    const helper = threadHelper(data, current);
    const spaceMove = threadSpaceMove(data, current), lookupOff = threadLookupOff(data, current);
    if (lookupOff !== current.lookupOff || JSON.stringify(helper) !== JSON.stringify(current.helper) ||
        JSON.stringify(spaceMove) !== JSON.stringify(current.spaceMove)) {
      current = { ...current, helper, spaceMove, lookupOff };
      if (opened) publish({ type: "state", state: current });
    }
  }
  if (portal && current.mode === "tet" && !!current.dictation !== portal.dictates()) {
    current = { ...current, dictation: portal.dictates() };
    if (opened) publish({ type: "state", state: current });
  }
  // Portal computers can come online after the conversation opens.
  if (current.draftHosts && current.draftHosts !== data.environments) {
    current = { ...current, draftHosts: data.environments, multipleHosts: data.environments.length > 1 };
    if (opened) publish({ type: "state", state: current });
  }
  connectionStatus();
  refreshSelection();
}

function connectionStatus() {
  const unavailable = nav.environments.filter(host => !host.ready).map(host => host.name);
  get("account").querySelector("small").textContent = view.disconnected || view.reopening || portal?.interrupted() ? t("Reconnecting…", "Ponowne łączenie…") :
    unavailable.length ? unavailable.join(", ") + " offline" : "";
}

const tetFace = el("span", "tet-face", Object.assign(el("img"), { src: "./tet-small.svg", alt: "" }));
let tetAvatar;
function expressTet() {
  if (!tetAvatar || !nav.home) return;
  const { running, topic, job, failed } = nav.contactPresence ?? {};
  tetAvatar.follow({ waiting: !!nav.contactWaiting, unread: nav.unread, working: running || !!job,
    topic: running ? topic : job, job: !!job, failed, looking: current.mode === "tet" });
}

function refreshSelection() {
  recent();
  renderTabs();
  expressTet();
  const working = nav.threads.filter(t => t.running && !t.waiting).length;
  const actions = get("shortcuts");
  const remote = !!portal?.remoteTabs(), mode = tabsPage.hidden && current.mode;
  const waits = Object.values(waitingBySpace(nav.spaces, nav.waiting)).reduce((sum, n) => sum + n, 0);
  clearTimeout(expiryTimer);
  expiryTimer = waitingCount(nav.waiting, window, () => {
    listSignature = undefined;
    refreshSelection();
    if (refreshActivity() && opened) publish({ type: "state", state: current });
  }).timer;
  const shortcuts = JSON.stringify([current.mode, mode, remote, nav.home, nav.unread, working, waits]);
  if (shortcutSignature === shortcuts && actions.childElementCount) return;
  shortcutSignature = shortcuts;
  actions.replaceChildren();
  if (nav.home) {
    const contact = button("Tet", () => open({ mode: "tet" }));
    contact.title = "Tet";
    contact.prepend(tetFace);
    if (nav.unread) contact.append(el("span", "badge", nav.unread));
    if (mode === "tet") contact.ariaCurrent = "page";
    actions.append(contact);
  }
  const list = button(threads, () => {
    if (!narrow.matches && !tabsPage.hidden && current.mode === "thread") return closeTabs();
    if (!narrow.matches && current.mode === "tet" && lastThread && nav.threads.some(row =>
      !row.scheduledInBackground && row.environmentId === lastThread.environmentId && row.threadId === lastThread.threadId)) {
      return open({ ...lastThread });
    }
    browse(true);
  }, "", "terminal");
  list.title = threads;
  if (working) list.append(el("span", "badge", working));
  if (mode === "thread") list.ariaCurrent = "page";
  actions.append(list);
  if (remote) {
    const tabs = button(remoteTabsLabel, showTabs, "", "globe");
    tabs.title = remoteTabsLabel;
    if (!tabsPage.hidden) tabs.ariaCurrent = "page";
    actions.append(tabs);
  }
  if (nav.home) {
    const library = button("Spaces", () => open(pageOf(allSpaces)), "", "spaces");
    // Before the button's own action, which knows nothing of the keys.
    library.addEventListener("click", event => {
      if (!event.metaKey && !event.ctrlKey) return;
      event.stopImmediatePropagation();
      window.open(location.pathname + location.search + spaceHash(pageOf(allSpaces)));
    }, true);
    library.title = library.ariaLabel = waits ? t(`Spaces · ${waits} waiting for you`, `Spaces · czeka na Ciebie: ${waits}`) : "Spaces";
    if (waits) library.append(el("span", "badge waits", waits > 99 ? "99+" : waits));
    if (mode === "spaces" || mode === "space") library.ariaCurrent = "page";
    actions.append(library);
  }
}

function theme() {
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : systemDark.matches;
  const control = get("theme");
  control.title = control.ariaLabel = dark ? t("Light mode", "Tryb jasny") : t("Dark mode", "Tryb ciemny");
  control.replaceChildren(icon(dark ? "sun" : "moon"));
  control.onclick = () => {
    root.dataset.theme = dark ? "light" : "dark";
    choices.setItem("nostreka.theme", root.dataset.theme);
    theme();
  };
}

function rememberThread({ threadId, environmentId }) {
  if (!threadId || view.pending || current.mode !== "thread" || view.route.originRef || view.route.threadId) return;
  const content = draft();
  clearDraft(view.draft);
  Object.assign(view.route, { threadId, environmentId });
  joinInvited(view, view.route);
  sessionStorage.setItem(slot + ".route", JSON.stringify(view.route));
  view.draft = draftKey(view.route);
  view.runtimeMode = undefined;
  view.repeats = false;
  edit(content);
}

function forgetSends(grant) {
  for (const name of sessionKeys()) {
    if (name.startsWith(slot + ".send.") && (!grant || JSON.parse(sessionStorage.getItem(name)).grant === grant)) {
      sessionStorage.removeItem(name);
    }
  }
}

function sendKey(active) {
  const destination = active.draft.slice((slot + ".draft.").length);
  return slot + ".send." + JSON.stringify([login, destination, active.route.projectId]);
}

function saveSend(active, pending) {
  if (pending) sessionStorage.setItem(sendKey(active), JSON.stringify(pending));
  else sessionStorage.removeItem(sendKey(active));
  active.pending = pending;
  sealReply(active);
  // The composer warns about an unconfirmed send for as long as it is one.
  const unconfirmed = pending?.unconfirmed;
  if (view !== active || !active.state || current.unconfirmed === unconfirmed) return;
  current = { ...current, unconfirmed };
  if (opened) publish({ type: "state", state: current });
}

const uncertain = () => new Error(noConfirmation(current?.mode === "tet"));

// This is a read on the original view's host. Even a successful reservation
// leaves the draft in place until the original message or run is visible.
async function recoverSend(active) {
  const { pending } = active;
  if (!pending?.checkpoint || active.sending || active.checking) return;
  active.checking = true;
  try {
    const { value } = await post("call", { id: active.id, method: "sendOutcome", params: pending.checkpoint },
      active.controller.signal);
    if (!value) throw uncertain();
    // Text typed meanwhile is a new message.
    if (view === active) publish({ type: "flushDraft" });
    if (view !== active || pending.checkpoint !== active.pending?.checkpoint) return;
    const { edited } = active.pending;
    saveSend(active, null);
    if (pending.method === "startWork") return value;
    if (pending.method === "send" && !edited) {
      edit({ text: "" });
      publish({ type: "draft", draft: draft() });
    }
    if (current.mode === "thread" && !active.route.originRef && !active.route.threadId) {
      rememberThread(value);
      if (current.threadId !== value.threadId) await open(active.route, { background: true });
    }
    return value;
  } catch {
    if (view === active && active.pending?.checkpoint === pending.checkpoint)
      saveSend(active, { ...active.pending, unconfirmed: true });
  } finally { active.checking = false; }
}

// An imported chat stays open until its reply is confirmed.
const continuing = active => !!portal && !!active.route.originRef && !!active.state?.continuable;

async function openContinuation(active, { environmentId, threadId }) {
  const { originRef: archive, spaceId } = active.route;
  edit({ text: "" });
  publish({ type: "draft", draft: draft() });
  return openStarted(active, { environmentId, threadId, archive, spaceId });
}

async function submit(active, method, params, call, again = false) {
  if (!active.checkpoint) return call(method, params);
  if (active.sending || active.checking) throw uncertain();
  const operationId = crypto.randomUUID();
  // If the new message never leaves, the one before it still needs checking.
  const earlier = active.pending?.unconfirmed ? active.pending : null;
  // An unconfirmed first message or imported reply goes out again under its own IDs, so the host can only accept it once.
  const previous = active.repeats && active.pending?.method === method && active.pending.checkpoint && !active.pending.edited ? active.pending : null;
  saveSend(active, previous ?? { operationId, method, grant: active.route.grant, spaceId: active.startIn });
  active.sending = true;
  let prepared = false;
  try {
    // A first send may already have turned this view into a live thread before its reply was lost.
    if (previous?.checkpoint.create && active.route.mode !== "space" && !active.route.originRef) {
      const sent = await call("sendOutcome", previous.checkpoint).catch(() => undefined);
      if (sent) {
        saveSend(active, null);
        return sent;
      }
    }
    const checkpoint = await call("prepareSend", { operationId, method, targetEnvironmentId: params.targetEnvironmentId,
      ...(active.repeats && { repeat: previous?.checkpoint }), ...(continuing(active) && { bytes: params.files.reduce((sum, { file }) => sum + file.size, 0) }) });
    if (checkpoint.operationId !== operationId || !opening.hidden) throw new DOMException("View changed", "AbortError");
    prepared = true;
    // A task handed over from the page of a Space leaves the text in its field alone, also when its reply is lost.
    const apart = active.route.mode === "space" && method === "send" && draft(active.draft).text?.trim() !== params.text;
    saveSend(active, { ...active.pending, operationId, checkpoint, ...(apart && { edited: true }) });
    const sent = await call(method, params, operationId);
    saveSend(active, null);
    return sent;
  } catch (error) {
    if (view !== active) throw error;
    if (prepared && !again && error.message === continuationDeleted) {
      saveSend(active, null);
      active.sending = false;
      return submit(active, method, params, call, true);
    }
    // A verified refusal settles even a repeated command. A preparation error only concerns this attempt.
    if (prepared && error.status === 409 && error.message === "The computer refused the message.") {
      saveSend(active, earlier === previous ? null : earlier);
      throw new Error(notSent);
    }
    if (!prepared || error.refused || (error.status >= 400 && error.status < 500 && error.status !== 410)) {
      saveSend(active, error.refused ? null : previous ?? earlier);
      throw !prepared && error.name !== "AbortError" && (!error.status || error.status === 500 || error.unanswered) ? new Error(notSent) : error;
    }
    active.sending = false;
    if (active.repeats) return await settle(active, error, previous, call);
    const result = await recoverSend(active);
    if (result) return result;
    throw uncertain();
  } finally { active.sending = false; }
}

async function settle(active, error, previous, call) {
  const sent = await call("sendOutcome", active.pending.checkpoint).catch(() => undefined);
  // The host refused these IDs twice and does not have the message. Only a new message can go through.
  const refused = sent === null && previous && error.status === 500;
  if (sent || refused) saveSend(active, null);
  if (sent) return sent;
  if (refused) throw new Error(notSent);
  saveSend(active, { ...active.pending, unconfirmed: true });
  throw uncertain();
}

// In the split portal the worker supplies the transcript and the home knows who sent each instruction.
function threadHelper(data, state) {
  return state.mode === "thread" && state.threadId && !state.recordKind ? data?.assignments?.find(({ ref }) =>
    ref.environmentId === state.environmentId && ref.threadId === state.threadId)?.helper : undefined;
}

// The computer of a thread does not know this choice. The home keeps it.
function threadLookupOff(data, state) {
  if (state.mode !== "thread" || state.libraryAvailable) return state.lookupOff;
  if (!data?.home || !data.lookupOff || !state.threadId || state.parentThreadId || state.recordKind || state.readOnly) return undefined;
  return data.lookupOff.threads.some(ref => ref.environmentId === state.environmentId && ref.threadId === state.threadId);
}

function threadSpaceMove(data, state) {
  const move = threadPlacement(data, state);
  if (!move) return move;
  const canChooseFiles = data?.fileSearchVersion === 1 || undefined;
  if (!state.deliveryHost || data?.fileDeliveryVersion !== 1) return canChooseFiles ? { ...move, canChooseFiles } : move;
  return { ...move, canChooseFiles, canAttachRevision: data.files?.some(f => f.spaceId === move.spaceId && f.fileRef?.delivery === "confirmed") };
}

function threadPlacement(data, state) {
  if (!portal || state.libraryAvailable || state.mode !== "thread" || state.recordKind) return undefined;
  if (!state.threadId && (data?.home || view.route.spaceId)) {
    return { spaceId: view.route.spaceId || "personal", spaces: data?.home ? data.spaces : state.spaces,
      projectsVersion: data?.home ? data.projectsVersion : undefined, spaceProjectId: view.route.spaceProjectId ?? undefined };
  }
  if (!data?.home || !state.threadId) return undefined;
  const rootId = state.parentThreadId || state.threadId;
  const assigned = data.assignments?.find(({ ref }) => ref.environmentId === state.environmentId && ref.threadId === rootId);
  const rawId = assigned?.spaceId ?? data.threads?.find(row => row.environmentId === state.environmentId && row.threadId === rootId)?.spaceId ?? "personal";
  const space = data.spaces.find(s => s.id === rawId);
  return { spaceId: space?.parentId ?? rawId, spaces: data.spaces, projectsVersion: data.projectsVersion, spaceProjectId: assigned?.projectId };
}

// The page of a Space cannot see the list of threads. It gets the ones it shows with every change of the list.
function spaceThreads(state) {
  if (state.mode !== "space" || state.document || state.threadTasks) return;
  const waiting = nav.waiting.flatMap(row => row.action ? [{ spaceId: row.spaceId, title: row.title, key: "action/" + row.action.id }] :
    row.integration ? [{ spaceId: row.spaceId, title: row.title, key: "integration/" + row.integration }] :
    row.tet ? [{ spaceId: row.spaceId, title: row.title, page: row.page, key: jobKey({ ...row.job, requestId: row.requestId }) }] : []);
  return spaceActivity(state.all ? allSpaces : state.spaceId, nav.spaces, nav.threads, { decisions: nav.decisions, waiting,
    loading: !!portal?.threadSources().loading, counts: waitingBySpace(nav.spaces, nav.waiting) });
}

function refreshActivity() {
  const activity = spaceThreads(current);
  if (!activity || JSON.stringify([activity, sending()]) === JSON.stringify([current.activity, current.sending])) return false;
  current = { ...current, activity, sending: sending() };
  return true;
}

// The portal follows its computers on its own, between the updates of the view.
function showNavigation(data) {
  renderNav(data);
  if (refreshActivity() && opened) publish({ type: "state", state: current });
}

async function loadedState(value, signal) {
  const { id } = value;
  for (let { state } = value; state.loading; state = value.state ?? state)
    ({ value } = await post("poll", { id, after: value.version, seen: value.revision }, signal));
}

// Work on a thread that is not on screen, through a view of its own.
async function inThread({ environmentId, threadId }, run, signal = AbortSignal.any([view.controller.signal, AbortSignal.timeout(20_000)])) {
  const row = nav.threads.find(row => row.environmentId === environmentId && row.threadId === threadId);
  if (!row) throw new Error(t("Thread unavailable", "Wątek niedostępny"));
  const route = { environmentId, threadId, spaceId: row.spaceId };
  portal?.target(route);
  const { value } = await post("open", route, signal);
  const { id } = value;
  try {
    await loadedState(value, signal);
    return await run(async (method, params) => (await post("call", { id, method, params }, signal)).value);
  } finally { post("close", { id }).catch(() => {}); }
}

function guidanceState(state) {
  if (!portal) return state;
  const access = portal.guidanceAccess(state);
  return { ...state, libraryOnline: portal.libraryOnline(), guidanceAccess: access, guidanceOffline: !!access?.offline,
    memoryRevision: access ? state.memoryRevision : undefined,
    guidanceHome: access ? { environmentId: access.homeId, threadId: access.threadId, remote: true } : undefined,
    guidanceTargets: access?.ready ? [{ name: access.space, unified: true }] : undefined };
}

function guidanceChanged() {
  if (!current || !view) return;
  const next = guidanceState(current);
  if (next.libraryOnline === current.libraryOnline &&
      JSON.stringify(next.guidanceAccess) === JSON.stringify(current.guidanceAccess)) return;
  current = next;
  if (opened) publish({ type: "state", state: current });
}

async function manageGuidance(active, grant) {
  const state = current;
  const access = state.guidanceAccess;
  if (!portal || !access || access.direct || grant !== access.grant) throw new Error(t("Access changed.", "Dostęp się zmienił."));
  const phrase = !grant && passphraseField({ submit: () => accept.click(), manager: true });
  if (phrase) {
    phrase.show(await portal.phraseKind());
    if (active !== view) return;
  }
  const title = grant ? t("End editing access?", "Cofnąć dostęp do edycji?") :
    t("Rules & Skills", "Zasady i umiejętności");
  const accept = button(grant ? t("End editing access", "Cofnij dostęp do edycji") : t("Allow editing", "Zezwól na edycję"), async () => {
    if (active !== view || access.spaceId !== current.guidanceAccess?.spaceId || !box.open) return;
    if (phrase?.problem) {
      phrase.focus();
      throw new Error(phrase.problem);
    }
    try { await portal.changeGuidance(active, state, phrase?.value); }
    catch {
      if (!box.open) return;
      phrase && phrase.focus();
      throw new Error(grant ? t("Couldn’t confirm removal. Check the connection and try again.",
        "Nie udało się potwierdzić cofnięcia. Sprawdź połączenie i spróbuj ponownie.") :
        t("Couldn’t enable editing. Check your passphrase and connection.", "Nie udało się włączyć edycji. Sprawdź frazę i połączenie."));
    }
    box.close();
  }, grant ? "danger" : "primary");
  const box = dialog(title, el("strong", "", access.host, " · ", access.space),
    el("p", "muted", grant ? t("You can still talk to Tet in this tab.", "Nadal możesz rozmawiać z Tetem w tej karcie.") :
      t("Only this tab can read and change entries in this Space for up to 30 minutes. Your passphrase stays here.",
        "Tylko ta karta będzie mogła czytać i zmieniać wpisy w tym Space przez maksymalnie 30 minut. Hasło zostaje tutaj.")),
    phrase?.node, el("div", "row end", button(t("Cancel", "Anuluj"), () => box.close()), accept));
  box.className = "guidance";
  if (phrase) {
    box.addEventListener("close", () => phrase.clear(), { once: true });
    phrase.focus();
  }
}

function update(data, opening) {
  if (opening) closeTabs();
  view.after = data.version;
  view.seen = data.revision;
  if (data.state) {
    view.state = data.state;
    const environments = (data.navigation || nav)?.environments;
    current = guidanceState({ ...data.state, ...withArchive(view.archive?.state, data.state), platform: "web", unconfirmed: view.pending?.unconfirmed, multipleHosts: environments?.length > 1,
      backToTet: view.fromTet && !data.state.parentThreadId,
      ...(portal && data.state.mode === "tet" && { dictation: portal.dictates() }),
      ...(portal && { computerSettings: true, browserAccess: portal.browserAccess(), showTab: view.showTab, helper: threadHelper(data.navigation || nav, data.state),
        spaceMove: threadSpaceMove(data.navigation || nav, data.state),
        lookupOff: threadLookupOff(data.navigation || nav, data.state),
        guidanceAccess: opening ? undefined : current?.guidanceAccess }),
      draftHosts: data.state.mode === "thread" && !data.state.threadId && !view.route.originRef && !view.pending ? environments : undefined });
    rememberThread(current);
    current.draftScope = view.draft;
    if (current.mode === "thread") {
      if (current.threadId && !current.parentThreadId && !current.recordKind) current.threadActions = threadActions;
      if (portal) current.timelineDetails = portal.threadView(current.threadId);
      else {
        const chosen = current.threadId ? localStorage.getItem(view.draft + ".timelineDetails") : null;
        current.timelineDetails = (chosen ?? localStorage.getItem(slot + ".timelineDetails")) === "true";
      }
    }
    current.fileDraftGrant = view.route.grant;
    current.answerDrafts = view.answers;
    current.draftCursor = view.cursor;
    // Only Nostreka AI at Tet's home can join the Spaces.
    current.allUnavailable = (view.route.all && !current.all) || undefined;
    if (opening || current.handoff?.state === "departed") current.draft = draft();
  }
  if (data.navigation) renderNav(data.navigation);
  else {
    if (data.state) syncJobPages();
    if (opening) refreshSelection();
  }
  const moved = refreshActivity();
  if ((data.state || moved) && opened) publish({ type: opening ? "open" : "state", state: current });
}

function withArchive(archive, state) {
  if (portal && state.continuable) return { readOnly: false };
  return archive && { title: archive.title, messages: archive.messages.concat(state.messages), hasOlder: archive.hasOlder || state.hasOlder,
    readOnly: state.readOnly };
}

function chatModesKey(environmentId) {
  return slot + ".chatModes." + environmentId;
}

function autoTiersKey(environmentId) {
  return slot + ".autoTiers." + environmentId;
}

function modes(environmentId) {
  return { chatModes: JSON.parse(choices.getItem(chatModesKey(environmentId)) || "{}"),
    autoTiers: JSON.parse(choices.getItem(autoTiersKey(environmentId)) || "{}") };
}

async function switchDraft(route) {
  const active = view;
  if (current.mode !== "thread" || current.threadId || active.route.originRef || active.route.threadId ||
      active.pending || active.sending || !opening.hidden) throw uncertain();
  portal?.target(route);
  const key = draftKey(route);
  if (key === active.draft) return;
  publish({ type: "flushDraft" });
  const move = async options => {
    if (active !== view) return;
    const switched = await open(route, { ...options, invite: active.invite });
    if (switched && route.environmentId !== active.route.environmentId) saveDefaultHost(route.environmentId);
    return switched;
  };
  const occupied = filled(draft(key)) || sessionStorage.getItem(sendKey({ draft: key, route }));
  if (occupied) {
    if (!filled(draft())) return move();
    const stay = button(t("Keep editing here", "Zostań przy bieżącym"), () => box.close());
    const saved = button(t("Open saved draft", "Otwórz zapisany szkic"), async () => {
      await move();
      box.close();
    }, "primary");
    const box = dialog(t("There’s already a draft here", "Tu jest już szkic"),
      el("p", "", t("Both drafts will stay where they are.", "Oba szkice zostaną na swoich miejscach.")),
      el("div", "row end wrap", stay, saved));
    stay.focus();
    return;
  }
  if (await move({ runtimeMode: active.runtimeMode ?? null }) && view.draft === key) {
    // open flushed the last edits just before unmounting the previous composer.
    const content = draft(active.draft);
    edit(content);
    clearDraft(active.draft);
    publish({ type: "draft", draft: content });
  }
}

async function open({ follow, show, ...route }, { reconnect = false, background = reconnect, runtimeMode, showTab, invite, from, changeTetSpace = false } = {}) {
  const choice = ++generation;
  opening.hidden = true;
  if (portal && !route.mode && !route.environmentId && !route.threadId && !route.originRef) {
    const nav = portal.navigation();
    const environmentId = choosingHost ? null : defaultHost() || nav.defaultEnvironmentId;
    const host = nav.environments.find(h => h.environmentId === environmentId);
    const ready = nav.environments.filter(h => h.ready);
    if (environmentId && !host && portal.connecting()) {
      return gate(t("Waiting for your computer", "Czekam na połączenie z komputerem"),
        t("A new thread will open when it connects.", "Nowy wątek otworzy się po połączeniu."),
        ...(ready.length ? [button(t("Choose another computer", "Wybierz inny komputer"), () => {
          choosingHost = true;
          return open(route);
        }, "secondary")] : []), button(portal.lockLabel(), leave));
    }
    if (!host?.ready) {
      return gate(t("Choose a computer", "Wybierz komputer"),
        environmentId ? t("Your default computer is offline or access has ended.", "Domyślny komputer jest offline lub dostęp wygasł.") :
          t("Where should new threads run?", "Na którym komputerze chcesz prowadzić nowe wątki?"),
        ...ready.map(h => button(h.name, () => {
          // Save first. Another computer can connect and refresh this page while this one opens.
          choosingHost = false;
          saveDefaultHost(h.environmentId);
          return open({ ...route, environmentId: h.environmentId });
        }, "secondary")), button(portal.lockLabel(), leave));
    }
    route.environmentId = environmentId;
  }
  if (portal) portal.target(route);
  else route.environmentId ??= route.mode === "tet" || route.mode === "space" || route.originRef ? nav?.homeId :
    nav?.environments.length === 1 ? nav.environments[0].environmentId : undefined;
  // The portal keeps routes in memory. An opaque draft ID lets a reload
  // reopen this file only after the same device and grant are unlocked.
  if (portal && !view && route.mode === "space" && !route.section && history.state?.fileDraft) {
    try {
      const row = await fileDraft(await fileDraftKey(login), draftKey(route), null, undefined, { resume: history.state.fileDraft });
      if (row) route.section = { name: row.path };
    } catch { /* The grant may have changed. Open the Space instead. */ }
  }
  // A continued import stays one conversation, as on the desktop: old messages from the home, new ones from the work host.
  if (portal && route.threadId && !route.parentThreadId) {
    route.archive ??= portal.navigation().threads.find(row => row.environmentId === route.environmentId && row.threadId === route.threadId)?.originRef;
  }
  const imported = !!importedChat(route);
  const key = draftKey(route);
  // On the hosted page these two outlive a reload of a trusted browser.
  const sealed = imported || (!!portal && route.mode === "space");
  const kept = sealed && !drafts.has(key) && await replyDraft(key);
  if (imported && !kept && !filled(drafts.get(key)?.content)) {
    // While the home was away, the same thread opened as an ordinary one. Its draft belongs to the chat.
    const plain = draftKey({ ...route, archive: undefined });
    if (plain !== key && filled(drafts.get(plain)?.content)) moveDraft(plain, key, route);
  }
  if (route.mode === "tet" && view?.draft === key) publish({ type: "flushDraft" });
  const saved = portal ? drafts.get(key) ?? {} : JSON.parse(sessionStorage.getItem(key + ".context") || "{}");
  if (route.mode === "tet" && saved.tetSpaceId && !changeTetSpace) route.spaceId = saved.tetSpaceId;
  // An unsent message keeps the project it was meant for.
  if ((route.mode ?? "thread") === "thread" && !route.threadId && !route.originRef) route.spaceProjectId ??= saved.spaceProjectId;
  // A draft that moves to another computer or Space brings its own permissions, or none.
  if (runtimeMode === undefined) ({ runtimeMode } = saved);
  const { chatModes, autoTiers } = route.environmentId ? modes(route.environmentId) : {};
  // Keep the previous draft mounted for recovery, but never offer its send target during navigation.
  opening.hidden = !view || reconnect;
  const earlier = route.archive && openArchive(route).catch(() => null);
  let value;
  try {
    ({ value } = await post("open", { ...route, ...(route.mode === "space" && show && { show }), ...(portal && background && { background }), choice: saved.choice, runtimeMode, chatModes, autoTiers, seen: view?.seen }));
  } catch (error) {
    if (choice === generation) throw error;
    return;
  } finally {
    if (choice === generation) opening.hidden = true;
  }
  if (choice !== generation) {
    post("close", { id: value.id }).catch(() => {});
    return;
  }
  // A standalone session learns its default host from the first open.
  if (!route.environmentId && value.state.mode === "thread" &&
      (choices.getItem(chatModesKey(value.state.environmentId)) || choices.getItem(autoTiersKey(value.state.environmentId)))) {
    post("close", { id: value.id }).catch(() => {});
    return open({ ...route, environmentId: value.state.environmentId }, { reconnect, background, runtimeMode });
  }
  const archive = earlier && await Promise.race([earlier, pause(3000)]);
  if (choice !== generation) {
    post("close", { id: value.id }).catch(() => {});
    if (archive) post("close", { id: archive.id }).catch(() => {});
    return;
  }
  const last = view;
  // The old composer's unmount happens after the bridge switches draft keys.
  if (last) publish({ type: "flushDraft" });
  if (last?.route.threadId && !last.fromTet && current.mode === "thread" && !last.route.originRef) lastThread = last.route;
  last?.controller.abort();
  if (last) closeView(last);
  if (value.state.mode === "tet") route.mode = "tet";
  // The home reports a reserved chat under its work host. The chat itself still opens at the home.
  if (!portal || !route.originRef) route.environmentId = value.state.environmentId;
  const rootThreadId = route.parentThreadId || route.threadId;
  const fromTet = rootThreadId && (current?.mode === "tet" ? current.matters?.some(m =>
    !m.added && !m.adopted && m.thread?.environmentId === route.environmentId && m.thread?.threadId === rootThreadId) :
    last?.fromTet && current.environmentId === route.environmentId && (current.parentThreadId || current.threadId) === rootThreadId);
  view = { route, id: value.id, controller: new AbortController(), leaving: new Set(), draft: draftKey(route), choice: saved.choice, runtimeMode,
    showTab: reconnect ? last?.showTab : showTab, invite: reconnect ? last?.invite : invite,
    fromTet, sealed, repeats: imported || route.mode === "space" ||
      (value.state.mode === "thread" && !route.threadId && !route.originRef),
    binary: value.binary === true, checkpoint: value.checkpoint === true || route.mode === "space", archive };
  if (view.checkpoint) view.pending = JSON.parse(sessionStorage.getItem(sendKey(view)) || "null");
  if (kept) {
    drafts.set(view.draft, { content: { text: kept.text, spaceId: kept.spaceId } });
    // Keep it for the next view of this chat too, not only for this one.
    if (view.checkpoint && !view.pending && kept.pending) saveSend(view, kept.pending);
  }
  // Bind answers and their File objects to the same in-memory account, grant and
  // conversation as the message. A channel reconnect replaces only the view.
  if (portal) {
    view.answers = saved.answers ?? new Map();
    view.cursor = saved.cursor ?? {};
  }
  if (portal || changeTetSpace) storeDraft(draft());
  if (view.pending && !view.pending.checkpoint) saveSend(view, null);
  sessionStorage.setItem(slot + ".route", JSON.stringify(route));
  recordVisit(route, last?.route, from);
  get("gate").hidden = true;
  get("desk").hidden = false;
  browse(false);
  update(value, !reconnect);
  if (current.mode === "tet") portal?.findVoices();
  if (!opened) {
    // With a remote tab on screen it loaded before any conversation, and waits for the first one.
    const early = !!app;
    const { Tet } = await loadApp();
    opened = true;
    if (early) publish({ type: "open", state: current });
    tetFace.replaceChildren();
    tetAvatar = new Tet(tetFace, { small: true });
    expressTet();
  }
  if (choice !== generation) return;
  // Only this once. A reload shows the conversation without taking control of the page again.
  if (follow) publish({ type: "followRequest", requestId: follow, show });
  if (invite) notice(t("The remote tab joins this thread when you send the first message.",
    "Zdalna karta dołączy do tego wątku, gdy wyślesz pierwszą wiadomość."),
    button(t("Don’t add it", "Nie dołączaj"), () => { if (view) view.invite = null; notice(); }, "accent"));
  recover(view);
  void observe(view);
  if (route.archive) void observeArchive(view);
  return true;
}

// An answer given on the page can leave together with the person. Its view stays until the answer has arrived.
function closeView({ id, leaving }) {
  const close = () => post("close", { id }, undefined, true).catch(() => {});
  return leaving.size ? Promise.allSettled(leaving).then(close) : close();
}

async function openArchive({ archive, spaceId }, signal) {
  const route = { mode: "thread", spaceId: portal.spaceOf(archive) ?? spaceId, originRef: archive };
  portal.target(route);
  return (await post("open", route, signal)).value;
}

async function observeArchive(active) {
  const { signal } = active.controller;
  const show = navigation => update({ version: active.after, revision: active.seen, state: active.state, navigation });
  let page = active.archive, failed = false;
  while (active === view) {
    try {
      if (!page) {
        page = active.archive = await openArchive(active.route, signal);
        if (active !== view) break;
        show();
      }
      const { value } = await post("poll", { id: page.id, after: page.version, seen: page.revision }, signal);
      if (active !== view) break;
      failed = false;
      page = active.archive = { ...page, ...value };
      show(value.navigation);
    } catch (error) {
      if (active !== view) break;
      page = undefined;
      if ([401, 403, 404].includes(error.status)) {
        // Access to the home ended. Its messages must not outlive it on screen.
        const from = active.draft;
        void replyDraft(from, null);
        active.sealed = false;
        active.archive = active.route.archive = undefined;
        active.draft = draftKey(active.route);
        if (drafts.has(from)) moveDraft(from, active.draft, active.route);
        return show();
      }
      // A dropped connection keeps them. The next pass opens a fresh view of the home.
      if (failed) await pause(2500);
      failed = true;
    }
  }
  if (page) post("close", { id: page.id }).catch(() => {});
}

async function observe(active) {
  while (active === view) {
    try {
      const { id, after, seen, controller } = active;
      const { value } = await post("poll", { id, after, seen, delta: true }, controller.signal);
      if (active !== view) break;
      if (value.delta) {
        value.state = applyViewDelta(active.state, active.after, value.delta);
        if (!value.state) {
          active.after = undefined;
          continue;
        }
      }
      const recovered = active.disconnected;
      active.disconnected = false;
      if (recovered && !value.state) current = { ...current, offline: active.state.offline };
      update(value);
      if (recovered && !value.navigation) connectionStatus();
      if (recovered || value.navigation) recover(active);
      if (recovered && !value.state) {
        if (!value.navigation) syncJobPages();
        publish({ type: "state", state: current });
      }
    } catch (error) {
      if (active !== view || error.name === "AbortError") return;
      // The view of a thread that is being deleted ends with it. Whoever deletes it opens the next one.
      if (active.deleting) {
        await pause(250);
        continue;
      }
      if (error.status === 410 && opening.hidden) {
        try {
          active.reopening = open(active.route, { reconnect: true });
          connectionStatus();
          if (await active.reopening) return;
        } catch (retry) {
          if (retry.status === 404 || retry.status === 403) {
            if (portal) return portal.unavailable(active);
            publish({ type: "clear" });
            clearDraft(active.draft);
            get("recent").replaceChildren();
            get("shortcuts").replaceChildren();
            await open({}).catch(() => clear("Access ended"));
            return;
          }
        } finally { active.reopening = null; }
      }
      if (!active.disconnected && active === view) {
        active.disconnected = true;
        current = { ...current, offline: true };
        syncJobPages();
        publish({ type: "state", state: current });
        connectionStatus();
      }
      await pause(2500);
    }
  }
}

function attach() {
  const pick = el("input");
  const active = view;
  pick.type = "file";
  pick.multiple = true;
  pick.onchange = () => {
    if (view !== active) return;
    addFiles(pick.files);
  };
  pick.click();
}

function addFiles(incoming, restore) {
  const next = draft();
  const files = [...next.files || []];
  if (restore && (!opening.hidden || next.text || files.length || next.reply || next.quote || next.source || next.point)) return false;
  for (const file of incoming) {
    if (file.size > 50 * 1024 * 1024) return report(new Error(t("Choose a file up to 50 MiB.", "Wybierz plik do 50 MiB.")));
    files.push({ id: crypto.randomUUID(), name: file.name, size: file.size,
      mime: file.type || "application/octet-stream", file });
  }
  edit({ ...next, ...restore, files });
  publish({ type: "draft", draft: draft() });
  return true;
}

function showFile(file) {
  const type = file.mime.split(";")[0].toLowerCase();
  const bytes = file.bytes ?? Uint8Array.fromBase64(file.base64);
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const download = el("a", "", t("Save a copy", "Zapisz kopię"));
  download.href = url;
  download.download = file.name;
  const box = dialog(file.name, download);
  box.classList.add("file-view");
  box.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(type)) {
    const image = el("img");
    image.alt = file.name;
    image.src = url;
    box.append(image);
  } else if (type === "application/pdf" && !navigator.pdfViewerEnabled) {
    box.append(el("p", "empty", t("This browser can’t show PDF files. Save a copy to open it.",
      "Ta przeglądarka nie pokazuje plików PDF. Zapisz kopię, aby go otworzyć.")));
  } else if (type === "text/html" || type === "application/pdf") {
    const frame = el("iframe");
    frame.title = file.name;
    if (type === "application/pdf") frame.src = url;
    else {
      frame.sandbox = "";
      frame.srcdoc = '<meta http-equiv="Content-Security-Policy" content="default-src \x27none\x27; style-src \x27unsafe-inline\x27; img-src data:">' +
        new TextDecoder().decode(bytes);
    }
    box.append(frame);
  } else if (type.startsWith("text/") || type === "application/json") {
    box.append(el("pre", "", new TextDecoder().decode(bytes)));
  }
}

function chooseProject() {
  const select = el("select");
  select.ariaLabel = t("Folder", "Folder");
  const host = nav.environments.find(h => h.environmentId === current.environmentId);
  select.append(new Option(t("No folder", "Bez folderu"), ""), ...host.projects.map(p => new Option(p.title, p.id)));
  select.value = current.projectId || "";
  const active = view;
  confirm(t("Choose folder", "Wybierz folder"), [select], t("Use folder", "Użyj folderu"), async () => {
    if (active !== view) throw new Error(t("Thread changed.", "Wątek się zmienił."));
    const projectId = select.value || null;
    await post("call", { id: view.id, method: "project", params: { projectId } });
    if (!current.threadId) {
      view.route.projectId = projectId;
      sessionStorage.setItem(slot + ".route", JSON.stringify(view.route));
    }
  });
}

async function openReference({ ref, parentThreadId, spaceId, contact, document }, signal, options) {
  const focusId = ref.messageId;
  if (document) return open({ mode: "space", spaceId, section: document });
  if (ref.source === "library") {
    const active = view;
    const params = { id: ref.threadId, versionId: focusId };
    const { value } = await post("call", { id: active.id, method: "openSaved", params }, signal);
    if (active === view && !signal?.aborted) showFile(value);
    return;
  }
  if (contact || ref.source === "tet") {
    return open({ mode: "tet", spaceId, focusId, originRef: ref.source === "tet" ? ref : undefined }, options);
  }
  if (["chatgpt", "backup"].includes(ref.source)) return open({ spaceId, originRef: ref, focusId }, options);
  return open({ spaceId, environmentId: ref.environmentId, threadId: ref.threadId, parentThreadId, focusId }, options);
}

bind(async (method, params) => {
  // A dropped channel reopens the same conversation in place. Nothing was sent yet, so act on the reopened one.
  if (["send", "respond", "startWork"].includes(method)) {
    for (const until = Date.now() + 30_000; (view?.reopening || view?.disconnected) && Date.now() < until;) await pause(200);
  }
  const active = view;
  if (tabViewers.has(params.id) || params.threadId === tabThread) return tabCall(method, params);
  if (active?.pages && /^thread(Media|Session|TabOpened)/.test(method))
    return active.pages.call(method, params);
  const call = async (method, params, operationId) => {
    // The home holds the old messages of a continued import with their files.
    const old = active.archive && (method === "older" ? !active.state.hasOlder :
      ["previewFile", "openFile", "reference"].includes(method) && params.ref?.source === active.route.archive.source);
    const { id } = old ? active.archive : active;
    const { value } = await post("call", { id, method, params, operationId }, active.controller.signal);
    if (active !== view) throw new DOMException("View changed", "AbortError");
    return value;
  };
  switch (method) {
    // Without a conversation there is nothing to show yet. The first one opens by itself.
    case "ready": return current ?? new Promise(() => {});
    // Browser's reply counts also when the person has left this conversation meanwhile.
    case "threadMediaControl": return (await post("call", { id: active.id, method, params })).value;
    case "dictation": {
      const state = portal && current.mode === "tet" ? await portal.dictation(active.controller.signal) : await call(method, params);
      if (active !== view) throw new DOMException("View changed", "AbortError");
      return { ...state, told: toldVoices().includes(voiceKey(state)) };
    }
    case "dictationTold":
      voiceStore().setItem(voiceSlot, JSON.stringify([...new Set([...toldVoices(), voiceKey(params)])]));
      return;
    case "openDictationSettings":
      if (portal) return computerSettings("dictation");
      return;
    case "openProviderSettings":
      if (portal) return computerSettings("providers");
      return;
    case "openTetUsage": case "openTetMemory":
      if (current.mode !== "tet" || current.spaceId !== "personal") {
        if (!await open({ mode: "tet", spaceId: "personal" })) return;
      }
      return publish({ type: method === "openTetUsage" ? "tetUsage" : "tetMemory" });
    case "openIntegrationSettings":
      if (params.id) return openIntegrations(params.id);
      // From a remote tab. Leaving it for Tet's thread would close the page.
      return publish({ type: "keptSignIns", signIns: portal.signIns() });
    case "spaceFileDraft": {
      const path = current.document.name;
      const scope = portal ? active.draft : JSON.stringify([login, active.draft]);
      const session = portal ? {} : { session: login, expires: sessionExpires };
      draftTab ??= fileDraftTab();
      active.fileKey ??= fileDraftKey(login, key);
      const result = fileDraftIO.then(async () => fileDraft(await active.fileKey, scope, path, params.value, { ...session, tab: await draftTab }));
      fileDraftIO = result.catch(() => {});
      const saved = await result;
      const id = params.value === undefined ? saved?.id : saved;
      if (portal && active === view && history.state?.fileDraft !== id)
        history.replaceState(id ? { fileDraft: id } : null, "");
      return saved;
    }
    case "spaceFilesUploadChunk": {
      const { file, ...metadata } = params;
      if (active.binary) return call(method, { ...metadata, files: [{ file }] });
      return call(method, { ...metadata, base64: new Uint8Array(await file.arrayBuffer()).toBase64() });
    }
    case "allowGuidance": case "revokeGuidance":
      if (params.spaceId === current.guidanceAccess?.spaceId) manageGuidance(active, params.grant);
      return;
    case "getGuidance": case "editGuidance": case "undoGuidance":
    case "listGitSources": case "attachGitSource": case "updateGitSourceScope": case "refreshGitSource": case "detachGitSource":
      if (portal) return portal.guidance(active, current, method, params);
      if (!current.guidanceTargets) throw Object.assign(new Error("Editing access ended."), { status: 403 });
      return call(method, params);
    case "contactMemory": case "resolveGuidanceProposal":
      if (portal && current.mode === "thread") return portal.contactGuidance(active, current, method, params);
      return call(method, params);
    case "visit":
      if (active.keepUnread && active.keepUnread === current.latestRun?.id) return;
      if (!document.hidden && opening.hidden && !get("desk").hidden && !document.querySelector("main").inert) {
        return call(method, params);
      }
      return;
    case "answerThread": {
      const { threadId, requestId, answers } = params;
      return inThread(params, call => call("respond", { threadId, requestId, answers, files: [], questionIds: [] }), AbortSignal.timeout(20_000));
    }
    case "answerTask": {
      const sent = post("call", { id: active.id, method, params }, undefined, true);
      active.leaving.add(sent);
      try { return (await sent).value; }
      finally { active.leaving.delete(sent); }
    }
    // The desktop keeps the answer for a page that closes.
    case "holdAnswer": return;
    case "closeThread":
      try {
        return await inThread(params, call => call("settleThread", { settled: params.settled }));
      } catch (error) {
        // A computer from before this page does not know the request.
        if (error.status !== 400) throw error;
        throw new Error(t("Update Nostreka AI on this computer.", "Zaktualizuj Nostreka AI na tym komputerze."));
      }
    case "openListedThread": {
      const { originRef } = params;
      const row = nav.threads.find(row => originRef ? row.originRef?.source === originRef.source && row.originRef.environmentId === originRef.environmentId && row.originRef.threadId === originRef.threadId :
        row.environmentId === params.environmentId && row.threadId === params.threadId);
      if (!row) throw new Error(t("Thread unavailable", "Wątek niedostępny"));
      return openRow(row);
    }
    case "openWaiting": {
      const [kind] = params.key.split("/");
      if (kind === "integration") return openIntegrations(params.key.slice(12));
      if (kind === "tet") return openTetRow({ spaceId: params.spaceId, requestId: jobRequest(params.key) });
      const row = nav.waiting.find(row => row.action?.id === params.key.slice(7));
      if (!row || (!row.tet && !row.environmentId)) throw new Error(t("Thread unavailable", "Wątek niedostępny"));
      return open(row.tet ? { mode: "tet", focusId: "integration/" + row.action.id } :
        { environmentId: row.environmentId, threadId: row.threadId, spaceId: row.spaceId, parentThreadId: row.parentThreadId });
    }
    case "taskThreads": return taskThreads(params.ids);
    case "openTaskThread": {
      const match = taskThreads([params.threadId]).find(row => row.environmentId === params.environmentId);
      if (!match) throw new Error(t("Thread unavailable", "Wątek niedostępny"));
      const { environmentId, threadId, parentThreadId, spaceId } = match;
      return open({ environmentId, threadId, parentThreadId, spaceId });
    }
    case "threads": return browse(true);
    case "openThreadTab": {
      // A page opened again is already on the list of this thread.
      if (params.tab?.kind === "preview") return;
      const { environmentId, threadId, parentThreadId, spaceId } = current;
      if (params.tab) return open({ environmentId, threadId: params.tab.childId, parentThreadId: threadId, spaceId });
      return open({ environmentId, threadId: parentThreadId, spaceId });
    }
    case "newOnComputer": return chooseComputer(environmentId => open({ environmentId }));
    case "draft": if (active) edit(params); return;
    case "timelineDetails":
      if (portal) return portal.saveThreadView(current.threadId, params.details, params.threadOnly);
      if (!params.threadOnly) localStorage.setItem(slot + ".timelineDetails", params.details);
      if (current.threadId) localStorage.setItem(active.draft + ".timelineDetails", params.details);
      return;
    case "modelFavorites": {
      const name = slot + ".modelFavorites." + current.environmentId;
      const ids = new Set(JSON.parse(choices.getItem(name) || "[]"));
      if (params.id) {
        if (params.favorite) ids.add(params.id);
        else ids.delete(params.id);
        choices.setItem(name, JSON.stringify([...ids]));
      }
      return [...ids];
    }
    case "chooseModel": {
      if (params.autoTier) {
        const result = await call(method, params);
        choices.setItem(autoTiersKey(current.environmentId), JSON.stringify(result.autoTiers || {}));
        active.choice = null;
        edit(draft());
        return;
      }
      if (params.setMode) {
        const choice = await call(method, params);
        const name = chatModesKey(current.environmentId);
        const modes = JSON.parse(choices.getItem(name) || "{}");
        modes[params.setMode] = choice[params.setMode];
        choices.setItem(name, JSON.stringify(modes));
        return;
      }
      active.choice = await call(method, params);
      edit(draft());
      return;
    }
    case "choosePermissions":
      active.runtimeMode = await call(method, params);
      edit(draft());
      return;
    case "curateModels": {
      await call(method, params);
      await open({ mode: "tet" });
      return;
    }
    case "attach": return attach();
    case "attachFiles": return addFiles(params.files, params.restore);
    case "respond": case "dictate": case "send": {
      if (method === "dictate" && portal && current.mode === "tet") {
        active.dictating?.abort();
        if (params.cancel) return;
        active.dictating = new AbortController();
        const text = await portal.dictate(params.files[0], AbortSignal.any([active.controller.signal, active.dictating.signal]));
        if (active !== view) throw new DOMException("View changed", "AbortError");
        return text;
      }
      const selected = generation;
      const files = [];
      const revisions = [];
      for (const entry of params.files || []) {
        if (method === "send" && entry.revision) {
          revisions.push(entry.revision);
          continue;
        }
        const { name, mime, file } = method !== "send" ?
          { file: entry, name: entry.name, mime: entry.type || "application/octet-stream" } : entry;
        if (active.binary) files.push({ name, mime, file });
        else {
          const bytes = new Uint8Array(await file.arrayBuffer());
          files.push({ name, mime, base64: bytes.toBase64() });
        }
      }
      if (selected !== generation || view !== active || !opening.hidden) throw new DOMException("View changed", "AbortError");
      if (method !== "send") return call(method, { ...params, files });
      const { text, point, reply, quote, source, selected: chosen, targetRunId, queue, freshContext } = params;
      const archive = continuing(active);
      // Right after a reload the computer may still be connecting. That is not the same as offline.
      if (archive) for (const until = Date.now() + 15_000; portal.connecting() && Date.now() < until;) await pause(200);
      if (view === active && archive && !portal.replyHost(active.route.originRef)) await chooseReplyHost();
      if (view !== active) throw new DOMException("View changed", "AbortError");
      const sent = await submit(active, method, { text, point, reply, quote, source, files, ...(revisions.length && { revisions }), ...(chosen?.length && { selected: chosen }), targetRunId, queue, freshContext }, call);
      joinInvited(active, sent);
      if (view !== active) return;
      if (archive) return openContinuation(active, sent);
      rememberThread(sent);
      edit({ text: "" });
      return;
    }
    case "startWork": return submit(active, method, params, call);
    case "askMemory": {
      const sent = await submit(active, method, params, call);
      if (view !== active) return;
      rememberThread(sent);
      edit(draft());
      return;
    }
    case "openTask": {
      // The portal resolves the UID at Tet home even when the thread runs on another host.
      const { spaceId, issue } = await call("resolveTask", { uid: params.uid });
      return open({ mode: "space", spaceId, section: { issue } });
    }
    case "openSource": {
      const { spaceId, name } = await call("citedSource", params);
      return open({ mode: "space", spaceId, section: { name, cited: params } });
    }
    case "openLink": {
      const url = new URL(params.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error(t("Invalid link.", "Nieprawidłowy link."));
      window.open(url.href, "_blank", "noopener,noreferrer");
      return;
    }
    case "newThread": return newConversation(params.spaceId);
    case "startThread": {
      // An unconfirmed text goes out again to the same computer and Space, which accepts it once.
      const { checkpoint, edited, spaceId } = active.pending ?? {};
      const resolvedSpace = current.all ? params.spaceId : active.route.spaceId;
      const candidateProject = params.spaceProjectId
        ? nav.spaces.find(s => s.id === params.spaceProjectId)
        : nav.spaces.find(s => s.id === resolvedSpace);
      const spaceProjectId = nav.projectsVersion === 1 && candidateProject?.parentId ? candidateProject.id : null;
      if (checkpoint && !edited) return startThread(checkpoint.ref.environmentId, params.text, spaceId ?? active.route.spaceId, spaceProjectId);
      const chosen = holder(resolvedSpace);
      await newConversation(chosen, environmentId => startThread(environmentId, params.text, chosen, spaceProjectId));
      return;
    }
    case "openHandoff": {
      if (current.handoff?.state !== "departed") throw uncertain();
      const { environmentId, threadId } = current.handoff;
      const route = { environmentId, threadId, archive: active.route.archive };
      portal?.target(route);
      const key = draftKey(route);
      const content = draft();
      if (await open(route) && view.draft === key && !current.readOnly && !active.pending && !view.pending &&
          filled(content) && !filled(draft())) {
        edit(content);
        clearDraft(active.draft);
        publish({ type: "draft", draft: content });
      }
      return;
    }
    case "switchComputer": {
      const { environmentId } = params;
      if (!nav.environments.some(h => h.environmentId === environmentId && h.ready))
        throw new Error(t("Computer offline.", "Komputer jest offline."));
      if (current.environmentId === environmentId) return;
      return switchDraft({ environmentId, spaceId: active.route.spaceId, spaceProjectId: active.route.spaceProjectId });
    }
    case "openTet": return open({ mode: "tet", spaceId: params.spaceId });
    case "openSpaces": return open({ mode: "spaces", spaceId: params.spaceId, section: params.section });
    case "openSpace": {
      const route = pageOf(params.all ? allSpaces : params.spaceId), { show } = params;
      if (show && !params.document && !active.route.section && active.route.mode === "space" && spaceHash(active.route) === spaceHash(route))
        return publish({ type: "show", show });
      return open({ ...route, section: params.document, show });
    }
    case "switchSpace": {
      if (current.mode === "spaces") return open({ mode: "spaces", spaceId: params.spaceId, section: params.section });
      if (current.mode === "tet") {
        if (active.pending || active.sending) throw uncertain();
        publish({ type: "flushDraft" });
        return open({ ...active.route, spaceId: params.spaceId }, { changeTetSpace: true });
      }
      return switchDraft({ ...active.route, spaceId: params.spaceId, spaceProjectId: undefined, focusId: undefined });
    }
    case "forkThread":
      publish({ type: "flushDraft" });
      return openReference(await call(method, params));
    case "openFileSource": {
      const { ref } = params, contact = ref.source === "tet" ||
        ref.environmentId === nav.contact?.environmentId && ref.threadId === nav.contact?.threadId;
      const row = nav.threads.find(row => row.environmentId === ref.environmentId && row.threadId === ref.threadId);
      const { value } = await post("resolve", { id: active.id, ref, spaceId: contact ? "personal" : row?.spaceId || active.route.spaceId, contact }, active.controller.signal);
      if (active === view) await openReference(value, undefined, { from: { tab: "files" } });
      return;
    }
    case "askFiles": {
      const spaceId = holder(params.spaceId);
      await newConversation(spaceId, async environmentId => {
        if (!await open({ environmentId, spaceId, spaceProjectId: nav.projectsVersion === 1 ? params.spaceProjectId : undefined }, { from: { tab: "files" } })) return;
        const content = { ...draft(), files: addChosen(draft().files, params.files) };
        edit(content);
        publish({ type: "draft", draft: content });
      });
      return;
    }
    case "openRef": return openReference(await call("reference", { ref: params.ref }));
    case "setThreadProject": {
      if (current.mode !== "thread" || current.threadId || active.route.originRef) return call(method, params);
      // A new thread keeps the choice in this tab until its first message reserves it.
      publish({ type: "flushDraft" });
      active.route.spaceProjectId = params.projectId ?? null;
      storeDraft(draft());
      if (!current.spaceMove) return call(method, params);
      current = { ...current, spaceMove: threadSpaceMove(nav, current) };
      publish({ type: "state", state: current });
      return;
    }
    case "openSaved": case "openFile": return showFile(await call(method, params));
    case "chooseProject": return chooseProject();
    default: return call(method, params);
  }
}, sessionStorage);

// Escape closes the search and leaves the field in focus, so a click or a key opens it again too.
get("filter").oninput = get("filter").onclick = get("filter").onfocus = () => {
  wake(true);
  openSearch(true);
  if (nav && current) recent();
};
get("filter").onblur = () => { if (!search) wake(false); };
// Without words there is nothing to keep, so the open threads return once the person turns to something else.
for (const type of ["pointerdown", "focusin"]) document.addEventListener(type, event => {
  if (searching && !search && !event.target.closest?.("#shelf, dialog, .link-menu")) leaveSearch();
});
get("thread-head").append(spaceFilter, tool(compose, "add", () => newConversation()));
const account = t("Account", "Konto");
async function openIntegrations(id) {
  const signIns = portal?.signIns();
  if (!nav.home) return publish({ type: "keptSignIns", signIns });
  if (current?.mode !== "tet" || current.readOnly || current.spaceId !== "personal") {
    if (!await open({ mode: "tet", spaceId: "personal" })) return;
  }
  browse(false);
  publish({ type: "integrationSettings", id, signIns });
}

async function openAutonomy() {
  if (!nav.home) return;
  if (current?.mode !== "tet" || current.readOnly || current.spaceId !== "personal") {
    if (!await open({ mode: "tet", spaceId: "personal" })) return;
  }
  browse(false);
  publish({ type: "autonomySettings" });
}

function openScheduledTasks() {
  browse(false);
  const rowFor = (environmentId, threadId) => nav.threads.find(row => row.environmentId === environmentId &&
    (row.threadId === threadId || row.agents?.some(agent => agent.threadId === threadId)));
  // Refreshing every few seconds must not reconnect each computer from scratch.
  const release = portal?.wake();
  publish({ type: "scheduledTasks", closed: () => release?.(),
    computers: () => nav.environments,
    threadTitle(environmentId, threadId) {
      const found = rowFor(environmentId, threadId);
      return found?.threadId === threadId ? found.title : found?.agents.find(agent => agent.threadId === threadId).title;
    },
    openThread(environmentId, threadId) {
      const found = rowFor(environmentId, threadId);
      return open({ environmentId, threadId, spaceId: found?.spaceId,
        ...(found && found.threadId !== threadId && { parentThreadId: found.threadId }) });
    } });
}

function computerSettings(section, operator = view?.route?.operator) {
  browse(false);
  publish({ type: "computerSettings", section, computers: portal.computers,
    operator, openIntegrations: nav.home && (() => openIntegrations()),
    closed: () => { if (current.mode === "tet") portal.findVoices(); } });
}

async function fleetSettings(initialStep, initialMove) {
  browse(false);
  await loadApp();
  publish({ type: "fleetSettings", fleet: portal.fleet, computers: portal.computers, initialStep, initialMove,
    openComputerSettings: id => computerSettings("providers", id),
    closed: () => { if (current?.mode === "tet") portal.findVoices(); } });
}

const profile = button("", () => dialog(account,
  portal && button(t("Fleet", "Flota"), () => fleetSettings(), "secondary", "fleet"),
  portal && button(t("Computer settings", "Ustawienia komputerów"), () => computerSettings("providers"), "secondary", "terminal"),
  (nav.home || portal?.signIns()?.browsers.length) && button(t("Integrations", "Integracje"), () => openIntegrations(), "secondary", "spaces"),
  nav.environments.length > 0 && button(t("Limits & usage", "Limity i zużycie"), () => {
    if (portal) return computerSettings("usage");
    browse(false);
    publish({ type: "usageSettings", home: !!nav.home });
  }, "secondary", "filter"),
  (nav.home || current?.guidanceTargets) && button(t("Rules & Skills", "Zasady i umiejętności"), async () => {
    if (nav.home && (!current?.guidanceTargets && !current?.guidanceHome || current?.readOnly))
      await open({ mode: "tet" });
    browse(false);
    publish({ type: "guidanceSettings" });
  }, "secondary", "file"),
  nav.home && button(t("Agent autonomy", "Samodzielność agentów"), openAutonomy, "secondary", "sliders"),
  nav.environments.length > 0 && button(t("Scheduled tasks", "Zaplanowane zadania"), openScheduledTasks, "secondary", "background"),
  // Chrome on Android refuses notifications from a page. The app covers phones.
  window.Notification && !/Android/.test(navigator.userAgent) &&
    button(t("Notifications", "Powiadomienia"), openNotifications, "secondary", "watch"),
  nav.home && button(t("Storage", "Dysk"), () => open({ mode: "spaces", section: "storage" }), "secondary", "folder"),
  button(portal ? portal.lockLabel() : t("Sign out", "Wyloguj się"), leave, "secondary"),
  portal && Object.assign(el("a", "devices", t("Sign out of your account…", "Wyloguj z konta…")),
    { href: "/login", target: "_blank", rel: "noopener noreferrer" }),
  portal && el("small", "muted", t("Signing out also locks Nostreka in this browser.",
    "Wylogowanie z konta blokuje też Nostrekę w tej przeglądarce."))), "grow", "account");
profile.id = "account";
profile.title = account;
profile.append(el("span", "truncate", account, el("small", "truncate")));
const collapse = tool("", "panel", () => compact(!get("desk").classList.contains("compact")));
collapse.id = "collapse";
get("session").append(profile, Object.assign(el("button", "tool"), { id: "theme" }), collapse);
compact(false);
theme();
systemDark.onchange = theme;
get("search").before(Object.assign(tool(t("Search", "Szukaj"), "search", () => browse(true, true)), { id: "find" }));
get("filter").placeholder = t("Search", "Szukaj");
get("filter").maxLength = 200;
get("filter").ariaLabel = t("Search threads and messages", "Szukaj w wątkach i wiadomościach");
get("filter").setAttribute("aria-controls", "recent");
get("recent").ariaLabel = threads;
get("recent").tabIndex = -1;
get("shortcuts").ariaLabel = t("Navigation", "Nawigacja");
get("search").prepend(icon("search"));
get("search").append(Object.assign(tool(t("Close search", "Zamknij wyszukiwanie"), "close", () => { leaveSearch(); get("recent").focus({ preventScroll: true }); }), { id: "leave-search" }));
get("search").querySelector("kbd").textContent = /Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
const closeThreadList = t("Close thread list", "Zamknij listę wątków");
get("shelf").querySelector(".brand").append(tool(closeThreadList, "close", () => browse(false)));
get("outside").ariaLabel = closeThreadList;
get("outside").onclick = () => browse(false);
get("side").addEventListener("dragover", event => {
  if (!draggedRow) return;
  const target = event.target.closest?.("[data-space-drop]");
  if (!target) {
    clearSpaceDrop();
    return;
  }
  const spaceId = target.dataset.spaceDrop;
  if (spaceId === draggedRow.spaceId || !currentTopSpaces.some(s => s.id === spaceId)) {
    clearSpaceDrop();
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  if (spaceDropTarget !== target) {
    clearSpaceDrop();
    spaceDropTarget = target;
    target.classList.add("drop");
    void showDropReach(draggedRow, spaceId, currentTopSpaces.find(s => s.id === spaceId).name);
  }
});
get("side").addEventListener("drop", event => {
  if (!draggedRow) return;
  const target = event.target.closest?.("[data-space-drop]");
  const row = draggedRow, drag = rowDrag;
  const spaceId = target?.dataset.spaceDrop;
  const moves = target && spaceId !== row.spaceId && currentTopSpaces.some(s => s.id === spaceId);
  // The move goes on with what the drag has already read.
  if (moves) rowDrag = null;
  endRowDrag();
  if (!moves) return;
  event.preventDefault();
  void moveRowToSpace(row, spaceId, drag);
});
window.addEventListener("dragend", endRowDrag);
// The end gets lost when the list is drawn again meanwhile. The mouse only moves like this once the drag is over.
window.addEventListener("mousemove", event => { if (draggedRow && !event.buttons) endRowDrag(); });
narrow.addEventListener("change", () => { browse(false); if (nav && current) recent(); });
window.addEventListener("keydown", event => {
  if (!nav || alone || event.isComposing || event.defaultPrevented || document.querySelector("dialog[open], .previewing") || get("desk").hidden) return;
  if (event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    browse(true, true);
  } else if (event.key === "Escape") {
    if ((search || searching) && !narrow.matches && get("recent").contains(event.target)) get("filter").focus();
    browse(false);
  } else if ((search || searching) && (event.target === get("filter") || get("recent").contains(event.target))) {
    if (event.key === "Enter" && event.target === get("filter")) {
      event.preventDefault();
      get("recent").querySelector("button")?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [get("filter"), ...get("recent").querySelectorAll("button")];
      items[items.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  }
});
tabsPage.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing) return;
  // The conversation behind the list has its own Escape.
  event.preventDefault();
  if (shownTab) backToTabs();
  else closeTabs();
});
document.addEventListener("fullscreenchange", () => renderTabs());
document.addEventListener("contextmenu", event => {
  const link = !event.shiftKey && event.target.closest?.("main .md-link");
  const url = link && /^https:\/\//i.test(link.title) && remoteAddress(link.title);
  if (!url || !portal?.remoteTabs()?.browsers.length) return;
  event.preventDefault();
  linkMenu(link, url, event);
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) { lines.refresh(); void readTabs(false); } });
window.addEventListener("popstate", () => {
  const route = view && !tabLink() && visited.get(history.state?.visit);
  if (route) open({ ...route }).catch(report);
});
window.addEventListener("hashchange", () => {
  if (tabLink() && portal?.remoteTabs()) return void showTabs();
  if (!view || visited.has(history.state?.visit)) return;
  const route = spaceRoute();
  if (route) open(route).catch(report);
  else if (view.route.mode === "space") open({ mode: "tet" }).catch(report);
});
window.addEventListener("pagehide", () => {
  // What still waits goes out while the view is open. Its own listener can run after this one.
  publish({ type: "flushDraft" });
  clearSearch();
  if (portal) drafts.clear();
  if (view) {
    view.controller.abort();
    closeView(view);
  }
  get("desk").hidden = true;
});
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
if (callback) {
  get("heading").textContent = t("Return to Nostreka", "Wróć do Nostreki");
} else if (isPortal) {
  const { connectPortal } = await import("./portal.js");
  portal = connectPortal({ gate, resetView, renderNav: showNavigation, open, active: () => view, guidanceChanged, modes, notifying,
    openFleet: fleetSettings,
    aside() {
      if (!alone && !view && tabLink() && portal.remoteTabs()) void showTabs();
      renderTabs();
      return alone;
    },
    browsersChanged() {
      shownTab?.viewer?.show(tabProps(shownTab));
      void readTabs();
      if (!current) return;
      current = { ...current, browserAccess: portal.browserAccess() };
      if (opened) publish({ type: "state", state: current });
      refreshSelection();
    },
    pause() { sessionStorage.removeItem(slot + ".route"); },
    forget(grant) {
      publish({ type: "forgetFileDrafts", grant });
      forgetGuidance(sessionStorage, sessionKeys(), grant);
      clearSearch();
      if (!grant) {
        for (const name of sessionKeys()) delete memory[name];
        lastThread = null;
      }
      forgetSends(grant);
      for (const [key, draft] of drafts) if (!grant || draft.grant === grant) drafts.delete(key);
      if (lastThread?.grant === grant) lastThread = null;
      for (const [key, route] of visited) if (route.grant === grant) visited.delete(key);
      if (!grant || view?.route.grant === grant) sessionStorage.removeItem(slot + ".route");
    },
    restore(id) {
      login = id;
      slot = "nostreka.portal." + id;
      return savedRoute();
    },
  });
  portal.start();
} else if (key) signIn(false);
else clear();

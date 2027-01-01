// SPDX-License-Identifier: MPL-2.0

import { allSpaces, groupOpenThreads, saidLine, spaceFoldSummary, spaceLabel, threadLines, waitingAction, waitingBySpace, waitingCount } from "./NostrekaIntegration.sys.mjs";
import { matchesShortcut, shortcutTooltip } from "./NostrekaShortcuts.sys.mjs";
import { polish as pl, t } from "./NostrekaLanguage.sys.mjs";

const icons = {
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 6-6 14 0 20 6-6 6-14 0-20Z",
  refresh: "M20 5v6h-6m6 0a8 8 0 1 0-1.6 6",
  clear: "M4 20h16M7 16l9-12 4 3-9 12c-2 1-5 1-7-1 1-1 2-1 3-2Z",
  disclosure: "m9 6 6 6-6 6",
  finished: "m5 12 4 4L19 6",
  chats: "M5 4h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-5 4V6a2 2 0 0 1 2-2ZM9 18h7l5 3V9",
  offline: "M2 2l20 20M6 6a7 7 0 0 0-2 5 4 4 0 0 0 2 8h13M10 4a7 7 0 0 1 8 6 4.5 4.5 0 0 1 3 8",
  filter: "M3 6h18M6 12h12M10 18h4",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3",
  plus: "M5 12h14M12 5v14",
  paste: "M9 4H6v17h12V4h-3M9 2h6v4H9z",
  close: "M6 6l12 12M18 6 6 18",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  chat: "M21 12a9 9 0 0 1-13 8l-5 1 1-5a9 9 0 1 1 17-4Z",
  running: "M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3",
  background: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.2 2",
  failed: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M15 9l-6 6m0-6 6 6",
  limit: "M5 19a10 10 0 1 1 14 0M12 13l4-5",
  waiting: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 3v.1",
};

const normalized = s => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l");
// Words match in any order and without a final Polish case vowel, like message search in client/search.mjs.
const searchTerms = query => query.split(/\s+/u).filter(Boolean).map(word => word.replace(/^(\p{L}{5,})[auiey]$/u, "$1"));
const keyOf = (ref, messageId) => JSON.stringify([ref.source, ref.environmentId, ref.threadId, messageId]);

function calendar({ clock, date, month }, polish) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const week = new Date(today);
  week.setDate(today.getDate() - 6);
  return value => {
    if (!value) return [polish ? "Szkice" : "Drafts", ""];
    if (value >= today) return [polish ? "Dzisiaj" : "Today", clock.format(value)];
    if (value >= yesterday) return [polish ? "Wczoraj" : "Yesterday", clock.format(value)];
    if (value >= week) return [polish ? "Ostatnie 7 dni" : "Last 7 days", date.format(value)];
    const label = month.format(value);
    return [label.charAt(0).toUpperCase() + label.slice(1), date.format(value)];
  };
}

const newestFirst = (a, b) => b.time - a.time;
const rowOf = tab => tab.closest("tab-group[split-view-group]") || tab;

// Only sort disposable navigation lists. SessionStore, Sync and tab positions
// keep the original order, including hidden tabs and whole groups.
export function sortSidebarRows(rows) {
  const expanded = rows[0]?.ownerDocument.documentElement.getAttribute("zen-sidebar-expanded") === "true";
  // Hide agent children and folded Space groups from numeric shortcuts, scrolling and drag targets too.
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].matches(":is([nostreka-collapsed],[nostreka-fold-hidden]):not([selected])") ||
        (expanded && rows[i].matches("[nostreka-space-hidden]:not([selected])") && !rowOf(rows[i]).querySelector("[selected]"))) {
      rows.splice(i, 1);
    }
  }
  const rank = item => {
    if (item.closest("[zen-essential]")) return -Infinity;
    if (item.pinned || item.closest(".zen-workspace-pinned-tabs-section")) return expanded ? -1 : -Infinity;
    if (item.id === "tabbrowser-arrowscrollbox-periphery") return -2;
    return Number(rowOf(item).style.getPropertyValue("--nostreka-thread-order"));
  };
  rows.sort((a, b) => rank(a) - rank(b));
}

// Tab insertion picks its neighbour from the sorted list, but a thread row keeps
// its place in the strip. Inserting before it would drop a page somewhere among
// Tabs, so start the strip instead: the top of Tabs, or of Threads for a new thread.
export function sidebarInsertionPoint(item) {
  const row = item && rowOf(item);
  if (!row?.style.getPropertyValue("--nostreka-thread-order")) return item;
  return row.parentElement.firstElementChild;
}

function threadRows(strip, parentOf, disclosure, { spaces = [], spaceOfTab } = {}) {
  const families = new Map();
  const children = [];
  const unbound = [];
  for (const tab of strip.querySelectorAll(".tabbrowser-tab:not([hidden],[closing])")) {
    // Follow uses a single split row. Never extract a tab from a manual folder.
    const row = rowOf(tab);
    if (row.parentElement !== strip) {
      tab.removeAttribute("nostreka-fold-hidden");
      continue;
    }
    if (tab.hasAttribute("nostreka-thread")) {
      const existing = families.get(row);
      if (!existing) {
        families.set(row, { row, parent: tab, rows: [], ended: [],
          pinned: tab.hasAttribute("nostreka-pinned"), waiting: tab.getAttribute("nostreka-status") === "waiting" });
      } else {
        existing.pinned ||= tab.hasAttribute("nostreka-pinned");
        existing.waiting ||= tab.getAttribute("nostreka-status") === "waiting";
      }
    } else children.push(tab);
  }
  for (const tab of children) {
    const parent = families.size ? parentOf(tab) : null;
    const family = parent && families.get(rowOf(parent));
    if (!family) rowOf(tab).removeAttribute("nostreka-nested");
    const ended = tab.hasAttribute("nostreka-ended");
    // An orphan with a draft must remain reachable even after its parent closes.
    if (!family && tab.hasAttribute("nostreka-thread-tab") && !tab.hasAttribute("nostreka-separate")) {
      tab.removeAttribute("nostreka-fold-hidden");
      unbound.push(rowOf(tab));
      continue;
    }
    const hidden = family && !tab.splitView && (parent.hasAttribute("nostreka-folded") ||
      (ended && !parent.hasAttribute("nostreka-show-ended")));
    tab.toggleAttribute("nostreka-fold-hidden", !!hidden);
    if (family) (ended ? family.ended : family.rows).push(rowOf(tab));
  }
  for (const { row, parent, rows, ended } of families.values()) {
    const childRows = [...rows, ...ended];
    const visible = childRows.filter(child => !child.hasAttribute("nostreka-fold-hidden") || child.selected);
    row.toggleAttribute("nostreka-family", visible.length > 0);
    for (const child of childRows) {
      child.toggleAttribute("nostreka-nested", true);
      child.toggleAttribute("nostreka-family-end", child === visible.at(-1));
    }
    const local = childRows.filter(child => child.hasAttribute("nostreka-child")).length;
    disclosure(parent, Math.max(childRows.length, Number(parent.getAttribute("nostreka-has-tabs") || 0) + local), ended.length);
  }
  const grouped = groupOpenThreads([...families.values()], spaces, { spaceOf: f => spaceOfTab?.(f.parent) });
  return { ...grouped, unbound };
}

function updateOffline(toggle, strip, title) {
  const hosts = new Set();
  for (const tab of strip?.querySelectorAll(".tabbrowser-tab[nostreka-offline-host]:not([hidden],[closing])") || []) {
    hosts.add(tab.getAttribute("nostreka-offline-host"));
  }
  const label = hosts.size ? title + " · Offline · " + [...hosts].join(", ") : title;
  if (toggle.getAttribute("aria-label") === label) return;
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("tooltiptext", label);
  toggle.toggleAttribute("data-offline", !!hosts.size);
}

// Sharing by dropping onto a thread runs first. For ordinary moves, a row
// in the other section is not a valid reference for the saved tab order.
export function keepSectionOrder(win) {
  const strip = win.gBrowser.tabContainer;
  function guard(event) {
    const dt = event.dataTransfer;
    if (!event.isTrusted || !dt.mozItemCount || dt.mozTypesAt(0)[0] !== "application/x-moz-tabbrowser-tab") return;
    const target = event.target.closest(".tabbrowser-tab");
    if (!target) return;
    const to = rowOf(target);
    if (!to.parentElement?.hasAttribute("nostreka-tabs-label")) return;
    const inThreads = row => !!row.style.getPropertyValue("--nostreka-thread-order");
    for (let i = 0; i < dt.mozItemCount; i++) {
      const source = dt.mozGetDataAt("application/x-moz-tabbrowser-tab", i);
      if (!source || source.ownerDocument !== win.document || !win.gBrowser.isTab(source)) continue;
      // Dragging a child out of its thread detaches it on TabMove.
      if (dt.mozItemCount === 1 && source.hasAttribute("nostreka-child")) return;
      const from = rowOf(source);
      if (from.parentElement !== to.parentElement || inThreads(from) === inThreads(to)) continue;
      event.preventDefault();
      event.stopImmediatePropagation();
      dt.dropEffect = "none";
      strip.tabDragAndDrop.clearDragOverVisuals();
      return;
    }
  }
  for (const type of ["dragover", "drop"]) strip.addEventListener(type, guard, true);
}

// Settlements can arrive separately. Keep every confirmed close undoable until the toast expires.
export function showUndo(win, undo) {
  const doc = win.document;
  let toast = doc.getElementById("nostreka-undo");
  if (!toast) {
    toast = doc.createElement("div");
    toast.id = "nostreka-undo";
    toast.setAttribute("role", "status");
    toast.actions = [];
    const button = doc.createElement("button");
    button.textContent = pl ? "Cofnij" : "Undo";
    button.onclick = async () => {
      win.clearTimeout(toast.timer);
      toast.remove();
      const results = await Promise.allSettled(toast.actions.reverse().map(async run => run()));
      if (!win.closed && results.some(result => result.status === "rejected")) {
        for (const [i, result] of results.entries()) {
          if (result.status === "rejected") showUndo(win, toast.actions[i]);
        }
        doc.getElementById("nostreka-undo").firstChild.textContent = pl ? "Nie udało się przywrócić" : "Couldn’t restore";
      }
    };
    toast.append(doc.createElement("span"), button);
    doc.getElementById("browser").append(toast);
  }
  toast.actions.push(undo);
  toast.firstChild.textContent = (pl ? "Zamknięto " : "Closed ") + toast.actions.length;
  win.clearTimeout(toast.timer);
  toast.timer = win.setTimeout(() => toast.remove(), 8000);
}


export function installConversations(win, { locale, remoteTabs, parentOf, expand, canClearThread, clearThread, hasHome, openSpace, space, shortcutSpace, spaces, groupSpaces, spaceOfTab, previewTabMove, moveTabToSpace, selectedSpaceMode, syncTooltip, entries, sources, peek, expired, selected: selectedView, waitingRows, decide, wake, search, similar, create, onError }) {
  const doc = win.document;
  const workspaces = win.gZenWorkspaces;
  const area = doc.getElementById("zen-tabbox-wrapper");
  if (!workspaces || !area) return;
  const title = pl ? "Wątki" : "Threads";
  const compose = pl ? "Nowy wątek" : "New thread";
  const labels = pl ? { draft: "Szkic", waiting: "Czeka na Ciebie", running: "W toku", background: "W tle",
    failed: "Nieudane", limit: "Limit osiągnięty", offline: "Offline" } :
    { draft: "Draft", waiting: "Waiting for you", running: "Working", background: "In the background",
      failed: "Failed", limit: "Limit reached", offline: "Offline" };
  const path = "http://www.w3.org/2000/svg";
  function element(tag, name, ...children) {
    const node = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (name) node.className = name;
    node.append(...children);
    return node;
  }
  function icon(name) {
    const svg = doc.createElementNS(path, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    if (name === "spaces") {
      svg.setAttribute("viewBox", "0 0 26 26");
      for (const y of [18, 13, 8]) {
        const plate = doc.createElementNS(path, "path");
        plate.setAttribute("d", "m1 " + y + " 12-6 12 6-12 6z");
        plate.setAttribute("fill", "var(--plate-" + y + ")");
        svg.append(plate);
      }
      return svg;
    }
    const line = doc.createElementNS(path, "path");
    line.setAttribute("d", icons[name]);
    svg.append(line);
    return svg;
  }
  function button(name, symbol, label, action, text = false) {
    const b = element("button", name, icon(symbol));
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.setAttribute("tooltiptext", label);
    if (text) b.append(element("span", "", label));
    b.addEventListener("click", action);
    return b;
  }
  const toggle = button("threads", "chats", title, () => shade.hidden ? show() : hide(), true);
  const offline = icon("offline");
  offline.classList.add("offline");
  toggle.append(offline);
  const selected = new Set();
  const selectedActions = new Set();
  let waiting = false;
  const filterLabel = pl ? "Filtruj wątki" : "Filter threads";
  const find = button("find", "search", pl ? "Szukaj wątków" : "Search threads", () => {
    if (picking) hide(false);
    if (shade.hidden) show();
    else {
      showChoices(false);
      input.focus({ preventScroll: true });
    }
  });
  const spacesButton = button("spaces", "spaces", "Spaces", event => {
    hide(false);
    try { openSpace(allSpaces, event.metaKey || event.ctrlKey); } catch { onError(); }
  }, true);
  const spacesCount = element("b");
  spacesButton.append(spacesCount);
  spacesButton.hidden = !hasHome();
  const tetButton = element("button", "tet", element("span", "avatar"), element("span", "say"));
  tetButton.addEventListener("click", () => hide());
  tetButton.hidden = true;
  const clearLabel = pl ? "Wyczyść" : "Clear";
  function clearButton(label, action) {
    const b = button("clear", "clear", label, action);
    b.append(element("span", "", clearLabel));
    b.hidden = true;
    return b;
  }
  function candidates() {
    return [...ordered].filter(row => row.hasAttribute("nostreka-thread") && canClearThread(row));
  }
  const clearThreads = clearButton(pl ? "Zamknij przeczytane bezczynne wątki" : "Close idle, read threads",
    () => candidates().forEach(clearThread));
  toggle.addEventListener("contextmenu", event => {
    if (clearThreads.hidden || clearThreads.offsetWidth) return;
    event.preventDefault();
    event.stopPropagation();
    const popup = doc.createXULElement("menupopup");
    const item = doc.createXULElement("menuitem");
    item.label = clearThreads.getAttribute("aria-label");
    item.addEventListener("command", () => clearThreads.click());
    popup.append(item);
    doc.getElementById("mainPopupSet").append(popup);
    popup.addEventListener("popuphidden", () => popup.remove(), { once: true });
    popup.openPopupAtScreen(event.screenX, event.screenY, true, event);
  });
  const clearPages = clearButton(pl ? "Zamknij pozostałe karty" : "Close other tabs",
    () => workspaces.closeAllUnpinnedTabs());
  const newTabLabel = pl ? "Nowa karta" : "New tab";
  const newTab = button("", "globe", newTabLabel, event => win.BrowserCommands.openTab({ event }), true);
  shortcutTooltip(newTab, "key_newNavigatorTab", newTabLabel);
  // With the accel key, openTab opens or searches for the clipboard. Say so while the key is held over the button.
  const pasteLabel = pl ? "Wklej i szukaj" : "Paste & Search";
  function offerPaste(accel) {
    const text = accel ? win.gZenUIManager.clipboardForNewTab() : "";
    if (!!text === newTab.hasAttribute("zen-paste-and-search")) return;
    newTab.toggleAttribute("zen-paste-and-search", !!text);
    newTab.setAttribute("aria-label", text ? pasteLabel : newTabLabel);
    newTab.querySelector("path").setAttribute("d", text ? icons.paste : icons.globe);
    // The full name does not fit in a narrow sidebar.
    newTab.querySelector("span").textContent = text ? (pl ? "Wklej" : "Paste") : newTabLabel;
    if (text) newTab.setAttribute("tooltiptext", pasteLabel + ": " + text.replace(/\s+/g, " ").slice(0, 100));
    else newTab.onmouseenter();
  }
  const onAccel = event => offerPaste(event.type !== "blur" && event.getModifierState("Accel"));
  newTab.addEventListener("mouseenter", event => {
    onAccel(event);
    for (const type of ["keydown", "keyup", "blur"]) win.addEventListener(type, onAccel);
  });
  newTab.addEventListener("mouseleave", () => {
    for (const type of ["keydown", "keyup", "blur"]) win.removeEventListener(type, onAccel);
    offerPaste(false);
  });
  newTab.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
    doc.getElementById("zenCreateNewPopup").openPopupAtScreen(event.screenX, event.screenY, true, event);
  });
  // Above the list that scrolls, so a long list of threads never moves these away.
  const starters = element("div", "", newTab, button("", "chat", compose, () => start(), true));
  starters.id = "nostreka-new";
  const tabbar = element("div", "nostreka-tabbar", element("span", "", pl ? "Karty" : "Tabs"), clearPages);
  for (const bar of [starters, tabbar]) {
    for (const type of ["mousedown", "click", "dblclick"]) bar.addEventListener(type, e => e.stopPropagation());
  }

  const remoteToggle = button("remote-toggle", "globe", t("Remote tabs", "Zdalne karty"), () => {
    remotePanel.hidden = !remotePanel.hidden;
    remoteToggle.setAttribute("aria-expanded", String(!remotePanel.hidden));
    remoteReload.hidden = remoteNew.hidden = remotePanel.hidden;
    if (!remotePanel.hidden) { closeStatus.hidden = true; reloadRemote(); }
  }, true);
  remoteToggle.setAttribute("aria-expanded", "false");
  const remoteCount = element("span", "remote-count");
  remoteToggle.append(remoteCount, icon("disclosure"));
  const remoteReload = button("remote-reload", "refresh", t("Refresh remote tabs", "Odśwież zdalne karty"), () => {
    closeStatus.hidden = true;
    return reloadRemote();
  });
  const remoteNew = button("remote-new", "plus", t("New remote tab", "Nowa zdalna karta"), () => remoteTabs.create().catch(onError));
  const remoteSearch = element("input");
  remoteSearch.type = "search";
  remoteSearch.placeholder = t("Search remote tabs", "Szukaj zdalnych kart");
  remoteSearch.setAttribute("aria-label", remoteSearch.placeholder);
  remoteSearch.addEventListener("input", () => { closeStatus.hidden = true; renderRemote(); });
  remoteSearch.addEventListener("keydown", event => {
    if (event.key === "Enter") remoteList.querySelector("button.remote-page")?.click();
    event.stopPropagation();
  });
  const remoteList = element("div", "remote-list");
  const remoteClose = button("remote-action", "clear", "", closeUnused, true);
  const closeStatus = element("div", "remote-notice");
  closeStatus.setAttribute("role", "status");
  closeStatus.hidden = remoteClose.hidden = true;
  const remotePanel = element("div", "remote-panel", remoteSearch, remoteClose, closeStatus, remoteList);
  remotePanel.hidden = remoteReload.hidden = remoteNew.hidden = true;
  const remoteBox = element("div", "", element("div", "remote-bar", remoteToggle, remoteReload, remoteNew), remotePanel);
  remoteBox.id = "nostreka-remote-tabs";
  for (const type of ["mousedown", "click", "dblclick"]) remoteBox.addEventListener(type, e => e.stopPropagation());
  let routeIds, request = 0, remotePages = [], notice = "", rendered, setup = false;
  let unusedPages = [];
  async function closeUnused() {
    if (remoteClose.disabled || !unusedPages.length) return;
    const pages = unusedPages;
    remoteClose.disabled = true;
    closeStatus.hidden = true;
    try {
      const { closed } = await remoteTabs.closeUnused(pages);
      if (closed < pages.length) {
        closeStatus.textContent = t(`Closed ${closed} of ${pages.length} tabs.`, `Zamknięto ${closed} z ${pages.length} kart.`);
        closeStatus.hidden = false;
      }
    } catch {
      closeStatus.textContent = t("Couldn’t close unused tabs.", "Nie udało się zamknąć nieużywanych kart.");
      closeStatus.hidden = false;
    }
    try { if (!win.closed) await reloadRemote(); }
    finally { remoteClose.disabled = false; }
  }
  function updateRemote() {
    remoteBox.hidden = !remoteTabs;
    if (!remoteTabs) return;
    const key = JSON.stringify([remoteTabs.routes().map(route => route.id), remoteTabs.connected(), remoteTabs.configured()]);
    if (key !== routeIds) {
      routeIds = key;
      closeStatus.hidden = true;
      remotePages = [];
      remoteSearch.value = remoteCount.textContent = "";
      return reloadRemote();
    }
    renderRemote();
  }
  async function reloadRemote() {
    if (!remoteTabs) return;
    const current = ++request;
    const routes = remoteTabs.routes();
    setup = !routes.length;
    if (setup) {
      notice = !remoteTabs.connected() ? t("Sign in and unlock Fleet to use remote tabs.", "Zaloguj się i odblokuj Flotę, żeby korzystać ze zdalnych kart.") :
        remoteTabs.configured() ? t("Enable remote tab access for this computer in Fleet.", "Włącz dostęp tego komputera do zdalnych kart we Flocie.") :
        t("Start on your computer and continue on your phone in the same live tab. Add a remote browser in Fleet.",
          "Zacznij na komputerze i kontynuuj na telefonie w tej samej otwartej karcie. Dodaj zdalną przeglądarkę we Flocie.");
      return renderRemote();
    }
    if (!remotePages.length) {
      notice = t("Loading…", "Wczytywanie…");
      renderRemote();
    }
    const results = await Promise.allSettled(routes.map(remoteTabs.load));
    if (current !== request || win.closed) return;
    remotePages = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
    remoteTabs.reconcile(remotePages);
    const failed = results.some(result => result.status === "rejected");
    setup = failed;
    notice = failed ? (remotePages.length ? t("Some browsers unavailable", "Część przeglądarek jest niedostępna") :
      t("Browser unavailable", "Przeglądarka niedostępna")) :
      remotePages.length ? "" : t("No open remote tabs", "Brak otwartych zdalnych kart");
    remoteCount.textContent = failed ? "" : String(remotePages.length);
    renderRemote();
  }
  function renderRemote() {
    const query = normalized(remoteSearch.value.trim());
    remoteSearch.hidden = !remotePages.length && !query;
    const rows = remotePages.map(page => ({ page, ...remoteTabs.describe(page) }))
      .filter(row => !query || normalized([row.title, row.detail, row.site].filter(Boolean).join(" ")).includes(query))
      .sort((a, b) => Number(b.waiting) - Number(a.waiting) || a.page.idle - b.page.idle);
    unusedPages = rows.filter(({ page, waiting }) => page.canCloseUnused === true && !waiting).map(({ page }) => page);
    remoteClose.hidden = !unusedPages.length;
    if (unusedPages.length) {
      const label = t("Close unused agent tabs", "Zamknij nieużywane karty agentów") + ` (${unusedPages.length})`;
      remoteClose.lastChild.textContent = label;
      remoteClose.setAttribute("aria-label", label);
      remoteClose.setAttribute("tooltiptext", label);
    }
    const key = JSON.stringify([rows.map(({ page, ...row }) => [page.remote, page.environmentId, row]), notice, setup]);
    if (rendered === key) return;
    rendered = key;
    const nodes = rows.map(({ page, title, detail, locked, waiting }) => {
      const row = button("remote-page", locked ? "lock" : "globe", title + " · " + detail, async () => {
        if (row.disabled) return;
        row.disabled = true;
        try { await remoteTabs.open(page); }
        catch {
          if (!row.isConnected) return;
          notice = t("Tab unavailable. Refresh the list.", "Karta niedostępna. Odśwież listę.");
          renderRemote();
        } finally { row.disabled = false; }
      });
      row.toggleAttribute("data-waiting", waiting);
      row.append(element("span", "", element("span", "", title), element("small", "", detail)));
      return row;
    });
    if (notice || !rows.length) {
      const message = element("div", "remote-notice", notice || t("No matching tabs", "Brak pasujących kart"));
      message.setAttribute("role", "status");
      nodes.push(message);
    }
    if (setup) nodes.push(button("remote-action", "globe", t("Open Fleet", "Otwórz Flotę"), remoteTabs.setup, true));
    else if (!remotePages.length && remoteCount.textContent === "0") nodes.push(button("remote-action", "plus",
      t("New remote tab", "Nowa zdalna karta"), () => remoteNew.click(), true));
    remoteList.replaceChildren(...nodes);
  }
  updateRemote();
  win.addEventListener("NostrekaFilesChanged", updateRemote);
  win.addEventListener("NostrekaBrowserChanged", reloadRemote);

  const jumpNote = element("div");
  jumpNote.id = "nostreka-jump-note";
  jumpNote.setAttribute("role", "status");
  area.append(jumpNote);
  const door = element("div", "", element("div", "sky", tetButton, spacesButton),
    element("div", "threadbar", toggle, clearThreads, find));
  door.id = "nostreka-conversations";
  door.setAttribute("skipintoolbarset", "true");
  for (const type of ["mousedown", "click", "dblclick"]) door.addEventListener(type, e => e.stopPropagation());
  function disclosure(parent, count, restoredEnded) {
    const content = parent.querySelector(".tab-content");
    if (!content) return;
    const ended = parent.getAttribute("nostreka-finished-count") || restoredEnded;
    const folded = parent.hasAttribute("nostreka-folded");
    const shown = parent.hasAttribute("nostreka-show-ended");
    if (folded && count) parent.setAttribute("nostreka-count", count);
    else parent.removeAttribute("nostreka-count");
    function control(name, symbol, label, active, toggle, visible) {
      let buttonNode = content.querySelector("." + name);
      if (!visible) {
        buttonNode?.remove();
        return;
      }
      if (!buttonNode) {
        buttonNode = button(name, symbol, label, event => {
          event.stopPropagation();
          parent.toggleAttribute(toggle);
          if (!parent.hasAttribute("nostreka-folded")) expand(parent, toggle === "nostreka-show-ended");
        });
        for (const type of ["pointerdown", "mousedown", "mouseup", "dblclick", "keydown", "keyup"]) {
          buttonNode.addEventListener(type, event => {
            event.stopPropagation();
            if (type === "mousedown") event.preventDefault();
          });
        }
        if (symbol === "disclosure") content.prepend(buttonNode);
        else {
          buttonNode.append(element("span"));
          content.querySelector(".tab-label-container").after(buttonNode);
        }
      }
      if (symbol === "finished" && buttonNode.lastChild.textContent !== ended) buttonNode.lastChild.textContent = ended;
      buttonNode.setAttribute("aria-expanded", active);
      buttonNode.setAttribute("aria-label", label);
      buttonNode.setAttribute("tooltiptext", label);
    }
    control("nostreka-fold", "disclosure",
      folded ? (pl ? "Rozwiń wątek" : "Expand thread") : (pl ? "Zwiń wątek" : "Collapse thread"),
      !folded, "nostreka-folded", count || ended);
    control("nostreka-finished", "finished", (pl ? "Zakończone" : "Finished") + " · " + ended,
      shown, "nostreka-show-ended", ended && !folded);
  }
  const foldedSpaces = new Set();
  const headNodes = new Map();
  const groupsBox = element("div", "nostreka-space-groups");
  groupsBox.id = "nostreka-space-groups";
  for (const type of ["mousedown", "click", "dblclick"]) groupsBox.addEventListener(type, e => e.stopPropagation());
  const gapNode = element("div", "nostreka-space-gap");
  gapNode.setAttribute("role", "separator");

  function notify(text, anchor = toggle, duration = 5000, undo) {
    const top = anchor?.isConnected ? anchor.getBoundingClientRect().top : toggle.getBoundingClientRect().top;
    jumpNote.style.top = Math.max(8, top - area.getBoundingClientRect().top) + "px";
    jumpNote.textContent = text;
    if (undo) {
      const button = element("button", "", pl ? "Cofnij" : "Undo");
      button.type = "button";
      button.addEventListener("click", () => {
        jumpNote.textContent = "";
        undo();
      });
      jumpNote.append(button);
    }
    win.clearTimeout(noteTimer);
    noteTimer = win.setTimeout(() => { jumpNote.textContent = ""; }, duration);
  }

  function setSpaceHidden(row, hidden, hiddenNodes) {
    let changed = false;
    for (const node of row.matches?.("tab-group[split-view-group]") ? [row, ...row.querySelectorAll(".tabbrowser-tab")] : [row]) {
      if (hidden) hiddenNodes?.add(node);
      if (node.hasAttribute("nostreka-space-hidden") !== hidden) {
        node.toggleAttribute("nostreka-space-hidden", hidden);
        changed = true;
      }
    }
    return changed;
  }

  function ensureHead(spaceItem) {
    let entry = headNodes.get(spaceItem.id);
    if (!entry) {
      const fold = button("fold", "disclosure", "", () => {
        if (foldedSpaces.has(spaceItem.id)) foldedSpaces.delete(spaceItem.id);
        else foldedSpaces.add(spaceItem.id);
        layout();
      });
      const name = element("button", "name");
      name.type = "button";
      name.addEventListener("click", event => { try { openSpace?.(spaceItem.id, event.metaKey || event.ctrlKey); } catch { onError(); } });
      const sum = element("span", "sum");
      const plus = button("plus", "plus", "", () => start(spaceItem.id));
      const node = element("div", "nostreka-space-head", fold, name, sum, plus);
      node.dataset.spaceId = node.dataset.spaceDrop = spaceItem.id;
      entry = { node, fold, name, sum, plus };
      headNodes.set(spaceItem.id, entry);
    }
    return entry;
  }

  let strip;
  let ordered = new Set();
  let activeSpace = null;
  function updateActiveHead(next = selectedSpaceMode?.() ?? null) {
    if (next === activeSpace) return;
    activeSpace = next;
    for (const [id, entry] of headNodes) entry.node.classList.toggle("active", id === activeSpace);
    markSpaces();
  }
  // A Space without a heading here is found under Spaces.
  const markSpaces = () => spacesButton.classList.toggle("active", activeSpace !== null && !headNodes.get(activeSpace)?.node.isConnected);
  function layout() {
    updateOffline(toggle, strip, title);
    const availableSpaces = groupSpaces?.() ?? [];
    const { pinned, groups, singles, unbound, spaceOfRow, showPinnedSpace, showSingleSpace } = strip
      ? threadRows(strip, parentOf, disclosure, { spaces: availableSpaces, spaceOfTab })
      : { pinned: [], groups: [], singles: [], unbound: [], spaceOfRow: new Map(), showPinnedSpace: () => false, showSingleSpace: false };
    const groupIds = new Set(groups.map(g => g.space.id));
    for (const id of [...foldedSpaces]) if (!groupIds.has(id)) foldedSpaces.delete(id);
    activeSpace = selectedSpaceMode?.() ?? null;
    const slots = [], rows = new Set(), rowMeta = new Map(), hiddenNodes = new Set();
    const pushFamily = (family, showSpace, hidden) => {
      for (const r of [family.row, ...family.rows, ...family.ended]) {
        if (rows.has(r)) continue;
        rows.add(r);
        slots.push({ kind: "row", row: r });
        rowMeta.set(r, { hidden });
      }
      Object.assign(rowMeta.get(family.row), { parent: family.parent, showSpace });
    };
    for (const family of pinned) pushFamily(family, showPinnedSpace(family), false);
    groups.forEach(({ space: spaceItem, rows: families }, idx) => {
      const shut = foldedSpaces.has(spaceItem.id);
      slots.push({ kind: "head", space: spaceItem, families, shut, first: pinned.length === 0 && idx === 0 });
      for (const family of families) pushFamily(family, false, shut);
    });
    if (groups.length && singles.length) slots.push({ kind: "gap" });
    for (const family of singles) pushFamily(family, showSingleSpace && !!spaceOfRow.get(family), false);
    for (const r of unbound) {
      if (rows.has(r)) continue;
      rows.add(r);
      slots.push({ kind: "row", row: r });
      rowMeta.set(r, { hidden: false });
    }
    let order = -3 - slots.length; // Leave room for Remote tabs, Tabs and New Tab.
    let changed = false;
    const desiredBoxChildren = [];
    for (const slot of slots) {
      const value = String(order++);
      if (slot.kind === "head") {
        const { space: spaceItem, families, shut, first } = slot;
        const entry = ensureHead(spaceItem);
        const foldLabel = t(shut ? "Expand " : "Collapse ", shut ? "Rozwiń " : "Zwiń ") + spaceItem.name;
        const newLabel = t("New thread · ", "Nowy wątek · ") + spaceItem.name;
        entry.node.style.order = value;
        entry.node.toggleAttribute("data-first", first);
        entry.node.classList.toggle("active", activeSpace === spaceItem.id);
        entry.fold.setAttribute("aria-expanded", String(!shut));
        entry.fold.setAttribute("aria-label", foldLabel);
        entry.fold.setAttribute("tooltiptext", foldLabel);
        const label = spaceLabel(spaceItem, t);
        if (entry.name.textContent !== label) entry.name.textContent = label;
        entry.name.setAttribute("tooltiptext", label);
        entry.sum.hidden = !shut;
        if (shut) {
          const { waiting: w, text } = spaceFoldSummary(families, f => f.waiting, t);
          if (entry.sum.textContent !== text) entry.sum.textContent = text;
          entry.sum.classList.toggle("ask", w > 0);
        }
        entry.plus.setAttribute("aria-label", newLabel);
        entry.plus.setAttribute("tooltiptext", newLabel);
        desiredBoxChildren.push(entry.node);
        continue;
      }
      if (slot.kind === "gap") {
        gapNode.style.order = value;
        desiredBoxChildren.push(gapNode);
        continue;
      }
      const { row } = slot;
      const meta = rowMeta.get(row);
      if (row.style.getPropertyValue("--nostreka-thread-order") !== value) {
        row.style.setProperty("--nostreka-thread-order", value);
        row.setAttribute("nostreka-thread-row", "");
        changed = true;
      }
      if (setSpaceHidden(row, meta.hidden, hiddenNodes)) changed = true;
      if (meta.parent && meta.parent.hasAttribute("nostreka-show-space") !== meta.showSpace) {
        meta.parent.toggleAttribute("nostreka-show-space", meta.showSpace);
        syncTooltip?.(meta.parent);
      }
    }
    for (const [id, entry] of headNodes) if (!groupIds.has(id)) { entry.node.remove(); headNodes.delete(id); }
    const currentChildren = [...groupsBox.children];
    if (currentChildren.length !== desiredBoxChildren.length || desiredBoxChildren.some((n, i) => currentChildren[i] !== n)) {
      groupsBox.replaceChildren(...desiredBoxChildren);
    }
    markSpaces();
    for (const row of ordered) {
      if (rows.has(row)) continue;
      row.style.removeProperty("--nostreka-thread-order");
      row.removeAttribute("nostreka-thread-row");
      row.removeAttribute("nostreka-family");
      row.removeAttribute("nostreka-family-end");
      row.removeAttribute("nostreka-nested");
      if (!hiddenNodes.has(row) && setSpaceHidden(row, false)) changed = true;
      if (row.hasAttribute("nostreka-show-space")) {
        row.removeAttribute("nostreka-show-space");
        syncTooltip?.(row);
      }
      changed = true;
    }
    // Clear stale hidden marks left on ordinary tabs after dissolving a folded split view or reparenting.
    for (const container of [strip, workspaces.pinnedTabsContainer]) {
      for (const node of container?.querySelectorAll("[nostreka-space-hidden]") || []) {
        if (hiddenNodes.has(node)) continue;
        node.removeAttribute("nostreka-space-hidden");
        changed = true;
      }
    }
    ordered = rows;
    if (changed) win.gBrowser.tabContainer._invalidateCachedVisibleTabs();
    if (!strip) return;
    updateClear();
    if (rows.size) strip.setAttribute("nostreka-tabs-label", pl ? "Karty" : "Tabs");
    else strip.removeAttribute("nostreka-tabs-label");
  }
  function updateClear() {
    clearThreads.hidden = !candidates().length;
    clearPages.hidden = !workspaces.closableTabs.length;
  }
  const selectionChangesLayout = tab => !!(tab && (
    tab.hasAttribute("nostreka-fold-hidden") ||
    tab.hasAttribute("nostreka-space-hidden") ||
    rowOf(tab).hasAttribute("nostreka-space-hidden")
  ));
  win.addEventListener("TabSelect", event => {
    if (selectionChangesLayout(event.target) || selectionChangesLayout(event.detail?.previousTab)) {
      layout();
      win.gBrowser.tabContainer._invalidateCachedVisibleTabs();
    } else {
      updateClear();
      updateActiveHead();
    }
  });
  door.addEventListener("mouseenter", updateClear);
  tabbar.addEventListener("mouseenter", updateClear);
  win.addEventListener("NostrekaFilesChanged", () => {
    if (strip) layout();
    else updateClear();
  });

  // Dragging a thread onto a Space heading or onto a target chip in the drag tray moves it.
  let draggedTab = null;
  // What the dragged thread's move to each Space it passed over changes, and which of it the person has seen.
  let looks = new Map();
  let tray = null;
  let dropTarget = null;
  let trayTimer = null;
  function clearDrop() {
    dropTarget?.classList.remove("drop");
    dropTarget = null;
  }
  function endDrag() {
    win.clearTimeout(trayTimer);
    trayTimer = null;
    clearDrop();
    tray?.remove();
    tray = null;
    draggedTab = null;
    looks = new Map();
  }
  const dropHint = pl ? "Upuść na Space" : "Drop on a Space";
  function openTray(...chips) {
    const hostBox = doc.getElementById("TabsToolbar") || doc.getElementById("navigator-toolbox");
    if (!hostBox) return;
    tray?.remove();
    tray = element("div", "nostreka-space-tray", element("small", "", dropHint), element("div", "", ...chips));
    hostBox.append(tray);
  }
  async function showReach(tab, target) {
    const spaceId = target.dataset.spaceDrop, seen = looks;
    if (tray) tray.firstElementChild.textContent = dropHint;
    if (!seen.has(spaceId)) seen.set(spaceId, Promise.resolve(previewTabMove?.(tab, spaceId)).catch(() => {}));
    const look = await seen.get(spaceId);
    if (!look || seen !== looks || dropTarget !== target) return;
    if (look.lines.length) {
      if (!tray) openTray();
      if (tray) tray.firstElementChild.textContent = look.lines.join(" · ");
    }
    look.shown = !look.lines.length || !!tray;
  }
  async function dropTab(tab, spaceId, anchor, looked) {
    const say = text => notify(text, anchor);
    const look = await looked;
    const show = moved => {
      if (!moved) return;
      foldedSpaces.delete(spaceId);
      layout();
      if (moved.note) notify(moved.note, anchor, moved.undo ? 10_000 : undefined,
        moved.undo && (() => moved.undo(say).then(show).catch(() => onError())));
    };
    show(await moveTabToSpace?.(tab, spaceId, say, look?.shown ? look.plan : undefined));
  }
  function showTray(tab) {
    if (draggedTab !== tab || doc.documentElement.getAttribute("zen-sidebar-expanded") !== "true") return;
    // An archived Space stays out of this quick choice. “Move to…” offers it.
    const availableSpaces = (groupSpaces ? groupSpaces() : []).filter(s => !s.archived);
    const currentSpace = spaceOfTab?.(tab);
    const rest = availableSpaces.filter(s => !headNodes.has(s.id) && s.id !== currentSpace);
    if (!rest.length) return;
    const chips = rest.map(s => {
      const chip = element("span", "", s.name);
      chip.dataset.spaceDrop = s.id;
      return chip;
    });
    openTray(...chips);
  }
  function onDragStart(event) {
    endDrag();
    // A press on a row's button that slips starts no drag, so nothing would tell that it is over.
    if (event.target?.closest?.(".tab-close-button, .tab-reset-button")) return;
    const tab = event.target?.closest?.(".tabbrowser-tab[nostreka-thread]");
    if (!tab || tab.hasAttribute("nostreka-tet") || tab.multiselected) return;
    if ((groupSpaces?.() ?? []).length < 2) return;
    draggedTab = tab;
    win.clearTimeout(trayTimer);
    trayTimer = win.setTimeout(() => showTray(tab), 0);
  }
  function onSpaceDrag(event) {
    if (!draggedTab) return;
    const dt = event.dataTransfer;
    if (dt?.mozItemCount && dt.mozTypesAt(0)[0] !== "application/x-moz-tabbrowser-tab") return;
    const target = event.target?.closest?.("[data-space-drop]");
    if (!target) {
      clearDrop();
      return;
    }
    const targetId = target.dataset.spaceDrop;
    const currentSpace = spaceOfTab?.(draggedTab);
    if (!(groupSpaces?.() ?? []).some(s => s.id === targetId) || targetId === currentSpace) {
      clearDrop();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (dt) dt.dropEffect = "move";
    win.gBrowser.tabContainer.tabDragAndDrop.clearDragOverVisuals();
    if (event.type === "dragover") {
      if (dropTarget !== target) {
        clearDrop();
        dropTarget = target;
        target.classList.add("drop");
        void showReach(draggedTab, target);
      }
      return;
    }
    const tab = draggedTab, looked = looks.get(targetId);
    const anchor = target.isConnected && !tray?.contains(target) ? target : toggle;
    endDrag();
    dropTab(tab, targetId, anchor, looked).catch(() => onError());
  }
  win.gBrowser.tabContainer.addEventListener("dragstart", onDragStart, true);
  win.addEventListener("dragover", onSpaceDrag, true);
  win.addEventListener("drop", onSpaceDrag, true);
  win.addEventListener("dragend", endDrag, true);
  // The end gets lost when the row leaves the list meanwhile. The mouse only moves like this once the drag is over.
  win.addEventListener("mousemove", event => { if (draggedTab && !event.buttons) endDrag(); }, true);
  const observer = new win.MutationObserver(records => {
    if (records.some(({ target }) => target === strip || target.matches(
      ".tabbrowser-tab, tab-group, .tab-group-container"
    ))) layout();
    if (records.some(record => ["nostreka-collapsed", "nostreka-fold-hidden", "zen-sidebar-expanded"].includes(record.attributeName)))
      win.gBrowser.tabContainer._invalidateCachedVisibleTabs();
  });
  // Keep the native unload target under the pointer until it leaves the row.
  // Otherwise the second click of a double click would delete the pin.
  win.gBrowser.tabContainer.addEventListener("click", event => {
    if (event.button || !event.target.matches(".tab-reset-button")) return;
    const tab = event.target.closest(".tabbrowser-tab[pinned]:not([zen-essential])");
    if (!tab || !doc.documentElement.matches("[zen-sidebar-expanded=true]")) return;
    if (tab.hasAttribute("nostreka-unloading")) {
      event.stopImmediatePropagation();
      return;
    }
    tab.setAttribute("nostreka-unloading", "");
    tab.addEventListener("mouseleave", () => tab.removeAttribute("nostreka-unloading"), { once: true });
  }, true);
  function countFolders(records) {
    if (records && !records.some(({ target }) => target.matches(".zen-workspace-pinned-tabs-section, .tab-group-container"))) return;
    for (const folder of workspaces.pinnedTabsContainer.querySelectorAll("zen-folder")) {
      const count = folder.querySelectorAll("tab:not([zen-empty-tab], [closing], [zen-glance-tab])").length;
      const label = folder.querySelector(".tab-group-label-container");
      label.setAttribute("nostreka-count", count);
      label.toggleAttribute("nostreka-live", !!folder.isLiveFolder);
    }
  }
  const folders = new win.MutationObserver(countFolders);
  function place() {
    const next = workspaces.activeWorkspaceElement?.tabsContainer;
    if (strip === next && door.nextElementSibling === next && groupsBox.previousElementSibling === next) return;
    observer.disconnect();
    folders.disconnect();
    strip?.removeAttribute("nostreka-tabs-label");
    strip = next;
    if (strip) {
      strip.parentElement.before(starters);
      strip.before(door);
      strip.after(groupsBox);
      groupsBox.after(remoteBox);
      observer.observe(doc.documentElement, { attributeFilter: ["zen-sidebar-expanded"] });
      folders.observe(workspaces.pinnedTabsContainer, { subtree: true, childList: true });
      countFolders();
      strip.querySelector("#tabbrowser-arrowscrollbox-periphery").prepend(tabbar);
      observer.observe(strip, {
        subtree: true, childList: true,
        attributeFilter: ["nostreka-thread", "nostreka-helper", "nostreka-child", "nostreka-thread-tab", "nostreka-separate", "nostreka-collapsed",
          "nostreka-folded", "nostreka-fold-hidden", "nostreka-show-ended", "nostreka-ended", "nostreka-finished-count", "nostreka-has-tabs",
          "nostreka-status", "nostreka-pinned", "nostreka-unread", "nostreka-space-id", "nostreka-space-name",
          "pictureinpicture", "soundplaying", "sharing", "multiselected", "nostreka-offline-host", "hidden", "closing", "split-view", "split-view-group"],
      });
    } else {
      starters.remove();
      door.remove();
      groupsBox.remove();
      remoteBox.remove();
    }
    layout();
    for (const tab of strip?.querySelectorAll(".tabbrowser-tab[nostreka-thread]") || []) expand(tab);
  }
  place();
  workspaces.addChangeListeners(place);
  win.addEventListener("ZenWorkspacesUIUpdate", place);
  win.addEventListener("NostrekaBrowserChildrenChanged", layout);

  const input = element("input");
  input.type = "search";
  input.maxLength = 200;
  input.placeholder = pl ? "Szukaj w wątkach i wiadomościach" : "Search threads and messages";
  input.setAttribute("aria-label", input.placeholder);
  const select = element("select");
  select.setAttribute("aria-label", "Space");
  const heading = element("h1", "", title);
  const choicesBox = element("div", "space-choices");
  choicesBox.hidden = true;
  const filterToggle = button("", "filter", filterLabel, () => showChoices(choicesBox.hidden));
  const newThread = button("compose", "plus", compose, () => picking ? choose() : start(), true);
  const header = element("div", "sheet-header", heading, select, filterToggle, newThread,
    button("", "close", pl ? "Zamknij" : "Close", () => hide()));
  const excerpt = element("bdi", "clip");
  const beside = element("input");
  beside.type = "checkbox";
  const selection = element("div", "selection", excerpt,
    element("label", "", beside, pl ? "Otwórz obok strony" : "Open beside the page"));
  selection.hidden = true;
  const top = element("div", "sheet-top", header, choicesBox, selection, element("label", "sheet-query", icon("search"), input));
  const list = element("div", "sheet-rows");
  const announcement = element("div", "announcement");
  announcement.setAttribute("role", "status");
  const sheet = element("section", "sheet", top, list, announcement);
  sheet.setAttribute("role", "dialog");
  heading.id = "nostreka-recent-title";
  sheet.setAttribute("aria-labelledby", heading.id);
  const shade = element("div", "", sheet);
  shade.id = "nostreka-recent";
  shade.hidden = true;
  area.append(shade);
  toggle.setAttribute("aria-controls", shade.id);
  toggle.setAttribute("aria-expanded", "false");
  let picking, sharing;
  // What the agents said is read only for the rows on screen, and kept for the next time the list opens.
  const lines = threadLines(peek, () => { if (!shade.hidden) draw(); }, () => shade.hidden);
  const lineRows = new Map(), onScreen = new Map();
  const sight = new win.IntersectionObserver(changes => {
    for (const { target, isIntersecting } of changes) {
      if (isIntersecting) onScreen.set(target, lineRows.get(target));
      else onScreen.delete(target);
    }
    lines.sync([...onScreen.values()], true);
  }, { root: list });
  function forgetRows() {
    sight.disconnect();
    lineRows.clear();
    onScreen.clear();
  }
  let generation = 0, timer, meaningTimer, update, results, alike, index, active, limit;
  let previous, byThread, formats;

  function hide(restore = true) {
    if (shade.hidden) return;
    generation++;
    win.clearTimeout(timer);
    win.clearTimeout(meaningTimer);
    win.clearTimeout(update);
    update = null;
    shade.hidden = true;
    waiting = false;
    selectedActions.clear();
    showChoices(false);
    picking = sharing = undefined;
    selection.hidden = true;
    excerpt.textContent = "";
    newThread.hidden = false;
    heading.textContent = title;
    toggle.setAttribute("aria-expanded", "false");
    input.value = "";
    forgetRows();
    list.replaceChildren();
    announcement.textContent = "";
    results = alike = index = byThread = active = undefined;
    if (restore) (previous?.isConnected ? previous : toggle).focus({ preventScroll: true });
    previous = null;
  }

  function start(id) {
    hide(false);
    create(id).catch(onError);
  }

  function marker(space) {
    const label = element("span", "space-marker clip", spaceLabel(space, t));
    label.style.setProperty("--hue", space.hue ?? 215);
    return label;
  }

  function showChoices(show) {
    choicesBox.hidden = !show;
    filterToggle.setAttribute("aria-expanded", show);
    if (!show) return choicesBox.replaceChildren();
    const asks = element("input");
    asks.type = "checkbox";
    asks.checked = waiting;
    asks.onchange = () => {
      waiting = asks.checked;
      refresh();
    };
    const top = spaces().filter(s => !s.parentId);
    choicesBox.replaceChildren(element("label", "", asks, labels.waiting), ...top.length < 2 ? [] : top.sort((a, b) => !!a.archived - !!b.archived).map(space => {
      const check = element("input");
      check.type = "checkbox";
      check.checked = selected.has(space.id);
      check.onchange = () => {
        if (check.checked) selected.add(space.id);
        else selected.delete(space.id);
        refresh();
      };
      return element("label", "", check, marker(space));
    }));
    asks.focus();
  }

  function show(id = space()) {
    previous = doc.activeElement;
    shade.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    refresh(id);
    lines.refresh();
    wake().catch(() => {});
    input.focus({ preventScroll: true });
  }

  let expiryTimer, tasksMissing;
  function updateCount() {
    if (!waiting) selectedActions.clear();
    const { rows, partial } = waitingRows(selectedActions);
    win.clearTimeout(expiryTimer);
    tasksMissing = partial;
    expiryTimer = waitingCount(rows, win, () => {
      shade.hidden ? updateCount() : refresh(select.value, true);
      expired();
    }).timer;
    // Tet's own question belongs to the conversation with Tet, not to a Space.
    const count = Object.values(waitingBySpace(spaces(), rows.filter(row => !row.tet))).reduce((sum, n) => sum + n, 0);
    const label = count ? t(`Spaces · ${count} waiting for you`, `Spaces · czeka na Ciebie: ${count}`) : "Spaces";
    spacesCount.hidden = !count;
    spacesCount.textContent = count > 99 ? "99+" : String(count);
    spacesButton.setAttribute("aria-label", label);
    shortcutTooltip(spacesButton, count ? "nostreka-next-waiting" : null, label);
    return rows;
  }
  updateCount();

  // Each press goes one further down the list that Waiting for you shows, and from its end to the top.
  let jumped, noteTimer;
  async function nextWaiting() {
    const rows = waitingRows(new Set()).rows.sort(newestFirst)
      .filter(({ action }) => !action || Date.parse(action.expiresAt) > Date.now());
    if (!rows.length) {
      notify(emptyNote("", true), toggle, 4000);
      return;
    }
    const keyFor = row => JSON.stringify([row.action?.id, row.refs[0], row.issue, row.spaceId, row.title]);
    const { environmentId, threadId } = selectedView();
    let at = -1;
    if (jumped?.tab !== win.gBrowser.selectedTab) {
      at = rows.findIndex(({ refs }) => refs.some(ref => threadId && ref.threadId === threadId && ref.environmentId === environmentId));
    }
    if (at < 0 && jumped) {
      at = rows.findIndex(row => keyFor(row) === jumped.key);
      // An answered thread leaves the list, and the one after it takes its place.
      if (at < 0) at = jumped.position - 1;
    }
    const position = (at + 1) % rows.length;
    const row = rows[position];
    const jump = jumped = { key: keyFor(row), position };
    hide(false);
    jumpNote.textContent = "";
    // An approval whose thread is out of reach can still be answered in the list.
    if (!row.open) {
      selected.clear();
      waiting = true;
      return show();
    }
    try { await row.open(); } catch { onError(); }
    jump.tab = win.gBrowser.selectedTab;
  }

  function refresh(id = select.value, preserve = false) {
    const pending = updateCount();
    const all = spaces();
    const choices = all.length ? all.filter(s => !s.parentId).sort((a, b) => !!a.archived - !!b.archived)
      .map(s => ({ id: s.id, name: spaceLabel(s, t) })) : [{ id: "personal", name: "Personal" }];
    if (sharing && choices.length > 1) choices.unshift({ id: "", name: pl ? "Wszystkie Spaces" : "All Spaces" });
    const byId = new Map(all.map(space => [space.id, space]));
    // A project that moved into a Space is no longer a choice.
    for (const id of selected) if (!byId.has(id) || byId.get(id).parentId) selected.delete(id);
    const filtered = selected.size + waiting || "";
    const label = filtered ? filterLabel + " · " + filtered : filterLabel;
    filterToggle.replaceChildren(icon("filter"), filtered);
    filterToggle.setAttribute("aria-label", label);
    filterToggle.setAttribute("tooltiptext", label);
    filterToggle.setAttribute("aria-pressed", !!filtered);
    filterToggle.hidden = !!picking;
    if (filterToggle.hidden) showChoices(false);
    if (select.length !== choices.length || choices.some((s, i) =>
        select.options[i].value !== s.id || select.options[i].textContent !== s.name)) {
      select.replaceChildren(...choices.map(s => {
        const o = element("option", "", s.name);
        o.value = s.id;
        return o;
      }));
    }
    select.hidden = !picking || choices.length < 2;
    if (choices.some(s => s.id === id)) select.value = id;
    if (sharing) {
      const scope = select.value || undefined;
      index = entries(scope, scope).filter(row => !row.tet && row.refs[0]?.source === "seszat" &&
        (!all.length || byId.has(row.spaceId)));
    } else if (picking) index = entries(select.value, select.value).filter(row =>
      row.status !== "offline" && (row.tet || row.refs[0]?.source === "seszat"));
    else {
      const holder = id => byId.get(id)?.parentId ?? id;
      index = waiting ? pending : entries(undefined, select.value).filter(row => !all.length || byId.has(row.spaceId));
      if (selected.size) index = index.filter(row => selected.has(holder(row.spaceId)));
    }
    index.sort((a, b) => {
      if (picking && a.tet !== b.tet) return a.tet ? -1 : 1;
      return newestFirst(a, b);
    });
    const current = new Map();
    for (const row of index) {
      row.space = byId.get(row.spaceId);
      row.searchTitle = normalized(row.title || compose);
      if (sharing) row.searchSource = normalized([row.source, row.space?.name].join(" "));
      row.searchDraft = normalized(row.draft || "");
      row.searchPreview = normalized(row.need || row.preview || "");
      for (const ref of row.refs) current.set(keyOf(ref), row);
      if (row.tet) current.set("tet", row);
    }
    // Revoke pending and displayed passages if a thread or the contact disappears.
    if (preserve && byThread) {
      for (const key of byThread.keys()) {
        if (!current.has(key)) { preserve = false; break; }
      }
    }
    byThread = current;
    if (preserve && select.value === id) draw();
    else filter();
  }

  function filter() {
    win.clearTimeout(timer);
    win.clearTimeout(meaningTimer);
    const query = input.value.trim();
    const current = ++generation;
    active = -1;
    limit = 80;
    results = alike = null;
    list.scrollTop = 0;
    draw();
    if (query.length < 2) return;
    // The person searches every Space, unless the picker shows just one.
    const scope = picking && select.value || undefined;
    timer = win.setTimeout(async () => {
      for (const wait of [false, true]) {
        try {
          const { hits, partial, truncated, missed } = await search(scope, query, wait);
          if (generation !== current) return;
          results = { hits, partial, truncated, missed, waiting: !wait && partial };
        } catch {
          if (generation !== current) return;
          results = { ...results, partial: true, waiting: false };
        }
        draw();
        if (!results.waiting) return;
      }
    }, 240);
    if (query.length < 3) return;
    meaningTimer = win.setTimeout(async () => {
      try {
        const { refs } = await similar(scope, query);
        if (generation !== current) return;
        alike = refs;
        draw();
      } catch { /* Tet is offline, older or still indexing. Word matches stand on their own. */ }
    }, 700);
  }

  function highlight(node, text, query, searchText) {
    const at = query && (searchText ?? normalized(text)).indexOf(query);
    if (!query || at < 0) { node.textContent = text; return; }
    const start = node.classList.contains("sheet-title") ? 0 : Math.max(0, at - 24);
    node.append((start ? "…" : "") + text.slice(start, at), element("mark", "", text.slice(at, at + query.length)),
      text.slice(at + query.length));
  }

  function* matches(query) {
    const seen = new Set();
    const matched = new Set();
    const messages = [];
    const terms = searchTerms(query);
    for (const hit of results?.hits || []) {
      const { ref } = hit;
      const key = keyOf(ref, ref.messageId);
      if (!ref.messageId || seen.has(key)) continue;
      // Only a scoped contact hit can use the Tet row without a local ref.
      const row = byThread.get(ref.source === "tet" && hit.contact ? "tet" : keyOf(ref));
      if (!row || (hit.contact && !row.tet)) continue;
      seen.add(key);
      matched.add(row);
      messages.push({ row, hit, key });
    }
    for (const row of index) {
      if (!query && (row.scheduledInBackground || (!picking && !waiting && row.hiddenHelper))) continue;
      const byTitle = query && terms.every(term => row.searchTitle.includes(term) || row.searchSource?.includes(term));
      const draft = (!query || byTitle || row.searchDraft.includes(query)) && row.draft;
      if (query && !byTitle && !draft && (matched.has(row) || !row.searchPreview.includes(query))) continue;
      matched.add(row);
      yield { row, draft };
    }
    yield* messages;
    let left = 5;
    for (const ref of alike || []) {
      const row = byThread.get(keyOf(ref));
      if (!row || row.tet || row.hiddenHelper || matched.has(row)) continue;
      matched.add(row);
      yield { row, ref };
      if (!--left) return;
    }
  }

  function emptyNote(query, waitingOnly = waiting) {
    const { loading, offline } = sources();
    if (loading) return pl ? "Wczytuję wątki…" : "Loading threads…";
    if (query) return !waitingOnly ? (pl ? "Brak wątków" : "No threads") :
      pl ? "Brak wyników wśród czekających na Ciebie" : "No matches in Waiting for you";
    const note = waitingOnly ? (pl ? "Nic na Ciebie nie czeka" : "Nothing is waiting for you") : (pl ? "Brak wątków" : "No threads");
    return note + (offline.length ? ". Offline: " + offline.join(", ") : "");
  }

  function draw() {
    const query = normalized(input.value.trim());
    formats ??= {
      clock: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
      date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }),
      month: new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }),
    };
    const when = calendar(formats, pl);
    const items = doc.createDocumentFragment();
    forgetRows();
    const pointed = list.querySelector(".pointed")?.dataset.key;
    const focused = list.contains(doc.activeElement) && doc.activeElement.dataset.key;
    let day, count = 0, found = false;
    for (const { row, hit, key, draft, ref } of matches(query)) {
      // Tet is always listed, so without a query it does not count as a thread.
      found ||= !row.tet || !!query || waiting;
      if (++count > limit) {
        const more = element("button", "sheet-more", pl ? "Pokaż więcej" : "Show more");
        more.onclick = () => { limit += 80; draw(); list.querySelectorAll(".sheet-row")[limit - 80]?.focus(); };
        items.append(more);
        break;
      }
      const [group, time] = hit ? [pl ? "Wiadomości" : "Messages", ""] :
        ref ? [pl ? "Podobne tematycznie" : "Similar in meaning", when(row.time)[1]] :
        query ? [title, when(row.time)[1]] : !row.time && !row.draft ? [pl ? "Pozostałe" : "Other", ""] : when(row.time);
      if (!(picking && row.tet) && day !== group) items.append(element("h2", "", day = group));
      if (row.action) {
        const link = element("button", "sheet-row", row.open ? row.title || (pl ? "Otwórz wątek" : "Open thread") :
          pl ? "Wątek niedostępny" : "Thread unavailable");
        if (row.space) link.append(marker(row.space));
        link.dataset.key = row.action.id;
        link.disabled = !row.open;
        link.onclick = async () => {
          hide(false);
          try { await row.open(); } catch { onError(); }
        };
        items.append(waitingAction(row.action, link, element, t, decide, selectedActions, onError, locale));
        continue;
      }
      const name = row.tet ? "Tet" : hit?.title || row.title || compose;
      const heading = element("span", "sheet-title clip");
      highlight(heading, name, query, hit || row.tet ? undefined : row.searchTitle);
      const line = element("span", "sheet-line", heading, element("time", "", time));
      if ((!picking || sharing) && row.space) heading.after(marker(row.space));
      const glyph = element("span", "glyph " + (row.tet ? "tet" : row.status || ""));
      if (!sharing && row.prAttention) line.append(element("span", "prefix waiting", "PR !"));
      if (!hit && row.unread) {
        const dot = element("span", "unread");
        dot.setAttribute("aria-label", pl ? "Nieprzeczytane" : "Unread");
        if (row.status === "background") glyph.append(dot);
        else line.prepend(dot);
        heading.classList.add("unread-title");
      }
      const sample = element("span", hit ? "passage" : "clip");
      const thread = !hit && !sharing && row.refs[0]?.source === "seszat" && row.refs[0];
      const said = row.need || (thread && !(query && row.searchPreview.includes(query)) && saidLine(lines.get(thread), t)) || row.preview;
      highlight(sample, hit ? hit.text : draft || said || (sharing ? "" : row.source) || "", query,
        !hit && draft ? row.searchDraft : undefined);
      const excerpt = hit ? sample : element("span", "excerpt", sample);
      const unavailable = sharing && (row.shareUnavailable || row.status === "offline");
      const state = draft ? "draft" : row.status;
      if (sharing) {
        const prefix = row.status === "offline" ? labels.offline : unavailable ? (pl ? "Niedostępny" : "Unavailable") : "";
        const source = [prefix, row.source].filter(Boolean).join(" · ");
        excerpt.prepend(element("span", "prefix", source + (sample.textContent ? " · " : "")));
      } else if (!hit && labels[state]) excerpt.prepend(element("span", "prefix " + state, labels[state]));
      if (thread && !draft && said) excerpt.append(element("span", "computer", row.source));
      if (!row.tet) glyph.append(icon(["waiting", "running", "background", "failed", "limit"].includes(row.status) ? row.status : "chat"));
      const b = element("button", "sheet-row", glyph, element("span", "words", line, excerpt));
      b.type = "button";
      b.disabled = !!unavailable;
      b.dataset.key = key || (row.refs.length ? keyOf(row.refs[0]) : row.tet ? "tet" : "draft-" + count);
      const description = row.status === "background" && !sharing && row.background || labels[row.status];
      if (description) b.setAttribute("aria-description", description);
      b.setAttribute("tooltiptext", [name, row.source, description].filter(Boolean).join(" · "));
      b.onclick = async () => {
        if (b.disabled || !list.contains(b)) return;
        if (picking) return choose(row);
        hide(false);
        try { await row.open(hit?.ref ?? ref); } catch { onError(); }
      };
      items.append(b);
      if (thread && !draft) {
        lineRows.set(b, { environmentId: thread.environmentId, threadId: thread.threadId, status: row.status, ask: row.ask, time: row.time });
        sight.observe(b);
      }
    }
    const pending = query.length >= 2 && !results;
    const note = pending ? (pl ? "Szukam w wiadomościach…" : "Searching messages…") :
      results?.waiting ? (results.missed?.length
        ? (pl ? `Czekam na: ${results.missed.join(", ")}…` : `Waiting for ${results.missed.join(", ")}…`)
        : (pl ? "Szukam dalej…" : "Still searching…")) :
      results?.partial ? (results.missed?.length
        ? (pl ? `Nie udało się przeszukać: ${results.missed.join(", ")}.` : `Couldn’t search ${results.missed.join(", ")}.`)
        : (pl ? "Część historii jest niedostępna." : "Some history is unavailable.")) :
      results?.truncated ? (pl ? "Pokazuję pierwsze 50 wyników." : "Showing the first 50 results.") :
      !found ? emptyNote(query || waiting && selected.size) :
      waiting && tasksMissing ? t("Some Kata tasks may be missing.", "Może brakować części zadań z Kata.") : "";
    if (note) items.append(element("p", "sheet-note", note));
    announcement.textContent = note || (query ? (pl ? "Wyniki" : "Results") + " " + Math.min(limit, count) : "");
    const top = list.scrollTop;
    list.replaceChildren(items);
    list.scrollTop = top;
    active = -1;
    if (pointed || focused) {
      const rows = [...list.querySelectorAll(".sheet-row:enabled")];
      if (pointed) {
        active = rows.findIndex(b => b.dataset.key === pointed);
        rows[active]?.classList.add("pointed");
      }
      if (focused) (rows.find(b => b.dataset.key === focused) || input).focus({ preventScroll: true });
    }
  }

  input.addEventListener("input", filter);
  select.addEventListener("change", () => refresh());
  input.addEventListener("keydown", e => {
    if (e.isComposing || !["Enter", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const rows = [...list.querySelectorAll(".sheet-row:enabled")];
    if (!rows.length) return;
    // Never redirect Enter from an offline first match to another thread.
    if (e.key === "Enter") return (rows[active] || list.querySelector(".sheet-row"))?.click();
    rows[active]?.classList.remove("pointed");
    const delta = e.key === "ArrowUp" ? -1 : 1;
    active = ((active < 0 && delta < 0 ? 0 : active) + delta + rows.length) % rows.length;
    rows[active].classList.add("pointed");
    announcement.textContent = rows[active].innerText;
    rows[active].scrollIntoView({ block: "nearest" });
  });
  win.addEventListener("keydown", e => {
    // On macOS the message field would take this for selecting a paragraph. Pages get the key first.
    if (matchesShortcut(e, "nostreka-next-waiting") && shortcutSpace(doc.activeElement)) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) nextWaiting();
      return;
    }
    if (shade.hidden && matchesShortcut(e, "nostreka-thread-search") &&
        !doc.documentElement.matches("[inDOMFullscreen], [customizing]")) {
      const id = shortcutSpace(doc.activeElement);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      show(id);
      return;
    }
    if (shade.hidden || e.isComposing || e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!choicesBox.hidden) {
      showChoices(false);
      filterToggle.focus();
    } else hide();
  }, true);
  win.addEventListener("mousedown", e => {
    if (!shade.hidden && !door.contains(e.target) && !sheet.contains(e.target)) hide(false);
  }, true);
  win.addEventListener("TabSelect", () => hide(false));
  win.addEventListener("unload", () => {
    request++;
    endDrag();
    observer.disconnect();
    folders.disconnect();
    workspaces.removeChangeListeners(place);
    hide(false);
  }, { once: true });
  win.addEventListener("NostrekaFilesChanged", () => {
    spacesButton.hidden = !hasHome();
    win.clearTimeout(update);
    update = win.setTimeout(() => {
      update = null;
      if (shade.hidden) updateCount();
      else refresh(select.value, true);
    }, 140);
  });

  function choose(row) {
    const pick = picking;
    const id = select.value;
    hide(!!sharing);
    pick(id, row, beside.checked).catch(onError);
  }

  function pickSelection(quote, canCreate, pick) {
    hide(false);
    picking = pick;
    heading.textContent = pl ? "Dodaj do szkicu" : "Add to draft";
    newThread.hidden = !canCreate;
    excerpt.textContent = quote.slice(0, 240);
    beside.checked = true;
    selection.hidden = false;
    show();
  }
  function pickThread(pick) {
    hide(false);
    sharing = true;
    picking = (_, row) => pick(row);
    heading.textContent = pl ? "Udostępnij wątkowi" : "Share with thread";
    newThread.hidden = true;
    show("");
  }
  return { pickSelection, pickThread, tetButton, nextWaiting };
}

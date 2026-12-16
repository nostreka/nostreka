// SPDX-License-Identifier: MPL-2.0

const icons = {
  chats: "M5 4h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-5 4V6a2 2 0 0 1 2-2ZM9 18h7l5 3V9",
  plus: "M5 12h14M12 5v14",
  close: "M6 6l12 12M18 6 6 18",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  chat: "M21 12a9 9 0 0 1-13 8l-5 1 1-5a9 9 0 1 1 17-4Z",
  running: "M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3",
  waiting: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 3v.1",
};

const normalized = s => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l");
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

const rowOf = tab => tab.closest("tab-group[split-view-group]") || tab;

// Only sort disposable navigation lists. SessionStore, Sync and tab positions
// keep the original order, including hidden tabs and whole groups.
export function sortSidebarRows(rows) {
  // Hide agent children from numeric shortcuts, scrolling and drag targets too.
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].matches("[nostreka-collapsed]:not([selected])")) rows.splice(i, 1);
  }
  const rank = item => {
    // The pinned strip includes non-tab children such as its separator.
    if (item.pinned || item.parentElement?.classList.contains("zen-workspace-pinned-tabs-section")) return -Infinity;
    return Number(rowOf(item).style.getPropertyValue("--nostreka-thread-order"));
  };
  rows.sort((a, b) => rank(a) - rank(b));
}

function threadRows(strip, browserParent) {
  const families = new Map();
  const waiting = new Set();
  const children = [];
  for (const tab of strip.querySelectorAll(".tabbrowser-tab:not([hidden],[closing])")) {
    // Follow uses a single split row. Never extract a tab from a manual folder.
    const row = rowOf(tab);
    if (row.parentElement !== strip) continue;
    if (tab.hasAttribute("nostreka-thread")) {
      families.set(row, [row]);
      if (tab.getAttribute("nostreka-status") === "waiting") waiting.add(row);
    } else children.push(tab);
  }
  if (!families.size) return new Set();
  for (const tab of children) {
    const parent = browserParent(tab);
    if (parent) families.get(rowOf(parent))?.push(rowOf(tab));
  }
  const first = [], rest = [];
  for (const [row, family] of families) {
    (waiting.has(row) ? first : rest).push(...family);
  }
  return new Set([...first, ...rest]);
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

// A plain click on a waiting thread opens the answer over the current page.
// Keep modified clicks, the tab's own controls and native drag handling intact.
export function installQuickAnswers(win, open) {
  const strip = win.gBrowser.tabContainer;
  const area = win.document.getElementById("zen-tabbox-wrapper");
  if (!area) return;
  function waiting(e) {
    if (!e.isTrusted || e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
        e.target.closest("button, toolbarbutton, .tab-close-button, .tab-audio-button, zen-workspace[locked]")) return;
    return e.target.closest('.tabbrowser-tab[nostreka-thread][nostreka-status="waiting"]:not([selected],[pinned])');
  }
  // Gecko selects on mousedown. Wait for click so a drag never opens a panel.
  strip.addEventListener("mousedown", e => {
    if (waiting(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  strip.addEventListener("click", e => {
    const tab = waiting(e);
    if (!tab) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const doc = win.document;
    const panel = doc.createXULElement("browser");
    panel.id = "nostreka-answer";
    panel.setAttribute("aria-label", tab.label);
    panel.setAttribute("type", "content");
    for (const attr of ["remote", "maychangeremoteness", "nodefaultsrc", "disableglobalhistory", "disablefullscreen"])
      panel.setAttribute(attr, "true");
    area.append(panel);
    const life = new win.AbortController();
    const { signal } = life;
    const workspace = tab.closest("zen-workspace");
    function dismiss() {
      if (signal.aborted) return;
      life.abort();
      if (doc.activeElement === panel) win.gBrowser.selectedBrowser.focus();
      panel.remove();
    }
    const check = () => {
      if (!tab.isConnected || tab.closing || tab.hidden || workspace?.locked ||
          tab.getAttribute("nostreka-status") !== "waiting")
        dismiss();
    };
    const observer = new win.MutationObserver(check);
    observer.observe(tab, { attributeFilter: ["nostreka-status", "hidden", "closing"] });
    if (workspace) observer.observe(workspace, { attributeFilter: ["locked"] });
    signal.addEventListener("abort", () => observer.disconnect());
    win.addEventListener("mousedown", event => {
      if (event.target !== panel) dismiss();
    }, { capture: true, signal });
    win.addEventListener("TabClose", event => { if (event.target === tab) dismiss(); }, { signal });
    for (const name of ["TabSelect", "unload", "fullscreen", "beforecustomization"])
      win.addEventListener(name, dismiss, { signal });
    panel.docShellIsActive = true;
    panel.focus();
    open(tab, panel, dismiss, signal);
  }, true);
}

export function installConversations(win, { locale, browserParent, space, shortcutSpace, spaces, entries, search, create, onError }) {
  const doc = win.document;
  const workspaces = win.gZenWorkspaces;
  const area = doc.getElementById("zen-tabbox-wrapper");
  if (!workspaces || !area) return;
  const pl = /^pl\b|-PL$/i.test(locale);
  const title = pl ? "Wątki" : "Threads";
  const compose = pl ? "Nowy wątek" : "New thread";
  const labels = pl ? { draft: "Szkic", waiting: "Czeka na Ciebie", running: "Pracuje", offline: "Offline" } :
    { draft: "Draft", waiting: "Waiting for you", running: "Working", offline: "Offline" };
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
  const toggle = button("", "chats", title, () => shade.hidden ? show() : hide(), true);
  const door = element("div", "", toggle, button("", "plus", compose, () => start(space())));
  door.id = "nostreka-conversations";
  door.setAttribute("skipintoolbarset", "true");
  for (const type of ["mousedown", "click", "dblclick"]) door.addEventListener(type, e => e.stopPropagation());
  let strip;
  let ordered = new Set();
  function layout() {
    const rows = strip ? threadRows(strip, browserParent) : new Set();
    let order = -2 - rows.size; // Leave room for Tabs and the optional top New Tab button.
    let changed = false;
    for (const row of rows) {
      const value = String(order++);
      if (row.style.getPropertyValue("--nostreka-thread-order") !== value) {
        row.style.setProperty("--nostreka-thread-order", value);
        changed = true;
      }
    }
    for (const row of ordered) {
      if (rows.has(row)) continue;
      row.style.removeProperty("--nostreka-thread-order");
      changed = true;
    }
    ordered = rows;
    if (changed) win.gBrowser.tabContainer._invalidateCachedVisibleTabs();
    if (!strip) return;
    if (rows.size) strip.setAttribute("nostreka-tabs-label", pl ? "Karty" : "Tabs");
    else strip.removeAttribute("nostreka-tabs-label");
  }
  const observer = new win.MutationObserver(records => {
    if (records.some(({ target }) => target === strip || target.matches(
      ".tabbrowser-tab, tab-group, .tab-group-container"
    ))) layout();
    if (records.some(record => record.attributeName === "nostreka-collapsed"))
      win.gBrowser.tabContainer._invalidateCachedVisibleTabs();
  });
  function place() {
    const next = workspaces.activeWorkspaceElement?.tabsContainer;
    if (strip === next && door.nextElementSibling === next) return;
    observer.disconnect();
    strip?.removeAttribute("nostreka-tabs-label");
    strip = next;
    if (strip) {
      strip.before(door);
      observer.observe(strip, {
        subtree: true, childList: true,
        attributeFilter: ["nostreka-thread", "nostreka-child", "nostreka-collapsed", "nostreka-status", "hidden", "closing", "split-view", "split-view-group"],
      });
    } else door.remove();
    layout();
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
  select.setAttribute("aria-label", pl ? "Przestrzeń" : "Space");
  const heading = element("h1", "", title);
  const newThread = button("compose", "plus", compose, () => picking ? choose() : start(select.value), true);
  const header = element("div", "sheet-header", heading, select, newThread,
    button("", "close", pl ? "Zamknij" : "Close", () => hide()));
  const excerpt = element("bdi", "clip");
  const beside = element("input");
  beside.type = "checkbox";
  const selection = element("div", "selection", excerpt,
    element("label", "", beside, pl ? "Otwórz obok strony" : "Open beside the page"));
  selection.hidden = true;
  const top = element("div", "sheet-top", header, selection, element("label", "sheet-query", icon("search"), input));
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
  let picking;
  let generation = 0, timer, update, results, index, active, limit;
  let previous, byThread, formats;

  function hide(restore = true) {
    if (shade.hidden) return;
    generation++;
    win.clearTimeout(timer);
    win.clearTimeout(update);
    update = null;
    shade.hidden = true;
    picking = undefined;
    selection.hidden = true;
    excerpt.textContent = "";
    newThread.hidden = false;
    heading.textContent = title;
    toggle.setAttribute("aria-expanded", "false");
    input.value = "";
    list.replaceChildren();
    announcement.textContent = "";
    results = index = byThread = active = undefined;
    if (restore) (previous?.isConnected ? previous : toggle).focus({ preventScroll: true });
    previous = null;
  }

  function start(id) {
    hide(false);
    create(id).catch(onError);
  }

  function show(id = space()) {
    previous = doc.activeElement;
    shade.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    refresh(id);
    input.focus({ preventScroll: true });
  }

  function refresh(id = select.value, preserve = false) {
    const choices = spaces();
    if (select.length !== choices.length || choices.some((s, i) =>
        select.options[i].value !== s.id || select.options[i].textContent !== s.name)) {
      select.replaceChildren(...choices.map(s => {
        const o = element("option", "", s.name);
        o.value = s.id;
        return o;
      }));
    }
    select.hidden = choices.length < 2;
    if (choices.some(s => s.id === id)) select.value = id;
    index = entries(select.value);
    if (picking) index = index.filter(row => row.status !== "offline" && (row.tet || row.refs[0]?.source === "seszat"));
    index.sort((a, b) => {
      if (picking && a.tet !== b.tet) return a.tet ? -1 : 1;
      return b.time - a.time;
    });
    const current = new Map();
    for (const row of index) {
      row.searchTitle = normalized(row.title || compose);
      row.searchDraft = normalized(row.draft || "");
      row.searchPreview = normalized(row.preview || "");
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
    const query = input.value.trim();
    const current = ++generation;
    active = -1;
    limit = 80;
    results = null;
    list.scrollTop = 0;
    draw();
    if (query.length < 2) return;
    timer = win.setTimeout(async () => {
      try {
        const { hits, partial } = await search(select.value, query);
        if (generation !== current) return;
        results = { hits, partial };
      } catch {
        if (generation !== current) return;
        results = { partial: true };
      }
      draw();
    }, 240);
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
    for (const hit of results?.hits || []) {
      const { ref } = hit;
      const key = keyOf(ref, ref.messageId);
      if (!ref.messageId || seen.has(key)) continue;
      // Contact-only catalogs omit the archived Tet threads. Only a scoped
      // contact hit can use the current space’s Tet row without a local ref.
      const row = byThread.get(ref.source === "tet" && hit.contact ? "tet" : keyOf(ref));
      if (!row || (hit.contact && !row.tet)) continue;
      seen.add(key);
      matched.add(row);
      yield { row, hit, key };
    }
    for (const row of index) {
      const byTitle = query && row.searchTitle.includes(query);
      const draft = (!query || byTitle || row.searchDraft.includes(query)) && row.draft;
      if (query && !byTitle && !draft && (matched.has(row) || !row.searchPreview.includes(query))) continue;
      yield { row, draft };
    }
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
    const pointed = list.querySelector(".pointed")?.dataset.key;
    const focused = list.contains(doc.activeElement) && doc.activeElement.dataset.key;
    let day, count = 0;
    for (const { row, hit, key, draft } of matches(query)) {
      if (++count > limit) {
        const more = element("button", "sheet-more", pl ? "Pokaż więcej" : "Show more");
        more.onclick = () => { limit += 80; draw(); list.querySelectorAll(".sheet-row")[limit - 80]?.focus(); };
        items.append(more);
        break;
      }
      const [group, time] = hit ? [pl ? "Wiadomości" : "Messages", ""] :
        query ? [title, when(row.time)[1]] : !row.time && !row.draft ? [pl ? "Pozostałe" : "Other", ""] : when(row.time);
      if (!(picking && row.tet) && day !== group) items.append(element("h2", "", day = group));
      const name = row.tet ? "Tet" : hit?.title || row.title || compose;
      const heading = element("span", "sheet-title clip");
      highlight(heading, name, query, hit || row.tet ? undefined : row.searchTitle);
      const line = element("span", "sheet-line", heading, element("time", "", time));
      if (!hit && row.unread) {
        const dot = element("span", "unread");
        dot.setAttribute("aria-label", pl ? "Nowa wiadomość" : "Unread message");
        line.prepend(dot);
      }
      const sample = element("span", hit ? "passage" : "clip");
      highlight(sample, hit ? hit.text : draft || row.preview || row.source || "", query,
        hit ? undefined : draft ? row.searchDraft : row.preview ? row.searchPreview : undefined);
      const excerpt = hit ? sample : element("span", "excerpt", sample);
      const state = draft ? "draft" : row.status;
      if (!hit && labels[state]) excerpt.prepend(element("span", "prefix " + state, labels[state]));
      const glyph = element("span", "glyph " + (row.tet ? "tet" : row.status || ""));
      if (!row.tet) glyph.append(icon(["waiting", "running"].includes(row.status) ? row.status : "chat"));
      const b = element("button", "sheet-row", glyph, element("span", "words", line, excerpt));
      b.type = "button";
      b.dataset.key = key || (row.refs.length ? keyOf(row.refs[0]) : row.tet ? "tet" : "draft-" + count);
      b.setAttribute("tooltiptext", [name, row.source].filter(Boolean).join(" · "));
      b.onclick = async () => {
        if (!list.contains(b)) return;
        if (picking) return choose(row);
        hide(false);
        try { await row.open(hit?.ref); } catch { onError(); }
      };
      items.append(b);
    }
    const pending = query.length >= 2 && !results;
    const note = pending ? (pl ? "Szukam w wiadomościach…" : "Searching messages…") :
      results?.partial ? (pl ? "Część historii jest niedostępna." : "Some history is unavailable.") :
      !count ? (pl ? "Brak wątków" : "No threads") : "";
    if (note) items.append(element("p", "sheet-note", note));
    announcement.textContent = note || (query ? (pl ? "Wyniki" : "Results") + " " + Math.min(limit, count) : "");
    const top = list.scrollTop;
    list.replaceChildren(items);
    list.scrollTop = top;
    active = -1;
    if (pointed || focused) {
      const rows = [...list.querySelectorAll(".sheet-row")];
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
    const rows = [...list.querySelectorAll(".sheet-row")];
    if (!rows.length) return;
    if (e.key === "Enter") return rows[Math.max(0, active)].click();
    rows[active]?.classList.remove("pointed");
    const delta = e.key === "ArrowUp" ? -1 : 1;
    active = ((active < 0 && delta < 0 ? 0 : active) + delta + rows.length) % rows.length;
    rows[active].classList.add("pointed");
    announcement.textContent = rows[active].innerText;
    rows[active].scrollIntoView({ block: "nearest" });
  });
  win.addEventListener("keydown", e => {
    const accel = win.AppConstants.platform === "macosx" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (shade.hidden && accel && !e.altKey && !e.shiftKey && !e.isComposing && e.key.toLowerCase() === "k" &&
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
    hide();
  }, true);
  win.addEventListener("mousedown", e => {
    if (!shade.hidden && !door.contains(e.target) && !sheet.contains(e.target)) hide(false);
  }, true);
  win.addEventListener("TabSelect", () => hide(false));
  win.addEventListener("unload", () => {
    observer.disconnect();
    workspaces.removeChangeListeners(place);
    hide(false);
  }, { once: true });
  win.addEventListener("NostrekaFilesChanged", () => {
    if (shade.hidden) return;
    win.clearTimeout(update);
    update = win.setTimeout(() => {
      update = null;
      if (!shade.hidden) refresh(select.value, true);
    }, 140);
  });

  function choose(row) {
    const pick = picking;
    const id = select.value;
    hide(false);
    pick(id, row, beside.checked).catch(onError);
  }

  return (quote, canCreate, pick) => {
    hide(false);
    picking = pick;
    heading.textContent = pl ? "Dodaj do szkicu" : "Add to draft";
    newThread.hidden = !canCreate;
    excerpt.textContent = quote.slice(0, 240);
    beside.checked = true;
    selection.hidden = false;
    show();
  };
}

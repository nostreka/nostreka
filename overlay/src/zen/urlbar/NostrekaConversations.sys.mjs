// SPDX-License-Identifier: MPL-2.0

const styles = `
/* A default Zen Space follows the browser gradient until its first custom color. */
:root[zen-default-theme="true"]:not([privatebrowsingmode]) .zen-browser-generic-background {
  --nostreka-sky: radial-gradient(ellipse 102% 78% at -16% 1%, #535c74 0, #343b50 33%, transparent 64%),
                  linear-gradient(165deg, #262d40, #171b28 63%, #1a1d2b);
  --zen-main-browser-background: var(--nostreka-sky) !important;
  --zen-main-browser-background-toolbar: var(--nostreka-sky) !important;
}
:root[zen-default-theme="true"]:not([privatebrowsingmode]) :is(#navigator-toolbox, zen-workspace) {
  color-scheme: dark !important;
  color: #f4f6fd;
  --toolbox-textcolor: #f4f6fd !important;
  --toolbox-text-color-current: #f4f6fd !important;
  --tab-text-color: #edf1fc !important;
  --tab-text-color-hover: #fff !important;
  --tab-text-color-selected: #fff !important;
  --zen-tabs-dimmed-text-color: #c9d2e7;
  --toolbar-color: #f4f6fd !important;
  --toolbar-text-color: #f4f6fd !important;
  --toolbar-field-color: #f4f6fd !important;
  --toolbarbutton-icon-fill: #f4f6fd !important;
  --toolbar-color-scheme: dark !important;
  --toolbarbutton-background-color-hover: #f1f5ff14;
  --toolbarbutton-background-color-active: #e2ebff28;
}
:root[zen-default-theme="true"] #urlbar:not([breakout-extend]) #urlbar-background {
  background: #0b0f2030 !important;
  box-shadow: inset 0 1px 1px #080f2312, inset 0 -1px #e6efff12 !important;
}
:root[zen-default-theme="true"] .zen-essentials-container .tab-background {
  background-color: #ffffff13 !important;
}
:root[zen-default-theme="true"] .zen-essentials-container .tabbrowser-tab:is(:hover,[selected]) .tab-background {
  background-color: #ffffff29 !important;
}
:is(#nostreka-conversations, #nostreka-recent) {
  -moz-window-dragging: no-drag;
  font: 400 13px/1.35 "Inter", system-ui, sans-serif;
  text-align: start;
}
:is(#nostreka-conversations, #nostreka-recent) :is(button,input,select) {
  appearance: none;
  padding: 0;
  margin: 0;
  background: transparent;
  border: none;
  box-shadow: none;
  color: inherit;
  font: inherit;
  min-width: 0;
  min-height: 0;
}
:is(#nostreka-conversations, #nostreka-recent) button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  cursor: pointer;
  border-radius: 8px;
  text-align: start;
}
:is(#nostreka-conversations, #nostreka-recent) button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
:is(#nostreka-conversations, #nostreka-recent) svg {
  display: block; flex: none; width: 17px; height: 17px; fill: none; stroke: currentColor;
  stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
}
#nostreka-conversations {
  display: flex; flex: none; align-items: center; margin: 5px var(--zen-toolbox-padding) 0;
  min-height: 39px; border-radius: 10px; color: var(--toolbox-textcolor, inherit);
  background: color-mix(in srgb, currentColor 5%, transparent);
}
#nostreka-conversations:has([aria-expanded=true]) { background: color-mix(in srgb, currentColor 14%, transparent); }
#nostreka-conversations button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
#nostreka-conversations button:first-child {
  flex: 1; justify-content: start; gap: 9px; padding: 10px; font-size: 13px; font-weight: 595; letter-spacing: -.01em;
}
#nostreka-conversations button:first-child svg { width: 18px; height: 18px; }
#nostreka-conversations button span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
:root[zen-default-theme=true] #nostreka-conversations button:first-child svg { color: #c4d7ff; }
#nostreka-conversations button:last-child { width: 28px; height: 28px; margin-inline-end: 6px; flex: none; }
:root:not([zen-sidebar-expanded=true]) #nostreka-conversations button:last-child,
:root:not([zen-sidebar-expanded=true]) #nostreka-conversations button span,
:root:is([inDOMFullscreen],[customizing]) :is(#nostreka-conversations, #nostreka-recent) { display:none; }
:root:not([zen-sidebar-expanded=true]) #nostreka-conversations button:first-child { padding-inline: 0; justify-content: center; }
#nostreka-sign-in {
  -moz-window-dragging: no-drag; display: flex; flex: none; align-items: center; justify-content: center;
  min-width: 0; gap: 8px; padding: 8px; margin: 4px 0; background: transparent;
  border: none; border-radius: 8px; color: inherit; font: 500 13px/1.35 system-ui, sans-serif; cursor: pointer;
}
#nostreka-sign-in::before {
  content: ""; display: block; width: 16px; height: 16px; background: currentColor;
  mask: url("chrome://browser/skin/device-desktop.svg") center/contain no-repeat;
}
#nostreka-sign-in:hover { background: color-mix(in srgb, currentColor 9%, transparent); }
#nostreka-sign-in[hidden], :root:not([zen-sidebar-expanded=true]) #nostreka-sign-in span,
:root:is([inDOMFullscreen],[customizing]) #nostreka-sign-in { display: none; }
#nostreka-recent {
  --ink: light-dark(#202630,#edf0f5); --dim: light-dark(#616b7c,#a6b0c1);
  --line: light-dark(#e4e6ec,#303744); --pale: light-dark(#f6f7fa,#20252f);
  --tint: light-dark(#eef3fe,#253755); --blue: light-dark(#245aea,#90b3ff); --note: light-dark(#8b4c00,#ffca88);
  position: absolute; inset: 0; z-index: 6; background: #111b3236; overflow: hidden;
  border-radius: var(--zen-native-inner-radius, 12px); isolation: isolate; display: flex;
  color: var(--ink);
}
#nostreka-recent[hidden], #nostreka-recent [hidden] { display: none; }
:root[zen-right-side=true] #nostreka-recent { justify-content: flex-end; }
#nostreka-recent * { box-sizing: border-box; min-width: 0; }
#nostreka-recent .sheet {
  background: light-dark(white,#171b22); height: 100%; width: min(528px,100%); box-shadow: 10px 0 42px #04112423, 1px 0 0 #73809f38;
  display: flex; flex-direction: column; container-type: inline-size;
}
#nostreka-recent .sheet-top { padding: 21px 19px 0 24px; display: flex; flex-direction: column; gap: 17px; }
#nostreka-recent :is(.sheet-header,.sheet-query,.sheet-line) { display: flex; align-items: center; gap: 9px; }
#nostreka-recent h1 { margin: 0; font-size: 21px; font-weight: 650; letter-spacing: -.035em; flex: 1; }
#nostreka-recent select { font-size: 13px; width: min(118px,26%); cursor: pointer; appearance: auto; }
#nostreka-recent .sheet-top button { padding: 6px; min-height: 30px; color: var(--dim); }
#nostreka-recent .sheet-top button:hover { color: var(--ink); background: color-mix(in srgb, currentColor 7%, transparent); }
#nostreka-recent button.compose { background: var(--tint); color: var(--blue); padding-inline: 10px; font-weight: 560; }
#nostreka-recent .selection:not([hidden]) { display: grid; gap: 12px; color: var(--dim); }
#nostreka-recent .selection bdi { border-inline-start: 3px solid var(--blue); padding-inline-start: 10px; }
#nostreka-recent .selection label { display: flex; align-items: center; gap: 7px; cursor: pointer; color: var(--ink); }
#nostreka-recent .selection input { appearance: auto; flex: none; accent-color: var(--blue); }
#nostreka-recent .sheet-query {
  color: var(--dim); background: var(--pale); padding: 0 11px; height: 41px;
  border: 1px solid var(--line); margin-right: 5px; border-radius: 11px;
}
#nostreka-recent .sheet-query:focus-within { border-color: color-mix(in srgb,var(--blue),var(--line) 38%); box-shadow: 0 0 0 3px var(--tint); }
#nostreka-recent .sheet-query:focus-within svg { color: var(--blue); }
#nostreka-recent input { font: inherit; outline: none; font-size: 14px; flex: 1; color: var(--ink); }
#nostreka-recent input::placeholder { color: var(--dim); opacity: 1; }
#nostreka-recent .sheet-rows { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 0 13px 26px; scroll-padding: 8px; scrollbar-width: thin; }
#nostreka-recent h2 { color: var(--dim); font-size: 12px; font-weight: 595; margin: 19px 11px 6px; }
#nostreka-recent .sheet-row {
  display: flex; gap: 13px; width: 100%; justify-content: start; border-radius: 12px; padding: 13px 11px; position: relative; min-height: 69px;
}
#nostreka-recent .sheet-row + .sheet-row::before { content:""; position: absolute; inset: 0 11px auto 62px; height: 1px; background: var(--line); opacity: .7; }
#nostreka-recent .sheet-row:is(:hover,.pointed,:focus-visible) { background: var(--pale); }
#nostreka-recent .sheet-row:is(:hover,.pointed,:focus-visible)::before,
#nostreka-recent .sheet-row:is(:hover,.pointed,:focus-visible) + .sheet-row::before { opacity: 0; }
#nostreka-recent .glyph { width: 38px; height: 38px; display: grid; place-items: center; flex: none; border-radius: 11px; background: var(--pale); color: var(--dim); }
#nostreka-recent .glyph svg { width: 19px; height: 19px; }
#nostreka-recent .glyph.running { color: var(--blue); background: var(--tint); }
#nostreka-recent .glyph.waiting { color: var(--note); background: light-dark(#fff5e3,#3a3024); }
#nostreka-recent .glyph.tet { background: transparent center / contain no-repeat url("chrome://browser/content/zen-images/tet.svg"); }
#nostreka-recent .words { flex: 1; display: grid; gap: 5px; }
#nostreka-recent .sheet-title { flex: 1; font-size: 14.5px; letter-spacing: -.018em; font-weight: 595; }
#nostreka-recent .clip { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#nostreka-recent time { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--dim); flex: none; }
#nostreka-recent .excerpt { font-size: 13px; color: var(--dim); display: flex; align-items: baseline; gap: 6px; }
#nostreka-recent .passage {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
  overflow: hidden; overflow-wrap: anywhere; color: var(--dim); line-height: 1.45;
}
#nostreka-recent .announcement { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
#nostreka-recent .prefix { flex: none; color: var(--blue); font-weight: 550; white-space: nowrap; font-size: 12px; }
#nostreka-recent .prefix.waiting { color: var(--note); }
#nostreka-recent mark { background: var(--tint); color: var(--blue); }
#nostreka-recent .unread { background: var(--blue); width: 7px; height: 7px; border-radius: 50%; }
#nostreka-recent .sheet-note { margin: 18px 10px; color: var(--dim); text-align: center; font-size: 13px; }
#nostreka-recent .sheet-more { width: 100%; color: var(--blue); padding: 10px; }
@container (max-width: 470px) {
  #nostreka-recent button.compose span { display: none; }
  #nostreka-recent .sheet-top { padding-inline: 14px; }
  #nostreka-recent .sheet-rows { padding-inline: 4px; }
}
@container (max-width: 360px) {
  #nostreka-recent .sheet-row { gap: 8px; }
  #nostreka-recent .glyph { width: 30px; height: 30px; }
  #nostreka-recent .sheet-row + .sheet-row::before { inset-inline-start: 49px; }
}
`;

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

function calendar(locale, polish) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const week = new Date(today);
  week.setDate(today.getDate() - 6);
  const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
  const month = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" });
  return value => {
    if (!value) return [polish ? "Szkice" : "Drafts", ""];
    if (value >= today) return [polish ? "Dzisiaj" : "Today", clock.format(value)];
    if (value >= yesterday) return [polish ? "Wczoraj" : "Yesterday", clock.format(value)];
    if (value >= week) return [polish ? "Ostatnie 7 dni" : "Last 7 days", date.format(value)];
    const label = month.format(value);
    return [label.charAt(0).toUpperCase() + label.slice(1), date.format(value)];
  };
}

export function installConversations(win, { locale, space, shortcutSpace, spaces, entries, search, create, onError }) {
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
  const style = element("style", "", styles);
  doc.head.append(style);
  const toggle = button("", "chats", title, () => shade.hidden ? show() : hide(), true);
  const door = element("div", "", toggle, button("", "plus", compose, () => start(space())));
  door.id = "nostreka-conversations";
  door.setAttribute("skipintoolbarset", "true");
  for (const type of ["mousedown", "click", "dblclick"]) door.addEventListener(type, e => e.stopPropagation());
  // Zen absolutely positions Essentials and reserves their height inside
  // each workspace. The active indicator is the first row below that inset.
  function place() {
    const indicator = workspaces.activeWorkspaceElement?.indicator;
    if (indicator && door.nextElementSibling !== indicator) indicator.before(door);
  }
  place();
  workspaces.addChangeListeners(place);
  win.addEventListener("ZenWorkspacesUIUpdate", place);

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
  let previous, byThread;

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

  function highlight(node, text, query) {
    const at = query && normalized(text).indexOf(query);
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
      const byTitle = query && normalized(row.title || compose).includes(query);
      const draft = (!query || byTitle || normalized(row.draft || "").includes(query)) && row.draft;
      if (query && !byTitle && !draft && (matched.has(row) || !normalized(row.preview || "").includes(query))) continue;
      yield { row, draft };
    }
  }

  function draw() {
    const query = normalized(input.value.trim());
    const when = calendar(locale, pl);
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
      highlight(heading, name, query);
      const line = element("span", "sheet-line", heading, element("time", "", time));
      if (!hit && row.unread) {
        const dot = element("span", "unread");
        dot.setAttribute("aria-label", pl ? "Nowa wiadomość" : "Unread message");
        line.prepend(dot);
      }
      const sample = element("span", hit ? "passage" : "clip");
      highlight(sample, hit ? hit.text : draft || row.preview || row.source || "", query);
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
    workspaces.removeChangeListeners(place);
    hide(false);
  }, { once: true });
  win.addEventListener("NostrekaFilesChanged", () => {
    if (shade.hidden) return;
    if (input.value.trim()) return refresh(select.value, true);
    if (update) return;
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

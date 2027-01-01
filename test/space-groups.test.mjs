// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { groupOpenThreads, isListedThread, isWorkingMoveError, moveByPlan, moveChangesAccess, movedNote, moveReviewLines, pageRequestOf, saidLine, spaceActivity, spaceFoldSummary, spaceLabel, tetOfflineMoveNote, threadLines, waitingBySpace, waitingCount, workingMoveNote } from "../client/view/integration.js";
import { summary } from "../build/seszat/client/hosts.mjs";
import { threadNavigation } from "../build/seszat/web/host.mjs";
import { CASES } from "./thread-list.cases.mjs";

const chrome = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/^export /gm, "");
// The real one, because an exception in it stops the sidebar while it is being built.
const { shortcutTooltip } = runInNewContext(chrome("Shortcuts") + "\n({ shortcutTooltip })", { ShortcutUtils: { prettifyShortcut: () => "Alt+Shift+Down" }, pl: false });

// Catches wrong heading thresholds, project rows shown as Spaces, lost catalog order, unlabelled hidden Spaces, or broken pinned/waiting/unknown placement.
test("groups open threads by Space with variant 2a rules and counts projects and hidden Spaces like the others", () => {
  const spaces = [
    { id: "nostreka", name: "Nostreka" },
    { id: "kata-app", name: "App Project", parentId: "nostreka" },
    { id: "infra", name: "Infra" },
    { id: "personal", name: "Personal" },
    { id: "home", name: "Home" },
    { id: "client", name: "Secret Client", visibleToOthers: false },
  ];

  // Missing catalog: never flash headings or inline Space names.
  const pending = groupOpenThreads([
    { threadId: "a", spaceId: "nostreka" },
    { threadId: "b", spaceId: "nostreka", waiting: true },
  ], []);
  assert.deepEqual(pending.groups, []);
  assert.equal(pending.showSingleSpace, false);
  assert.deepEqual(pending.singles.map(r => r.threadId), ["b", "a"]);

  // Only Personal in use: no headings.
  const oneSpace = groupOpenThreads([
    { threadId: "a", spaceId: "personal" },
    { threadId: "b", spaceId: "personal", waiting: true },
  ], spaces);
  assert.deepEqual(oneSpace.groups, []);
  assert.equal(oneSpace.showSingleSpace, false);
  assert.deepEqual(oneSpace.singles.map(r => r.threadId), ["b", "a"]);

  const filteredOne = groupOpenThreads([
    { threadId: "n1", spaceId: "nostreka" },
    { threadId: "n2", spaceId: "nostreka", waiting: true },
  ], spaces);
  // Only another Space in use: one heading that opens it, even above a single thread.
  assert.deepEqual(filteredOne.groups.map(g => [g.space.id, g.rows.map(r => r.threadId)]), [["nostreka", ["n2", "n1"]]]);
  assert.deepEqual(filteredOne.singles, []);
  const alone = groupOpenThreads([{ threadId: "n1", spaceId: "kata-app" }], spaces);
  assert.deepEqual(alone.groups.map(g => g.space.id), ["nostreka"]);

  // Multiple Spaces: >= 2 threads get headings in catalog order, project maps to its Space,
  // unknown/missing maps to Personal, a hidden Space has its heading, an unverified thread none, pinned stays on top, waiting comes first.
  const rows = [
    { threadId: "pin", spaceId: "infra", pinned: true },
    { threadId: "n1", spaceId: "nostreka" },
    { threadId: "n2", spaceId: "kata-app", waiting: true },
    { threadId: "i1", spaceId: "infra" },
    { threadId: "h1", spaceId: "home", waiting: true },
    { threadId: "u1", spaceId: "unknown-space" },
    { threadId: "m1" },
    { threadId: "c1", spaceId: "client" },
    { threadId: "c2", spaceId: "client" },
    { threadId: "x1", spaceId: null },
  ];
  const multi = groupOpenThreads(rows, spaces);
  assert.deepEqual(multi.pinned.map(r => r.threadId), ["pin"]);
  assert.equal(multi.showPinnedSpace(multi.pinned[0]), true);
  assert.deepEqual(multi.groups.map(g => [g.space.id, g.rows.map(r => r.threadId)]), [
    ["nostreka", ["n2", "n1"]],
    ["personal", ["u1", "m1"]],
    ["client", ["c1", "c2"]],
  ]);
  assert.deepEqual(multi.singles.map(r => [r.threadId, multi.spaceOfRow.get(r)?.id ?? null]), [
    ["h1", "home"],
    ["i1", "infra"],
    ["x1", null],
  ]);
  assert.equal(multi.showSingleSpace, true);
});

for (const { name, spaces, threads, chosen = [], list } of CASES) test("the list of threads " + name, () => {
  const byId = new Map(spaces.map(space => [space.id, space]));
  const holder = id => byId.get(id).parentId ?? id;
  const rows = threads.map(({ hidden, ...row }) => ({ ...row, space: byId.get(row.spaceId), hiddenHelper: hidden }))
    .sort((a, b) => a.days - b.days)
    .filter(row => (!chosen.length || chosen.includes(holder(row.spaceId))) && isListedThread(row, chosen.includes(holder(row.spaceId))));
  const { pinned, groups, singles } = groupOpenThreads(rows, spaces);
  const ids = found => found.map(row => row.id);
  assert.deepEqual({ pinned: ids(pinned), groups: Object.fromEntries(groups.map(({ space, rows }) => [space.id, ids(rows)])), singles: ids(singles) }, list);
});

// Catches a count on the wrong Space, an expired request that still counts, and a project counted apart from its Space.
test("counts what waits in each Space", () => {
  const spaces = [{ id: "studio" }, { id: "app", parentId: "studio" }, { id: "old", archived: true }, { id: "personal" }];
  const later = new Date(Date.now() + 60_000).toISOString(), earlier = new Date(Date.now() - 60_000).toISOString();
  assert.deepEqual(waitingBySpace(spaces, [{ spaceId: "studio" }, { spaceId: "app" }, { tet: true }, { spaceId: "old" },
    { spaceId: "personal", action: { status: "pending", expiresAt: earlier } }, { spaceId: "studio", action: { status: "pending", expiresAt: later } }]),
  { studio: 3, old: 1 });
});

test("a finished schedule carries its return through the first desktop snapshot", () => {
  const host = { environmentId: "h", projects: [], threads: new Map() };
  const thread = { id: "job", title: "Morning check", status: "completed", background: false };
  assert.equal(summary(thread, host).backgroundReturnId, undefined);
  assert.equal(summary({ ...thread, backgroundReturnId: "return-1" }, host).backgroundReturnId, "return-1");
});

test("a background schedule stays searchable without appearing in thread or project lists until it returns", () => {
  const host = { environmentId: "h", projects: [], threads: new Map() };
  const spaces = [{ id: "s" }, { id: "p", parentId: "s" }];
  const key = '["h","job"]';
  const catalog = { spaces, threadSpaces: { [key]: "s" }, threadProjects: { [key]: "p" } };
  for (const background of [true, false]) {
    const thread = { id: "job", title: "Morning check", background, runningSubagentCount: 1 };
    host.threads.set("job", summary(thread, host, background ? "running" : "waiting"));
    const { threads } = threadNavigation(new Map([["h", host]]), "h", catalog, true);
    assert.equal(threads[0].title, thread.title);
    assert.equal(isListedThread(threads[0], true), !background);
    const project = spaceActivity("p", spaces, threads);
    assert.equal(project.threads.length, background ? 0 : 1);
    assert.deepEqual(project.closed, []);
  }
});

// Catches threadNavigation dropping pinned or settled flags needed to keep pinned threads on top and settled threads out of open Space groups.
test("threadNavigation preserves pinned and settled flags for open-thread Space grouping", () => {
  const hosts = new Map([["h1", {
    environmentId: "h1",
    name: "Laptop",
    ready: true,
    projects: [],
    threads: new Map([
      ["t-pin", { id: "t-pin", title: "Pinned", pinned: true, lastMessageAt: "2026-12-23T10:00:00Z" }],
      ["t-open", { id: "t-open", title: "Open", lastMessageAt: "2026-12-23T11:00:00Z" }],
      ["t-settled", { id: "t-settled", title: "Settled", settledAt: "2026-12-23T09:00:00Z", lastMessageAt: "2026-12-23T09:00:00Z" }],
    ]),
  }]]);
  const catalog = {
    spaces: [{ id: "personal", name: "Personal" }],
    threadSpaces: {
      '["h1","t-pin"]': "personal",
      '["h1","t-open"]': "personal",
      '["h1","t-settled"]': "personal",
    },
  };
  const nav = threadNavigation(hosts, "h1", catalog, true);
  const byId = new Map(nav.threads.map(row => [row.threadId, row]));
  assert.equal(byId.get("t-pin").pinned, true);
  assert.equal(byId.get("t-open").pinned, undefined);
  assert.equal(byId.get("t-open").settled, undefined);
  assert.equal(byId.get("t-settled").settled, true);
});

// Catches an ordinary tab keeping nostreka-space-hidden after dissolving a folded split view,
// and TabSelect running layout or updateClear twice on normal tab switches.
test("dissolving a folded split clears hidden pages and TabSelect skips unnecessary layouts", () => {
  const { installConversations } = runInNewContext(chrome("Conversations") + "\n({ installConversations })", {
    pl: false, t: en => en, groupOpenThreads, spaceFoldSummary, spaceLabel, threadLines, waitingBySpace, waitingCount, waitingAction() {}, matchesShortcut: () => false, shortcutTooltip,
  });

  function mkEl(tag, cls = "") {
    const attrs = new Map(), styles = new Map(), listeners = new Map(), classes = new Set(cls ? cls.split(/\s+/) : []);
    const node = {
      tagName: tag.toUpperCase(), id: "", dataset: {}, hidden: false, children: [], parentElement: null,
      get firstElementChild() { return this.children[0] ?? null; },
      get nextElementSibling() { const a = this.parentElement?.children; return a ? a[a.indexOf(this) + 1] ?? null : null; },
      get previousElementSibling() { const a = this.parentElement?.children; return a ? a[a.indexOf(this) - 1] ?? null : null; },
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
      classList: {
        add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
        toggle: (c, on) => on === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (on ? classes.add(c) : classes.delete(c), !!on),
      },
      style: {
        setProperty: (k, v) => styles.set(k, String(v)), getPropertyValue: k => styles.get(k) || "",
        removeProperty: k => styles.delete(k),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: k => attrs.get(k) ?? null,
      hasAttribute: k => attrs.has(k), removeAttribute: k => attrs.delete(k),
      toggleAttribute: (k, on) => on ? attrs.set(k, "") : attrs.delete(k),
      addEventListener(t, fn) { (listeners.get(t) ?? listeners.set(t, []).get(t)).push(fn); },
      dispatch(t, ev = {}) { for (const fn of listeners.get(t) ?? []) fn({ target: node, stopPropagation() {}, preventDefault() {}, ...ev }); },
      click() { this.dispatch("click"); },
      append(...items) { for (const it of items) if (it && typeof it === "object") { it.remove?.(); it.parentElement = node; node.children.push(it); } },
      prepend(...items) { for (const it of items.reverse()) if (it && typeof it === "object") { it.remove?.(); it.parentElement = node; node.children.unshift(it); } },
      replaceChildren(...items) { for (const c of [...node.children]) c.parentElement = null; node.children.length = 0; node.append(...items); },
      before(other) { other.remove?.(); const a = node.parentElement.children; other.parentElement = node.parentElement; a.splice(a.indexOf(node), 0, other); },
      after(other) { other.remove?.(); const a = node.parentElement.children; other.parentElement = node.parentElement; a.splice(a.indexOf(node) + 1, 0, other); },
      remove() { const a = node.parentElement?.children; if (a) { const i = a.indexOf(node); if (i >= 0) a.splice(i, 1); } node.parentElement = null; },
      matches(sel) {
        if (sel.includes("tab-group[split-view-group]")) return node.tagName === "TAB-GROUP" && attrs.has("split-view-group");
        if (sel.includes(".tabbrowser-tab")) return classes.has("tabbrowser-tab");
        return false;
      },
      closest(sel) {
        for (let cur = node; cur; cur = cur.parentElement) if (cur.matches(sel)) return cur;
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = el => {
          for (const c of el.children) {
            if (sel === "[nostreka-space-hidden]" ? c.hasAttribute("nostreka-space-hidden") :
              sel.includes("[nostreka-offline-host]") ? c.hasAttribute("nostreka-offline-host") :
              sel.includes(".tabbrowser-tab") ? c.classList.contains("tabbrowser-tab") && !c.hasAttribute("hidden") && !c.hasAttribute("closing") :
              false) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      querySelector(sel) {
        if (sel === "#tabbrowser-arrowscrollbox-periphery") return node.children.find(c => c.id === "tabbrowser-arrowscrollbox-periphery") ?? null;
        return null;
      },
      getBoundingClientRect: () => ({ top: 0 }), ownerDocument: { getElementById: () => null },
    };
    return node;
  }

  const root = mkEl("box"), strip = mkEl("vbox"), periphery = mkEl("vbox"), pinned = mkEl("vbox"), area = mkEl("box");
  periphery.id = "tabbrowser-arrowscrollbox-periphery";
  strip.append(periphery);
  root.append(strip);
  mkEl("box").append(root);

  const mkTab = (spaceId, isThread = true) => {
    const tab = mkEl("tab", "tabbrowser-tab");
    if (isThread) tab.setAttribute("nostreka-thread", "");
    tab._space = spaceId;
    return tab;
  };
  const split = mkEl("tab-group");
  split.setAttribute("split-view-group", "");
  const t1 = mkTab("nostreka"), pageTab = mkTab(null, false), t2 = mkTab("nostreka"), p1 = mkTab("personal");
  split.append(t1, pageTab);
  strip.append(split, t2, p1);

  const winListeners = new Map(), observers = [];
  let invalidated = 0, groupLookups = 0, clearChecks = 0, activeSpace = null;
  const spaces = [{ id: "nostreka", name: "Nostreka" }, { id: "personal", name: "Personal" }];
  const win = {
    document: {
      documentElement: mkEl("window"),
      getElementById: id => id === "zen-tabbox-wrapper" ? area : null,
      createElementNS: (_, tag) => mkEl(tag),
    },
    gZenWorkspaces: {
      activeWorkspaceElement: { tabsContainer: strip },
      pinnedTabsContainer: pinned,
      closableTabs: [],
      addChangeListeners() {}, removeChangeListeners() {},
    },
    gBrowser: {
      tabContainer: { addEventListener() {}, _invalidateCachedVisibleTabs() { invalidated++; }, tabDragAndDrop: { clearDragOverVisuals() {} } },
    },
    IntersectionObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { constructor(cb) { observers.push(cb); } observe() {} disconnect() {} },
    addEventListener(t, fn) { (winListeners.get(t) ?? winListeners.set(t, []).get(t)).push(fn); },
    setTimeout: () => 1, clearTimeout() {},
  };

  installConversations(win, {
    locale: "en", parentOf: () => null, expand() {},
    canClearThread: () => { clearChecks++; return false; }, clearThread() {},
    hasHome: () => true, openSpace() {}, space: () => "personal", shortcutSpace: () => null,
    spaces: () => spaces, groupSpaces: () => { groupLookups++; return spaces; },
    spaceOfTab: tab => tab._space, selectedSpaceMode: () => activeSpace,
    entries: () => [], sources: () => ({}), selected: () => ({}), waitingRows: () => ({ rows: [] }),
    decide() {}, wake() {}, search() {}, similar() {}, create() {}, stop() {}, onError() {},
  });

  // Fold Nostreka (contains split view of t1 + ordinary pageTab, plus t2).
  const groupsBox = root.children.find(c => c.id === "nostreka-space-groups");
  const head = groupsBox.children.find(c => c.dataset.spaceId === "nostreka");
  head.children[0].click(); // .fold button
  assert.equal(split.hasAttribute("nostreka-space-hidden"), true);
  assert.equal(t1.hasAttribute("nostreka-space-hidden"), true);
  assert.equal(pageTab.hasAttribute("nostreka-space-hidden"), true);

  // Dissolve split while Nostreka stays folded: ordinary pageTab must NOT stay hidden.
  split.remove();
  strip.append(t1, pageTab);
  observers[0]([{ target: strip }]);
  assert.equal(t1.hasAttribute("nostreka-space-hidden"), true, "folded thread stays hidden");
  assert.equal(pageTab.hasAttribute("nostreka-space-hidden"), false, "ordinary tab loses stale hidden attr");

  // Splitting them again while Nostreka stays folded hides both.
  t1.remove(); pageTab.remove();
  split.append(t1, pageTab);
  strip.prepend(split);
  observers[0]([{ target: strip }]);
  assert.deepEqual([split, t1, pageTab].map(tab => tab.hasAttribute("nostreka-space-hidden")), [true, true, true]);
  split.remove();
  strip.append(t1, pageTab);
  observers[0]([{ target: strip }]);

  // TabSelect between two visible tabs: updateClear runs once (not twice), layout is skipped, heading active updates.
  groupLookups = 0; clearChecks = 0; invalidated = 0;
  activeSpace = "nostreka";
  for (const fn of winListeners.get("TabSelect") ?? []) fn({ target: p1, detail: { previousTab: pageTab } });
  assert.equal(groupLookups, 0, "normal TabSelect must not re-run layout");
  assert.equal(clearChecks, 3, "updateClear checks the 3 ordered thread tabs once, not twice");
  assert.equal(head.classList.contains("active"), true, "Space heading active class updates without full layout");

  // TabSelect into a folded tab DOES re-run layout and invalidate cached visible tabs.
  groupLookups = 0; invalidated = 0;
  for (const fn of winListeners.get("TabSelect") ?? []) fn({ target: t1, detail: { previousTab: p1 } });
  assert.equal(groupLookups, 1, "TabSelect on folded tab re-runs layout");
  assert.ok(invalidated >= 1, "TabSelect on folded tab invalidates visible tabs");
});

// Catches the choice of Spaces for a dragged thread staying on screen for good: after a press on the row's cross that
// slips, which drags nothing, and after the row left the list, which loses the end of its drag.
test("the tray for a dragged thread goes away with the drag", () => {
  const spaces = [{ id: "personal", name: "Personal" }, { id: "work", name: "Work" }];
  const node = (tag, name, ...children) => ({ name, children, dataset: {}, append() {}, remove() {}, classList: { add() {}, remove() {} } });
  const listen = () => { const on = {}; return { on, addEventListener: (type, fn) => { on[type] = fn; } }; };
  const src = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaConversations.sys.mjs", import.meta.url), "utf8");
  const rows = listen(), win = { ...listen(), gBrowser: { tabContainer: rows }, setTimeout: run => run(), clearTimeout() {} };
  const tray = runInNewContext(`(() => { ${src.slice(src.indexOf("  // Dragging a thread onto a Space heading"), src.indexOf("  const observer = new win.MutationObserver"))} return () => !!tray; })()`, {
    win, pl: false, element: node, headNodes: new Map(), groupSpaces: () => spaces, spaceOfTab: () => "personal",
    doc: { getElementById: () => node(), documentElement: { getAttribute: () => "true" } } });
  const row = { hasAttribute: () => false };
  const press = on => ({ target: { closest: selector => selector.includes(on) && row } });
  rows.on.dragstart(press(".tab-close-button"));
  assert.equal(tray(), false);
  rows.on.dragstart(press("[nostreka-thread]"));
  win.on.mousemove({ buttons: 1 });
  assert.equal(tray(), true);
  win.on.mousemove({ buttons: 0 });
  assert.equal(tray(), false);

  const web = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8"), page = listen();
  const code = ["clearSpaceDrop", "endRowDrag", "showSpaceTray", "startRowDrag"].map(name => web.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0]).join("\n");
  let closed = 0;
  const list = runInNewContext(`let spaceDropTarget, trayTimer, spaceTray, draggedRow, rowDrag; ${code}
    ${web.match(/^window\.addEventListener\("(?:dragend|mousemove)".*$/gm).join("\n")}
    ({ startRowDrag, tray: () => !!spaceTray })`, { window: page, el: node, get: () => node(), dropHint: "", currentTopSpaces: spaces, shownGroupHeadIds: new Set(),
    setTimeout: run => run(), clearTimeout() {}, rowMover: () => ({ close() { closed++; } }) });
  const start = () => list.startRowDrag({ dataTransfer: { setData() {} } }, { spaceId: "personal" });
  start();
  start();
  assert.deepEqual([list.tray(), closed], [true, 1]);
  page.on.mousemove({ buttons: 1 });
  assert.equal(list.tray(), true);
  page.on.mousemove({ buttons: 0 });
  assert.deepEqual([list.tray(), closed], [false, 2]);
});

// Catches a sidebar drop that moves before the person sees who gains access without saying so, or one without a way back.
test("a thread dragged in the sidebar shows what its move changes and can be taken back", async () => {
  const src = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaConversations.sys.mjs", import.meta.url), "utf8");
  const slice = src.slice(src.indexOf("  // Dragging a thread onto a Space heading"), src.indexOf("  function showTray(tab) {"));
  const node = (tag, name, ...children) => ({ tag, children, dataset: {}, textContent: children.filter(c => typeof c === "string").join(""),
    get firstElementChild() { return this.children[0]; }, classList: { add() {}, remove() {} }, append(...items) { this.children.push(...items); }, remove() {} });
  const calls = [], notes = [], box = node("box");
  const { promise, resolve } = Promise.withResolvers();
  const looks = { work: { plan: { preview: "p" }, lines: ["New access: Case"] }, slow: promise };
  const ctx = { pl: false, element: node, doc: { getElementById: () => box }, win: { clearTimeout() {} }, foldedSpaces: new Set(["work"]), layout() {}, onError: assert.fail,
    notify: (text, _anchor, _duration, undo) => notes.push({ text, undo }),
    previewTabMove: async (_, spaceId) => looks[spaceId],
    moveTabToSpace: async (_tab, spaceId, _say, seen) => { calls.push([spaceId, seen?.preview]); return { note: "Moved", undo: async () => ({ note: "Undone" }) }; } };
  const drag = runInNewContext(`(() => { ${slice}
    return { over(target) { dropTarget = target; return showReach({}, target); }, drop(id) { const looked = looks.get(id); endDrag(); return dropTab({}, id, null, looked); }, tray: () => tray }; })()`, ctx);
  await drag.over({ dataset: { spaceDrop: "work" }, classList: { remove() {} } });
  assert.equal(drag.tray().firstElementChild.textContent, "New access: Case");
  await drag.drop("work");
  assert.deepEqual(calls.splice(0), [["work", "p"]]);
  assert.equal(notes[0].text, "Moved");
  await notes[0].undo();
  assert.equal(notes[1].text, "Undone");
  // Dropped before the consequences showed, so the move itself has to ask.
  void drag.over({ dataset: { spaceDrop: "slow" }, classList: { remove() {} } });
  const dropped = drag.drop("slow");
  resolve({ ...looks.work, shown: undefined });
  await dropped;
  assert.deepEqual(calls, [["slow", undefined]]);
});

// Catches portal rows not being draggable, dropping while Tet is offline or working missing its notice,
// folding one Space group resetting "Show more" paging in another group, and a row of a hidden Space without its title or Space.
test("web list drags rows on portal through the home, refuses drops when Tet is offline, and preserves Show more across folds", async () => {
  const src = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const slice = src.slice(src.indexOf("async function showDropReach("), src.indexOf("\nfunction showSpaceTray(")) +
    src.slice(src.indexOf("function rowMover("), src.indexOf("\nlet release;"));

  function makeHarness(isPortal, previewReply = { readers: [], unavailable: [], preview: "tok" }) {
    function mkEl(tag, cls = "", ...kids) {
      const listeners = new Map(), classes = new Set(cls ? cls.split(/\s+/) : []);
      const node = {
        tagName: tag.toUpperCase(), className: cls, dataset: {}, hidden: false, children: [], parentElement: null,
        get childElementCount() { return this.children.length; },
        get textContent() { return this.children.map(c => typeof c === "string" ? c : c.textContent).join(""); },
        set textContent(v) { this.children = [String(v)]; },
        classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
        addEventListener(t, fn) { (listeners.get(t) ?? listeners.set(t, []).get(t)).push(fn); },
        append(...items) {
          for (const it of items) {
            if (it == null || it === false) continue;
            if (typeof it === "object") { it.remove?.(); it.parentElement = node; }
            node.children.push(it);
          }
        },
        replaceChildren(...items) { for (const c of [...node.children]) if (c && typeof c === "object") c.parentElement = null; node.children.length = 0; node.append(...items); },
        remove() { const a = node.parentElement?.children; if (a) { const i = a.indexOf(node); if (i >= 0) a.splice(i, 1); } node.parentElement = null; },
        querySelector(sel) {
          if (sel === "h2") return h2;
          return null;
        },
        click() { this.onclick?.(); for (const fn of listeners.get("click") ?? []) fn({}); },
      };
      node.append(...kids);
      return node;
    }
    const h2 = mkEl("h2"), desk = mkEl("div"), recentEl = mkEl("div"), filterEl = Object.assign(mkEl("input"), { value: "" });
    const head = mkEl("div", "", h2), spaceFilter = mkEl("button");
    const reported = [], posted = [], homeCalls = [], confirms = [], opened = [], notices = [];
    const said = {};
    const replies = { preview: previewReply, moved: { undo: "back" } };
    const spaces = [{ id: "nostreka", name: "Nostreka" }, { id: "personal", name: "Personal" }];
    const rows = [
      ...Array.from({ length: 45 }, (_, i) => ({ environmentId: "h1", threadId: "n" + i, spaceId: "nostreka", space: spaces[0], title: "N" + i })),
      { environmentId: "h1", threadId: "p1", spaceId: "personal", space: spaces[1], title: "P1" },
      { environmentId: "h1", threadId: "p2", spaceId: "personal", space: spaces[1], title: "P2" },
    ];
    const ctx = {
      isPortal, portal: isPortal ? {
        threadSources: () => ({ loading: false, offline: [] }),
        target() {},
        async previewMove(row, to) { homeCalls.push(["previewMove", row.threadId, to]); return replies.preview; },
        async move(row, to, preview) {
          homeCalls.push(["move", row.threadId, to, preview]);
          if (replies.refuse?.(preview)) throw Object.assign(new Error("Access changed. Review the move again."), { status: 409 });
          return replies.moved;
        },
      } : null,
      get: id => ({ desk, recent: recentEl, filter: filterEl, "thread-head": head }[id]),
      narrow: { matches: false }, listSignature: undefined, spaceFilter,
      nav: { home: true, spaces, environments: [{ environmentId: "h1", name: "Studio", ready: true }], threads: rows, waiting: [] },
      waiting: false, selectedActions: new Set(), expiryTimer: null, clearTimeout() {}, window: { setTimeout() { return 1; } },
      filterLabel: "Filter", saidLine, lines: { get: row => said[row.threadId] }, watchLine: (_node, _row, fill) => fill(),
      clearList: () => recentEl.replaceChildren(), selectedSpaces: new Set(), search: null, clearSearch() {}, showSearch() {},
      current: { mode: "thread" }, view: { id: "v1", route: {} }, document: { activeElement: null, documentElement: { lang: "en" } },
      threads: "Threads", included: () => true, groupOpenThreads, lastTopSpaces: spaces,
      foldedSpaces: new Set(), listLimits: new Map(), searching: false, holder: id => id, isListedThread,
      inChosenSpaces: row => !ctx.selectedSpaces.size || ctx.selectedSpaces.has(row.spaceId),
      shownGroupHeadIds: new Set(), currentTopSpaces: [], archived: "Archived",
      el: mkEl, field: () => mkEl("input"), drawing: () => mkEl("svg"), icon: () => mkEl("svg"),
      button: (label, fn, cls = "") => Object.assign(mkEl("button", cls, ...(label ? [label] : [])), { onclick: fn }),
      tool: (title, _ic, fn) => Object.assign(mkEl("button"), { title, onclick: fn }),
      t: en => en, locale: "en", age: () => "", pageNeed: () => "", pageRequestOf, waitingAction: (action, link) => link, spaceFoldSummary, spaceLabel, open: route => { opened.push(route); }, newConversation() {}, startRowDrag() {},
      post: async (...args) => { posted.push(args); return { value: {} }; },
      report: err => reported.push(err.message),
      confirm(title, body, label, fn) { confirms.push({ title, body: body.map(n => n.textContent), label, fn }); return { addEventListener() {} }; },
      tetOfflineMoveNote, workingMoveNote, isWorkingMoveError, moveReviewLines, moveByPlan, moveChangesAccess, movedNote,
      notice: (text, ...actions) => notices.push({ text, actions }), flash: text => notices.push({ text }),
      dropHint: "Drop on a Space", rowDrag: null, spaceDropTarget: null, spaceTray: null,
      CSS: { escape: s => s },
    };
    const api = runInNewContext(slice + "\n({ moveRowToSpace, recent, rowMover, showDropReach })", ctx);
    return { ctx, api, recentEl, reported, posted, homeCalls, confirms, opened, rows, notices, replies, said };
  }

  // Portal: rows are draggable; no-change move commits through the home without confirmation or opening a work view.
  const p = makeHarness(true);
  p.api.recent();
  const portalGroups = p.recentEl.children.filter(c => c.className === "space-group");
  const portalRowButtons = portalGroups.flatMap(g => g.children.filter(c => c.tagName === "BUTTON" && c.textContent !== "Show more"));
  assert.ok(portalRowButtons.length > 0);
  assert.equal(portalRowButtons.every(b => b.draggable), true, "portal rows must be draggable");
  await p.api.moveRowToSpace(p.rows[0], "personal");
  assert.equal(p.posted.length, 0, "portal live move must not open a work-host view");
  assert.equal(p.confirms.length, 0, "no confirmation when nothing changes");
  assert.deepEqual(p.homeCalls.splice(0), [["previewMove", "n0", "personal"], ["move", "n0", "personal", "tok"]]);
  // The way back needs no question while access stays as it was.
  assert.equal(p.notices[0].text, "Moved to “Personal”.");
  await p.notices.pop().actions[0].onclick();
  assert.deepEqual(p.homeCalls.splice(0), [["move", "n0", "nostreka", "back"]]);
  assert.equal(p.notices.pop().text, "Move undone");

  // A drag that showed who gains access is the whole decision. Undo says what it cannot take back.
  const seen = makeHarness(true, { readers: ["Personal", "Work"], unavailable: ["Lease"], preview: "tok3" });
  seen.api.recent();
  const drag = seen.ctx.rowDrag = { mover: seen.api.rowMover(seen.rows[0]), looks: new Map() };
  const hint = { textContent: "" };
  seen.ctx.spaceTray = { querySelector: () => hint };
  seen.ctx.spaceDropTarget = { dataset: { spaceDrop: "personal" } };
  await seen.api.showDropReach(seen.rows[0], "personal", "Personal");
  assert.equal(hint.textContent, "New access to the full history, including quotes: Work · The thread loses access to: Lease");
  await seen.api.moveRowToSpace(seen.rows[0], "personal", drag);
  assert.deepEqual([seen.confirms.length, seen.reported], [0, []]);
  assert.deepEqual(seen.homeCalls.splice(0), [["previewMove", "n0", "personal"], ["move", "n0", "personal", "tok3"]]);
  assert.match(seen.notices[0].text, /not what has already been read/);
  // Access changed since the move, so the way back is a new decision.
  seen.replies.refuse = preview => preview === "back";
  seen.replies.preview = { readers: ["Late"], unavailable: [], preview: "tok4" };
  await seen.notices[0].actions[0].onclick();
  assert.deepEqual([seen.confirms.length, seen.confirms[0].title], [1, "Move to Nostreka?"]);
  assert.deepEqual(seen.homeCalls.splice(0), [["move", "n0", "nostreka", "back"], ["previewMove", "n0", "nostreka"]]);

  // The plan the drag showed no longer holds, and now someone else gains access.
  const stale = makeHarness(true, { readers: ["Late"], unavailable: [], preview: "fresh" });
  stale.api.recent();
  stale.replies.refuse = preview => preview !== "fresh";
  const plan = { readers: ["Work"], unavailable: [], preview: "old" };
  await stale.api.moveRowToSpace(stale.rows[0], "personal", { mover: stale.api.rowMover(stale.rows[0]), looks: new Map([["personal", { plan, shown: true }]]) });
  assert.deepEqual(stale.confirms.map(box => box.body), [["New access to the full history, including quotes: Late"]]);
  await stale.confirms[0].fn();
  assert.deepEqual(stale.homeCalls.at(-1), ["move", "n0", "personal", "fresh"]);

  // Portal: a drop before the consequences show asks about them; working rows and offline home are refused.
  const pConfirm = makeHarness(true, { readers: ["Work"], unavailable: [], preview: "tok2" });
  pConfirm.api.recent();
  await pConfirm.api.moveRowToSpace(pConfirm.rows[0], "personal");
  assert.equal(pConfirm.confirms.length, 1);
  assert.equal(pConfirm.confirms[0].title, "Move to Personal?");
  assert.deepEqual(pConfirm.confirms[0].body, ["New access to the full history, including quotes: Work"]);
  assert.deepEqual(pConfirm.homeCalls, [["previewMove", "n0", "personal"]]);
  await pConfirm.confirms[0].fn();
  assert.deepEqual(pConfirm.homeCalls, [["previewMove", "n0", "personal"], ["move", "n0", "personal", "tok2"]]);

  await pConfirm.api.moveRowToSpace({ ...pConfirm.rows[1], running: true }, "personal");
  assert.deepEqual(pConfirm.reported.splice(0), ["Wait for the thread to finish before moving it."]);
  pConfirm.ctx.nav.home = false;
  await pConfirm.api.moveRowToSpace(pConfirm.rows[1], "personal");
  assert.deepEqual(pConfirm.reported.splice(0), ["Tet must be online to move a thread."]);

  // Standalone: rows are draggable, Show more persists across folding another Space, and offline Tet refuses drops.
  const w = makeHarness(false);
  w.api.recent();
  const findGroup = id => w.recentEl.children.find(c => c.className === "space-group" && c.children[0].dataset.spaceDrop === id);
  let nostrGroup = findGroup("nostreka");
  assert.equal(nostrGroup.children.filter(c => c.tagName === "BUTTON" && c.draggable).length, 40);
  const showMore = nostrGroup.children.find(c => c.tagName === "BUTTON" && c.textContent === "Show more");
  assert.ok(showMore, "initial render caps at 40 and shows Show more");
  showMore.click();
  assert.equal(nostrGroup.children.filter(c => c.tagName === "BUTTON" && c.draggable).length, 45);

  // Fold Personal: Nostreka must stay expanded at 45 rows, not reset to 40.
  findGroup("personal").children[0].children[0].click(); // .fold button
  nostrGroup = findGroup("nostreka");
  assert.equal(nostrGroup.children.filter(c => c.tagName === "BUTTON" && c.draggable).length, 45, "Show more limit must persist across folding another group");

  // Offline Tet refuses dropping with a clear message.
  w.ctx.nav.home = false;
  await w.api.moveRowToSpace(w.rows[0], "personal");
  assert.deepEqual(w.reported, ["Tet must be online to move a thread."]);
  assert.equal(w.posted.length, 0);

  // Two hidden Spaces hold threads with one title. Each row, waiting or not, says which is which and opens its own.
  const h = makeHarness(true);
  const [a, b] = [{ id: "a", name: "Client A", visibleToOthers: false }, { id: "b", name: "Client B", visibleToOthers: false }];
  h.ctx.nav.spaces = [...h.ctx.nav.spaces, a, b];
  h.ctx.nav.threads = [a, b].map(space => ({ environmentId: "h1", threadId: "offer-" + space.id, spaceId: space.id, space, title: "Offer" }));
  const buttons = () => { h.api.recent(); return h.recentEl.children.filter(node => node.tagName === "BUTTON"); };
  assert.deepEqual(buttons().map(b => b.textContent), ["OfferClient A", "OfferClient B"]);
  h.ctx.waiting = true;
  h.ctx.nav.waiting = [
    ...h.ctx.nav.threads.map(row => ({ ...row, waiting: true })),
    { action: { id: "mail", status: "pending" }, spaceId: "b", space: b, title: "Offer", waiting: true, environmentId: "h1", threadId: "offer-b" },
    // This device has no access to the computer that asked, and the request can still be answered here.
    { action: { id: "gate", status: "pending" }, spaceId: "a", space: a, waiting: true, threadId: "away" },
    { issue: "ab", spaceId: "a", space: a, title: "Choose", waiting: true },
  ];
  const rows = buttons();
  assert.deepEqual(rows.map(b => b.textContent.replace(/\?$/, "")),
    ["OfferClient A", "OfferClient B", "OfferClient B", "Thread unavailableClient A", "ChooseClient A · Kata"]);
  // What the thread asks has its own line under the Space.
  h.said["offer-a"] = { question: { questions: [{ question: "Which one?" }] } };
  h.ctx.listSignature = undefined;
  assert.equal(buttons()[0].textContent, "OfferClient AWhich one??");
  assert.deepEqual(rows.map(b => !!b.disabled), [false, false, false, true, false]);

  // Threads at rest in an archived Space leave the list for search. One that needs the person stays, marked, and so does a waiting decision.
  const f = makeHarness(true), old = { id: "old", name: "Flat", archived: true };
  f.ctx.nav.spaces = [...f.ctx.nav.spaces, old];
  const filed = more => ({ environmentId: "h1", spaceId: "old", space: old, ...more });
  f.ctx.nav.threads = [{ environmentId: "h1", threadId: "p1", spaceId: "personal", space: f.ctx.nav.spaces[1], title: "Lease" },
    filed({ threadId: "rest", title: "Paint" }), filed({ threadId: "asks", title: "Tiles", waiting: true })];
  f.api.recent();
  assert.deepEqual(f.recentEl.children.filter(node => node.tagName === "BUTTON").map(b => b.textContent), ["Tiles?Flat · Archived", "LeasePersonal"]);
  f.ctx.searching = true;
  f.api.recent();
  assert.deepEqual(f.recentEl.children.filter(node => node.tagName === "BUTTON").map(b => b.textContent.slice(0, 5)), ["Lease", "Paint", "Tiles"]);
  // The filter for what waits narrows the list, not the search over it. Tet's hidden helper stays out even when it asks.
  const titles = () => f.recentEl.children.filter(node => node.tagName === "BUTTON").map(b => b.textContent.slice(0, 5));
  const threads = f.ctx.nav.threads, asking = threads[2];
  const helper = { environmentId: "h1", threadId: "help", spaceId: "personal", space: threads[0].space, title: "Helper", waiting: true, hiddenHelper: true };
  f.ctx.nav.threads = [...threads, { ...threads[0], threadId: "done", title: "Taxes", settled: true }, helper];
  f.ctx.nav.waiting = [asking, helper, { issue: "ab", spaceId: "personal", space: threads[0].space, title: "Choose", waiting: true }];
  f.ctx.waiting = true;
  f.ctx.included = row => !!row.waiting;
  f.ctx.listSignature = undefined;
  f.api.recent();
  assert.deepEqual(titles(), ["Lease", "Paint", "Tiles", "Taxes"]);
  f.ctx.searching = false;
  f.api.recent();
  assert.deepEqual(titles(), ["Tiles", "Helpe", "Choos"]);
  f.ctx.waiting = false;
  f.ctx.included = () => true;
  f.ctx.nav.threads = threads;
  // The person asked for that Space, so nothing of it is missing.
  f.ctx.selectedSpaces.add("old");
  f.ctx.included = row => row.spaceId === "old";
  f.api.recent();
  assert.match(f.recentEl.textContent, /Flat · Archived.*Paint/);
  f.ctx.selectedSpaces.clear();
  f.ctx.included = () => true;
  f.api.recent();
  // Dropping a thread on the heading of an archived Space, or choosing it in “Move to…”, moves it there.
  await f.api.moveRowToSpace(f.ctx.nav.threads[0], "old");
  assert.deepEqual(f.homeCalls.map(([method, , to]) => [method, to]), [["previewMove", "old"], ["move", "old"]]);
  f.ctx.waiting = true;
  f.ctx.nav.waiting = [{ issue: "ab", spaceId: "old", space: old, title: "Choose", waiting: true }];
  f.api.recent();
  assert.equal(f.recentEl.children.find(node => node.tagName === "BUTTON").textContent, "ChooseFlat · Archived · Kata?");
  for (const i of [1, 2, 4]) rows[i].onclick();
  assert.deepEqual(h.opened.map(({ spaceId, threadId, section }) => [spaceId, threadId ?? section.issue]), [["b", "offer-b"], ["b", "offer-b"], ["a", "ab"]]);
});

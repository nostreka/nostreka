// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { spaceLabel } from "../client/view/integration.js";
import { runInNewContext } from "node:vm";

const chrome = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/^export \{.*$/gm, "").replace(/^export /gm, "");

function picker(history = []) {
  const nodes = [];
  function node(ns, tag) {
    const el = { tag, value: "", children: [], dataset: {}, style: { setProperty() {} },
      classList: { add() {}, remove() {}, contains: name => el.className === name },
      addEventListener(type, fn) { this[type] = fn; }, setAttribute() {}, remove() {}, scrollIntoView() {},
      focus() { win.document.activeElement = this; },
      append(...items) { this.children.push(...items); }, prepend(...items) { this.children.unshift(...items); },
      after(item) { this.append(item); }, replaceChildren(...items) { this.children = items; },
      contains(item) { return this.children.some(c => c === item || c.contains?.(item)); },
      querySelectorAll(selector) {
        return nodes.filter(n => n.className === "sheet-row" && this.contains(n) && (!selector.endsWith(":enabled") || !n.disabled));
      },
      querySelector(selector) { if (selector === ".sheet-row") return this.querySelectorAll(selector)[0]; },
      click() { if (!this.disabled) return this.onclick(); },
    };
    nodes.push(el);
    return el;
  }
  const source = { isConnected: true };
  const win = { document: { createElementNS: node, createXULElement: node, getElementById: node, createDocumentFragment: node },
    gZenWorkspaces: { addChangeListeners() {} }, gBrowser: { selectedTab: source, tabContainer: node(null, "tabs") }, MutationObserver: class { disconnect() {} },
    addEventListener() {}, setTimeout() {}, clearTimeout() {} };
  const spaces = [{ id: "personal", name: "Personal" }, { id: "work", name: "Warsztat" }];
  const owner = { ready: true, account: "a", name: "Draugr", environmentId: "remote",
    threads: new Map([["idle", { id: "idle", title: "Łódź" }], ["child", { id: "child", title: "Łódź", nested: true }]]) };
  const other = { environmentId: "other", name: "Other",
    threads: new Map([["old", { id: "old", title: "Łódź", lastMessageAt: "2026-01-02" }]]) };
  const threadSpaces = { '["remote","idle"]': "work", '["remote","child"]': "work", '["other","old"]': "personal" };
  const open = [], picked = [], errors = [], asked = [], went = [], found = [];
  const code = chrome("").match(/^function (?:conversationRows|needOf|installBrowserAccess|threadView|sharedReference|browserThread)\([\s\S]*?^}/gm).join("\n");
  const api = runInNewContext(code + "\n({ conversationRows, installBrowserAccess })", {
    pl: true, windows: new Set([win]), catalogPending: false, catalog: { spaces, threadSpaces, history }, allHosts: () => [owner, other], away: host => !host.ready,
    tabs: () => [], SessionStore: { getClosedTabDataForWindow: () => [] }, homeHost: () => null, shownStatus: () => "", busy: () => false,
    hostFor: id => id === owner.environmentId && owner, spaceOf: ref => threadSpaces[JSON.stringify([ref.environmentId, ref.threadId])] ?? "work",
    broker: async (...args) => { asked.push(args); }, openWaitingThread: (_, owner, thread, messageId) => { went.push([thread.id, messageId]); }, isContactThread: () => false,
    openTabFor: () => open[0], viewFor: tab => tab, ownerOf: view => view.account === owner.account && owner,
    openView(window, view, background) { assert.equal(window, win); assert.equal(background, true); view.account = owner.account; open.push(view); return view; },
    browserNotice(_, message) { errors.push(message); return { remove() {} }; },
  });
  const pending = { count: 0 }, waitingList = [];
  const install = runInNewContext(chrome("Conversations") + "\ninstallConversations", { pl: true, t: (en, pl) => pl, spaceLabel, waitingCount: () => pending, matchesShortcut: () => false, shortcutTooltip() {} });
  const { pickThread, nextWaiting } = install(win, { locale: "pl", space: () => "work", spaces: () => spaces, hasHome: () => true, wake: async () => {}, waitingRows: () => ({ rows: [...waitingList] }), selected: () => ({}),
    sources: () => ({ loading: false, offline: ["Hlidskjalf"] }),
    entries: scope => api.conversationRows(win, scope), onError: assert.fail,
    search: async (...args) => { asked.push(args); return { hits: found }; } });
  const access = api.installBrowserAccess(win, pickThread);
  const input = nodes.find(n => n.className === "sheet-query").children.find(n => n.type === "search");
  const list = nodes.find(n => n.className === "sheet-rows");
  const draft = node(null, "browser");
  draft.isConnected = true;
  draft.focus();
  const waiting = nodes.find(n => n.className === "sheet-header").children.find(n => n.className === "waiting-filter");
  return { win, threadSpaces, asked, went, found, nodes, spaces, nextWaiting, waitingList, owner, open, picked, errors, waiting, pending, threads: nodes.find(n => n.className === "threads"),
    draftFocused: () => win.document.activeElement === draft,
    show: () => access(source, tab => picked.push(tab)),
    results: () => list.querySelectorAll(".sheet-row"), key: key => input.keydown({ key, preventDefault() {} }),
    search(value) { input.value = value; input.input(); } };
}

// A recent offline match must never redirect Enter to a different host with the same title.
test("sharing searches all Spaces and opens the idle target once in the background", async () => {
  const p = picker();
  p.show();
  p.search("lodz");
  assert.deepEqual(p.results().map(b => b.disabled), [true, false]);
  await p.key("Enter");
  assert.equal(p.picked.length, 0);
  p.key("ArrowDown");
  const stale = p.results()[1];
  await p.key("Enter");
  await stale.click();
  assert.deepEqual(p.picked.map(view => view.threadId), ["idle"]);
  p.show();
  p.search("warsztat");
  assert.equal(p.results().length, 1);
  await p.results()[0].click();
  assert.equal(p.open.length, 1);
  assert.deepEqual(p.picked, [p.open[0], p.open[0]]);
});

// The tab of a continued import keeps its archive reference, which used to refuse every shared tab.
test("a conversation continued from an imported chat takes a shared tab", async () => {
  const ref = { source: "backup", environmentId: "Hermes", threadId: "old" };
  const p = picker([{ ref, live: { environmentId: "remote", threadId: "idle" }, title: "Audyt", spaceId: "work" }]);
  p.show();
  p.search("audyt");
  await p.key("Enter");
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.picked.map(view => [view.threadId, view.originRef]), [["idle", ref]]);
});

// Catches the owner's list losing a thread of a hidden Space, a search that narrows to what the open conversation may
// read, and a passage that is opened from that conversation's Space instead of its own.
test("the owner tells same-named threads of two hidden Spaces apart and opens a passage at its source", async () => {
  const p = picker(), timers = [];
  p.win.setTimeout = run => { timers.push(run); };
  p.spaces[1].seesOthers = false;
  for (const [id, name] of [["a", "Klient A"], ["b", "Klient B"]]) {
    p.spaces.push({ id, name, seesOthers: false, visibleToOthers: false });
    p.owner.threads.set("offer-" + id, { id: "offer-" + id, title: "Oferta" });
    p.threadSpaces[JSON.stringify(["remote", "offer-" + id])] = id;
    p.found.push({ ref: { source: "seszat", environmentId: "remote", threadId: "offer-" + id, messageId: "m-" + id }, text: "Rabat " + id });
  }
  const text = node => typeof node === "string" ? node : [node.textContent, ...node.children.map(text)].filter(Boolean).join(" ");
  const rows = title => p.results().map(text).filter(row => row.includes(title));
  p.threads.click();
  assert.deepEqual(["Klient A", "Klient B"].map(name => rows("Oferta").filter(row => row.includes(name)).length), [1, 1]);
  p.search("oferta");
  assert.equal(rows("Klient").length, 2);
  p.search("rabat");
  timers.splice(0);
  p.search("rabat");
  await timers[0]();
  assert.deepEqual(p.asked, [[undefined, "rabat", false]]);
  const passage = p.results().find(row => text(row).includes("Klient B"));
  await passage.click();
  assert.deepEqual(JSON.parse(JSON.stringify(p.asked[1])), ["resolve", { ref: p.found[1].ref, spaceId: "b" }]);
  assert.deepEqual(p.went, [["offer-b", "m-b"]]);
  // Tet no longer knows one of the Spaces, so its thread leaves the list.
  p.spaces.pop();
  p.threads.click();
  p.search("oferta");
  assert.deepEqual(rows("Oferta").map(row => row.includes("Klient A")), [true]);
});

// Sharing a background tab must let the user keep typing in the current draft.
test("sharing returns focus to the draft after either Enter or a click", async () => {
  const p = picker();
  for (const keyboard of [true, false]) {
    p.show();
    assert.equal(p.draftFocused(), false);
    p.search("warsztat");
    if (keyboard) await p.key("Enter");
    else await p.results()[0].click();
    assert.equal(p.draftFocused(), true);
  }
});

// An empty counter should disappear unless it is the way out of the active filter.
test("the last waiting item can disappear without trapping the user in the filter", () => {
  const p = picker();
  p.threads.click();
  assert.equal(p.waiting.hidden, true);
  p.threads.click();
  p.pending.count = 1;
  p.threads.click();
  assert.equal(p.waiting.hidden, false);
  p.pending.count = 0;
  p.waiting.click();
  assert.equal(p.waiting.hidden, false);
  p.waiting.click();
  assert.equal(p.waiting.hidden, true);
  // Closing the list turns the filter off, so the next search covers every thread.
  p.waiting.click();
  p.threads.click();
  p.threads.click();
  assert.equal(p.waiting.hidden, true);
});

// A repeated press must walk the whole list, also when the person answers a thread on the way.
test("the next waiting thread follows the list, wraps around and survives an answer", async () => {
  const p = picker();
  const opened = [];
  const row = (id, time) => ({ time, title: id, spaceId: "work", refs: [{ environmentId: "remote", threadId: id }], open: () => opened.push(id) });
  p.waitingList.push(row("old", 1), row("new", 3), row("middle", 2));
  for (let i = 0; i < 4; i++) await p.nextWaiting();
  assert.deepEqual(opened, ["new", "middle", "old", "new"]);
  p.waitingList.splice(1, 1);
  await p.nextWaiting();
  assert.equal(opened.at(-1), "middle");
});

// An account change while the sheet is open must revoke the old choice.
test("a stale host account cannot receive the source tab", async () => {
  const p = picker();
  p.show();
  p.search("draugr");
  p.owner.account = "b";
  await p.key("Enter");
  assert.deepEqual(p.errors, ["Wątek jest niedostępny."]);
  assert.equal(p.open.length + p.picked.length, 0);
});

// Catches a filter that keeps hiding threads after its Space became a project, when nothing is left to turn it off with.
test("the Space filter lets go of a project that moved into a Space", () => {
  const p = picker();
  p.threads.click();
  p.nodes.find(n => n.className === "sheet-header").children[3].click();
  const check = p.nodes.filter(n => n.type === "checkbox").at(-1);
  check.checked = true;
  check.onchange();
  assert.equal(p.results().length, 1);
  p.spaces[1].parentId = "personal";
  p.threads.click();
  p.threads.click();
  assert.equal(p.results().length, 2);
});

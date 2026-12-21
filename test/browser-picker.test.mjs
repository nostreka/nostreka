// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const chrome = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/^export \{.*$/gm, "").replace(/^export /gm, "");

function picker() {
  const nodes = [];
  function node(ns, tag) {
    const el = { tag, value: "", children: [], dataset: {}, style: { setProperty() {} },
      classList: { add() {}, remove() {}, contains: name => el.className === name },
      addEventListener(type, fn) { this[type] = fn; }, setAttribute() {}, remove() {}, focus() {}, scrollIntoView() {},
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
    gZenWorkspaces: { addChangeListeners() {} }, gBrowser: { selectedTab: source }, MutationObserver: class { disconnect() {} },
    addEventListener() {}, setTimeout() {}, clearTimeout() {} };
  const spaces = [{ id: "personal", name: "Personal" }, { id: "work", name: "Warsztat" }];
  const owner = { ready: true, account: "a", name: "Draugr", environmentId: "remote",
    threads: new Map([["idle", { id: "idle", title: "Łódź" }], ["child", { id: "child", title: "Łódź", nested: true }]]) };
  const other = { environmentId: "other", name: "Other",
    threads: new Map([["old", { id: "old", title: "Łódź", lastMessageAt: "2026-01-02" }]]) };
  const threadSpaces = { '["remote","idle"]': "work", '["remote","child"]': "work", '["other","old"]': "personal" };
  const open = [], picked = [], errors = [];
  const code = chrome("").match(/^function (?:conversationRows|installBrowserAccess)\([\s\S]*?^}/gm).join("\n");
  const api = runInNewContext(code + "\n({ conversationRows, installBrowserAccess })", {
    windows: new Set([win]), catalogPending: false, catalog: { spaces, threadSpaces, history: [] }, allHosts: () => [owner, other],
    tabs: () => [], SessionStore: { getClosedTabDataForWindow: () => [] }, homeHost: () => null, status: () => "",
    hostFor: id => id === owner.environmentId && owner, spaceOf: () => "work", isContactThread: () => false,
    openTabFor: () => open[0], threadView: (_, thread) => ({ threadId: thread.id }), sharedReference: tab => tab,
    openView(window, view, background) { assert.equal(window, win); assert.equal(background, true); open.push(view); return view; },
    browserNotice(_, message) { errors.push(message); return { remove() {} }; },
  });
  const install = runInNewContext(chrome("Conversations") + "\ninstallConversations", { waitingCount: () => ({ count: 0 }) });
  const { pickThread } = install(win, { locale: "pl", spaces: () => spaces, hasHome: () => true, waitingRows: () => ({ rows: [] }),
    entries: scope => api.conversationRows(win, scope), onError: assert.fail });
  const access = api.installBrowserAccess(win, "pl", pickThread);
  const input = nodes.find(n => n.type === "search");
  const list = nodes.find(n => n.className === "sheet-rows");
  return { owner, open, picked, errors, show: () => access(source, tab => picked.push(tab)),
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
  assert.deepEqual(p.picked, [{ threadId: "idle" }]);
  p.show();
  p.search("warsztat");
  assert.equal(p.results().length, 1);
  await p.results()[0].click();
  assert.equal(p.open.length, 1);
  assert.deepEqual(p.picked, [p.open[0], p.open[0]]);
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

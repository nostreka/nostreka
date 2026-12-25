// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaScreens.sys.mjs", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace(/^export /gm, "");

// As much of a window as the screens touch. The browser shows every tab that comes to the front.
function openWindow() {
  let clock = 0, selected;
  const saved = new Map(), listeners = {}, inner = new Set(), asked = [];
  const emit = (type, target) => { for (const run of listeners[type] ?? []) run({ target }); };
  const win = { document: { getElementById: () => null }, setTimeout() {}, addEventListener(type, run) { (listeners[type] ??= []).push(run); },
    BrowserCommands: { back() { asked.push("browser"); } }, gZenCommonActions: { shouldCloseTabOnBack: () => false }, openPreferences: async () => {} };
  const gBrowser = win.gBrowser = { tabs: [], webNavigation: { canGoBack: false }, tabContainer: { _invalidateCachedVisibleTabs() {} },
    get visibleTabs() { return this.tabs.filter(tab => !tab.hidden); },
    get selectedTab() { return selected; },
    set selectedTab(tab) {
      selected = tab;
      tab.lastAccessed = ++clock;
      if (tab.hidden) { tab.attributes.delete("hidden"); emit("TabShow", tab); }
    },
    setSuccessor(tab, next) { tab.successor = next; },
    removeTab(tab) {
      tab.closing = true;
      emit("TabClose", tab);
      this.tabs.splice(this.tabs.indexOf(tab), 1);
      if (selected === tab) this.selectedTab = tab.successor;
    } };
  win.gBrowser = gBrowser;
  const { installScreens, hideScreen } = runInNewContext(source + "\n({ installScreens, hideScreen })", {
    SessionStore: { getCustomTabValue: tab => saved.get(tab) ?? "", setCustomTabValue: (tab, key, value) => saved.set(tab, value) },
    Services: { wm: { getEnumerator: () => [win] } } });
  const add = name => {
    const attributes = new Map();
    const tab = { name, attributes, isConnected: true, closing: false, lastAccessed: ++clock, ownerDocument: { defaultView: win },
      get hidden() { return attributes.has("hidden"); }, get selected() { return selected === tab; },
      hasAttribute: key => attributes.has(key), setAttribute: (key, value) => attributes.set(key, value) };
    gBrowser.tabs.push(tab);
    return tab;
  };
  const screens = installScreens(win, { inner: tab => inner.has(tab), back: tab => { inner.delete(tab); asked.push("page"); } });
  return { win, gBrowser, add, emit, saved, inner, asked,
    open(name) {
      const tab = add(name);
      hideScreen(tab);
      screens.enter(tab);
      gBrowser.selectedTab = tab;
      return tab;
    },
    back() { win.BrowserCommands.back(); return selected.name; },
    listed: () => gBrowser.visibleTabs.map(tab => tab.name) };
}

// Catches screens that turn up among the tabs, and Back that ends somewhere else than where the person came from.
test("screens stay out of the tabs and Back walks through them to where the person was", () => {
  const { gBrowser, add, open, back, listed, inner, asked } = openWindow();
  add("another page");
  gBrowser.selectedTab = add("page");
  open("space");
  inner.add(open("project"));
  assert.deepEqual(listed(), ["another page", "page"]);
  // The page first leaves its own files or task.
  assert.equal(back(), "project");
  assert.deepEqual(asked, ["page"]);
  assert.equal(back(), "space");
  assert.equal(back(), "page");
  assert.equal(back(), "page");
  assert.deepEqual(asked, ["page", "browser"]);
  assert.deepEqual(listed(), ["another page", "page"]);
});

// Catches a closed screen that leaves the person on an unrelated tab, and Back into a tab that is gone.
test("closing a screen or the page behind it still leads somewhere the person was", () => {
  const { gBrowser, add, open, back } = openWindow();
  const older = add("older page"), page = add("page");
  gBrowser.selectedTab = older;
  gBrowser.selectedTab = page;
  gBrowser.removeTab(open("space"));
  assert.equal(gBrowser.selectedTab.name, "page");
  open("settings");
  gBrowser.removeTab(page);
  assert.equal(back(), "older page");
});

// Catches hidden pages that pile up behind the window, where nobody can find and close them.
test("only the latest screens stay loaded", () => {
  const { gBrowser, add, open } = openWindow();
  gBrowser.selectedTab = add("page");
  for (let i = 0; i < 40; i++) open("task " + i);
  assert.ok(gBrowser.tabs.length <= 18, String(gBrowser.tabs.length));
  assert.equal(gBrowser.selectedTab.name, "task 39");
  assert.ok(gBrowser.tabs.some(tab => tab.name === "page"));
});

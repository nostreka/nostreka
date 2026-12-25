// SPDX-License-Identifier: MPL-2.0
// Nostreka's own screens: a Space, a project, a task, a document, Manage Spaces and Settings. Each lives in a hidden
// tab, so it comes back with its text and its place, while the sidebar lists only pages and threads.
import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";

const mark = "nostreka-screen";
export const settingsURL = "about:preferences";
// So many screens stay loaded, on the way back and besides it.
const KEEP = 8;

const live = tab => !!tab?.isConnected && !tab.closing;
export const isScreen = tab => !!tab?.hasAttribute(mark);
export const isSettings = tab => tab?.linkedBrowser?.currentURI?.specIgnoringRef === settingsURL;
// The person asks for a separate tab the way they do for a link. A shortcut holds the same keys without meaning it.
export function wantsTab(event) {
  if (!event?.metaKey && !event?.ctrlKey) return false;
  return event.type === "command" ? (event.sourceEvent ?? event).target?.localName === "toolbarbutton" : event.type === "click";
}

// Every window has its own copy of a tab, under the same ID.
const copies = tab => !tab.id ? [] : [...Services.wm.getEnumerator("navigator:browser")]
  .map(win => win.document.getElementById(tab.id)).filter(other => other && other !== tab && live(other));

// The browser hides no tab that is in front, and shows one that comes there.
function conceal(tab) {
  if (tab.hidden) return;
  tab.setAttribute("hidden", "true");
  tab.ownerDocument.defaultView.gBrowser.tabContainer._invalidateCachedVisibleTabs();
}

export function hideScreen(tab) {
  tab.setAttribute(mark, "true");
  conceal(tab);
}

// `inner` tells that the page can go back by itself, and `back` makes it.
export function installScreens(win, { inner, back: goBack }) {
  const { gBrowser, BrowserCommands, gZenCommonActions, openPreferences } = win;
  // The tabs the person came through. The last one is the screen in front.
  let trail = [];

  function previous(tab) {
    const way = trail.at(-1) === tab ? trail.slice(0, -1) : [];
    return way.findLast(other => live(other) && other !== tab) ??
      gBrowser.visibleTabs.filter(other => live(other) && other !== tab && !isScreen(other))
        .reduce((last, other) => !last || other.lastAccessed > last.lastAccessed ? other : last, undefined);
  }

  // Called before `tab` comes to the front.
  function enter(tab, from = gBrowser.selectedTab) {
    if (from !== tab) {
      if (trail.at(-1) !== from) trail = [from];
      trail = [...trail, tab].slice(-KEEP);
    }
    const next = previous(tab);
    if (next) gBrowser.setSuccessor(tab, next);
    const spare = gBrowser.tabs.filter(other => isScreen(other) && live(other) && !other.selected && !trail.includes(other))
      .sort((a, b) => b.lastAccessed - a.lastAccessed);
    for (const other of spare.slice(KEEP)) gBrowser.removeTab(other, { animate: false, skipSessionStore: true });
  }

  function leave() {
    const tab = gBrowser.selectedTab;
    if (inner(tab)) {
      goBack(tab);
      return true;
    }
    const next = previous(tab);
    if (!next) return false;
    const at = trail.lastIndexOf(next);
    trail = trail.slice(0, at + 1);
    gBrowser.selectedTab = next;
    return true;
  }

  // Settings has a history of its own, which comes first.
  const canLeave = () => isScreen(gBrowser.selectedTab) &&
    !(isSettings(gBrowser.selectedTab) && gBrowser.webNavigation.canGoBack) && (inner(gBrowser.selectedTab) || !!previous(gBrowser.selectedTab));
  const { back } = BrowserCommands;
  BrowserCommands.back = function (event) {
    if (canLeave() && leave()) return;
    return back.call(this, event);
  };
  const closesOnBack = gZenCommonActions.shouldCloseTabOnBack;
  gZenCommonActions.shouldCloseTabOnBack = function () {
    return isScreen(gBrowser.selectedTab) ? canLeave() : closesOnBack.call(this);
  };

  // Settings also opens from the menu, a shortcut and other parts of the browser.
  win.openPreferences = async function (...args) {
    const separate = wantsTab(win.event);
    const from = gBrowser.selectedTab, before = new Set(gBrowser.tabs);
    const result = await openPreferences.apply(this, args);
    const tab = gBrowser.selectedTab;
    if (tab !== from && !separate && (isScreen(tab) || !before.has(tab))) showSettings(tab, from);
    return result;
  };
  function showSettings(tab, from) {
    for (const copy of [tab, ...copies(tab)]) hideScreen(copy);
    SessionStore.setCustomTabValue(tab, mark, "true");
    enter(tab, from);
  }

  // Settings has no view that remembers this.
  function restored(tab) {
    if (SessionStore.getCustomTabValue(tab, mark) === "true") hideScreen(tab);
  }
  win.addEventListener("TabShow", ({ target }) => { if (isScreen(target)) conceal(target); });
  win.addEventListener("TabOpen", ({ target }) => win.setTimeout(() => {
    if (live(target) && copies(target).some(isScreen)) hideScreen(target);
  }, 0));
  win.addEventListener("SSTabRestoring", ({ target }) => restored(target));
  for (const tab of gBrowser.tabs) restored(tab);
  win.addEventListener("TabClose", ({ target }) => { trail = trail.filter(tab => tab !== target); });

  return { enter, showSettings };
}

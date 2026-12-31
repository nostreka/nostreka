// SPDX-License-Identifier: MPL-2.0

"use strict";

add_task(async function test_conversation_ranking() {
  await gZenWorkspaces.promiseInitialized;
  const { host } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
  const { ZenUrlbarProviderGlobalActions } = ChromeUtils.importESModule(
    "resource:///modules/ZenUBActionsProvider.sys.mjs"
  );
  const provider = new ZenUrlbarProviderGlobalActions();
  const saved = { enabled: host.enabled, threads: host.threads };
  const newTab = gURLBar.getAttribute("zen-newtab");
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 60000).toISOString();
  host.enabled = true;
  host.threads = new Map([
    ["archive", { title: "Plan archive", lastMessageAt: now, archivedAt: now }],
    ["older", { title: "Plan A", lastMessageAt: earlier }],
    ["newer", { title: "Plan B", lastMessageAt: now }],
    ["exact", { title: "Plan", lastMessageAt: earlier, settledAt: now }],
  ]);
  gURLBar.setAttribute("zen-newtab", "true");
  try {
    is(provider.getPriority({ searchString: "Pla" }), 0, "Partial matches leave web search in charge");
    is(provider.getPriority({ searchString: "Plan", isPrivate: true }), 0, "Private searches ignore conversations");
    async function query(searchString) {
      const context = { searchString, trimmedLowerCaseSearchString: searchString.toLowerCase(), maxResults: 10 };
      const results = [];
      await provider.startQuery(context, (_, result) => results.push(result));
      return { priority: provider.getPriority(context), results };
    }
    const { priority, results } = await query("Plan");
    is(priority, 2, "An exact title takes priority over web search");
    Assert.deepEqual(results.map(result => result.payload.title), ["Plan", "Plan B", "Plan A", "New thread: “Plan”"],
                     "Exact match first, then the recent conversations, then a new thread");
    Assert.deepEqual(results.filter(result => result.heuristic).map(result => result.payload.title),
                     ["Plan"], "Enter opens the exact match");
    Assert.deepEqual((await query("Pla")).results.map(result => result.suggestedIndex), [-2, -2, -2, -1],
                     "Threads stand below the pages, above a new thread");
    const empty = (await query("")).results.filter(result => result.suggestedIndex < 0);
    Assert.deepEqual(empty.map(result => [result.payload.title, result.payload.selectFirst]), [["New thread", true]],
                     "An empty field leaves the list to pages and starts on a new thread");
  } finally {
    Object.assign(host, saved);
    if (newTab === null) gURLBar.removeAttribute("zen-newtab");
    else gURLBar.setAttribute("zen-newtab", newTab);
  }
});

add_task(function test_thread_navigation_order() {
  const strip = document.createXULElement("vbox");
  function row(id, order) {
    const item = document.createXULElement("hbox");
    item.id = id;
    if (order) item.style.setProperty("--nostreka-thread-order", order);
    strip.append(item);
    return item;
  }
  const page = row("page");
  const second = row("second");
  row("older", -3);
  const newest = row("newest", -4);
  row("child", -5).setAttribute("nostreka-fold-hidden", "true");
  row("tile").setAttribute("zen-essential", "true");
  row("pin").pinned = true;
  const rows = Array.from(strip.children);
  window.Nostreka.sortSidebarRows(rows);
  const expanded = document.documentElement.getAttribute("zen-sidebar-expanded") === "true";
  const expected = expanded ? ["tile", "newest", "older", "pin"] : ["tile", "pin", "newest", "older"];
  Assert.deepEqual(rows.map(item => item.id), [...expected, "page", "second"],
                   "Keyboard navigation follows visible sidebar order, skipping folded children");
  is(window.Nostreka.sidebarInsertionPoint(newest), page, "Inserting before a thread targets the start of Tabs");
  is(window.Nostreka.sidebarInsertionPoint(second), second, "An ordinary tab keeps its insertion point");
});

add_task(async function test_open_new_tab_field_follows_computers() {
  const { host, hostsTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
  const savedEnabled = host.enabled;
  const enable = value => {
    host.enabled = value;
    Services.obs.notifyObservers(null, hostsTopic);
  };
  const offers = (...labels) => Array.from(gURLBar.view.panel.querySelectorAll(".urlbarView-row"))
    .some(row => labels.some(label => row.textContent.includes(label)));
  enable(false);
  gZenUIManager.handleNewTab(false, false, "tab", true);
  try {
    await TestUtils.waitForCondition(() => offers("Set up local AI", "Skonfiguruj lokalne AI"), "A fresh profile offers setup");
    is(gURLBar.view.selectedRowIndex, 0, "The first action is selected for you");
    enable(true);
    await TestUtils.waitForCondition(
      () => offers("New thread", "Nowy wątek") && !offers("Set up local AI", "Skonfiguruj lokalne AI"),
      "The open field replaces setup once a computer appears"
    );
    // Nothing is selected until the rows of the previous list are gone.
    await TestUtils.waitForCondition(
      () => gURLBar.view.selectedResult?.payload.selectFirst,
      "Enter in the empty field opens a new thread"
    );
  } finally {
    gURLBar._zenHandleUrlbarClose?.(true, true);
    gURLBar.view.close();
    enable(savedEnabled);
  }
});

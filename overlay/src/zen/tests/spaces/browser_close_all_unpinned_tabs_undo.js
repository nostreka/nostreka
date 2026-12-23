// SPDX-License-Identifier: MPL-2.0

"use strict";

// Undo must restore the whole batch even when only one tab fits in Recently Closed.
add_task(async function test_undo_clear_tabs() {
  await SpecialPowers.pushPrefEnv({
    set: [["browser.tabs.warnOnCloseOtherTabs", true], ["browser.sessionstore.max_tabs_undo", 1]],
  });
  const workspace = await gZenWorkspaces.createAndSaveWorkspace("Undo");
  await gZenWorkspaces.changeWorkspace(workspace);
  const urls = ["https://example.com/?first", "https://example.com/?second"];
  try {
    const tabs = [];
    for (const url of urls) {
      tabs.push(await BrowserTestUtils.openNewForegroundTab(gBrowser, url));
    }
    const selected = await BrowserTestUtils.openNewForegroundTab(gBrowser, "https://example.com/?keep");
    await gZenWorkspaces.closeAllUnpinnedTabs();
    await TestUtils.waitForCondition(() => tabs.every(tab => !tab.isConnected), "Both background tabs closed");
    is(gBrowser.selectedTab, selected, "The active page stayed open");

    const undo = document.querySelector("#nostreka-undo button");
    ok(BrowserTestUtils.isVisible(undo), "Undo is available after clearing tabs");
    undo.click();
    await TestUtils.waitForCondition(
      () => urls.every(url => gBrowser.tabs.some(tab => tab.linkedBrowser.currentURI.spec === url)),
      "Undo restored both pages, including the one outside Recently Closed"
    );
    ok(!undo.isConnected, "Undo is dismissed after restoring the tabs");
  } finally {
    await gZenWorkspaces.removeWorkspace(workspace.uuid);
    await SpecialPowers.popPrefEnv();
  }
});

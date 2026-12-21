// SPDX-License-Identifier: MPL-2.0

"use strict";

add_task(async function test_saved_tabs_in_history() {
  await gZenWorkspaces.promiseInitialized;
  const { CustomizableUITestUtils } = ChromeUtils.importESModule(
    "resource://testing-common/CustomizableUITestUtils.sys.mjs"
  );
  const menu = new CustomizableUITestUtils(window);
  async function savedTabs() {
    await menu.openMainMenu();
    try {
      const history = PanelMultiView.getViewNode(document, "PanelUI-history");
      const shown = BrowserTestUtils.waitForEvent(history, "ViewShown");
      document.getElementById("appMenu-history-button").click();
      await shown;
      return Array.from(history.querySelectorAll('[data-l10n-id="nostreka-saved-tabs"]'));
    } finally {
      await menu.hideMainMenu();
    }
  }

  const active = gZenWorkspaces.getActiveWorkspace();
  is((await savedTabs()).length, 0, "A single tab set needs no History entry");
  const other = await gZenWorkspaces.createAndSaveWorkspace("Work", undefined, true);
  try {
    ok(!document.querySelector("#zen-workspaces-button, zen-workspace-icons"),
       "Even with multiple tab sets, there is no sidebar Spaces switcher");
    const entries = await savedTabs();
    Assert.deepEqual(entries.map(item => document.l10n.getAttributes(item).args.name),
                     [active.name, other.name], "History lists both saved sets in order");
    ok(entries[0].disabled && !entries[1].disabled, "Only the other set can be chosen");
  } finally {
    await gZenWorkspaces.removeWorkspace(other.uuid);
  }
  is((await savedTabs()).length, 0, "History removes stale entries when only one set remains");
});

add_task(async function test_move_tab_in_active_set() {
  const other = await gZenWorkspaces.createAndSaveWorkspace("Work", undefined, true);
  const menu = document.getElementById("moveTabOptionsMenu");
  const tab = BrowserTestUtils.addTab(gBrowser, "about:blank", { skipAnimation: true });
  const folders = [];
  const previous = TabContextMenu.contextTab;
  try {
    for (const [label, workspaceId] of [["Here", gZenWorkspaces.activeWorkspace], ["Elsewhere", other.uuid]]) {
      const filler = BrowserTestUtils.addTab(gBrowser, "about:blank", { skipAnimation: true });
      folders.push(await gZenFolders.createFolder([filler], { label, workspaceId, renameFolder: false }));
    }
    TabContextMenu.contextTab = tab;
    gZenPinnedTabManager.updatePinnedTabContextMenu(tab);
    menu.dispatchEvent(new Event("popupshowing"));
    await document.l10n.translateFragment(menu);
    const rows = [];
    for (const item of menu.children) {
      if (item.id === "context_moveToStart") break;
      if (!item.hidden && item.localName !== "menuseparator") rows.push(item);
    }
    Assert.deepEqual(rows.map(item => item.label),
                     ["Pinned", "Unpinned", "Here", "New Folder", "Essentials"],
                     "Only active folders appear, directly between the sections and New Folder");
    is(rows.at(-1).id, "context_zen-add-essential", "Move to Essentials comes last");
    rows[2].doCommand();
    is(tab.group, folders[0], "The folder command moves the tab into the active folder");
  } finally {
    menu.dispatchEvent(new Event("popuphidden"));
    TabContextMenu.contextTab = previous;
    BrowserTestUtils.removeTab(tab);
    for (const folder of folders) await folder.delete();
    await gZenWorkspaces.removeWorkspace(other.uuid);
  }
});

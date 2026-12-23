// SPDX-License-Identifier: MPL-2.0

"use strict";

// The unload button only shows in the expanded sidebar, and the test window
// can start with it collapsed. Toggling the pref applies the layout again.
add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.view.sidebar-expanded", false]],
  });
  await SpecialPowers.popPrefEnv();
  await TestUtils.waitForCondition(
    () => document.documentElement.hasAttribute("zen-sidebar-expanded"),
    "The sidebar should be expanded"
  );
});

add_task(async function test_Unload_Pinned_Split_From_Hovered_Tab() {
  await basicSplitNTabs(async tabs => {
    const buttons = tabs.map(tab => tab.querySelector(".tab-reset-button"));
    const visible = button => button.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    EventUtils.synthesizeMouseAtCenter(tabs[0], { type: "mousemove" });
    ok(!visible(buttons[0]), "An unpinned split has nothing to unload");

    const pinEvent = BrowserTestUtils.waitForEvent(tabs[0], "TabPinned");
    gBrowser.pinTab(tabs[0]);
    await pinEvent;
    for (const [i, tab] of tabs.entries()) {
      ok(tab.pinned && !tab.hasAttribute("pending"), "Tab is pinned and loaded");
      EventUtils.synthesizeMouseAtCenter(tab, { type: "mousemove" });
      await TestUtils.waitForCondition(
        () => visible(buttons[i]) && !visible(buttons[1 - i]),
        "Only the hovered tab shows its unload button"
      );
    }

    EventUtils.synthesizeMouseAtCenter(buttons[1], {});
    await TestUtils.waitForCondition(
      () => tabs.every(tab => tab.hasAttribute("pending")),
      "Clicking the unload button unloads every tab in the split"
    );
    ok(tabs.every(tab => tab.pinned), "Both tabs stay pinned");
    ok(!buttons.some(visible), "The unload buttons hide once the split is unloaded");

    EventUtils.synthesizeMouseAtCenter(gBrowser.tabpanels, {
      type: "mousemove",
    });
  });
});

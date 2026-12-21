// SPDX-License-Identifier: MPL-2.0

"use strict";

// Closing the full view or recreating the window must not route the button back to the popup.
add_task(async function test_tet_button_remembers_full_view() {
  const { installTet } = ChromeUtils.importESModule("resource:///modules/NostrekaTet.sys.mjs");
  await window.gZenWorkspaces.promiseInitialized;
  await SpecialPowers.pushPrefEnv({ set: [["nostreka.tetFullView", false]] });
  const button = document.querySelector("#nostreka-conversations .tet").cloneNode(true);
  button.hidden = false;
  const page = gBrowser.selectedTab;
  let tab;
  const options = {
    locale: "en", closeBar() {}, created() {}, removed() {}, opened() {},
    currentTab: () => tab,
    focusFull(target) {
      tab = target || gBrowser.addTrustedTab("about:blank", { skipAnimation: true, inBackground: true });
      tab.setAttribute("nostreka-tet", "true");
      gBrowser.selectedTab = tab;
    },
  };
  let panel = installTet(window, button, options);
  try {
    panel.full = true;
    panel.destroy();
    panel = installTet(window, button, options);
    button.click();
    is(gBrowser.selectedTab, tab, "The button recreates a closed full view");
    const first = tab;
    gBrowser.selectedTab = page;
    button.click();
    is(gBrowser.selectedTab, first, "A background Tet tab is reused");
    is(button.getAttribute("aria-current"), "true", "The button indicates the current view");
    ok(!panel.browser, "No popover was created");
    gBrowser.removeTab(tab, { animate: false });
    tab = null;
    ok(panel.fullForSelection({ pinned: true }, true), "Blocked splits keep full mode");
    panel.full = false;
    ok(!panel.fullForSelection({ pinned: true }, true), "A pinned page keeps the popup");
    ok(!panel.fullForSelection({ splitView: true }, true), "An existing split keeps the popup");
    ok(panel.fullForSelection({}, true), "An eligible page can open Tet beside it");
    button.click();
    ok(panel.browser && !panel.browser.hidden, "Explicitly shrinking restores the popup");
  } finally {
    panel.destroy();
    if (tab?.isConnected) gBrowser.removeTab(tab, { animate: false });
  }
});

// A percentage mask position used to drift from Tet, and the two hover boxes had different heights.
add_task(async function test_tet_header_geometry() {
  await window.gZenWorkspaces.promiseInitialized;
  await SpecialPowers.pushPrefEnv({ set: [["zen.view.sidebar-expanded", true]] });
  const header = document.getElementById("nostreka-conversations").cloneNode(true);
  header.style.cssText = "position: fixed; visibility: hidden; top: 0; left: 0";
  for (const button of header.querySelectorAll("button")) button.hidden = false;
  const bridge = header.querySelector(".bridge");
  const tet = header.querySelector(".tet");
  const spaces = header.querySelector(".spaces");
  const threads = header.querySelector(".threads");

  // Resolve the second mask layer's position against the space left by its image.
  const track = document.createElement("div");
  const marker = document.createElement("div");
  track.style.cssText = "position: absolute; inset: 0";
  marker.style.position = "absolute";
  track.append(marker);
  bridge.append(track);
  document.body.append(header);
  try {
    let drift = 0, height = 0, center = 0;
    for (let width = 174; width <= 600; width++) {
      header.style.width = width + "px";
      is(bridge.getBoundingClientRect().width, width, "Bridge width under test");
      const mask = getComputedStyle(bridge, "::before");
      const size = parseFloat(mask.maskSize.split(", ")[1]);
      track.style.right = size + "px";
      marker.style.left = mask.maskPositionX.slice(mask.maskPositionX.indexOf(",") + 1);
      const tile = tet.getBoundingClientRect();
      const left = spaces.getBoundingClientRect();
      const right = threads.getBoundingClientRect();
      const notch = marker.getBoundingClientRect().left + size / 2;
      drift = Math.max(drift, Math.abs(tile.left + tile.width / 2 - notch));
      height = Math.max(height, Math.abs(left.height - right.height));
      center = Math.max(center, Math.abs(left.y + left.height / 2 - right.y - right.height / 2));
    }
    ok(drift <= 0.5, "Maximum Tet to notch offset in px: " + drift);
    is(height, 0, "Hover boxes have equal heights");
    is(center, 0, "Hover boxes share a vertical center");
    // Gecko serializes the round keyword as superellipse(1).
    is(getComputedStyle(tet).cornerShape, "superellipse(1)", "Zen keeps Tet circular");
  } finally {
    header.remove();
  }
});

// SPDX-License-Identifier: MPL-2.0

"use strict";

// Our sections name groups that belong to Firefox and Zen. An update that renames one would leave a gap here.
add_task(async function test_every_section_has_its_settings() {
  await BrowserTestUtils.withNewTab("about:preferences", async browser => {
    const { contentWindow: win, contentDocument: doc } = browser;
    await win.gSearchResultsPane.initializeCategories();
    const buttons = doc.querySelectorAll("#categories > moz-page-nav-button[view]:not(.hidden-category, [hidden])");
    Assert.greater(buttons.length, 18, "The page lists browser, AI and computer sections");
    for (const button of buttons) {
      const view = button.getAttribute("view");
      await win.gotoPref(view);
      const section = doc.querySelector(`#mainPrefPane > [data-category="${view}"]`);
      ok(BrowserTestUtils.isVisible(section), view + " opens");
      ok(button.textContent.trim(), view + " has a name");
      const missing = Array.from(section.querySelectorAll("setting-group")).filter(group => !group.config);
      Assert.deepEqual(missing.map(group => group.groupId), [], view + " has all of its groups");
    }
  });
});

add_task(async function test_old_address_opens_the_same_section() {
  const tab = gBrowser.addTrustedTab("chrome://browser/content/nostreka/settings.xhtml#providers");
  try {
    await TestUtils.waitForCondition(() => tab.linkedBrowser.currentURI.spec === "about:preferences#providers",
      "A tab saved before Settings moved opens the new page");
  } finally {
    BrowserTestUtils.removeTab(tab);
  }
});

// Firefox translates its own screens as soon as the preference changes, and ours would stay in the old language.
add_task(async function test_a_new_language_waits_for_the_restart() {
  const { chooseLanguage, languageChoice, languageNeedsRestart, polish } =
    ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");
  const before = languageChoice(), next = polish ? "en" : "pl";
  chooseLanguage(next);
  Assert.equal(languageChoice(), next, "Settings shows the choice");
  ok(languageNeedsRestart(), "Settings offers the restart");
  ok(!Services.prefs.prefHasUserValue("intl.locale.requested"), "The screens keep one language until then");
  chooseLanguage(before);
  ok(!languageNeedsRestart(), "Going back needs no restart");
});

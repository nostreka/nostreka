// SPDX-License-Identifier: MPL-2.0
// Settings that only Zen's own window had, next to the Firefox settings they belong with.

import "chrome://browser/content/preferences/config/about-firefox.mjs";
import "chrome://browser/content/preferences/config/accessibility.mjs";
import "chrome://browser/content/preferences/config/account-sync.mjs";
import "chrome://browser/content/preferences/config/appearance.mjs";
import "chrome://browser/content/preferences/config/downloads.mjs";
import "chrome://browser/content/preferences/config/home-startup.mjs";
import "chrome://browser/content/preferences/config/languages.mjs";
import "chrome://browser/content/preferences/config/search.mjs";
import "chrome://browser/content/preferences/config/tabs-browsing.mjs";
import { SettingGroupManager } from "chrome://browser/content/preferences/config/SettingGroupManager.mjs";
import { ZenSettingsLinks } from "chrome://browser/content/zen-components/windows/settings/sections/ZenSettingsLinks.mjs";
import { Preferences } from "chrome://global/content/preferences/Preferences.mjs";

const { AppConstants } = ChromeUtils.importESModule("resource://gre/modules/AppConstants.sys.mjs");
const { gZenSpaceRoutingManager: routing } =
  ChromeUtils.importESModule("resource:///modules/zen/spacerouting/ZenSpaceRoutingManager.sys.mjs");
const { chooseLanguage, languageChoice, languageNeedsRestart } =
  ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");
const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");
const mac = AppConstants.platform === "macosx", windows = AppConstants.platform === "win";
const browserWindow = () => window.browsingContext.topChromeWindow;

/** Adds a setting stored in one preference and returns its row. */
function row(id, pref, { type = "bool", on, ...config } = {}) {
  Preferences.add({ id: pref, type });
  Preferences.addSetting({
    id, pref, ...config,
    ...(on && { deps: [on], disabled: deps => !deps[on].value }),
  });
  return { id, l10nId: id.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()) };
}
function register(id, items, l10nId = id.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase())) {
  SettingGroupManager.registerGroup(id, { l10nId, headingLevel: 2, items });
}
const itemsOf = (group, id) => {
  const { items } = SettingGroupManager.get(group);
  return id ? items.find(item => item.id === id).items : items;
};

// General
register("nostrekaDefaultBrowser", [{ id: "isNotDefaultPane", l10nId: "nostreka-make-default", control: "moz-box-button" }]);
itemsOf("startupHome").push(row("nostrekaContinue", "zen.workspaces.continue-where-left-off"));
// Firefox names its own home page here.
for (const { options = [] } of itemsOf("homepage")) {
  for (const option of options) if (option.l10nId === "home-mode-choice-default-fx") option.l10nId = "nostreka-home-default";
}
Preferences.addSetting({
  id: "nostrekaLanguage",
  get: languageChoice,
  set(value, _, setting) {
    chooseLanguage(value);
    setting.onChange();
  },
});
Preferences.addSetting({
  id: "nostrekaLanguageRestart",
  deps: ["nostrekaLanguage"],
  visible: languageNeedsRestart,
  onUserClick() {
    const cancel = Cc["@mozilla.org/supports-PRBool;1"].createInstance(Ci.nsISupportsPRBool);
    Services.obs.notifyObservers(cancel, "quit-application-requested", "restart");
    if (!cancel.data) Services.startup.quit(Services.startup.eAttemptQuit | Services.startup.eRestart);
  },
});
register("nostrekaLanguage", [
  { id: "nostrekaLanguage", l10nId: "nostreka-language-choice", control: "moz-select",
    options: ["system", "pl", "en"].map(value => ({ value, l10nId: "nostreka-language-" + value })) },
  { id: "nostrekaLanguageRestart", l10nId: "nostreka-language-restart", control: "moz-button" },
]);
itemsOf("translations").unshift(row("nostrekaTranslate", "browser.translations.enable"));
Preferences.addSetting({
  id: "nostrekaImport",
  visible: () => !!browserWindow().document.getElementById("nostreka-import"),
  onUserClick: () => browserWindow().document.getElementById("nostreka-import").doCommand(),
});
itemsOf("importBrowserData").splice(0, 1, { id: "nostrekaImport", l10nId: "nostreka-import", control: "moz-box-button" });

// Appearance
Preferences.addSetting({ id: "nostrekaMods", onUserClick: () => window.gotoPref("paneZenMarketplace") });
register("nostrekaMods", [{ id: "nostrekaMods", l10nId: "nostreka-mods-open", control: "moz-box-button" }]);
const layouts = { single: "single-toolbar", multiple: "multiple-toolbar", collapsed: "collapsed" };
row("nostrekaSingleToolbar", "zen.view.use-single-toolbar");
row("nostrekaExpandedSidebar", "zen.view.sidebar-expanded");
Preferences.addSetting({
  id: "nostrekaLayout",
  deps: ["nostrekaSingleToolbar", "nostrekaExpandedSidebar"],
  get: (_, { nostrekaSingleToolbar: single, nostrekaExpandedSidebar: expanded }) =>
    !expanded.value ? "collapsed" : single.value ? "single" : "multiple",
  set(layout, { nostrekaSingleToolbar: single, nostrekaExpandedSidebar: expanded }) {
    expanded.value = layout !== "collapsed";
    single.value = layout === "single";
  },
});
register("nostrekaSidebar", [
  { id: "nostrekaLayout", l10nId: "nostreka-layout", control: "moz-visual-picker",
    options: Object.entries(layouts).map(([value, image]) => ({
      value, l10nId: "nostreka-layout-" + value,
      controlAttrs: { class: "setting-chooser-item", imagesrc: `chrome://browser/content/zen-images/layouts/${image}.png` },
    })) },
  row("nostrekaTabsRight", "zen.tabs.vertical.right-side"),
  row("nostrekaNewTab", "zen.tabs.show-newtab-vertical"),
  row("nostrekaNewTabTop", "zen.view.show-newtab-button-top", { on: "nostrekaNewTab" }),
  row("nostrekaTint", "zen.browser-toolbar.tint-from-page"),
  row("nostrekaFlash", "zen.view.compact.toolbar-flash-popup"),
]);
register("nostrekaBackdrop", [{
  ...row("nostrekaBackdrop", "widget.windows.mica.toplevel-backdrop", {
    type: "int",
    visible: () => windows && window.matchMedia("(-moz-windows-mica)").matches,
    get: value => String(value === 1 || value === 2 ? value : 3),
    set: Number,
  }),
  l10nId: "nostreka-backdrop-material", control: "moz-select",
  options: [["1", "mica"], ["3", "mica-alt"], ["2", "acrylic"]].map(([value, name]) =>
    ({ value, l10nId: "zen-settings-window-backdrop-" + name })),
}]);

// Tabs and links
itemsOf("tabs", "tabsInteraction").push(
  row("nostrekaSkipPending", "zen.tabs.ctrl-tab.ignore-pending-tabs"),
  row("nostrekaSkipEssentials", "zen.tabs.ctrl-tab.ignore-essential-tabs"));
itemsOf("tabs", "tabsClosing").push(
  row("nostrekaRecentOnClose", "zen.tabs.select-recently-used-on-close"),
  row("nostrekaCloseOnBack", "zen.tabs.close-on-back-with-no-history"));
register("nostrekaPinned", [
  row("nostrekaRestorePinned", "zen.pinned-tab-manager.restore-pinned-tabs-to-pinned-url"),
  row("nostrekaSeparateEssentials", "zen.workspaces.separate-essentials"),
  row("nostrekaSyncPinned", "zen.window-sync.sync-only-pinned-tabs"),
]);
Preferences.addSetting({
  id: "nostrekaExternalLinks",
  get: () => routing.getDefaultExternalRoute() === "little-window",
  set(little) {
    routing.setDefaultExternalRoute(little ? "little-window" : "most-recent-space");
    routing.saveRoutes();
  },
});
register("nostrekaLittleWindow", [
  { id: "nostrekaExternalLinks", l10nId: "nostreka-external-links" },
  row("nostrekaGlobalShortcut", "zen.keyboard.global-shortcuts.enabled", { visible: () => mac || windows }),
]);
const trigger = ZenSettingsLinks.triggerDisplay;
register("nostrekaGlance", [
  row("nostrekaGlanceTrigger", "zen.glance.activation-modifiers", {
    type: "string",
    get: value => !!trigger(value),
    set: enabled => enabled ? "shift" : "none",
    getControlConfig: (config, _, { pref }) => ({ ...config, l10nArgs: { shortcut: trigger(pref.value) ?? trigger("shift") } }),
  }),
  row("nostrekaGlanceEssentials", "zen.glance.open-essential-external-links"),
]);
register("nostrekaPreviews", [
  { ...row("nostrekaPreviews", "zen.integrations.enabled"), l10nId: "nostreka-previews-show", items: [
    row("nostrekaPreviewCalendar", "zen.integrations.google-calendar.enabled", { on: "nostrekaPreviews" }),
    row("nostrekaPreviewGmail", "zen.integrations.gmail.enabled", { on: "nostrekaPreviews" }),
    row("nostrekaPreviewNotion", "zen.integrations.notion.enabled", { on: "nostrekaPreviews" }),
    row("nostrekaPreviewFigma", "zen.integrations.figma.enabled", { on: "nostrekaPreviews" }),
  ] },
]);

// Search
Preferences.addSetting({ id: "nostrekaRestoreEngines", onUserClick: () => SearchService.restoreDefaultEngines() });
itemsOf("searchShortcuts").push({ id: "nostrekaRestoreEngines", l10nId: "nostreka-restore-engines", control: "moz-button" });
itemsOf("addressBarNavigation").push(row("nostrekaSiteSearch", "zen.urlbar.site-search.space-key"));

// Advanced
itemsOf("keyboardAndScrolling", "keyboardLinksBoxGroup").find(item => item.id === "keyboardCustomkeysLink")
  .controlAttrs.href = "about:preferences#shortcuts";
register("nostrekaWindow", [
  row("nostrekaDragWindow", "zen.view.drag-window-from-content"),
  ...(mac ? [row("nostrekaHaptic", "zen.haptic-feedback.enabled")] : []),
]);

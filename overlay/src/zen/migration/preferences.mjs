// SPDX-License-Identifier: MPL-2.0
// The sections of about:preferences and their order. Firefox's page asks for them
// while it starts, and keeps the visibility, the address and the search.

import { LEGACY_PANE_MAPPINGS } from "chrome://browser/content/preferences/config/LegacyPaneMappings.mjs";
import { SettingGroupManager } from "chrome://browser/content/preferences/config/SettingGroupManager.mjs";
import { sections, start, viewOf } from "./settings.js";

const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
const groupsModule = "chrome://browser/content/nostreka/preferences-groups.mjs";
const icons = "chrome://browser/skin/zen-icons/";
const tetIcon = "chrome://browser/content/zen-images/tet-small.svg";

// Our strings exist in both languages although the browser ships only English.
const language = /^pl\b|-PL$/i.test(navigator.language) ? "pl" : "en";
const registry = L10nRegistry.getInstance();
const source = "nostreka-" + language;
if (!registry.hasSource(source)) {
  registry.registerSources([new L10nFileSource(source, "app", ["en-US"],
    `chrome://browser/content/nostreka/l10n/${language}/`)]);
}
document.l10n.addResourceIds(["nostreka/preferences.ftl"]);

// Firefox's groups in the shape every section has: a heading above one card of rows, with a switch for each yes or no.
// settings.css draws the card. A group that draws its own stays as it is. Only the list of sections has icons.
function useSwitches(items = []) {
  for (const item of items) {
    if (!item.control || ["moz-checkbox", "moz-toggle"].includes(item.control)) {
      item.control = "moz-toggle";
      item.controlAttrs = { ...item.controlAttrs, inputlayout: "inline-end" };
    }
    useSwitches(item.items);
    for (const option of item.options ?? []) useSwitches(option.items);
  }
}
const { get } = SettingGroupManager;
SettingGroupManager.get = id => {
  const group = get.call(SettingGroupManager, id);
  useSwitches(group.items);
  if (group.card !== "never") {
    // Firefox puts the only fieldset's title inside the card. Every other title is above it.
    const [only, second] = group.items;
    if (!group.l10nId && only?.control === "moz-fieldset" && !second)
      Object.assign(group, { l10nId: only.l10nId, supportPage: only.supportPage, items: only.items, headingLevel: 2 });
    group.card = "never";
    group.iconSrc = undefined;
    group.controlAttrs = { ...group.controlAttrs, class: "nostreka-rows" };
  }
  return group;
};

const browserPanes = {
  general: {
    l10nId: "nostreka-general-section", iconSrc: icons + "settings.svg", module: groupsModule,
    groupIds: ["nostrekaDefaultBrowser", "startupHome", "homepage", "browserLanguage", "websiteLanguage", "translations",
      "spellCheck", "downloads", "applications", "importBrowserData", "profiles", "backup", "updates"],
  },
  appearance: {
    l10nId: "nostreka-appearance-section", iconSrc: icons + "palette.svg", module: groupsModule,
    groupIds: ["appearance", "browserTheme", "nostrekaMods", "nostrekaSidebar", "nostrekaBackdrop", "browserIconEntry",
      "windowDensity", "zoom", "fonts", "contrast"],
  },
  tabsBrowsing: {
    l10nId: "nostreka-tabs-section", iconSrc: icons + "tab.svg", module: groupsModule,
    groupIds: ["tabs", "nostrekaPinned", "nostrekaLittleWindow", "nostrekaGlance", "nostrekaPreviews", "pageNavigation"],
  },
  passwordsAutofill: { l10nId: "nostreka-passwords-section" },
  permissionsData: { l10nId: "nostreka-sites-section" },
  search: { l10nId: "nostreka-search-section", module: groupsModule },
  privacy: { l10nId: "nostreka-privacy-section" },
  advanced: {
    l10nId: "nostreka-advanced-section", iconSrc: icons + "sliders.svg", module: groupsModule,
    groupIds: ["keyboardAndScrolling", "motionAndLink", "media", "performance", "nostrekaWindow", "recommendations"],
  },
  zenMarketplace: { parent: "appearance", l10nId: "pane-zen-marketplace-title", groupIds: [] },
  // Firefox registers the custom homepage below this one.
  home: { parent: "general", l10nId: "home-section", groupIds: [] },
  profiles: { parent: "general" },
  translations: { parent: "general" },
};
// Where the contents of Firefox's other sections went. Old addresses follow them.
const moved = { sync: "general", home: "general", downloads: "general", languages: "general", about: "general",
  accessibility: "appearance" };

const navigation = [
  [null, { general: "nostreka-general", appearance: "nostreka-appearance", shortcuts: "nostreka-shortcuts" }],
  ["AI", { tet: tetIcon, providers: "sparkles", usage: "selectable/stats-chart", models: "selectable/layers", guidance: "selectable/book",
    integrations: "link", dictation: "microphone", scheduled: "history" }],
  ["nostreka-computers", { fleet: "network", computer: "screen", storage: "persistent-storage" }],
  ["nostreka-browsing", { tabsBrowsing: "nostreka-tabs", search: "nostreka-search", privacy: "nostreka-privacy",
    passwordsAutofill: "nostreka-passwords", permissionsData: "nostreka-sites", advanced: "nostreka-advanced",
    experimental: "settings-pane-labs-title2" }],
];

function buildNavigation() {
  // Private windows have no Nostreka account, computers or conversations.
  const isPrivate = PrivateBrowsingUtils.isContentWindowPrivate(window);
  const nav = document.getElementById("categories");
  const existing = new Map(Array.from(nav.querySelectorAll("moz-page-nav-button[view]:not(.hidden-category)"),
    button => [button.getAttribute("view"), button]));
  const items = [];
  for (const [heading, panes] of navigation) {
    if (isPrivate && Object.keys(panes).some(id => sections[id])) continue;
    if (heading) {
      const title = document.createElement("div");
      title.className = "nostreka-nav-heading";
      if (heading === "AI") title.textContent = heading;
      else document.l10n.setAttributes(title, heading);
      items.push(title);
    }
    for (const [id, label] of Object.entries(panes)) {
      const view = viewOf(id);
      const button = existing.get(view) ?? document.createElement("moz-page-nav-button");
      existing.delete(view);
      if (id === "general") button.hidden = false;
      button.setAttribute("view", view);
      if (sections[id]) {
        button.textContent = button.title = sections[id];
        button.setAttribute("iconsrc", label === tetIcon ? label : icons + label + ".svg");
      } else {
        document.l10n.setAttributes(button, label);
        const icon = browserPanes[id]?.iconSrc ?? (id === "shortcuts" && icons + "text-title-case.svg");
        if (icon) button.setAttribute("iconsrc", icon);
      }
      items.push(button);
    }
  }
  // Appearance mods open from Appearance.
  existing.get("paneZenMarketplace").classList.add("hidden-category");
  existing.delete("paneZenMarketplace");
  for (const button of existing.values()) button.remove();
  document.getElementById("nav-separator").remove();
  nav.prepend(...items);
  if (isPrivate) for (const article of document.querySelectorAll("#mainPrefPane > article.nostreka[id^=panel-]")) article.remove();
  return isPrivate;
}

// Marks a section where something waits for the person. The title and screen readers say what.
function mark(id, reason = "") {
  const button = document.querySelector(`#categories > [view="${viewOf(id)}"]`);
  if ((button.dataset.attention ?? "") === reason) return;
  if (reason) button.dataset.attention = reason;
  else delete button.dataset.attention;
  const note = document.createElement("span");
  note.className = "nostreka-attention";
  note.textContent = reason && ". " + reason;
  button.replaceChildren(sections[id], note);
  button.title = reason ? sections[id] + " · " + reason : sections[id];
}

/** Firefox's sections with ours in place. preferences.js registers the result. */
window.nostrekaPanes = panes => {
  const result = { ...panes };
  for (const id of Object.keys(moved)) delete result[id];
  for (const [id, pane] of Object.entries(browserPanes)) result[id] = { ...panes[id], visible: undefined, ...pane, iconSrc: undefined };

  LEGACY_PANE_MAPPINGS.delete("general");
  for (const [key, target] of LEGACY_PANE_MAPPINGS) {
    if (moved[target.category]) LEGACY_PANE_MAPPINGS.set(key, { ...target, category: moved[target.category] });
  }
  for (const [id, category] of Object.entries(moved)) LEGACY_PANE_MAPPINGS.set(id, { category });
  // MCP & Tools was a section of its own.
  LEGACY_PANE_MAPPINGS.set("mcp", { category: "integrations", subcategory: "agents" });

  if (!buildNavigation()) {
    let started = false;
    const init = () => { if (!started) { started = true; start(mark); } };
    for (const id of Object.keys(sections)) window.register_module(viewOf(id), { init });
  }
  // Every other section belongs to this browser. The page's search must not find all of them by this line,
  // so settings.css shows it instead of the header's own description.
  document.l10n.formatValue("nostreka-scope-browser").then(text =>
    document.documentElement.style.setProperty("--nostreka-scope-browser", JSON.stringify(text)));
  window.register_module("paneShortcuts", { init() {
    ChromeUtils.importESModule("chrome://browser/content/nostreka/preferences-shortcuts.mjs", { global: "current" });
  } });

  // Firefox prepares some groups when their old section opens.
  document.addEventListener("paneshown", ({ detail: { category, subcategory } }) => {
    for (const [id, target] of Object.entries(moved)) {
      if (viewOf(target) === category) {
        document.dispatchEvent(new CustomEvent("paneshown", { detail: { category: viewOf(id), subcategory } }));
      }
    }
  });
  return result;
};

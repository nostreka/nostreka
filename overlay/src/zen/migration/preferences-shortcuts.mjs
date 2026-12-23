// SPDX-License-Identifier: MPL-2.0
// Zen's shortcut editor as a section of about:preferences.

import { ZenSettingsShortcuts } from "chrome://browser/content/zen-components/windows/settings/sections/ZenSettingsShortcuts.mjs";

document.l10n.setAttributes(document.getElementById("shortcutsTitle"), "nostreka-shortcuts");
document.l10n.setAttributes(document.getElementById("shortcutsScope"), "nostreka-scope-browser");
document.getElementById("zen-settings-pane-shortcuts").hidden = false;
const editor = new ZenSettingsShortcuts({
  currentPane: "shortcuts",
  watchPrefs(prefs, callback) {
    for (const pref of prefs) Services.prefs.addObserver(pref, callback);
    window.addEventListener("unload", () => {
      for (const pref of prefs) Services.prefs.removeObserver(pref, callback);
    }, { once: true });
    callback();
  },
  confirm(title, body, confirmLabel, cancelLabel) {
    const { prompt } = Services;
    const flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING + prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_IS_STRING +
      prompt.BUTTON_POS_0_DEFAULT;
    return prompt.confirmEx(window, title, body, flags, confirmLabel, cancelLabel, null, null, {}) === 0;
  },
});
// List the shortcuts now, so the page's search finds them.
editor.onPaneShown("shortcuts");
document.addEventListener("paneshown", event => {
  editor.onPaneShown(event.detail.category === "paneShortcuts" ? "shortcuts" : "");
});

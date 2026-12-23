// SPDX-License-Identifier: MPL-2.0
// The language of the whole app is the one Firefox runs in. It changes only with a restart.

// Every module of the browser starts here, so a system that hides its settings must not stop this one.
function system(list) {
  try {
    return Cc["@mozilla.org/intl/ospreferences;1"].getService(Ci.mozIOSPreferences)[list];
  } catch {
    return [];
  }
}
const isPolish = tag => /^pl\b/i.test(tag);

export const polish = isPolish(Services.locale.appLocaleAsBCP47);
export const t = (english, inPolish) => polish ? inPolish : english;

// Dates, hours and numbers: the app's words in the system's order, such as English with a 24-hour clock.
function withRegion(language) {
  try {
    const { region } = new Intl.Locale(system("regionalPrefsLocales")[0]).maximize();
    return new Intl.Locale(language, { region }).toString();
  } catch {
    return language;
  }
}
export const locale = withRegion(polish ? "pl" : "en");

// The choice in Settings → General. An empty preference follows the system.
const pref = "intl.locale.requested";
const values = { system: "", pl: "pl", en: "en-US" };
const requested = Services.prefs.getStringPref(pref, "");
let choice = !requested ? "system" : isPolish(requested) ? "pl" : "en";
let waiting = false;

export const languageChoice = () => choice;
export function chooseLanguage(value) {
  choice = value;
  if (waiting) return;
  waiting = true;
  // Firefox translates its own screens as soon as the preference changes. Ours would stay as they were.
  Services.obs.addObserver(() => Services.prefs.setStringPref(pref, values[choice]), "quit-application-granted");
}
export function languageNeedsRestart() {
  if (choice !== "system") return isPolish(choice) !== polish;
  const tags = system("systemLocales");
  return tags.length > 0 && isPolish(tags.find(tag => /^(pl|en)\b/i.test(tag))) !== polish;
}

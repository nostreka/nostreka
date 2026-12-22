/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

pref("startup.homepage_override_url", "");
pref("startup.homepage_welcome_url", "");
pref("startup.homepage_welcome_url.additional", "");
pref("app.update.interval", 3600);
pref("app.update.checkInstallTime.days", 2);
pref("app.update.url.manual", "https://github.com/nostreka/nostreka");
pref("app.update.url.details", "https://github.com/nostreka/nostreka/releases");
pref("app.releaseNotesURL.aboutDialog", "https://github.com/nostreka/nostreka/releases");
pref("app.releaseNotesURL.prompt", "https://github.com/nostreka/nostreka/releases");

// DevTools reads this without a fallback. A missing value stops every console command.
// At 5, pasting into the console works without the first-use prompt.
pref("devtools.selfxss.count", 5);

// Nostreka opens its own new-tab field on first launch.
pref("zen.welcome-screen.seen", true);
pref("zen.updates.show-update-notification", false);
pref("browser.aboutwelcome.enabled", false);

// Connect handles browser sync. A saved Sync username alone makes Gecko
// treat an upgraded profile as configured, even without an account.
pref("identity.fxaccounts.enabled", false, locked);
pref("services.sync.username", "", locked);

// The address bar also accepts private drafts. Suggestions stay local until Enter.
pref("browser.search.suggest.enabled", false);
pref("browser.urlbar.suggest.searches", false);
pref("browser.urlbar.suggest.trending", false);
pref("browser.urlbar.quicksuggest.enabled", false);
pref("browser.urlbar.speculativeConnect.enabled", false);

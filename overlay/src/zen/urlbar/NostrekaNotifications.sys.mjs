// SPDX-License-Identifier: MPL-2.0
// System notifications for what needs the person. One module serves every window, so one event shows once.

import { freshNotices, noticeDefault, noticeKinds, noticeText } from "./NostrekaIntegration.sys.mjs";
import { t } from "./NostrekaLanguage.sys.mjs";

const AlertNotification = Components.Constructor(
  "@mozilla.org/alert-notification;1", "nsIAlertNotification", "initWithObject");
const service = () => Cc["@mozilla.org/alerts-service;1"].getService(Ci.nsIAlertsService);
const pref = kind => "nostreka.notifications." + kind;
const started = Date.now();
const seen = new Set();
const shown = new Map();

export const notificationKinds = t => noticeKinds(t);
export const notificationEnabled = kind => Services.prefs.getBoolPref(pref(kind), noticeDefault(kind));
export const enableNotification = (kind, enabled) => Services.prefs.setBoolPref(pref(kind), enabled);

// `rows` is everything that waits now. `onScreen` tells whether the person is looking at its conversation.
export function updateNotifications(rows, { onScreen, open }) {
  const current = new Set(rows.map(row => row.id));
  for (const [id, kind] of shown) {
    // Answered or read elsewhere, for example on the phone. Nobody reads Tet's message for the person.
    if (current.has(id) || kind === "tet-message" || kind === "tet-reminder") continue;
    shown.delete(id);
    service().closeAlert("nostreka:" + id);
  }
  for (const row of freshNotices(rows, seen, started)) {
    if (!notificationEnabled(row.kind) || onScreen(row)) continue;
    const alert = new AlertNotification({ name: "nostreka:" + row.id, title: row.title, text: noticeText(row.body, t), textClickable: true });
    shown.set(row.id, row.kind);
    try {
      service().showAlert(alert, (_subject, topic) => {
        if (topic === "alertclickcallback") open(row);
        if (topic === "alertfinished") shown.delete(row.id);
      });
    } catch {
      shown.delete(row.id);
      console.warn("Nostreka: could not show a notification");
    }
  }
}

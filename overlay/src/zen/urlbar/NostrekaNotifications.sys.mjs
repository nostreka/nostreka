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
  for (const [id, { kind, tag }] of shown) {
    // Answered or read elsewhere, for example on the phone. Nobody reads Tet's message for the person.
    // A page request, which has a tag, is not something to read.
    if (current.has(id) || !tag && ["tet-message", "tet-reminder"].includes(kind)) continue;
    shown.delete(id);
    service().closeAlert("nostreka:" + (tag ?? id));
  }
  for (const row of freshNotices(rows, seen, started)) {
    if (!notificationEnabled(row.kind) || onScreen(row)) continue;
    // A newer request about the same page takes the place of the earlier one.
    const alert = new AlertNotification({ name: "nostreka:" + (row.tag ?? row.id), title: row.title, text: noticeText(row.body, t), textClickable: true });
    for (const [id, { tag }] of shown) if (row.tag && tag === row.tag) shown.delete(id);
    shown.set(row.id, { kind: row.kind, tag: row.tag });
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

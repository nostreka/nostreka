// SPDX-License-Identifier: MPL-2.0
"use strict";

// Fills #notifications on the page that includes this file. The choices are this browser's own preferences.
window.addEventListener("DOMContentLoaded", () => {
  const { enableNotification, notificationEnabled, notificationKinds } =
    ChromeUtils.importESModule("resource:///modules/NostrekaNotifications.sys.mjs");
  const pl = /^pl\b|-PL$/i.test(navigator.language);
  const t = (english, polish) => pl ? polish : english;
  const make = (tag, text = "") => {
    const node = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
    node.textContent = text;
    return node;
  };
  const title = make("h2", t("Notifications", "Powiadomienia"));
  title.id = "notificationsTitle";
  const section = document.getElementById("notifications");
  section.setAttribute("role", "group");
  section.setAttribute("aria-labelledby", title.id);
  section.append(title, make("p", t("Shown by this computer while its browser runs. Do Not Disturb silences them.",
    "Pokazuje je ten komputer, gdy działa przeglądarka. Tryb „Nie przeszkadzać” je wycisza.")));
  for (const [kind, name] of notificationKinds(t)) {
    const box = make("input");
    box.type = "checkbox";
    box.checked = notificationEnabled(kind);
    box.addEventListener("change", () => enableNotification(kind, box.checked));
    const label = make("label");
    label.className = "choice";
    label.append(box, make("span", name));
    section.append(label);
  }
});

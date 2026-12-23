// SPDX-License-Identifier: MPL-2.0

import { ShortcutUtils } from "resource://gre/modules/ShortcutUtils.sys.mjs";

// Nostreka's group in the browser's shortcut settings. The keys without the nostreka prefix are Firefox's own.
const group = [
  ["nostreka-next-waiting", "Next thread waiting for you", "Następny wątek, który czeka na Ciebie"],
  ["key_newNavigatorTab", "New tab or thread", "Nowa karta lub wątek"],
  ["nostreka-thread-search", "Search threads from an open thread", "Szukaj wątków z otwartego wątku"],
  ["nostreka-tet", "Open or close Tet", "Otwórz lub zamknij Teta"],
  ["key_screenshot", "Take a screenshot", "Zrób zrzut"],
];

export function addNostrekaKeys(actor, keys) {
  const pl = /^pl\b/i.test(Services.locale.requestedLocale);
  const own = {};
  for (const [id, en, polish] of group) {
    const data = actor.getKeyData(id);
    if (!data) continue;
    for (const category of Object.values(keys)) delete category[id];
    own[id] = { ...data, title: pl ? polish : en };
  }
  return { Nostreka: own, ...keys };
}

// CustomKeys applies the person's own combinations to these elements, also in a keyset added later.
export function installShortcuts(win, nextWaiting) {
  const doc = win.document;
  const command = doc.createXULElement("command");
  command.id = "nostreka-next-waiting-command";
  command.addEventListener("command", nextWaiting);
  doc.getElementById("mainCommandSet").append(command);
  const keyset = doc.createXULElement("keyset");
  keyset.id = "nostreka-keyset";
  function key(id, attributes) {
    const node = doc.createXULElement("key");
    for (const [name, value] of Object.entries({ id, ...attributes })) node.setAttribute(name, value);
    keyset.append(node);
  }
  // Slack and Discord open the next unread chat with the same keys. Their pages keep them unless the person decides otherwise.
  key("nostreka-next-waiting", { keycode: "VK_DOWN", modifiers: "alt,shift", command: command.id });
  // These two act only in some places and before Firefox's own keys, so their modules handle them with
  // matchesShortcut. Reserved tells the settings that a page can never take them over.
  key("nostreka-thread-search", { key: "K", modifiers: "accel", disabled: "true", reserved: "true" });
  key("nostreka-tet", { key: ".", modifiers: "accel", disabled: "true", reserved: "true" });
  doc.getElementById("mainKeyset").after(keyset);
}

export function matchesShortcut(event, id) {
  const node = event.view.document.getElementById(id);
  const key = node?.getAttribute("key"), keycode = node?.getAttribute("keycode");
  if (event.isComposing || (!key && !keycode)) return false;
  const modifiers = new Set(node.getAttribute("modifiers")?.split(/[\s,]+/));
  if (modifiers.delete("accel")) modifiers.add(event.view.AppConstants.platform === "macosx" ? "meta" : "control");
  if (event.ctrlKey !== modifiers.has("control") || event.metaKey !== modifiers.has("meta") ||
      event.altKey !== modifiers.has("alt") || event.shiftKey !== modifiers.has("shift")) return false;
  if (keycode) return event.keyCode === event.view.KeyEvent["DOM_" + keycode];
  // A non-Latin layout types another letter, but keeps the Latin key code.
  return event.key.toLowerCase() === key.toLowerCase() ||
    (/^[a-z]$/i.test(key) && !/^[a-z]$/i.test(event.key) && event.keyCode === key.toUpperCase().charCodeAt(0));
}

// The combination can change at any time, so read it when the pointer arrives.
export function shortcutTooltip(button, id, text) {
  button.onmouseenter = () => {
    const node = button.ownerDocument.getElementById(id);
    const shortcut = (node?.hasAttribute("key") || node?.hasAttribute("keycode")) && ShortcutUtils.prettifyShortcut(node);
    button.setAttribute("tooltiptext", shortcut ? `${text} (${shortcut})` : text);
  };
  button.onmouseenter();
}

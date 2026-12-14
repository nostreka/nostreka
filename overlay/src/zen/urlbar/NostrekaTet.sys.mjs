// SPDX-License-Identifier: MPL-2.0

import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";

const styles = `
  #nostreka-tet-button, #nostreka-tet-prompt button {
    appearance: none;
    -moz-window-dragging: no-drag;
    border: 0;
    border-radius: var(--toolbarbutton-border-radius, 6px);
    background: transparent;
    color: inherit;
    font: inherit;
    margin: 0;
    padding: 0 7px;
    min-height: 28px;
    min-width: 28px;
  }
  #nostreka-tet-button:hover, #nostreka-tet-prompt button:hover {
    background-color: var(--toolbarbutton-background-color-hover);
  }
  #nostreka-tet-button[aria-expanded="true"] {
    background-color: var(--toolbarbutton-background-color-active);
  }
  #nostreka-tet-button {
    position: relative;
    flex: none;
    padding: 0;
    width: 33px;
    height: 33px;
    border-radius: 10px;
    background-image: url("chrome://browser/content/zen-images/tet-small.svg");
    background-position: center;
    background-size: 29px;
    background-repeat: no-repeat;
  }
  #nostreka-tet-button[data-running] { background-image: url("chrome://browser/content/zen-images/tet-working-small.svg"); }
  #nostreka-tet-button[data-unread] { background-image: url("chrome://browser/content/zen-images/tet-message-small.svg"); }
  #nostreka-tet-button[data-waiting] { background-image: url("chrome://browser/content/zen-images/tet-asking-small.svg"); }
  #nostreka-tet-button[aria-expanded="true"] { background-image: url("chrome://browser/content/zen-images/tet-looking-small.svg"); }
  #nostreka-tet-button::after {
    position: absolute;
    top: 1px;
    right: 0;
    width: 7px;
    height: 7px;
    border-radius: 50%;
  }
  #nostreka-tet-button[data-offline] { opacity: .65; }
  #nostreka-tet-button[data-unread]::after {
    content: "";
    background: light-dark(#245aea, #90b3ff);
  }
  #nostreka-tet-button[data-waiting]::after {
    content: "?";
    width: 12px;
    height: 12px;
    font: 700 10px/12px system-ui;
    background: #ffdf80;
    color: #412d0f;
  }
  #nostreka-tet-prompt, #nostreka-tet-browser:not([data-pinned]) {
    position: absolute;
    z-index: 4;
    top: 8px;
    left: 8px;
    border-radius: 14px;
    box-shadow: 0 8px 36px #09152833, 0 0 0 1px #151c2d20;
    background: light-dark(white, #12151b);
  }
  :root[zen-right-side="true"] :is(#nostreka-tet-prompt, #nostreka-tet-browser:not([data-pinned])) {
    left: auto;
    right: 8px;
  }
  #nostreka-tet-prompt {
    display: flex;
    padding: 4px;
    color: light-dark(#171c24, #edf1fa);
  }
  #nostreka-tet-browser:not([data-pinned]) {
    width: min(400px, 100% - 16px);
    height: min(560px, 100% - 16px);
  }
  #nostreka-tet-browser[data-pinned] {
    flex: none;
    width: min(52%, clamp(340px, 35%, 480px));
    margin-left: var(--zen-element-separation);
    border-radius: var(--zen-native-inner-radius);
  }
  #nostreka-tet-browser[data-pinned]:dir(rtl) { order: -1; }
  :root:not([zen-single-toolbar="true"]) #nostreka-tet-button,
  :root:is([inDOMFullscreen], [customizing]) :is(#nostreka-tet-browser, #nostreka-tet-prompt),
  #nostreka-tet-prompt[hidden], #nostreka-tet-browser[hidden] {
    display: none;
  }
`;

export function installTet(win, { created, removed, opened, dismissed, pinChanged }) {
  if (PrivateBrowsingUtils.isWindowPrivate(win)) return null;

  const doc = win.document;
  const toolbar = doc.getElementById("zen-sidebar-top-buttons-customization-target");
  const area = doc.getElementById("zen-tabbox-wrapper");
  const mac = win.AppConstants.platform === "macosx";
  const style = doc.createElement("style");
  style.textContent = styles;
  doc.head.append(style);

  const button = doc.createElement("button");
  button.id = "nostreka-tet-button";
  button.setAttribute("skipintoolbarset", "true");
  button.setAttribute("overflows", "false");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", "nostreka-tet-browser");
  // Zen moves the navigation controls after this spacer when rebuilding its toolbar.
  toolbar.insertBefore(button, toolbar.querySelector("#zen-sidebar-top-buttons-separator"));

  const prompt = doc.createElement("div");
  prompt.id = "nostreka-tet-prompt";
  prompt.hidden = true;
  const review = doc.createElement("button");
  review.textContent = "Tet needs your attention";
  const close = doc.createElement("button");
  close.textContent = "×";
  close.setAttribute("aria-label", "Dismiss notification");
  prompt.append(review, close);
  area.append(prompt);

  let browser = null;
  let previousFocus = null;
  let pinned = false;
  let waiting = false;
  const listeners = new win.AbortController();
  const { signal } = listeners;

  function status(state) {
    const labels = ["Tet"];
    if (state.offline) labels.push("Offline");
    else if (state.running) labels.push("Working");
    if (state.unread) labels.push("Unread reply");
    if (state.waiting) labels.push("Needs attention");
    button.setAttribute("aria-label", labels.join(", "));
    button.setAttribute("tooltiptext", labels.join(" · ") + (mac ? " (⌘.)" : " (Ctrl+.)"));
    button.toggleAttribute("data-offline", !!state.offline);
    button.toggleAttribute(
      "data-running",
      !!state.running && !state.offline && !state.unread && !state.waiting
    );
    button.toggleAttribute("data-unread", !!state.unread);
    button.toggleAttribute("data-waiting", !!state.waiting);
    const needsAttention = state.waiting || state.unread;
    if (!needsAttention) prompt.hidden = true;
    else if (!waiting && (!browser || browser.hidden)) prompt.hidden = false;
    waiting = !!needsAttention;
  }

  function open() {
    if (signal.aborted) return;
    if (!browser || browser.hidden) {
      const active = doc.activeElement;
      previousFocus =
        active === doc.body || active === doc.documentElement || prompt.contains(active)
          ? null
          : active;
    }
    prompt.hidden = true;
    button.setAttribute("aria-expanded", "true");
    if (!browser) {
      browser = doc.createXULElement("browser");
      browser.id = "nostreka-tet-browser";
      browser.setAttribute("aria-label", "Tet");
      browser.setAttribute("type", "content");
      browser.setAttribute("remote", "true");
      browser.setAttribute("maychangeremoteness", "true");
      browser.setAttribute("nodefaultsrc", "true");
      browser.setAttribute("disableglobalhistory", "true");
      browser.setAttribute("disablefullscreen", "true");
      area.append(browser);
      created(browser);
    }
    browser.hidden = false;
    browser.docShellIsActive = true;
    browser.focus();
    opened(browser);
  }

  function pin(value) {
    if (!browser || browser.hidden || pinned === value) return;
    pinned = value;
    // Moving the browser between parents would tear down its frame loader.
    browser.toggleAttribute("data-pinned", pinned);
    pinChanged(browser, pinned);
  }

  function dismiss() {
    if (!browser || browser.hidden) return;
    const restore = doc.activeElement === browser;
    pin(false);
    browser.hidden = true;
    browser.docShellIsActive = false;
    button.setAttribute("aria-expanded", "false");
    if (restore) {
      const target = previousFocus?.isConnected ? previousFocus : win.gBrowser.selectedBrowser;
      target.focus({ preventScroll: true });
    }
    previousFocus = null;
    dismissed(browser);
  }

  function toggle() {
    if (browser && !browser.hidden) dismiss();
    else open();
  }

  function onKey(event) {
    if (event.key !== "." && event.key !== "Escape") return;
    if (event.isComposing || event.altKey || event.shiftKey) return;
    if (doc.documentElement.matches("[inDOMFullscreen], [customizing]")) return;
    // Handle keydown before macOS Firefox's Cmd+. Stop command on keypress.
    const accel = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (event.key === "." && accel) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggle();
    } else if (event.key === "Escape" && !event.ctrlKey && !event.metaKey) {
      // The remote client handles its own dialogs before requesting dismissal.
      if (event.target === browser || pinned) return;
      if (browser && !browser.hidden) {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      } else {
        prompt.hidden = true;
      }
    }
  }

  function destroy() {
    if (signal.aborted) return;
    listeners.abort();
    style.remove();
    button.remove();
    prompt.remove();
    if (browser) {
      removed(browser);
      browser.remove();
      browser = null;
    }
    previousFocus = null;
    pinned = false;
  }

  // Keep the current page or address field focused until the user actually opens Tet.
  for (const element of [button, prompt]) {
    element.addEventListener("mousedown", (event) => event.preventDefault());
  }
  button.addEventListener("click", toggle);
  review.addEventListener("click", open);
  close.addEventListener("click", () => {
    prompt.hidden = true;
  });
  win.addEventListener("keydown", onKey, { capture: true, signal });
  win.addEventListener(
    "mousedown",
    (event) => {
      if (!pinned && event.target !== browser && event.target !== button) dismiss();
    },
    { capture: true, signal }
  );
  win.addEventListener(
    "TabSelect",
    () => {
      previousFocus = null;
      if (!pinned) dismiss();
    },
    { signal }
  );
  win.addEventListener("unload", destroy, { once: true, signal });
  status({});

  return {
    get browser() {
      return browser;
    },
    get pinned() {
      return pinned;
    },
    open,
    dismiss,
    pin,
    status,
    destroy,
  };
}

// SPDX-License-Identifier: MPL-2.0

const fullPref = "nostreka.tetFullView";

export function installTet(win, button, { locale, created, removed, opened, currentTab, focusFull, closeBar }) {
  const doc = win.document;
  const area = doc.getElementById("zen-tabbox-wrapper");
  const mac = win.AppConstants.platform === "macosx";
  const pl = /^pl\b|-PL$/i.test(locale);
  const badge = button.querySelector(".badge");
  badge.setAttribute("aria-hidden", "true");
  button.setAttribute("aria-expanded", "false");

  const prompt = doc.createElement("div");
  prompt.id = "nostreka-tet-prompt";
  prompt.hidden = true;
  const review = doc.createElement("button");
  review.textContent = pl ? "Tet potrzebuje Twojej uwagi" : "Tet needs your attention";
  const close = doc.createElement("button");
  close.textContent = "×";
  close.setAttribute("aria-label", pl ? "Zamknij powiadomienie" : "Dismiss notification");
  prompt.append(review, close);
  area.append(prompt);

  let browser = null;
  let previousFocus = null;
  let waiting = false;
  const listeners = new win.AbortController();
  const { signal } = listeners;
  // A restored Tet tab can predate the profile's first mode choice.
  if (!Services.prefs.prefHasUserValue(fullPref) && currentTab()) Services.prefs.setBoolPref(fullPref, true);

  function selected() {
    const tab = win.gBrowser.selectedTab;
    const active = tab?.hasAttribute("nostreka-tet");
    button.setAttribute("aria-current", String(!!active));
    if (active) prompt.hidden = true;
  }

  function position() {
    const popup = prompt.hidden ? browser : prompt;
    if (!popup || popup.hidden) return;
    const top = button.getBoundingClientRect().top - area.getBoundingClientRect().top;
    popup.style.top = Math.max(8, Math.min(top, area.clientHeight - popup.offsetHeight - 8)) + "px";
  }

  function status(state) {
    button.hidden = !state.enabled;
    if (button.hidden) dismiss();
    const labels = ["Tet"];
    if (state.offline) labels.push("Offline");
    else if (state.running) labels.push(pl ? "Pracuję" : "Working");
    if (state.unread) labels.push((pl ? "Nieprzeczytane powiadomienia: " : "Unread notifications: ") + state.unread);
    if (state.waiting) labels.push(pl ? "Potrzebuje uwagi" : "Needs attention");
    button.setAttribute("aria-label", labels.join(", "));
    button.setAttribute("tooltiptext", labels.join(" · ") + (mac ? " (⌘.)" : " (Ctrl+.)"));
    button.dataset.status = state.waiting ? "waiting" : state.unread ? "unread" :
      state.offline ? "offline" : state.running ? "working" : "idle";
    badge.dataset.count = state.unread > 9 ? "9+" : state.unread || 0;
    if (button.hidden || !state.waiting) prompt.hidden = true;
    else if (!waiting && (!browser || browser.hidden) && button.getAttribute("aria-current") !== "true") {
      prompt.hidden = false;
      position();
    }
    waiting = !!state.waiting;
  }

  function prepare() {
    if (!browser) {
      browser = doc.createXULElement("browser");
      browser.hidden = true;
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
    return browser;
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
    button.setAttribute("aria-controls", "nostreka-tet-browser");
    button.setAttribute("aria-expanded", "true");
    prepare();
    browser.hidden = false;
    position();
    browser.docShellIsActive = true;
    browser.focus();
    opened(browser);
  }

  function dismiss() {
    if (!browser || browser.hidden) return;
    const restore = doc.activeElement === browser;
    browser.hidden = true;
    browser.docShellIsActive = false;
    button.removeAttribute("aria-controls");
    button.setAttribute("aria-expanded", "false");
    if (restore) {
      const target = previousFocus?.isConnected ? previousFocus : win.gBrowser.selectedBrowser;
      target.focus({ preventScroll: true });
    }
    previousFocus = null;
  }

  function full(tab) {
    return !!tab || Services.prefs.getBoolPref(fullPref, false);
  }

  function splitBlocked(page = win.gBrowser.selectedTab) {
    const tet = currentTab();
    if (page.pinned || tet?.pinned) return "pinned";
    if (page.splitView || tet?.splitView || tet === page) return "split";
    if (tet && (tet.hidden || page.getAttribute("zen-workspace-id") !== tet.getAttribute("zen-workspace-id"))) return "workspace";
    return null;
  }

  function toggle() {
    if (button.hidden) return;
    prompt.hidden = true;
    if (win.gURLBar.hasAttribute("zen-newtab")) closeBar(win);
    const tab = currentTab();
    if (full(tab)) {
      dismiss();
      focusFull(tab);
    } else if (browser && !browser.hidden) dismiss();
    else open();
  }

  function onKey(event) {
    if (event.key !== "." && event.key !== "Escape") return;
    if (event.isComposing || event.altKey || event.shiftKey) return;
    if (doc.documentElement.matches("[inDOMFullscreen], [customizing]")) return;
    // Handle keydown before macOS Firefox's Cmd+. Stop command on keypress.
    const accel = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (event.key === "." && accel && !button.hidden) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) button.click();
    } else if (event.key === "Escape" && !event.ctrlKey && !event.metaKey) {
      // The remote client handles its own dialogs before requesting dismissal.
      if (event.target === browser) return;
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
    resize.disconnect();
    button.remove();
    prompt.remove();
    if (browser) {
      removed(browser);
      browser.remove();
      browser = null;
    }
    previousFocus = null;
  }

  // Keep the current page or address field focused until the user actually opens Tet.
  for (const element of [button, prompt]) {
    element.addEventListener("mousedown", (event) => event.preventDefault());
  }
  button.addEventListener("click", toggle, { signal });
  review.addEventListener("click", () => button.click());
  close.addEventListener("click", () => {
    prompt.hidden = true;
  });
  const resize = new win.ResizeObserver(position);
  resize.observe(area);
  resize.observe(button);
  win.addEventListener("scroll", position, { capture: true, signal });
  win.addEventListener("keydown", onKey, { capture: true, signal });
  win.addEventListener(
    "mousedown",
    (event) => {
      if (event.target !== browser && !button.contains(event.target)) dismiss();
    },
    { capture: true, signal }
  );
  win.addEventListener(
    "TabSelect",
    () => {
      previousFocus = null;
      dismiss();
      selected();
    },
    { signal }
  );
  win.addEventListener("unload", destroy, { once: true, signal });
  selected();

  return {
    get browser() {
      return browser;
    },
    get full() { return full(currentTab()); },
    set full(value) {
      Services.prefs.setBoolPref(fullPref, value);
    },
    splitBlocked,
    fullForSelection(page, beside) {
      return this.full || (beside && !splitBlocked(page));
    },
    selected,
    prepare,
    open,
    dismiss,
    status,
    destroy,
  };
}

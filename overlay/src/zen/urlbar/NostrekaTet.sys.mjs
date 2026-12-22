// SPDX-License-Identifier: MPL-2.0

import { Tet } from "./NostrekaTetAvatar.sys.mjs";

const topics = new Map([
  ["🔎", ["Searching", "Szukam"]], ["📅", ["Calendar", "Kalendarz"]], ["✉️", ["Mail", "Poczta"]],
  ["🧠", ["Memory", "Pamięć"]], ["📄", ["Files", "Pliki"]], ["🏠", ["Home", "Dom"]],
  ["⏰", ["Reminders", "Terminy"]], ["💻", ["Threads", "Wątki"]], ["🌤️", ["Weather", "Pogoda"]],
  ["✅", ["Tasks", "Zadania"]], ["🧩", ["Helper", "Pomocnik"]], ["👀", ["Watching", "Obserwuję"]],
  ["💬", ["Asking", "Pytam"]], ["🗂️", ["Spaces", "Spaces"]], ["📚", ["Skills", "Skille"]],
  ["🔌", ["Integration", "Integracja"]],
]);

const fullPref = "nostreka.tetFullView";

export function createTetBrowser(doc, label) {
  const browser = doc.createXULElement("browser");
  browser.setAttribute("aria-label", label);
  browser.setAttribute("type", "content");
  for (const name of ["remote", "maychangeremoteness", "nodefaultsrc", "disableglobalhistory", "disablefullscreen"])
    browser.setAttribute(name, "true");
  return browser;
}

export function installTet(win, button, { locale, created, removed, opened, currentTab, focusFull, closeBar }) {
  const doc = win.document;
  const area = doc.getElementById("zen-tabbox-wrapper");
  const mac = win.AppConstants.platform === "macosx";
  const pl = /^pl\b|-PL$/i.test(locale);
  const face = button.querySelector(".avatar");
  const say = button.querySelector(".say");
  const toolbox = button.closest("#navigator-toolbox") ?? button;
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
  let popup;
  let previousFocus = null;
  let waiting = false;
  let avatar, small;
  let truth = {};
  const listeners = new win.AbortController();
  const { signal } = listeners;
  // A restored Tet tab can predate the profile's first mode choice.
  if (!Services.prefs.prefHasUserValue(fullPref) && currentTab()) Services.prefs.setBoolPref(fullPref, true);

  function selected() {
    const tab = win.gBrowser.selectedTab;
    const active = tab?.hasAttribute("nostreka-tet");
    button.setAttribute("aria-current", String(!!active));
    if (active) prompt.hidden = true;
    express();
  }

  function express() {
    if (!avatar) return;
    const looking = button.getAttribute("aria-current") === "true" || button.getAttribute("aria-expanded") === "true";
    avatar.follow({ ...truth, looking });
  }

  // Follow the displayed bubble too: a new topic can arrive without a change of expression.
  const speech = new win.MutationObserver(() => {
    const expression = avatar.expression;
    say.replaceChildren();
    if (expression === "working" || expression === "trouble") {
      const emoji = doc.createElement("em");
      emoji.textContent = face.querySelector(".nk-tet-bubble").textContent;
      const word = doc.createElement("span");
      word.textContent = expression === "trouble" ? (pl ? "Nie wyszło" : "Failed") :
        topics.get(emoji.textContent)?.[pl ? 1 : 0] ?? (pl ? "Pracuję" : "Working");
      say.append(emoji, word);
    } else if (expression === "asking") say.textContent = pl ? "Twój ruch" : "Your turn";
    else if (expression === "offline") say.textContent = "Offline";
  });

  // The collapsed sidebar has room only for the simplified drawing.
  function draw() {
    const next = !doc.documentElement.matches("[zen-sidebar-expanded=true]");
    if (avatar && next === small) return;
    small = next;
    speech.disconnect();
    avatar?.destroy();
    face.replaceChildren();
    speech.observe(face, { subtree: true, attributeFilter: ["data-expression"] });
    avatar = new Tet(face, { small });
    speech.observe(face.querySelector(".nk-tet-bubble"), { childList: true });
    express();
  }

  function position() {
    // A dismissed prompt stays dismissed when resizing back to a narrow sidebar.
    if (!prompt.hidden) prompt.style.display = say.offsetWidth ? "none" : "";
    const panel = prompt.hidden ? popup : prompt;
    if (!panel || panel.hidden) return;
    const top = button.getBoundingClientRect().top - area.getBoundingClientRect().top;
    panel.style.top = Math.max(8, Math.min(top, area.clientHeight - panel.offsetHeight - 8)) + "px";
  }

  function status(state) {
    button.hidden = !state.enabled;
    if (button.hidden) dismiss();
    const labels = ["Tet"];
    const working = state.running || !!state.job;
    if (state.offline) labels.push("Offline");
    else if (working) labels.push(pl ? "Pracuję" : "Working");
    else if (state.failed) labels.push(pl ? "Ostatnia odpowiedź się nie udała" : "The last reply failed");
    if (state.unread) labels.push((pl ? "Nieprzeczytane powiadomienia: " : "Unread notifications: ") + state.unread);
    if (state.waiting) labels.push(pl ? "Potrzebuje uwagi" : "Needs attention");
    button.setAttribute("aria-label", labels.join(", "));
    button.setAttribute("tooltiptext", labels.join(" · ") + (mac ? " (⌘.)" : " (Ctrl+.)"));
    truth = { offline: state.offline, waiting: !!state.waiting, unread: state.unread, working,
      topic: state.running ? state.topic : state.job, job: !!state.job, failed: state.failed };
    express();
    if (button.hidden || !state.waiting) prompt.hidden = true;
    else if (!waiting && (!popup || popup.hidden) && button.getAttribute("aria-current") !== "true") {
      prompt.hidden = false;
      position();
    }
    waiting = !!state.waiting;
  }

  function prepare() {
    if (!browser) {
      popup = doc.createXULElement("stack");
      popup.hidden = true;
      popup.id = "nostreka-tet-browser";
      browser = createTetBrowser(doc, "Tet");
      popup.append(browser);
      area.append(popup);
      created(browser);
    }
    return browser;
  }

  function open() {
    if (signal.aborted) return;
    if (!popup || popup.hidden) {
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
    popup.hidden = false;
    position();
    popup.lastElementChild.docShellIsActive = true;
    popup.lastElementChild.focus();
    opened(browser);
    express();
  }

  function dismiss() {
    if (!popup || popup.hidden) return;
    const restore = popup.contains(doc.activeElement);
    popup.hidden = true;
    for (const child of popup.children) child.docShellIsActive = false;
    button.removeAttribute("aria-controls");
    button.setAttribute("aria-expanded", "false");
    express();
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
    avatar.poke();
    prompt.hidden = true;
    if (win.gURLBar.hasAttribute("zen-newtab")) closeBar(win);
    const tab = currentTab();
    if (full(tab)) {
      dismiss();
      focusFull(tab);
    } else if (popup && !popup.hidden) dismiss();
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
      if (popup?.contains(event.target)) return;
      if (popup && !popup.hidden) {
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
    speech.disconnect();
    avatar.destroy();
    button.remove();
    prompt.remove();
    if (browser) {
      removed(browser);
      popup.remove();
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
  toolbox.addEventListener("mousemove", event => avatar.point(event.clientX, event.clientY), { passive: true, signal });
  toolbox.addEventListener("mouseleave", () => avatar.point(-9999, -9999), { signal });
  draw();
  const resize = new win.ResizeObserver(() => {
    draw();
    position();
  });
  resize.observe(area);
  resize.observe(button);
  resize.observe(say);
  win.addEventListener("scroll", position, { capture: true, signal });
  win.addEventListener("keydown", onKey, { capture: true, signal });
  win.addEventListener(
    "mousedown",
    (event) => {
      if (!popup?.contains(event.target) && !button.contains(event.target)) dismiss();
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

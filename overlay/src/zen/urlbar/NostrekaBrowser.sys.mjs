// SPDX-License-Identifier: MPL-2.0

import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { ContextualIdentityService } from "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { sharedReference } from "./Nostreka.sys.mjs";
import { host, allHosts } from "./NostrekaHost.sys.mjs";

ChromeUtils.registerWindowActor("NostrekaPage", {
  parent: { esModuleURI: "resource:///modules/NostrekaBrowser.sys.mjs" },
  child: { esModuleURI: "resource:///modules/NostrekaPageChild.sys.mjs" },
  matches: ["http://*/*", "https://*/*"],
  safeForUntrustedWebProcess: true,
});

// Only the parent process assigns tab ids. Neither sync nor session restore can
// create a grant. A document can relinquish its own grant, never acquire one.
const pages = new Map();
const requests = new Map();
const requestByTab = new WeakMap();
const byTab = new WeakMap();
const profiles = new Map();
const containersPref = "nostreka.agentContainers";
const containers = new Set(Services.prefs.getStringPref(containersPref, "").split(",")
  .map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
const isWeb = (uri) =>
  uri &&
  (uri.scheme === "http" || uri.scheme === "https") &&
  !uri.userPass &&
  !allHosts().some((o) => o.origin === uri.prePath);
const tabsIn = (win) => win.gZenWorkspaces?.allStoredTabs || [];
const threadOf = (tab) => {
  const ref = tab && sharedReference(tab);
  return ref && ref.environmentId === host.environmentId ? ref.threadId : undefined;
};
const live = (item) =>
  host.ready &&
  item?.parent.isConnected &&
  !item.parent.closing &&
  item.tab.isConnected &&
  !item.tab.closing &&
  pages.get(item.id) === item &&
  threadOf(item.parent) === item.threadId &&
  item.tab.userContextId === item.container;
const failure = (tag = "PreviewAutomationControlInterruptedError") => {
  throw Object.assign(new Error("Page unavailable"), { tag });
};

export class NostrekaPageParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    const item = pages.get(data?.id);
    if (item?.actor !== this) return;
    if (name === "TakeBack") release(item);
    if (name === "Point") showPoint(item, data);
  }
}

function findParent(threadId) {
  for (const win of BrowserWindowTracker.orderedWindows) {
    if (win.closed || PrivateBrowsingUtils.isWindowPrivate(win)) continue;
    const parent = tabsIn(win).find((tab) => !tab.closing && threadOf(tab) === threadId);
    if (parent) return parent;
  }
  return null;
}

function newURL(input) {
  let raw = input.url || input.target?.url;
  if (input.target?.kind === "environment-port") {
    const { port, path = "" } = input.target;
    if (!Number.isInteger(port) || port < 1 || port > 65535) failure();
    raw = "http://127.0.0.1:" + port + "/" + path.replace(/^\/+/, "");
  }
  if (!raw) return null;
  if (typeof raw !== "string" || /[\s\\]/.test(raw)) failure();
  if (
    /^[a-z][\w+.-]*:/i.test(raw) &&
    !/^https?:\/\//i.test(raw) &&
    !/^[\w.-]+:\d+(?:\/|$)/.test(raw)
  )
    failure();
  if (!/^[a-z][\w+.-]*:\/\//i.test(raw))
    raw = (/^(?:127\.|localhost[:/]|\[::1\])/.test(raw) ? "http://" : "https://") + raw;
  const uri = Services.io.newURI(raw);
  if (!isWeb(uri)) failure();
  return uri;
}

function saveContainers() {
  if (containers.size) Services.prefs.setStringPref(containersPref, [...containers].join(","));
  else Services.prefs.clearUserPref(containersPref);
}

function removeEmptyContainers(closingTab, closingWindow) {
  if (!containers.size) return;
  const empty = closingTab ? new Set([closingTab.userContextId]) : new Set(containers);
  for (const win of BrowserWindowTracker.orderedWindows) {
    if (win === closingWindow || win.closed) continue;
    for (const tab of win.gZenWorkspaces?.allStoredTabs ?? win.gBrowser.tabs) {
      if (tab !== closingTab && !tab.closing) empty.delete(tab.userContextId);
    }
  }
  if (!empty.size) return;
  for (const [thread, id] of profiles) if (empty.has(id)) profiles.delete(thread);
  for (const id of empty) {
    ContextualIdentityService.remove(id);
    containers.delete(id);
  }
  saveContainers();
}

function containerFor(threadId) {
  let container = profiles.get(threadId);
  // Never pick a container by name. An existing user container may have the same label.
  if (!container || !ContextualIdentityService.getPublicIdentityFromId(container)) {
    container = ContextualIdentityService.create(
      "Agent · " + threadId.slice(0, 8),
      "fingerprint",
      "turquoise"
    ).userContextId;
    profiles.set(threadId, container);
    containers.add(container);
    saveContainers();
  }
  return container;
}

function notice(tab, text, buttons) {
  const doc = tab.ownerDocument;
  const node = (tag) => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const bar = node("div");
  bar.className = "nostreka-agent-bar";
  const label = node("span");
  label.textContent = text;
  label.title = text;
  label.dir = "auto";
  bar.append(label);
  for (const [name, handler] of buttons) {
    const button = node("button");
    button.textContent = name;
    button.addEventListener("click", handler);
    bar.append(button);
  }
  tab.linkedBrowser.parentNode.before(bar);
  return bar;
}

function release(item, closing = false) {
  if (!pages.delete(item.id)) return;
  for (const finish of item.waiters ?? []) finish();
  const { tab, actor } = item;
  byTab.delete(tab);
  if (item.isolated && !closing && profiles.get(item.threadId) === item.container) {
    // A user keeping this session must not silently share their next login.
    profiles.delete(item.threadId);
    for (const other of pages.values()) {
      if (other.container === item.container) release(other);
    }
  }
  item.bar.remove();
  if (following.get(item.parent) === tab) following.delete(item.parent);
  tab.removeAttribute("nostreka-current");
  tab.removeAttribute("nostreka-access");
  tab.removeAttribute("nostreka-child");
  tab.removeAttribute("nostreka-collapsed");
  tab.removeAttribute("aria-description");
  try {
    actor?.sendAsyncMessage("Stop", { id: item.id });
  } catch {
    /* The document has gone. */
  }
}

function grant(parent, tab, control, isolated = false, session) {
  const threadId = threadOf(parent);
  const thread = host.threads.get(threadId);
  if (
    !thread ||
    thread.settledAt ||
    thread.archivedAt ||
    !host.ready ||
    !tab.linkedPanel ||
    byTab.has(tab) ||
    requests.has(threadId)
  )
    failure();
  const container = tab.userContextId;
  const item = { id: uuid(), parent, tab, container, threadId, control, isolated, session };
  const title = thread.title;
  const text = (control ? "Controlled by " : "Visible to ") + title;
  item.bar = notice(tab, text, [[isolated ? "Take over" : "Stop sharing", () => release(item)]]);
  tab.setAttribute("nostreka-access", control ? "control" : "watch");
  tab.setAttribute("aria-description", text);
  byTab.set(tab, item);
  pages.set(item.id, item);
  return item;
}

function openChild(parent, request, uri, isolated, control) {
  const { threadId, agentSessionId } = request;
  if (!host.ready || threadOf(parent) !== threadId || !parent.isConnected || parent.closing)
    failure();
  const win = parent.ownerDocument.defaultView;
  const gb = win.gBrowser;
  const userContextId = isolated ? containerFor(threadId) : 0;
  const triggeringPrincipal = Services.scriptSecurityManager.createNullPrincipal({ userContextId });
  const space = parent.getAttribute("zen-workspace-id");
  const tab = gb.addTab("about:blank", {
    userContextId,
    triggeringPrincipal,
    zenWorkspaceId: space,
    skipRoute: true,
    inBackground: true,
    skipAnimation: true,
    ownerTab: parent,
  });
  if (!tab || tab.userContextId !== userContextId) {
    if (tab) gb.removeTab(tab, { animate: false });
    failure();
  }
  const after = childrenOf(parent).at(-1)?.tab || parent;
  if (!parent.pinned) gb.moveTabAfter(tab, after.splitView ? after.group : after);
  const item = grant(parent, tab, control, isolated, agentSessionId);
  tab.setAttribute("nostreka-child", "true");
  if (uri) navigate(item, uri);
  if (request.input.open !== false && gb.selectedTab === parent && !followedTab(parent))
    gb.selectedTab = tab;
  return item;
}

function navigate(item, uri) {
  if (!uri || !live(item)) failure();
  item.origin = uri.prePath;
  item.navigating = true;
  item.tab.linkedBrowser.loadURI(uri, {
    triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
      userContextId: item.container,
    }),
    loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL,
  });
}

function ask(parent, request, uri, existing = false) {
  const { threadId, timeoutMs } = request;
  if (!uri || requests.has(threadId) || requestByTab.has(parent) || !parent.linkedPanel || parent.hasAttribute("pending"))
    failure();
  return new Promise((resolve) => {
    const win = parent.ownerDocument.defaultView;
    const cancel = () => finish(null);
    const finish = (control) => {
      if (requests.get(threadId) !== cancel) return;
      requests.delete(threadId);
      requestByTab.delete(parent);
      win.removeEventListener("unload", cancel);
      parent.removeAttribute("nostreka-request");
      bar.remove();
      clearTimeout(timer);
      resolve(control);
    };
    const bar = notice(
      parent,
      existing
        ? `Share this tab with ${host.threads.get(threadId).title}?`
        : `Open ${uri.prePath} in your profile for ${host.threads.get(threadId).title}?`,
      [
        ["Decline", () => finish(null)],
        ["Let agent watch", () => finish(false)],
        ["Give control", () => finish(true)],
      ]
    );
    bar.querySelector("span").title = uri.spec;
    bar.querySelectorAll("button")[1].title = "Read the visible page while you use it";
    bar.lastChild.title = "Let the agent read and interact with this tab";
    parent.setAttribute("nostreka-request", "true");
    const timer = setTimeout(cancel, Math.max(1, timeoutMs - 500));
    requests.set(threadId, cancel);
    requestByTab.set(parent, cancel);
    win.addEventListener("unload", cancel, { once: true });
  });
}

function visibleURL(item, uri) {
  if (!isWeb(uri)) return null;
  if (item.isolated) return uri.spec;
  return uri.prePath === item.origin ? uri.prePath + uri.filePath : null;
}

function describe(item, session) {
  const { tab, id, control } = item;
  const browser = tab.linkedBrowser;
  const uri = browser.currentURI;
  const ownedByCaller = control && (!item.session || item.session === session);
  return {
    tabId: id,
    url: visibleURL(item, uri),
    owner: control ? "agent" : "human",
    ownedByCaller,
    visible:
      tab.selected ||
      (!!tab.splitView &&
        !!tab.group &&
        tab.group === tab.ownerDocument.defaultView.gBrowser.selectedTab.group),
  };
}

function status(item, list, session) {
  const browser = item?.tab.linkedBrowser;
  const active = item && describe(item, session);
  return {
    available: true,
    visible: active?.visible ?? false,
    tabId: active?.tabId ?? null,
    url: active?.url ?? null,
    title: active?.url ? browser.contentTitle : null,
    loading: !!(item?.navigating || browser?.webProgress?.isLoadingDocument),
    ...(active && {
      control: { owner: active.owner, ownedByCaller: active.ownedByCaller, generation: 1 },
    }),
    tabs: list.filter(live).map((row) => describe(row, session)),
  };
}
// Each navigation starts with no document authority. Shared tabs are bound
// to the chosen site. The actor also stops input on the first real user event.
function bind(item) {
  const browser = item.tab.linkedBrowser;
  const current = browser.browsingContext?.currentWindowGlobal;
  const principal = current?.documentPrincipal;
  if (
    !live(item) ||
    item.navigating ||
    !principal?.isContentPrincipal ||
    current.isInProcess ||
    principal.originAttributes.userContextId !== item.container ||
    principal.originAttributes.privateBrowsingId ||
    !isWeb(current.documentURI) ||
    principal.originNoSuffix !== current.documentURI.prePath ||
    (!item.isolated && item.origin !== principal.originNoSuffix)
  )
    failure();
  const actor = current.getActor("NostrekaPage");
  if (item.actor !== actor) {
    item.actor = actor;
    item.bound = actor.sendQuery("Grant", { id: item.id, control: item.control });
  }
  return item.bound;
}

async function snapshot(item, actor, input) {
  const browser = item.tab.linkedBrowser;
  const state = await actor.sendQuery("snapshot", { id: item.id });
  if (!state || !live(item) || item.actor !== actor) failure();
  const { width, height } = browser.getBoundingClientRect();
  let screenshot = { width: Math.round(width), height: Math.round(height) };
  if (input.pixelsRequired !== false) {
    if (!item.isolated) failure();
    const bitmap = await actor.manager.drawSnapshot(
      null,
      Math.min(1, 1280 / Math.max(1, width)),
      "white"
    );
    try {
      const { OffscreenCanvas } = browser.ownerGlobal;
      const canvas = OffscreenCanvas ? new OffscreenCanvas(bitmap.width, bitmap.height)
        : browser.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
      if (!OffscreenCanvas) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      const blob = OffscreenCanvas ? await canvas.convertToBlob({ type: "image/png" })
        : await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
      if (!blob) failure();
      screenshot = {
        width: canvas.width,
        height: canvas.height,
        mimeType: "image/png",
        data: new Uint8Array(await blob.arrayBuffer()).toBase64(),
      };
    } finally {
      bitmap.close();
    }
  }
  if (!live(item) || item.actor !== actor || !actor.manager.isCurrentGlobal) failure();
  return {
    url: visibleURL(item, browser.currentURI),
    title: browser.contentTitle || "",
    loading: browser.webProgress.isLoadingDocument,
    ...state,
    screenshot,
    consoleEntries: [],
    networkEntries: [],
    actionTimeline: [],
  };
}

function checkLoaded(item) {
  if (item.navigating || !item.waiters?.size || item.tab.linkedBrowser.webProgress.isLoadingDocument) return;
  for (const finish of item.waiters) finish();
}

async function loaded(item, deadline) {
  // A load starts asynchronously. The window progress listener clears
  // navigating on location change, then wakes us when loading stops.
  if (live(item) && Date.now() < deadline) {
    await new Promise(resolve => {
      const finish = () => {
        item.waiters.delete(finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      (item.waiters ??= new Set()).add(finish);
      checkLoaded(item);
    });
  }
  if (!live(item)) failure();
}

export async function browserRequest(request) {
  const { threadId, agentSessionId, tabId, tabIdExplicit, operation, input } = request;
  const thread = host.threads.get(threadId);
  const parent = findParent(threadId);
  if (!host.ready || !thread || !parent || thread.settledAt || thread.archivedAt || !agentSessionId)
    failure();
  const list = Array.from(pages.values()).filter(
    (p) => p.threadId === threadId && (!p.session || p.session === agentSessionId) && live(p)
  );
  let item = tabId ? list.find((p) => p.id === tabId) : list.at(-1);
  if (!item && tabIdExplicit) failure("PreviewAutomationTabNotFoundError");
  if (operation === "status") return status(item, list, agentSessionId);
  const deadline = Date.now() + request.timeoutMs - 250;
  if (operation === "open") {
    if (input.profileId && !["agent", "shared"].includes(input.profileId)) failure();
    const uri = newURL(input);
    const shared = input.profileId === "shared";
    if (!item || shared || !item.isolated || input.reuseExistingTab === false) {
      if (list.length >= 12 || pages.size >= 36) failure();
      const control = shared ? await ask(parent, request, uri) : true;
      if (control === null) failure();
      item = openChild(parent, request, uri, !shared, control);
      list.push(item);
    } else if (uri) navigate(item, uri);
    activePage(item);
    if (uri) await loaded(item, Math.min(deadline, Date.now() + 12000));
    return status(item, list, agentSessionId);
  }
  if (!item) failure("PreviewAutomationTabNotFoundError");
  item.session ??= agentSessionId;
  if (operation !== "close") activePage(item);
  if (operation === "close" || operation === "navigate") {
    if (!item.isolated || !item.control) failure();
    if (operation === "close") {
      item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab);
      return {};
    }
    navigate(item, newURL(input));
    if (input.readiness !== "none") await loaded(item, deadline);
    return status(item, list, agentSessionId);
  }
  if (item.pending || (!item.control && operation !== "snapshot")) failure();
  item.pending = true;
  try {
    await bind(item);
    if (!live(item) || Date.now() > deadline) failure();
    const actor = item.actor;
    if (operation === "snapshot") return await snapshot(item, actor, input);
    if (!["type", "click", "press", "select", "scroll"].includes(operation)) failure();
    const result = await actor.sendQuery(operation, { id: item.id, input });
    if (!live(item)) failure();
    if (!result) failure("PreviewAutomationInvalidSelectorError");
    return result;
  } finally {
    item.pending = false;
  }
}

export function browserStopped() {
  for (const cancel of requests.values()) cancel();
  for (const entry of pages.values()) release(entry);
}

export function endBrowserAccess(threadId, settled = false) {
  requests.get(threadId)?.();
  for (const entry of pages.values()) {
    if (entry.threadId !== threadId) continue;
    if (!entry.isolated) release(entry);
    else if (settled) {
      entry.tab.ownerDocument.defaultView.gBrowser.removeTab(entry.tab, { animate: false });
    }
  }
}

export function detachBrowserTabs(tab) {
  const threadId = threadOf(tab);
  if (!threadId) return;
  requests.get(threadId)?.();
  for (const row of pages.values()) if (row.parent === tab) release(row);
}

function canShare(tab) {
  const browser = tab?.linkedBrowser;
  return (
    !!tab?.linkedPanel &&
    !tab.closing &&
    !tab.hasAttribute("pending") &&
    !byTab.has(tab) &&
    !tab.hasAttribute("nostreka-view") &&
    isWeb(browser.currentURI)
  );
}

function offer(tab, parent, control) {
  if (
    !canShare(tab) ||
    !parent.isConnected ||
    tab.ownerDocument.defaultView !== parent.ownerDocument.defaultView
  )
    return;
  const entry = grant(parent, tab, control);
  entry.origin = tab.linkedBrowser.currentURI.prePath;
  try {
    bind(entry).catch(() => release(entry));
  } catch {
    release(entry);
  }
}

function childrenOf(parent) {
  return Array.from(pages.values()).filter(
    (p) => p.parent === parent && p.tab.hasAttribute("nostreka-child")
  );
}

// Only replace a two-page split created by Follow. A manually edited layout belongs to the user.
const following = new WeakMap();
function followedTab(parent) {
  const page = following.get(parent);
  if (
    page &&
    parent.splitView &&
    page.splitView &&
    parent.group &&
    parent.group === page.group &&
    parent.group.tabs.length === 2
  )
    return page;
  following.delete(parent);
  return null;
}

function follow(parent, page) {
  const previous = followedTab(parent);
  if (page === previous || (!previous && parent.splitView) || page?.splitView) return;
  const win = parent.ownerDocument.defaultView;
  const activate = !previous || parent.selected || previous.selected;
  if (previous) {
    following.delete(parent);
    win.gZenViewSplitter.removeTabFromGroup(previous, undefined, {
      forUnsplit: true,
      changeTab: !page,
    });
  }
  if (!page || page.hidden || !page.isConnected || parent.hidden) return;
  page.removeAttribute("nostreka-collapsed");
  win.gZenViewSplitter.splitTabs([parent, page], undefined, 0, { activate });
  if (parent.splitView && parent.group === page.group) following.set(parent, page);
}

function activePage(item) {
  if (!item.tab.hasAttribute("nostreka-child")) return;
  for (const other of childrenOf(item.parent))
    other.tab.toggleAttribute("nostreka-current", other === item);
  if (followedTab(item.parent)) follow(item.parent, item.tab);
}

function showPoint(item, { x, y }) {
  if (
    !item.control ||
    !live(item) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > 1 ||
    y > 1
  )
    return;
  const browser = item.tab.linkedBrowser;
  const dot = browser.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "div");
  dot.className = "nostreka-point";
  dot.setAttribute("aria-hidden", "true");
  dot.style.left = x * browser.clientWidth + "px";
  dot.style.top = y * browser.clientHeight + "px";
  browser.parentNode.append(dot);
  setTimeout(() => dot.remove(), 750);
}

function sharingMenu(win) {
  const doc = win.document;
  const context = doc.getElementById("tabContextMenu");
  const menu = doc.createXULElement("menu");
  menu.id = "nostreka-share-tab";
  menu.label = "Share with agent";
  const popup = doc.createXULElement("menupopup");
  menu.append(popup);
  const action = (parent, name, handler) => {
    const el = doc.createXULElement("menuitem");
    el.label = name;
    el.addEventListener("command", handler);
    parent.append(el);
    return el;
  };
  const stop = action(context, "Stop sharing", () => {
    const item = byTab.get(win.TabContextMenu.contextTab);
    if (item) release(item);
  });
  stop.id = "nostreka-stop-sharing";
  const track = action(context, "Follow agent", () => {
    const parent = win.TabContextMenu.contextTab;
    const children = childrenOf(parent);
    const target = children.find((p) => p.tab.hasAttribute("nostreka-current")) || children.at(-1);
    if (target) follow(parent, followedTab(parent) ? null : target.tab);
  });
  track.id = "nostreka-follow-agent";
  const collapse = action(context, "Hide agent tabs", () => {
    const parent = win.TabContextMenu.contextTab;
    const group = childrenOf(parent);
    const hide = group.some((p) => !p.tab.hasAttribute("nostreka-collapsed"));
    if (hide && group.some((p) => p.tab.selected)) win.gBrowser.selectedTab = parent;
    for (const entry of group) entry.tab.toggleAttribute("nostreka-collapsed", hide);
  });
  collapse.id = "nostreka-collapse-agent-tabs";
  context.append(menu);
  context.addEventListener("popupshowing", (event) => {
    if (event.target !== context) return;
    const tab = win.TabContextMenu.contextTab;
    const item = byTab.get(tab);
    stop.hidden = !item;
    stop.label = item?.isolated ? "Take over" : "Stop sharing";
    const children = childrenOf(tab);
    const watching = followedTab(tab);
    track.hidden = !children.length || (tab.splitView && !watching) || tab.pinned;
    track.label = watching ? "Stop following" : "Follow agent";
    collapse.hidden = !children.length || children.some((p) => p.tab.splitView);
    collapse.label = children.some((p) => !p.tab.hasAttribute("nostreka-collapsed"))
      ? "Hide agent tabs"
      : "Show agent tabs";
    menu.hidden = true;
    popup.replaceChildren();
    if (!host.ready || !canShare(tab)) return;
    for (const parent of tabsIn(win)) {
      const thread = host.threads.get(threadOf(parent));
      if (!thread || thread.settledAt || thread.archivedAt) continue;
      const sub = doc.createXULElement("menu");
      sub.label = thread.title;
      const list = doc.createXULElement("menupopup");
      sub.append(list);
      action(list, "Let agent watch", () => offer(tab, parent, false));
      action(list, "Give control", () => offer(tab, parent, true));
      popup.append(sub);
      menu.hidden = false;
    }
  });
}

// The middle of a conversation accepts an existing tab. The edges still
// reorder tabs. Dropping only opens a choice and never grants access.
function shareByDragging(win) {
  const gb = win.gBrowser;
  let source = null;
  let target = null;
  const clear = () => {
    target?.removeAttribute("nostreka-drop");
    target = null;
  };
  const sourceTab = (event) =>
    event.composedPath().find((node) => node.classList?.contains("tabbrowser-tab"));
  const drag = (event) => {
    clear();
    const dt = event.dataTransfer;
    if (
      !event.isTrusted ||
      !host.ready ||
      dt.mozItemCount !== 1 ||
      dt.mozTypesAt(0)[0] !== "application/x-moz-tabbrowser-tab"
    )
      return;
    const parent = sourceTab(event);
    const threadId = threadOf(parent);
    if (!threadId || !host.threads.has(threadId) || requests.has(threadId)) return;
    const tab = dt.mozGetDataAt("application/x-moz-tabbrowser-tab", 0);
    if (
      !tab ||
      tab.ownerDocument !== win.document ||
      !canShare(tab) ||
      tab.multiselected ||
      tab.hasAttribute("nostreka-request")
    )
      return;
    const rect = parent.getBoundingClientRect();
    if (Math.abs(event.clientY - rect.top - rect.height / 2) > rect.height / 4) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dt.dropEffect = "copy";
    if (event.type === "dragover") {
      target = parent;
      target.setAttribute("nostreka-drop", "true");
      gb.tabContainer.tabDragAndDrop.clearDragOverVisuals();
      return;
    }
    const browser = tab.linkedBrowser;
    const document = browser.browsingContext?.currentWindowGlobal;
    const uri = browser.currentURI;
    gb.selectedTab = tab;
    const choice = ask(tab, { threadId, timeoutMs: 60000 }, uri, true);
    choice
      .then((control) => {
        if (
          control !== null &&
          threadOf(parent) === threadId &&
          document === browser.browsingContext?.currentWindowGlobal &&
          uri.equals(browser.currentURI)
        )
          offer(tab, parent, control);
      })
      .catch(() => {});
  };
  gb.tabContainer.addEventListener("dragover", drag, true);
  gb.tabContainer.addEventListener("drop", drag, true);
  win.addEventListener(
    "dragstart",
    (event) => {
      const tab = sourceTab(event);
      if (event.isTrusted && tab?.hasAttribute("nostreka-child")) source = tab;
    },
    true
  );
  win.addEventListener("TabMove", (event) => {
    if (source !== event.target) return;
    const entry = byTab.get(source);
    if (entry) release(entry);
  });
  win.addEventListener(
    "dragend",
    () => {
      source = null;
      clear();
    },
    true
  );
}

if (containers.size) SessionStore.promiseAllWindowsRestored.then(() => removeEmptyContainers());

export function initBrowser(win) {
  sharingMenu(win);
  shareByDragging(win);
  const progress = {
    onStateChange(browser, webProgress, request, flags) {
      const { STATE_STOP, STATE_IS_NETWORK, STATE_IS_DOCUMENT } = Ci.nsIWebProgressListener;
      if (!pages.size || !webProgress?.isTopLevel || !(flags & STATE_STOP) ||
          !(flags & (STATE_IS_NETWORK | STATE_IS_DOCUMENT))) return;
      const item = byTab.get(win.gBrowser.getTabForBrowser(browser));
      if (item) checkLoaded(item);
    },
    onLocationChange(browser, webProgress, _, uri) {
      if (!webProgress.isTopLevel) return;
      const tab = win.gBrowser.getTabForBrowser(browser);
      const item = byTab.get(tab);
      if (!item || uri.spec === "about:blank") return;
      if (!isWeb(uri) || !live(item) || (!item.isolated && item.origin !== uri.prePath)) {
        release(item);
        return;
      }
      item.navigating = false;
      checkLoaded(item);
      try {
        bind(item).catch(() => {});
      } catch {
        /* The new document may not be ready yet. */
      }
    },
  };
  win.gBrowser.addTabsProgressListener(progress);
  win.addEventListener("TabSelect", (event) => event.target.removeAttribute("nostreka-collapsed"));
  win.addEventListener("TabClose", (event) => {
    const tab = event.target;
    requestByTab.get(tab)?.();
    const entry = byTab.get(tab);
    if (entry) release(entry, true);
    detachBrowserTabs(tab);
    if (containers.has(tab.userContextId) && !event.detail?.adoptedBy) removeEmptyContainers(tab);
  });
  win.addEventListener(
    "unload",
    () => {
      win.gBrowser.removeTabsProgressListener(progress);
      removeEmptyContainers(null, win);
      for (const row of pages.values()) if (row.tab.ownerDocument.defaultView === win) release(row);
    },
    { once: true }
  );
}

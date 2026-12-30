// SPDX-License-Identifier: MPL-2.0

import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { ContextualIdentityService } from "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { activeBrowserRun, browserClaimedAt, openSettings, sharedReference, startBrowserAccess } from "./Nostreka.sys.mjs";
import { sync } from "./NostrekaSync.sys.mjs";
import { polish as pl } from "./NostrekaLanguage.sys.mjs";
import { host, allHosts, hostFor, broker } from "./NostrekaHost.sys.mjs";
import { devServerURI, isDevServerURI, releaseDevServer } from "./NostrekaDevServer.sys.mjs";
import { diagnose, supportsDiagnostic } from "./NostrekaDiagnostics.sys.mjs";
import { cancelPicker, forgetFiles, holdPickers, pagePicker, uploadStep } from "./NostrekaFiles.sys.mjs";
import { downloadStep, finishedDownloads, watchDownloads } from "./NostrekaFiles.sys.mjs";
import { answerPrompt, holdPrompts, pageQuestion, showPrompt, untilQuestion } from "./NostrekaPrompts.sys.mjs";

ChromeUtils.registerWindowActor("NostrekaPage", {
  parent: { esModuleURI: "resource:///modules/NostrekaBrowser.sys.mjs" },
  child: { esModuleURI: "resource:///modules/NostrekaPageChild.sys.mjs" },
  matches: ["http://*/*", "https://*/*", "about:blank", "about:srcdoc"],
  allFrames: true,
  safeForUntrustedWebProcess: true,
});

// Only the parent process assigns tab ids. Neither sync nor session restore can
// create a grant. A document can relinquish its own grant, never acquire one.
const pages = new Map();
const groups = new Set();
const openings = new Map();
const requests = new Map();
const requestKey = (owner, threadId) => JSON.stringify([owner.environmentId, threadId]);
// Approval can outlive its prompt while the launcher or Fleet connects. A new
// approval in the same run must never make an earlier one valid again.
const grantEpochs = new Map();
export function browserGrantEpoch(owner, threadId, runId) {
  const key = requestKey(owner, threadId);
  const previous = grantEpochs.get(key);
  if (previous?.owner === owner && previous.runId === runId) return previous;
  if (previous) revokePending(previous);
  const epoch = { owner, threadId, runId, direct: owner === host && !owner.browserRouteId,
    connecting: new Set(), current: () => grantEpochs.get(key) === epoch };
  grantEpochs.set(key, epoch);
  return epoch;
}

function revokePending({ owner, threadId, runId }) {
  const key = requestKey(owner, threadId);
  const epoch = grantEpochs.get(key);
  if (epoch?.owner !== owner || epoch.runId !== runId) return;
  grantEpochs.delete(key);
  requests.get(key)?.();
  for (const cancel of epoch.connecting) cancel();
}

const requestByTab = new WeakMap();
const byTab = new WeakMap();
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
const threadOf = (tab, owner = host) => {
  const ref = tab && sharedReference(tab);
  return ref && ref.environmentId === owner.environmentId ? ref.threadId : undefined;
};
const groupFor = (owner, threadId) =>
  Array.from(groups).find(group => group.owner === owner && group.threadId === threadId);
const members = group => Array.from(pages.values()).filter(item => item.group === group);
// Preferences stay in this profile and never follow a different Fleet membership.
function agentTabsPref(fleet, hostId) {
  return `nostreka.agentTabs.${fleet.owner}.${fleet.recipient}.${hostId ?? "enabled"}`;
}

export function agentTabsAllowed(fleet, hostId) {
  return !!fleet?.owner && !!fleet.recipient &&
    Services.prefs.getBoolPref(agentTabsPref(fleet, hostId), !!hostId);
}

export function setAgentTabsAllowed(fleet, allowed, hostId) {
  if (!fleet || fleet !== sync.fleet) return;
  Services.prefs.setBoolPref(agentTabsPref(fleet, hostId), allowed);
  if (allowed) {
    for (const owner of allHosts()) offerAgentTabs(owner);
    return;
  }
  for (const group of groups) {
    if (!group.standing || (hostId && group.standing !== hostId)) continue;
    // Invalidate queued commands before detaching isolated tabs. Personal tabs
    // keep their own grants on a fresh channel with the appropriate scope.
    suspend(group);
    for (const item of members(group)) if (!item.personal) release(item);
    delete group.standing;
    if (!members(group).length) endGroup(group);
    else {
      group.personalTab = true;
      syncGroup(group);
    }
  }
}

export function agentTabsHost(owner) {
  if (!owner.standingBrowserTabs || !owner.ready || owner.denied || !agentTabsAllowed(sync.fleet)) return;
  const id = sync.desktopHost(owner.browserRouteId ?? owner.routeId);
  if (id && agentTabsAllowed(sync.fleet, id)) return id;
}

export function offerAgentTabs(owner, threads = owner.threads.values(), claimed) {
  const id = agentTabsHost(owner);
  if (!id) return;
  for (const thread of threads) {
    const { id: threadId, activeRunId } = thread;
    if (!activeRunId || thread.nested || thread.readOnly || thread.recipient || thread.fenced ||
        !activeBrowserRun(owner, threadId, activeRunId)) continue;
    const existing = groupFor(owner, threadId);
    if (existing?.standing) {
      if (claimed !== existing.parent) continue;
    } else if (existing && !existing.personalTab) continue;
    const parent = existing?.parent ?? claimed ?? findParent(threadId, owner);
    if (!parent || threadOf(parent, owner) !== threadId || stoppedRuns.get(parent) === activeRunId) continue;
    const group = existing ?? createGroup(parent, owner, threadId);
    if (existing) suspend(group);
    group.standing = id;
    group.personalTab = false;
    syncGroup(group);
  }
}

const stoppedRuns = new WeakMap();

// The group and its live tabs belong to the thread. Only its connection
// and the page handles below belong to a particular executor.
function sameThread(group) {
  const { owner, threadId, parent } = group;
  return groups.has(group) && hostFor(owner.environmentId) === owner &&
    owner.account === group.account && parent.isConnected && !parent.closing &&
    threadOf(parent, owner) === threadId;
}

function current(group) {
  const { owner, threadId, runId } = group;
  const thread = owner.threads.get(threadId);
  return !!runId && (!group.standing || agentTabsHost(owner) === group.standing) && sameThread(group) && owner.ready && !group.connecting &&
    (owner.browserRouteId ?? owner.routeId) === group.routeId &&
    (group.browserId ? activeBrowserRun(owner, threadId, runId) : owner === host && !owner.browserRouteId) &&
    thread?.activeRunId === runId && !thread.settledAt && !thread.archivedAt;
}
const retained = item => item && pages.get(item.id) === item && item.tab.isConnected &&
  !item.tab.closing && item.tab.userContextId === item.container && sameThread(item.group);
const attached = item => retained(item) && !item.checkpoint && current(item.group);
function onSharedSite(item) {
  const browser = item.tab.linkedBrowser;
  const uri = browser.currentURI;
  const principal = browser.browsingContext?.currentWindowGlobal?.documentPrincipal;
  return isWeb(uri) && !isDevServerURI(uri) && principal?.isContentPrincipal &&
    principal.originNoSuffix === uri.prePath && !principal.originAttributes.privateBrowsingId &&
    principal.originAttributes.userContextId === item.container;
}
// A load can be cancelled without a location event. The deadline follows
// the tab through handle rotation, even when the caller didn't wait for it.
function pendingNavigation(item) {
  return item?.navigation && Date.now() < item.navigation.deadline ? item.navigation.uri : null;
}
const live = item => attached(item) && !item.held &&
  (!item.personal || !!pendingNavigation(item) || onSharedSite(item));
// One page handle covers the top document and the frames read by its last snapshot.
const holds = (item, actor) =>
  item.actor === actor || item.frames.get(actor.manager?.innerWindowId) === actor;
// A frame can stay current inside a document that has been replaced, so check each one above it.
function reachable(item, actor) {
  const top = item.actor?.manager;
  let win = actor.manager;
  if (!top || !holds(item, actor)) return false;
  while (win?.isCurrentGlobal && win !== top) win = win.parentWindowContext;
  return !!win?.isCurrentGlobal;
}
// The reason tells an agent what to do next. It is one of Seszat's PreviewAutomationControlReason values.
const failure = (detail = "interrupted", tag = "PreviewAutomationControlInterruptedError", message = "Page unavailable.") => {
  throw Object.assign(new Error(message), { tag, detail });
};
const notSupported = message => failure(null, "PreviewAutomationUnsupportedClientError", message);

export class NostrekaPageParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    const item = pages.get(data?.id);
    if (!item || !holds(item, this) || !live(item)) return false;
    if (name === "Check") return reachable(item, this);
    if (name === "TakeBack") {
      // The child cleared this grant before notifying us. A click may already
      // be navigating away, so do not wait for a second ack from that page.
      if (item.actor === this) item.actor = null;
      else item.frames.delete(this.manager.innerWindowId);
      takeOver(item);
    }
  }
}

function findParent(threadId, owner) {
  for (const win of BrowserWindowTracker.orderedWindows) {
    if (win.closed || PrivateBrowsingUtils.isWindowPrivate(win)) continue;
    const parent = tabsIn(win).find((tab) => !tab.closing && threadOf(tab, owner) === threadId);
    if (parent) return parent;
  }
  return null;
}

function newURL(input) {
  let raw = input.url || input.target?.url;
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
  for (const group of groups) if (empty.has(group.container)) delete group.container;
  for (const id of empty) {
    ContextualIdentityService.remove(id);
    containers.delete(id);
  }
  saveContainers();
}

function containerFor(group) {
  // Never pick a container by name. An existing user container may have the same label.
  if (!group.container) {
    group.container = ContextualIdentityService.create(
      "Agent · " + group.threadId.slice(0, 8),
      "fingerprint",
      "turquoise"
    ).userContextId;
    containers.add(group.container);
    saveContainers();
  }
  if (!ContextualIdentityService.getPublicIdentityFromId(group.container)) failure();
  return group.container;
}

export function notice(tab, text, buttons) {
  const doc = tab.ownerDocument;
  const node = (tag) => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const bar = node("div");
  bar.className = "nostreka-agent-bar";
  const label = node("span");
  label.textContent = text;
  label.title = text;
  label.dir = "auto";
  bar.append(label);
  for (const [name, handler, disabled] of buttons) {
    const button = node("button");
    button.textContent = name;
    button.disabled = !!disabled;
    button.addEventListener("click", event => {
      if (event.isTrusted && !button.disabled) handler();
    });
    bar.append(button);
  }
  const stack = tab.linkedBrowser.parentNode;
  if (tab.hasAttribute("nostreka-view")) {
    // Stack simultaneous prompts and errors in the same grid row.
    let notices = stack.parentNode.querySelector(":scope > .nostreka-agent-notices");
    if (!notices) {
      notices = node("div");
      notices.className = "nostreka-agent-notices";
      stack.before(notices);
    }
    notices.append(bar);
  } else stack.before(bar);
  return bar;
}

function openInProfile(item) {
  const { tab } = item;
  const uri = tab.linkedBrowser.currentURI;
  if (!retained(item) || !isWeb(uri) || item.devServerTarget || isDevServerURI(uri)) return;
  const gb = tab.ownerDocument.defaultView.gBrowser;
  const triggeringPrincipal = Services.scriptSecurityManager.createNullPrincipal({ userContextId: 0 });
  // No opener, history, referrer, container or tab grant follows the URL.
  const own = gb.addTab("about:blank", { triggeringPrincipal, userContextId: 0, skipRoute: true });
  if (!own) return;
  if (own.userContextId !== 0) {
    gb.removeTab(own, { animate: false });
    return;
  }
  own.linkedBrowser.loadURI(uri, {
    triggeringPrincipal, loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL,
  });
  gb.selectedTab = own;
}

function showControls(item) {
  const { tab, group, owner, threadId } = item;
  const title = owner.threads.get(threadId)?.title || group.title;
  const buttons = [];
  let label;
  if (item.held) {
    label = item.stopping ? (pl ? "Wstrzymuję…" : "Pausing…")
      : (pl ? "Prywatnie · Agent nie widzi karty" : "Private · Hidden from agent");
    buttons.push([pl ? "Wznów" : "Resume", () => resumePrivate(item), !!item.stopping]);
  } else {
    label = item.control ? (pl ? "Steruje agent" : "Agent in control")
      : (pl ? "Agent ma podgląd" : "Agent can view");
    if (group.connecting || item.checkpoint) label = pl ? "Łączę…" : "Connecting…";
    else if (!owner.ready || group.failed) {
      const locked = owner.ready && sync.phraseNeeds.includes("tabs") && !sync.desktopHost(owner.browserRouteId ?? owner.routeId);
      label = locked ? (pl ? "Potrzebna fraza Floty" : "Fleet passphrase needed") : (pl ? "Brak połączenia" : "Disconnected");
      if (locked) buttons.push([pl ? "Wpisz frazę" : "Enter passphrase",
        () => openSettings(tab.ownerDocument.defaultView, "fleet")]);
      else if (owner.ready) buttons.push([pl ? "Połącz ponownie" : "Reconnect", () => syncGroup(group)]);
    } else if (item.personal && !onSharedSite(item)) label = pl ? "Strona niedostępna" : "Page unavailable";
    else if (!group.runId) label = item.control ? (pl ? "Sterowanie od następnej tury" : "Control next turn")
      : (pl ? "Podgląd od następnej tury" : "Viewing next turn");
    buttons.push(item.control
      ? [pl ? "Przejmij" : "Take over", () => takeOver(item)]
      : [pl ? "Oddaj sterowanie" : "Give control", () => setControl(item, true)]);
    if (!item.personal) {
      const uri = tab.linkedBrowser.currentURI;
      buttons.push([pl ? "Otwórz u mnie" : "Open in my profile", () => openInProfile(item),
        !live(item) || !isWeb(uri) || !!item.devServerTarget || isDevServerURI(uri)]);
    }
    buttons.push([pl ? "Prywatnie" : "Private", () => pauseForLogin(item)]);
  }
  buttons.push([pl ? "Odepnij" : "Detach", () => endAccess(item)]);
  const text = [label, title, owner.name].filter(Boolean).join(" · ");
  item.bar?.remove();
  item.bar = notice(tab, text, buttons);
  item.bar.toggleAttribute("data-login", !!item.held);
  tab.setAttribute("aria-description", text);
  tab.setAttribute("nostreka-access", item.held ? "human" : item.control ? "control" : "watch");
}

function stopActor(item) {
  for (const waiter of item.waiters ?? []) waiter.finish();
  const { actor, frames, id } = item;
  item.actor = null;
  item.frames = new Map();
  const stopped = Array.from(frames.values(), frame => stopFrame(frame, id));
  if (actor) stopped.push(sendStop(actor, id));
  return Promise.all(stopped).then(result => result.every(Boolean));
}

async function sendStop(actor, id) {
  try { return await actor.sendQuery("Stop", { id }); }
  catch { return false; }
}

// A frame that has gone away cannot be read, so it needs no acknowledgement.
async function stopFrame(actor, id) {
  return await sendStop(actor, id) || !actor.manager?.isCurrentGlobal;
}

// Rotate handles synchronously, before waiting for a channel or actor.
// Late replies still refer to the old object and fail the identity check.
function renew(item, changes = {}) {
  const stopped = stopActor(item);
  pages.delete(item.id);
  const next = {
    ...item, id: uuid(), since: Date.now(), generation: item.generation + 1,
    frames: new Map(), pending: false, waiters: null, bound: null, checkpoint: null, page: null, ...changes,
  };
  pages.set(next.id, next);
  byTab.set(next.tab, next);
  if (next.held || !next.control) handBack(next.tab.linkedBrowser);
  else if (!attached(next)) {
    // Between turns no agent answers a question, so the person who looks at the page can. In the
    // background it waits, because a dialog there would take the keyboard from the person.
    resetPage(next.tab.linkedBrowser);
    if (onScreen(next.tab)) showPrompt(next.tab.linkedBrowser);
  }
  updatePickers();
  return { next, stopped };
}

// The person gets the page as they left it: its question, its size and no request for the agent's files.
function handBack(browser, closing) {
  showPrompt(browser, closing);
  resetPage(browser);
}
function resetPage(browser) {
  cancelPicker(browser);
  setSize(browser);
  if (recolored.delete(browser)) setScheme(browser, "none");
}
const updatePickers = () => holdPickers(operated, pages.values().some(item => item.control && !item.held && attached(item)));
const onScreen = tab => tab.selected || (!!tab.splitView && !!tab.group &&
  tab.group === tab.ownerDocument.defaultView.gBrowser.selectedTab.group);

function setControl(item, control) {
  if (!retained(item) || item.held || item.control === control) return;
  const { next } = renew(item, { control });
  next.tab.removeAttribute("nostreka-current");
  syncGroup(next.group, next);
}

function takeOver(item) {
  setControl(item, false);
}

function blockInput(item, block) {
  const browser = item.tab.linkedBrowser;
  if (block && !browser.hasAttribute("inert")) {
    browser.setAttribute("inert", "true");
    item.blocked = true;
    browser.blur();
  } else if (!block && item.blocked) {
    browser?.removeAttribute("inert");
    item.blocked = false;
  }
}

function showGroup(group) {
  for (const item of members(group)) showControls(item);
}

// Private input is a separate choice. Isolated tabs share a cookie jar,
// whereas a personal tab is shared individually.
async function pauseForLogin(item) {
  if (!retained(item) || item.held) return;
  const rows = item.personal ? [item] : members(item.group).filter(row => !row.personal);
  const paused = rows.map(row => {
    blockInput(row, true);
    releaseDevServer(row);
    const { next, stopped } = renew(row, { held: true, stopping: true });
    showControls(next);
    return stopped;
  });
  const result = await Promise.all(paused);
  for (const row of rows) {
    const current = byTab.get(row.tab);
    if (!current?.held || current.group !== item.group) continue;
    if (result.some(ok => !ok)) {
      endAccess(current);
      continue;
    }
    current.stopping = false;
    blockInput(current, false);
    showControls(current);
  }
}

function resumePrivate(item) {
  if (!retained(item) || !item.held || item.stopping) return;
  const rows = item.personal ? [item] : members(item.group).filter(row => !row.personal && row.held);
  for (const row of rows) renew(row, { held: false });
  // A new connection or local checkpoint fences even requests with no tab id.
  suspend(item.group);
  syncGroup(item.group);
}

function release(item, closing = false) {
  if (!pages.delete(item.id)) return;
  releaseDevServer(item);
  const { tab } = item;
  byTab.delete(tab);
  stopActor(item);
  handBack(tab.linkedBrowser, tab.closing || closing);
  updatePickers();
  item.bar?.remove();
  blockInput(item, false);
  if (following.get(item.parent) === tab) following.delete(item.parent);
  tab.removeAttribute("nostreka-current");
  tab.removeAttribute("nostreka-access");
  if (tab.hasAttribute("nostreka-child")) {
    tab.removeAttribute("nostreka-child");
    refreshSyncedChildren(tab);
  }
  tab.removeAttribute("nostreka-collapsed");
  tab.removeAttribute("aria-description");
}

function endGroup(group, settled = false) {
  if (!groups.delete(group)) return;
  cancelConnection(group);
  for (const item of members(group)) {
    const closing = settled && !item.personal && !item.held && item.control;
    release(item, closing);
    if (closing) item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab, { animate: false, skipPermitUnload: true });
  }
}

function endAccess(item) {
  if (pages.get(item.id) !== item) return;
  const { group } = item;
  release(item);
  if (!members(group).length) endGroup(group);
  else syncGroup(group);
}

function createGroup(parent, owner, threadId, runId, access, browserId) {
  const group = { parent, owner, threadId, runId, access, browserId, account: owner.account,
    title: owner.threads.get(threadId)?.title, routeId: owner.browserRouteId ?? owner.routeId };
  groups.add(group);
  return group;
}

function grant(parent, tab, control, group, session, personal = false) {
  const { owner, threadId } = group;
  if (!tab.linkedPanel || byTab.has(tab) || !sameThread(group) ||
      parent.ownerDocument !== tab.ownerDocument) failure();
  const item = { id: uuid(), since: Date.now(), generation: 1, parent, tab,
    container: tab.userContextId, threadId, control, group, session, owner, personal,
    frames: new Map(), account: owner.account };
  byTab.set(tab, item);
  pages.set(item.id, item);
  updatePickers();
  parent.removeAttribute("nostreka-folded");
  tab.setAttribute("nostreka-child", "true");
  refreshSyncedChildren(tab);
  showControls(item);
  return item;
}

function cancelConnection(group) {
  if (group.runId) revokePending(group);
  const browserId = group.browserId || group.connecting?.browserId;
  if (browserId) {
    openings.delete(browserId);
    group.closing = stopChannel({ ...group, browserId }).catch(() => {});
  }
  group.connecting = group.browserId = group.session = group.runId = undefined;
}

function suspend(group) {
  cancelConnection(group);
  for (const item of members(group)) {
    item.tab.removeAttribute("nostreka-current");
    if (!routeAvailable(group)) releaseDevServer(item);
    renew(item, { session: undefined });
  }
  showGroup(group);
}

function activate(group, browserId) {
  group.browserId = browserId;
  group.connecting = undefined;
  updatePickers();
  for (const item of members(group)) {
    if (live(item)) bindCurrent(item);
  }
  showGroup(group);
}

// Exclude requests queued on an existing channel before the user attached
// a tab or handed over control. Notify the active executor on its next reply.
async function checkpoint(item) {
  const { group, owner, threadId } = item;
  item.checkpoint = true;
  showControls(item);
  const ok = await broker("resumeBrowserTabs", {
    environmentId: owner.environmentId, threadId, runId: group.runId, browserId: group.browserId,
  }).catch(() => false);
  if (!retained(item) || !current(group)) return;
  if (!ok) {
    group.failed = true;
    suspend(group);
    return;
  }
  item.checkpoint = false;
  updatePickers();
  if (live(item)) bindCurrent(item);
  showControls(item);
}

async function syncGroup(group, changed) {
  if (!groups.has(group)) return;
  const { owner, threadId } = group;
  const thread = owner.threads.get(threadId);
  if (!sameThread(group) || owner.denied || (owner.ready && !thread) ||
      thread?.settledAt || thread?.archivedAt) return endGroup(group);
  if (group.standing && group.standing !== agentTabsHost(owner)) {
    if (group.runId) suspend(group);
    return;
  }
  const runId = owner.ready && thread?.activeRunId;
  const direct = owner === host && !owner.browserRouteId;
  const access = group.personalTab && !members(group).some(p => p.control) ? "watch" : "control";
  const routeId = owner.browserRouteId ?? owner.routeId;
  if (group.runId && (group.runId !== runId || group.routeId !== routeId ||
      (!direct && access !== group.access))) suspend(group);
  if (!runId && owner.ready) group.failed = false;
  if (!runId || group.connecting) return showGroup(group);
  if (current(group)) {
    group.access = access;
    if (changed) return checkpoint(changed);
    return showGroup(group);
  }
  if (!direct && !activeBrowserRun(owner, threadId, runId)) {
    group.failed = true;
    return showGroup(group);
  }
  const attempt = {};
  Object.assign(group, { runId, routeId, access, connecting: attempt, failed: false });
  showGroup(group);
  const valid = () => group.connecting === attempt && sameThread(group) &&
    owner.ready && owner.threads.get(threadId)?.activeRunId === runId;
  try {
    if (group.closing) await group.closing;
    if (!valid()) return;
    if (direct) {
      const ok = await broker("resumeBrowserTabs", { environmentId: owner.environmentId, threadId, runId });
      if (ok === true && valid()) activate(group);
    } else {
      await startBrowserAccess(owner, threadId, runId, access, browserId => {
        if (!valid()) return false;
        attempt.browserId = browserId;
        openings.set(browserId, group);
        return true;
      }, !!group.personalTab, group.standing ? { claimedAt: browserClaimedAt(group.parent) } : undefined);
    }
  } catch {
    // Keep the tab visible and let the next valid connection resume it.
  } finally {
    openings.delete(attempt.browserId);
    if (group.connecting === attempt) {
      group.failed = true;
      suspend(group);
    }
  }
}

function openChild(parent, request, control, group, personal = false) {
  const { threadId, agentSessionId } = request;
  const owner = group.owner;
  if (!owner.ready || threadOf(parent, owner) !== threadId || !parent.isConnected || parent.closing ||
      (!current(group) || (!personal && (group.personalTab || members(group).some(row => !row.personal && row.held)))) || requests.has(requestKey(owner, threadId)))
    failure();
  const win = parent.ownerDocument.defaultView;
  const gb = win.gBrowser;
  const userContextId = personal ? 0 : containerFor(group);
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
  // Agent requests stay in the background. Only Follow may update an existing split.
  return grant(parent, tab, control, group, agentSessionId, personal);
}

// The page is still displayed between runs. Its tunnel belongs to the same
// connected owner, thread and transport, independent of the active executor.
function routeAvailable(group) {
  const { owner, threadId } = group;
  const thread = owner.threads.get(threadId);
  return sameThread(group) && owner.ready && !owner.denied && thread &&
    !thread.settledAt && !thread.archivedAt &&
    (owner.browserRouteId ?? owner.routeId) === group.routeId;
}

function openDevServer(item, target, deadline) {
  if (!live(item) || item.personal || !item.control || item.pending || Date.now() >= deadline) failure();
  releaseDevServer(item);
  const uri = devServerURI(item, target, routeAvailable);
  try { navigate(item, uri, deadline, true); }
  catch (error) {
    releaseDevServer(item);
    throw error;
  }
}

function navigate(item, uri, deadline, devServer = false) {
  if (!uri || !attached(item) || item.held || (item.personal && isDevServerURI(uri))) failure();
  stopActor(item);
  item.page = null;
  if (!devServer && item.devServerTarget) releaseDevServer(item);
  item.navigation = { uri, deadline, origin: item.origin };
  item.origin = uri.prePath;
  try {
    item.tab.linkedBrowser.loadURI(uri, {
      triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
        userContextId: item.container,
      }),
      loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL,
    });
  } catch (error) {
    item.origin = item.navigation.origin;
    item.navigation = null;
    throw error;
  }
}

function ask(parent, request, uri, owner) {
  const { threadId, timeoutMs } = request;
  const key = requestKey(owner, threadId);
  const thread = owner.threads.get(threadId);
  if (!thread?.activeRunId || !uri || requests.has(key) || requestByTab.has(parent) ||
      !parent.linkedPanel || parent.hasAttribute("pending"))
    failure();
  return new Promise((resolve) => {
    const win = parent.ownerDocument.defaultView;
    const cancel = () => finish(null);
    const finish = (control) => {
      if (requests.get(key) !== cancel) return;
      requests.delete(key);
      requestByTab.delete(parent);
      win.removeEventListener("unload", cancel);
      parent.removeAttribute("nostreka-request");
      bar.remove();
      clearTimeout(timer);
      resolve(control);
    };
    const title = thread.title;
    const bar = notice(
      parent,
      owner.name + " · " + (pl ? `Otworzyć ${uri.prePath} w Twoim profilu dla wątku „${title}” do odpięcia karty?`
        : `Open ${uri.prePath} in your profile for ${title} until detached?`),
      [
        [pl ? "Pracuj bez logowania" : "Work without sign-in", () => finish(null)],
        [pl ? "Pozwól na podgląd" : "Allow watching", () => finish(false)],
        [pl ? "Oddaj sterowanie" : "Give control", () => finish(true)],
      ]
    );
    bar.setAttribute("data-approval", "true");
    bar.querySelector("span").title = uri.spec;
    bar.querySelectorAll("button")[1].title = pl
      ? "Agent zobaczy zawartość strony, gdy z niej korzystasz" : "Read the visible page while you use it";
    bar.lastChild.title = pl
      ? "Agent będzie mógł czytać i obsługiwać tę kartę" : "Let the agent read and interact with this tab";
    parent.setAttribute("nostreka-request", "true");
    const timer = setTimeout(cancel, Math.max(1, timeoutMs - 500));
    requests.set(key, cancel);
    requestByTab.set(parent, cancel);
    win.addEventListener("unload", cancel, { once: true });
  });
}

function visibleURL(item, uri) {
  if (!isWeb(uri)) return null;
  if (!item.personal && item.control) return uri.spec;
  return uri.prePath === item.origin ? uri.prePath + uri.filePath : null;
}

function describe(item, session) {
  const { tab, id, control } = item;
  const browser = tab.linkedBrowser;
  const uri = browser.currentURI;
  const ownedByCaller = control && (!item.session || item.session === session);
  return {
    tabId: id,
    browserAccess: control ? "control" : "watch",
    url: visibleURL(item, uri),
    owner: control ? "agent" : "human",
    ownedByCaller,
    ...(item.opener && byTab.has(item.opener) && { openerTabId: byTab.get(item.opener).id }),
    visible: onScreen(tab),
  };
}

// The browser does not know the card fields of a page, so a title never shows a number that long.
const maskDigits = title => title.replace(/\d(?:[\s-]*\d){11,}/g, number => number.replace(/\d/g, "•"));

function status(item, list, session, group) {
  if ((item && !live(item)) || (group && (!current(group)))) failure();
  const browserId = group?.browserId;
  const browser = item?.tab.linkedBrowser;
  const active = item && describe(item, session);
  return {
    available: true,
    ...(browserId && { browser: "Nostreka " + browserId.slice(0, 8), browserAccess: group.access }),
    visible: active?.visible ?? false,
    tabId: active?.tabId ?? null,
    url: active?.url ?? null,
    title: active?.url ? maskDigits(browser.contentTitle || "") : null,
    loading: !!(pendingNavigation(item) || browser?.webProgress?.isLoadingDocument),
    ...(item?.control && { scene: { dialog: pageQuestion(browser), picker: pagePicker(browser) },
      transfers: finishedDownloads(group) }),
    ...(active && {
      control: { owner: active.owner, ownedByCaller: active.ownedByCaller, generation: item.generation },
    }),
    tabs: list.filter(live).map((row) => describe(row, session)),
  };
}
// Match the active web document to the current address and container on every bind.
function bind(item) {
  const browser = item.tab.linkedBrowser;
  const current = browser.browsingContext?.currentWindowGlobal;
  const principal = current?.documentPrincipal;
  if (
    !live(item) ||
    pendingNavigation(item) ||
    !principal?.isContentPrincipal ||
    current.isInProcess ||
    principal.originAttributes.userContextId !== item.container ||
    principal.originAttributes.privateBrowsingId ||
    !isWeb(current.documentURI) ||
    principal.originNoSuffix !== current.documentURI.prePath ||
    (item.personal && !onSharedSite(item))
  )
    failure();
  const actor = current.getActor("NostrekaPage");
  if (item.actor !== actor) {
    item.actor = actor;
    item.bound = sendGrant(item, actor);
  }
  return item.bound;
}

const bases = new WeakMap();
function sendGrant(item, actor) {
  bases.set(actor, ++documents);
  return actor.sendQuery("Grant", { id: item.id, since: item.since, control: item.control, isolated: !item.personal,
    base: documents * frameIds });
}

function bindCurrent(item) {
  try {
    bind(item).catch(() => {});
  } catch {
    /* A navigation may not have a document yet. */
  }
}

// Every handover gives the tab a new handle. The current one tells why the old one ended.
function handedOver({ tab }) {
  const item = byTab.get(tab);
  failure(item && (item.held || !item.control) ? "humanControl" : item ? "interrupted" : "closed");
}

function checkActor(item, actor) {
  if (!live(item)) handedOver(item);
  if (!reachable(item, actor)) failure("targetChanged");
}

// A frame may show another site, a sandboxed page or a document written by its parent.
// The tab's container still applies, and Nostreka's own pages stay out of reach.
function readableFrame(item, win) {
  const principal = win?.documentPrincipal;
  const uri = win?.documentURI;
  if (!principal || !uri || win.isInProcess ||
      principal.originAttributes.userContextId !== item.container ||
      principal.originAttributes.privateBrowsingId) return false;
  const allowed = u => isWeb(u) && !(item.personal && isDevServerURI(u));
  const inherited = ["about:blank", "about:srcdoc"].includes(uri.spec);
  if (!inherited && !allowed(uri)) return false;
  if (principal.isNullPrincipal) return true;
  return principal.isContentPrincipal && (inherited
    ? allowed(Services.io.newURI(principal.originNoSuffix)) : principal.originNoSuffix === uri.prePath);
}

// Frame ids come from page processes. Accept only a direct child of the document that sent one.
const childWindow = (actor, id) =>
  actor.manager?.browsingContext.children.find(child => child.id === id)?.currentWindowGlobal;

// The controls of every granted document are numbered in a range of its own.
const frameIds = 2 ** 32;
let documents = 0;
const maxControls = 130;
const refused = reason => ({ refused: reason });
const run = (item, actor, request) => actor.sendQuery("Run", { id: item.id, request });
// Whether points of a frame are really visible there, or the frame itself with enter.
const inFrame = (item, actor, frame, points, enter = false) =>
  actor.sendQuery("Frame", { id: item.id, frame, points, enter });
const inReadingOrder = (a, b) => a.v - b.v || a.x - b.x;

function firstControls(controls) {
  const named = controls.filter(c => !c.unnamed).sort(inReadingOrder).slice(0, maxControls);
  const unnamed = controls.filter(c => c.unnamed).sort(inReadingOrder).slice(0, maxControls - named.length);
  return named.concat(unnamed).sort(inReadingOrder);
}

async function readFrame(item, page, parent, frame, route) {
  const win = childWindow(parent, frame.id);
  const id = win.innerWindowId;
  let actor = item.frames.get(id);
  if (!actor) {
    actor = win.getActor("NostrekaPage");
    item.frames.set(id, actor);
    if (!await sendGrant(item, actor)) return null;
  }
  const state = await run(item, actor, { op: "map", thread: true, clip: frame.clip, options: page.options,
    context: frame.id, rev: id, wanted: page.wanted });
  if (!state || !reachable(item, actor)) return null;
  const path = [...route, { frame, parent, actor, rev: state.rev, y: state.y }];
  page.routes.set(bases.get(actor), path);
  page.read.add(id);
  page.options = state.optionsLeft;
  await addFrames(item, page, actor, state, path);
  return state;
}

// Add the frames below a document. One that is slow, replaced or closed is left out
// without failing the whole snapshot.
async function addFrames(item, page, parent, state, route = []) {
  // Nobody knows what a frame shows that was not read, so a screenshot leaves it out as well.
  const cover = ({ x, v, sx, sy, width, height }) => state.covered.push([x, v, width * sx, height * sy]);
  for (const frame of state.frames) {
    if (route.length === 4 || !page.frames || !readableFrame(item, childWindow(parent, frame.id))) {
      cover(frame);
      continue;
    }
    page.frames--;
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, Math.max(0, Math.min(2000, (page.deadline - Date.now()) / 2)));
    });
    const child = await Promise.race([readFrame(item, page, parent, frame, route).catch(() => null), timeout]);
    clearTimeout(timer);
    if (!child) {
      cover(frame);
      continue;
    }
    const entries = [...child.controls, ...child.text];
    const points = entries.map(({ x, v }) => [Math.round(frame.x + x * frame.sx), Math.round(frame.v + v * frame.sy)]);
    const shown = await inFrame(item, parent, frame, points).catch(() => null);
    if (!shown) {
      cover(frame);
      continue;
    }
    state.found ||= child.found;
    for (const [x, v, w, h] of child.covered)
      state.covered.push([frame.x + x * frame.sx, frame.v + v * frame.sy, w * frame.sx, h * frame.sy]);
    entries.forEach((entry, i) => {
      if (!shown[i]) return;
      const [x, v] = points[i];
      if (!("text" in entry)) state.controls.push({ ...entry, x, v });
      else if (route.length) state.text.push({ ...entry, x, v });
      else state.text = (state.text + " " + entry.text).trimStart().slice(0, 12000);
    });
  }
  state.controls = firstControls(state.controls);
}

async function readPage(item, wanted, deadline) {
  const top = item.actor;
  const state = await run(item, top, { op: "map", previous: top.manager.innerWindowId, thread: true, wanted });
  checkActor(item, top);
  if (!state) failure("targetChanged");
  const page = { rev: state.rev, routes: new Map([[bases.get(top), []]]), points: new Map(), read: new Set(),
    frames: 12, options: state.optionsLeft, wanted, deadline };
  await addFrames(item, page, top, state);
  checkActor(item, top);
  // A frame missing from this snapshot must not keep an older grant.
  for (const [id, actor] of item.frames) {
    if (page.read.has(id)) continue;
    item.frames.delete(id);
    stopFrame(actor, item.id);
  }
  for (const control of state.controls) {
    page.points.set(control.id, [control.x, control.v]);
    if (control.unnamed) control.name += ` (${control.x}, ${control.v})`;
  }
  item.page = page;
  return state;
}

// A page may replace its document while it answers. The input has arrived by then.
async function send(item, actor, q) {
  const result = await run(item, actor, q).catch(error => {
    if (actor.manager?.isCurrentGlobal) throw error;
    return {};
  });
  if (item.tab.closing || !item.tab.isConnected) failure(null, "PreviewAutomationExecutionError",
    "This tab closed during the action, as a finished sign-in window does. The action may have worked. Read preview_status before repeating it.");
  // The next page may be loading already. That does not end the agent's control.
  if (!attached(item) || item.held) handedOver(item);
  return result ?? refused("changed");
}

// Counts the sizes of a page. A position belongs to the size it was read in.
function shapeOf(item, size) {
  const [width, height, density] = size ?? item.shape?.size ?? [];
  const last = item.shape;
  if (!last || last.size[0] !== width || last.size[1] !== height || last.size[2] !== density)
    item.shape = { count: (last?.count ?? 0) + 1, size: [width, height, density] };
  return item.shape.count;
}

// Linux keeps the words somebody selected last for the middle mouse button. An agent that selects
// text must not replace the person's.
const { clipboard } = Services;
function selectedWords() {
  if (!clipboard.isClipboardTypeSupported(clipboard.kSelectionClipboard)) return null;
  const data = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
  data.init(null);
  data.addDataFlavor("text/plain");
  try {
    clipboard.getData(data, clipboard.kSelectionClipboard);
    const words = {};
    data.getTransferData("text/plain", words);
    return words.value.QueryInterface(Ci.nsISupportsString).data;
  } catch {
    return null;
  }
}
async function keepSelectedWords(q, work) {
  if (q.op !== "mouseDrag" && !(q.clickCount > 1) && !q.shift && q.key?.toLowerCase() !== "a") return work();
  const words = selectedWords();
  try {
    return await work();
  } finally {
    if (words && selectedWords() !== words) Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper)
      .copyStringToClipboard(words, clipboard.kSelectionClipboard);
  }
}

async function operate(item, q) {
  const { page, actor: top } = item;
  if (page?.rev !== q.rev) return refused("changed");
  if (["hover", "point", "mouseDrag", "wheel"].includes(q.op)) {
    const state = await send(item, top, { op: "state" });
    if (state.rev !== q.rev) return refused("changed");
    // A snapshot is as old as its scroll position and its size.
    if (Math.abs(q.y - state.y) > 0.25 || (q.shape !== undefined && q.shape !== shapeOf(item, state.size)))
      return refused("moved");
  }
  const route = q.id ? page.routes.get(Math.floor(q.id / frameIds)) : null;
  const point = page.points.get(q.id);
  if (q.id && (!route || (route.length && !point))) return refused("moved");
  if (route?.length && q.x === undefined) q = { ...q, x: point[0], v: point[1] };
  const within = ({ clip: [left, top, right, bottom] }, x, v) => x >= left && x < right && v >= top && v < bottom;
  // Every document on the way must still show the next one at this point. A bare
  // point leads through the frames that are there.
  const dispatch = async (actor, command, depth = 0) => {
    const steps = route ? route.slice(depth, depth + 1) : command.x === undefined ? []
      : Array.from(page.routes.values(), path => path.at(-1)).filter(step => step?.parent === actor);
    for (const { frame, parent, actor: inner, rev, y } of steps) {
      const local = (x, v) => [(x - frame.x) / frame.sx, (v - frame.v) / frame.sy];
      const [x, v] = local(command.x, command.v);
      const points = [[command.x, command.v]];
      const [endX, endY] = "endX" in command ? local(command.endX, command.endY) : [];
      if ("endX" in command) points.push([command.endX, command.endY]);
      // A frame somewhere else on the page may change without getting in the way.
      if (!within(frame, x, v) || (points[1] && !within(frame, endX, endY))) continue;
      if (command.rev !== frame.rev || (command.y ?? frame.y) !== frame.y || !reachable(item, inner))
        return refused("changed");
      if (!await inFrame(item, parent, frame, points, true)) continue;
      return dispatch(inner, { ...command, rev, y, x, v, ...(points[1] && { endX, endY }), embedded: true }, depth + 1);
    }
    return steps.length && route ? refused("moved") : send(item, actor, command);
  };
  // Moving the pointer in a frame can open something above it. Check the way again before the only press.
  if (route?.length && ["point", "mouseDrag"].includes(q.op)) {
    const { hit, refused: reason } = await dispatch(top, { ...q, op: "hover" });
    if (hit?.id !== q.id) return refused(reason ?? "moved");
  }
  const { size, ...result } = await dispatch(top, q);
  if (result.hit?.id) page.points.set(result.hit.id, [q.x, q.v]);
  if (route?.length && result.focus && result.focus.id !== q.id &&
      !((q.op === "insert" || q.key === "Tab") && page.points.has(result.focus.id))) result.focus = null;
  if (result.refused || ["hover", "mouseDrag", "edit"].includes(q.op) || (result.focus && q.key !== "Tab")) return result;
  return { ...await send(item, top, { op: "state" }), ...result };
}

async function capture(item, actor, covered) {
  const browser = item.tab.linkedBrowser;
  const { width } = browser.getBoundingClientRect();
  const bitmap = await actor.manager.drawSnapshot(null, Math.min(1, 1280 / Math.max(1, width)), "white");
  try {
    checkActor(item, actor);
    const canvas = new browser.ownerDocument.defaultView.OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    // Card numbers, codes and shown passwords stay out of the picture, as they stay out of the text.
    const scale = Math.min(1, 1280 / Math.max(1, width));
    context.fillStyle = "#888";
    for (const [x, y, w, h] of covered) context.fillRect((x - 3) * scale, (y - 3) * scale, (w + 6) * scale, (h + 6) * scale);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    checkActor(item, actor);
    return new Uint8Array(await blob.arrayBuffer()).toBase64();
  } finally {
    bitmap.close();
  }
}

// Only a page that an agent has recolored gets its own colors back. The person may have changed others in DevTools.
const recolored = new WeakSet();
function setScheme({ browsingContext: context }, scheme) {
  if (context && !context.isDiscarded && context.prefersColorSchemeOverride !== scheme)
    context.prefersColorSchemeOverride = scheme;
}

function setSize({ style }, size) {
  for (const [name, value] of [["width", size?.width], ["height", size?.height]]) {
    for (const property of [name, "min-" + name, "max-" + name]) {
      if (value) style.setProperty(property, value + "px", "important");
      else style.removeProperty(property);
    }
  }
}

async function resize(item, actor, { width, height }, deadline) {
  const { linkedBrowser: browser } = item.tab;
  const zoom = browser.fullZoom;
  setSize(browser, width && { width: width * zoom, height: height * zoom });
  // Tabs in the background would learn their new size only when the person looks at them.
  browser.ownerDocument.synchronouslyUpdateRemoteBrowserDimensions(true);
  const end = Math.min(deadline, Date.now() + 3000);
  for (;;) {
    const state = await send(item, actor, { op: "state" });
    const [w, h] = state.size ?? [];
    if (Math.abs(w - browser.clientWidth / zoom) < 1 && Math.abs(h - browser.clientHeight / zoom) < 1) return state;
    if (Date.now() > end) {
      setSize(browser);
      return refused("size");
    }
    await wait(item, () => false, Date.now() + 30);
  }
}

// The commands of a remote Firefox tab, for a tab on this computer.
async function pageCommand(item, q, deadline) {
  const { actor, tab: { linkedBrowser: browser } } = item;
  let meta, pixels;
  if (q.op === "dialog") {
    if (!answerPrompt(browser, q)) meta = refused("changed");
    else if (!q.accept && item.navigation) {
      // Staying on the page ends the navigation that asked.
      item.origin = item.navigation.origin;
      item.navigation = null;
      bindCurrent(item);
    }
    meta ??= {};
  } else if (pageQuestion(browser) && !["inspect", "snapshot", "download"].includes(q.op)) {
    meta = refused("dialog");
  } else if (["inspect", "snapshot"].includes(q.op)) {
    meta = await readPage(item, q.wanted, deadline);
    if (q.op === "snapshot") pixels = await capture(item, actor, meta.covered);
    meta.errors = await actor.sendQuery("Errors", { id: item.id });
    checkActor(item, actor);
  } else if (q.op === "sync") {
    meta = q.rev === item.page?.rev
      ? await untilQuestion(browser, send(item, actor, { op: "scroll", rev: q.rev, y: q.y })) : refused("changed");
  } else if (["point", "mouseDrag", "hover", "wheel", "select", "key", "insert", "edit"].includes(q.op)) {
    meta = await keepSelectedWords(q, () => untilQuestion(browser, operate(item, q)));
    // Part of a longer gesture has reached the page when its question stops the rest.
    if (meta.refused === "dialog" && (q.op === "mouseDrag" || q.clickCount > 1)) meta.outcome = "unknown";
  } else if (q.op === "resize") {
    item.page = null;
    meta = await resize(item, actor, q, deadline);
  } else if (q.op === "scheme") {
    if (!["dark", "light", "none"].includes(q.scheme)) notSupported("Choose dark, light or system.");
    recolored.add(browser);
    setScheme(browser, q.scheme);
    meta = {};
  } else if (q.op === "upload") {
    meta = await uploadStep(browser, q);
  } else if (q.op === "download") {
    meta = await downloadStep(item.group, q);
  } else notSupported("Update Nostreka to do that in a desktop tab.");
  const { frames, optionsLeft, base, photos, loads, paint, covered, ...rest } = meta;
  return { meta: { ...rest, ...(rest.size && { shape: shapeOf(item, rest.size) }), tabId: item.id, browserAccess: item.control ? "control" : "watch",
    url: visibleURL(item, browser.currentURI), title: rest.title ?? "",
    loading: browser.webProgress.isLoadingDocument,
    dialog: pageQuestion(browser), picker: pagePicker(browser) }, pixels };
}

// Every location or loading change of the tab checks its waiters. A handover ends them.
const checkWaiters = item => { for (const waiter of item.waiters ?? []) waiter.check(); };
const wait = (item, done, deadline) => new Promise(resolve => {
  const waiter = {
    check: () => done() && waiter.finish(),
    finish() {
      item.waiters.delete(waiter);
      clearTimeout(timer);
      resolve();
    },
  };
  const timer = setTimeout(waiter.finish, Math.max(0, deadline - Date.now()));
  (item.waiters ??= new Set()).add(waiter);
  waiter.check();
});

async function loaded(item, deadline) {
  // Wait for the requested location change and for loading to stop.
  if (attached(item) && !item.held && Date.now() < deadline) await wait(item,
    () => !pendingNavigation(item) && !item.tab.linkedBrowser.webProgress.isLoadingDocument, deadline);
  if (!attached(item) || item.held) failure();
}

export function browserStarted({ environmentId, browserId, scope, personalTab }) {
  const owner = hostFor(environmentId);
  const { threadId, runId, access } = scope;
  const thread = owner?.threads.get(threadId);
  if (!owner?.ready || (owner === host && !owner.browserRouteId) || !browserId || !runId || thread?.activeRunId !== runId ||
      thread.archivedAt || thread.settledAt || !["watch", "control"].includes(access)) return false;
  const existing = groupFor(owner, threadId);
  const group = openings.get(browserId);
  if (group || existing || personalTab) {
    if (!group || group !== existing || !sameThread(group) || group.connecting?.browserId !== browserId ||
        group.runId !== runId || group.access !== access || !!group.personalTab !== !!personalTab ||
        group.routeId !== (owner.browserRouteId ?? owner.routeId)) return false;
    openings.delete(browserId);
    activate(group, browserId);
    // Standing registration alone is silent. Announce tabs retained across runs.
    if (group.standing && members(group).length) {
      broker("resumeBrowserTabs", { environmentId, threadId, runId, browserId }).catch(() => {});
    }
    return true;
  }
  const parent = findParent(threadId, owner);
  if (!parent || access !== "control") return false;
  createGroup(parent, owner, threadId, runId, access, browserId);
  return true;
}

export function browserAccess(environmentId, threadId) {
  const owner = hostFor(environmentId);
  const group = owner && groupFor(owner, threadId);
  if (!group || !sameThread(group)) return null;
  const children = members(group);
  return { access: group.personalTab && !children.some(p => p.control) ? "watch" : "control",
    personal: children.some(item => item.personal), isolated: !group.personalTab,
    connecting: !!group.connecting,
    failed: !!group.failed,
    end: () => {
      stoppedRuns.set(group.parent, group.owner.threads.get(threadId)?.activeRunId);
      endGroup(group);
    },
    held: children.length === 1 && children[0].held,
    paused: children.length > 0 && children.every(item => item.held) };
}

function stopChannel({ owner, threadId, browserId }) {
  return broker("stopBrowserTabs", { environmentId: owner.environmentId, threadId, browserId });
}

export async function browserRequest(request, { environmentId, browserId }) {
  const { threadId, agentSessionId, tabId, tabIdExplicit, operation, input } = request;
  const owner = hostFor(environmentId);
  // A click can open the next page. The tab has no site of its own until that page arrives.
  const arriving = Date.now() + Math.min(5000, request.timeoutMs / 2);
  for (const item of members(owner && groupFor(owner, threadId))) {
    const arrived = () => live(item) || !item.tab.linkedBrowser.webProgress.isLoadingDocument;
    if (attached(item) && !item.held && !arrived()) await wait(item, arrived, arriving);
  }
  const thread = owner?.threads.get(threadId);
  if (!owner?.ready || !thread?.activeRunId || thread.settledAt || thread.archivedAt ||
      typeof agentSessionId !== "string" || !agentSessionId)
    failure();
  const runId = thread.activeRunId;
  // Only looking at a page needs no control.
  const reading = operation === "command" && ["inspect", "snapshot"].includes(input.op);
  let group = groupFor(owner, threadId);
  if (request.runId !== undefined && request.runId !== runId) failure();
  if (group && (!current(group) || (group.session && group.session !== agentSessionId))) failure();
  if (browserId) {
    if (group?.browserId !== browserId ||
        (group.access !== "control" && operation !== "status" && !reading)) failure("humanControl");
  } else if (owner !== host || owner.browserRouteId || group?.browserId) failure();
  const parent = group?.parent ?? findParent(threadId, owner);
  if (!parent) failure();
  const list = group ? members(group).filter(live) : [];
  // An old explicit or implicit target must never fall through to a sibling.
  let item = tabId ? list.find(p => p.id === tabId) : list.length === 1 ? list[0] : null;
  if (!item && !tabId && operation === "command" && members(group).some(row => row.held)) failure("humanControl");
  if ((tabId && !item) || (tabIdExplicit && !tabId)) failure(null, "PreviewAutomationTabNotFoundError");
  if (group) group.session ??= agentSessionId;
  if (item?.personal && !["status", "open", "navigate", "command"].includes(operation)) notSupported(
    operation === "evaluate" ? "Scripts never run in a person's own tab. Read it with preview_snapshot."
      : "Only the person can do that in their own tab.");
  if (operation === "status") return status(item, list, agentSessionId, group);

  const shared = input.profileId === "shared";
  const devServer = input.target?.kind === "environment-port";
  if (devServer && (shared || input.url || !["open", "navigate"].includes(operation))) failure();
  const fresh = operation === "open" && (shared || item?.personal || input.reuseExistingTab === false);
  if (!fresh && !tabId && list.length > 1) failure("tabRequired");
  if (!fresh && item?.held) failure("humanControl");
  const deadline = Date.now() + request.timeoutMs - 250;
  // Two calls of one agent take turns on a page.
  while (!fresh && item?.pending && Date.now() < deadline) await wait(item, () => !item.pending, deadline);
  if (!fresh && item?.pending) failure();
  if (operation === "open") {
    if (input.profileId && !["agent", "shared"].includes(input.profileId)) failure();
    const uri = devServer ? null : newURL(input);
    if (shared && uri && input.reuseExistingTab !== false) {
      // Reusing a shared page must not reload the form or ask for access again.
      const matches = (tabId ? [item] : list).filter(row => row.personal && !pendingNavigation(row) &&
        visibleURL(row, row.tab.linkedBrowser.currentURI) === uri.spec);
      if (matches.length === 1) return status(matches[0], list, agentSessionId, group);
    }
    const newTab = !item?.group || fresh;
    if (!newTab && !item.control && (uri || devServer)) failure("humanControl");
    if (newTab) {
      if (list.length >= 12 || pages.size >= 36) failure();
      if (shared) {
        const epoch = browserGrantEpoch(owner, threadId, runId);
        const control = await ask(parent, request, uri, owner);
        if (control === null || !epoch.current() || owner.threads.get(threadId)?.activeRunId !== runId ||
            groupFor(owner, threadId) !== group || (group && !current(group)) || (tabId && !live(item))) failure();
        if (!group) {
          group = createGroup(parent, owner, threadId, runId, control ? "control" : "watch");
          group.personalTab = true;
        }
        group.session = agentSessionId;
        item = openChild(parent, request, control, group, true);
      } else {
        // A second agent session cannot open a fresh tab into an approved cookie jar.
        if (group?.personalTab && browserId) failure();
        group ??= createGroup(parent, owner, threadId, runId, "control");
        group.personalTab = false;
        group.access = "control";
        group.session = agentSessionId;
        item = openChild(parent, request, true, group);
      }
      list.push(item);
    }
    const loadDeadline = Math.min(deadline, Date.now() + 12000);
    if (uri) navigate(item, uri, loadDeadline);
    if (devServer) {
      try {
        openDevServer(item, input.target, loadDeadline);
      } catch (error) {
        if (newTab && live(item) && item.tab.linkedBrowser.currentURI.spec === "about:blank") {
          item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab, { animate: false });
        }
        throw error;
      }
    }
    activePage(item);
    if (uri || devServer) await untilQuestion(item.tab.linkedBrowser, loaded(item, loadDeadline));
    return status(item, list, agentSessionId, group);
  }
  if (!item) failure(null, "PreviewAutomationTabNotFoundError");
  item.session ??= agentSessionId;
  if (operation !== "close") activePage(item);
  if (!live(item)) failure();
  if (operation === "close" || operation === "navigate") {
    if (!item.control || (item.personal && operation === "close")) failure();
    if (operation === "close") {
      item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab, { skipPermitUnload: true });
      return {};
    }
    if (devServer) openDevServer(item, input.target, deadline);
    else navigate(item, newURL(input), deadline);
    if (input.readiness !== "none") await untilQuestion(item.tab.linkedBrowser, loaded(item, deadline));
    return status(item, list, agentSessionId, group);
  }
  if (!item.control && !reading) failure("humanControl");
  // Copying a finished file needs nothing from the page.
  if (operation === "command" && input.op === "download") return pageCommand(item, input, deadline);
  // Give a page that is about to load the time it needs, unless it first asks whether to leave.
  if (pendingNavigation(item) && !pageQuestion(item.tab.linkedBrowser))
    await untilQuestion(item.tab.linkedBrowser, wait(item, () => !pendingNavigation(item), deadline));
  if (operation === "command" && input.op === "dialog") return pageCommand(item, input, deadline);
  item.pending = true;
  const again = Date.now() + 5000;
  try {
    for (;;) {
      try {
        const bound = bind(item);
        const actor = item.actor;
        if (!await bound) failure();
        checkActor(item, actor);
        if (operation === "command") return await pageCommand(item, input, deadline);
        if (!supportsDiagnostic(operation)) notSupported("Update Nostreka to do that in a desktop tab.");
        return await diagnose({ item, actor, request, deadline, current: () => live(item) && reachable(item, actor) });
      } catch (error) {
        // A page may replace its document while it is read. Reading again is safe, unlike any action.
        if (!reading || !attached(item) || item.held || Date.now() > Math.min(again, deadline - 100)) throw error;
        await wait(item, () => false, Date.now() + 100);
      }
    }
  } finally {
    item.pending = false;
    checkWaiters(item);
  }
}

export function browserStopped(frame) {
  for (const group of groups) {
    if (frame?.environmentId && group.owner.environmentId !== frame.environmentId) continue;
    if (frame?.browserId && group.browserId !== frame.browserId) continue;
    if (frame?.direct && (group.owner !== host || group.browserId || group.owner.browserRouteId)) continue;
    if (group.owner.denied || !members(group).length) endGroup(group);
    else {
      group.failed = true;
      suspend(group);
    }
  }
  for (const epoch of grantEpochs.values()) {
    if (frame?.browserId || (frame?.direct && !epoch.direct)) continue;
    if (!frame || epoch.owner.environmentId === frame.environmentId) revokePending(epoch);
  }
}

export function browserConnected(owner) {
  for (const group of groups) if (group.owner === owner) syncGroup(group);
  if (owner.standingBrowserTabs) offerAgentTabs(owner);
}

export function updateBrowserAccess(threadId, owner) {
  const group = groupFor(owner, threadId);
  const thread = owner.threads.get(threadId);
  const epoch = grantEpochs.get(requestKey(owner, threadId));
  if (epoch?.owner === owner && epoch.runId !== thread?.activeRunId) revokePending(epoch);
  if (!group) return;
  if (!thread || thread.settledAt || thread.archivedAt) endGroup(group, !!thread);
  else if (group.runId !== thread.activeRunId || (group.failed && thread.activeRunId)) {
    if (members(group).length) syncGroup(group);
    else endGroup(group);
  }
}

export function endBrowserAccess(threadId, owner) {
  const group = groupFor(owner, threadId);
  if (group) endGroup(group, true);
  const epoch = grantEpochs.get(requestKey(owner, threadId));
  if (epoch?.owner === owner) revokePending(epoch);
}

export function detachBrowserTabs(tab) {
  for (const group of groups) if (group.parent === tab) endGroup(group);
  const ref = sharedReference(tab);
  const epoch = ref?.threadId && grantEpochs.get(requestKey(ref, ref.threadId));
  if (epoch) revokePending(epoch);
}

function canShare(tab) {
  return (
    !!tab?.linkedPanel &&
    tab.isConnected &&
    !PrivateBrowsingUtils.isWindowPrivate(tab.ownerDocument.defaultView) &&
    !tab.closing &&
    !tab.hasAttribute("pending") &&
    !byTab.has(tab) &&
    !containers.has(tab.userContextId) &&
    !tab.hasAttribute("nostreka-sign-in") &&
    !tab.hasAttribute("nostreka-view") &&
    onSharedSite({ tab, container: tab.userContextId })
  );
}

function shareTarget(parent) {
  if (!parent?.isConnected || parent.closing) return;
  const ref = sharedReference(parent);
  if (!ref?.threadId) return;
  const { threadId, environmentId } = ref;
  const owner = hostFor(environmentId);
  const thread = owner?.threads.get(threadId);
  if (!thread || owner.denied || thread.nested || thread.archivedAt || thread.settledAt) return;
  return { parent, owner, threadId };
}

function shareTab(tab, target) {
  if (!target || !canShare(tab) || tab.ownerDocument !== target.parent.ownerDocument) return;
  const { parent, owner, threadId } = target;
  let group = groupFor(owner, threadId);
  if (group && !sameThread(group)) return;
  if (pages.size >= 36 || (group && members(group).length >= 12)) {
    const message = pl ? "Odepnij jedną z kart, żeby udostępnić kolejną."
      : "Detach a tab before sharing another one.";
    const error = notice(tab, message, [["OK", () => error.remove()]]);
    setTimeout(() => error.remove(), 6000);
    return;
  }
  if (!group) {
    group = createGroup(parent, owner, threadId);
    group.personalTab = true;
  }
  const item = grant(parent, tab, false, group, group.session, true);
  item.origin = tab.linkedBrowser.currentURI.prePath;
  syncGroup(group, item);
}

function refreshSyncedChildren(tab) {
  for (const win of BrowserWindowTracker.orderedWindows) {
    if (win.closed || win === tab.ownerDocument.defaultView || win.gZenWorkspaces?.privateWindowOrDisabled) continue;
    win.dispatchEvent(new win.CustomEvent("NostrekaBrowserChildrenChanged"));
  }
}

export function browserParent(tab) {
  const item = byTab.get(tab);
  if (item) return tab.hasAttribute("nostreka-child") ? item.parent : undefined;

  // Zen mirrors tab IDs across windows. Resolve only the local sidebar row, never a grant.
  if (!pages.size || !tab.id || tab.ownerDocument.defaultView.gZenWorkspaces.privateWindowOrDisabled) return;
  for (const child of pages.values()) {
    if (child.tab.id !== tab.id || child.container !== tab.userContextId ||
        !child.tab.hasAttribute("nostreka-child") || !retained(child) ||
        child.tab.ownerDocument.defaultView.gZenWorkspaces.privateWindowOrDisabled) continue;
    const parent = tab.ownerDocument.getElementById(child.parent.id);
    if (threadOf(parent, child.owner) === child.threadId) return parent;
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
  if (!live(item)) failure();
  if (!item.tab.hasAttribute("nostreka-child")) return;
  if (!item.tab.hasAttribute("nostreka-current")) {
    for (const other of childrenOf(item.parent))
      other.tab.toggleAttribute("nostreka-current", other === item);
  }
  const previous = followedTab(item.parent);
  if (previous && !byTab.get(previous)?.held) follow(item.parent, item.tab);
}

// Keep the target in chrome. A stale button cannot act on a replacement tab.
export function browserActions(parent) {
  const children = childrenOf(parent).filter(attached);
  const target = children.find(p => p.tab.hasAttribute("nostreka-current")) || children.at(-1);
  const watching = followedTab(parent);
  const actions = {};
  if (target && !parent.pinned && (!parent.splitView || watching)) {
    const label = watching ? (pl ? "Przestań śledzić" : "Stop following") : (pl ? "Śledź agenta" : "Follow agent");
    actions.follow = [label, () => {
      if (attached(target)) follow(parent, watching ? null : target.tab);
    }];
  }
  if (target?.control && live(target)) {
    actions.takeOver = [pl ? "Przejmij kartę" : "Take over tab", () => takeOver(target)];
  }
  return actions;
}

function sharingMenu(win, pickThread) {
  const doc = win.document;
  const context = doc.getElementById("tabContextMenu");
  const action = (parent, name, handler) => {
    const el = doc.createXULElement("menuitem");
    el.label = name;
    el.addEventListener("command", handler);
    parent.append(el);
    return el;
  };
  const menu = action(context, pl ? "Udostępnij wątkowi…" : "Share with thread…", () => {
    const source = win.TabContextMenu.contextTab;
    if (canShare(source)) pickThread(source, parent => shareTab(source, shareTarget(parent)));
  });
  menu.id = "nostreka-share-tab";
  const stop = action(context, pl ? "Odepnij od wątku" : "Detach from thread", () => {
    const item = byTab.get(win.TabContextMenu.contextTab);
    if (item) endAccess(item);
  });
  stop.id = "nostreka-stop-sharing";
  const visible = (parent, children) => !parent.hasAttribute("nostreka-folded") &&
    children.some(p => !p.tab.hasAttribute("nostreka-collapsed"));
  const collapse = action(context, pl ? "Ukryj karty agenta" : "Hide agent tabs", () => {
    const parent = win.TabContextMenu.contextTab;
    const group = childrenOf(parent);
    const hide = visible(parent, group);
    if (!hide) parent.removeAttribute("nostreka-folded");
    if (hide && group.some((p) => p.tab.selected)) win.gBrowser.selectedTab = parent;
    for (const entry of group) entry.tab.toggleAttribute("nostreka-collapsed", hide);
  });
  collapse.id = "nostreka-collapse-agent-tabs";
  context.addEventListener("popupshowing", (event) => {
    if (event.target !== context) return;
    const tab = win.TabContextMenu.contextTab;
    const item = byTab.get(tab);
    stop.hidden = !item;
    const children = childrenOf(tab);
    collapse.hidden = !children.length || children.some((p) => p.tab.splitView);
    collapse.label = visible(tab, children)
      ? (pl ? "Ukryj karty agenta" : "Hide agent tabs")
      : (pl ? "Pokaż karty agenta" : "Show agent tabs");
    menu.hidden = !pickThread || !canShare(tab);
  });
}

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
      dt.mozItemCount !== 1 ||
      dt.mozTypesAt(0)[0] !== "application/x-moz-tabbrowser-tab"
    )
      return;
    const parent = sourceTab(event);
    const destination = shareTarget(parent);
    if (!destination) return;
    const tab = dt.mozGetDataAt("application/x-moz-tabbrowser-tab", 0);
    if (
      !tab ||
      tab.ownerDocument !== win.document ||
      !canShare(tab) ||
      tab.multiselected ||
      requestByTab.has(tab)
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dt.dropEffect = "move";
    if (event.type === "dragover") {
      target = parent;
      target.setAttribute("nostreka-drop", pl ? "Udostępnij podgląd" : "Share view");
      gb.tabContainer.tabDragAndDrop.clearDragOverVisuals();
      return;
    }
    shareTab(tab, destination);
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
    if (entry) endAccess(entry);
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

function operated(browser) {
  const item = byTab.get(browser.ownerDocument?.defaultView?.gBrowser?.getTabForBrowser(browser));
  return item?.control && attached(item) && !item.held ? item : null;
}
holdPrompts(operated);
watchDownloads(operated).catch(() => {});

export function initBrowser(win, pickThread) {
  sharingMenu(win, pickThread);
  shareByDragging(win);
  // Cover input routed to the browser before a new document actor is ready.
  const onInput = event => {
    if (!event.isTrusted || event.target.localName !== "browser") return;
    const item = byTab.get(win.gBrowser.getTabForBrowser(event.target));
    if (item?.blocked) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (item?.control) takeOver(item);
  };
  win.addEventListener("pointerdown", onInput, true);
  win.addEventListener("keydown", onInput, true);
  // A page that an agent operates opens links and windows behind the tab the person looks at.
  const { addTab } = win.gBrowser;
  win.gBrowser.addTab = function (uri, options = {}) {
    const opener = options.openerBrowser ?? options.openWindowInfo?.parent?.top.embedderElement;
    const item = opener && operated(opener);
    const tab = addTab.call(this, uri, item ? { ...options, inBackground: true } : options);
    // An isolated tab shares its session with the thread already.
    if (item && tab?.linkedPanel && !item.personal && !byTab.has(tab) && tab.ownerDocument === item.parent.ownerDocument &&
        members(item.group).length < 12 && pages.size < 36) {
      grant(item.parent, tab, true, item.group, item.session).opener = item.tab;
    }
    return tab;
  };
  const progress = {
    onStateChange(browser, webProgress, request, flags) {
      const { STATE_STOP, STATE_IS_NETWORK, STATE_IS_DOCUMENT } = Ci.nsIWebProgressListener;
      if (!pages.size || !webProgress?.isTopLevel || !(flags & STATE_STOP) ||
          !(flags & (STATE_IS_NETWORK | STATE_IS_DOCUMENT))) return;
      const item = byTab.get(win.gBrowser.getTabForBrowser(browser));
      if (!item) return;
      checkWaiters(item);
      if (item.personal && item.held) showControls(item);
      if (live(item)) bindCurrent(item);
    },
    onLocationChange(browser, webProgress, _, uri, flags) {
      if (!webProgress.isTopLevel) return;
      const tab = win.gBrowser.getTabForBrowser(browser);
      if (tab && !tab.hasAttribute("nostreka-view")) requestByTab.get(tab)?.();
      const item = byTab.get(tab);
      if (!item) return;
      if (item.devServerTarget && uri.spec !== "about:blank" && uri.prePath !== item.origin) releaseDevServer(item);
      const target = pendingNavigation(item);
      if (uri.spec === "about:blank" && target) return;
      // Ignore incidental history updates, but a fragment load can finish here
      // without replacing the document or emitting another progress event.
      if ((flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT) && !target?.equals(uri)) return;
      if (item.actor && !item.actor.manager.isCurrentGlobal) stopActor(item);
      item.origin = uri.prePath;
      item.page = null;
      item.navigation = null;
      checkWaiters(item);
      showControls(item);
      if (live(item)) bindCurrent(item);
    },
  };
  win.gBrowser.addTabsProgressListener(progress);
  win.addEventListener("TabSelect", ({ target: tab }) => {
    tab.removeAttribute("nostreka-collapsed");
    for (const item of pages.values())
      if (item.tab.ownerDocument.defaultView === win && !attached(item) && onScreen(item.tab)) showPrompt(item.tab.linkedBrowser);
  });
  win.addEventListener("TabClose", (event) => {
    const tab = event.target;
    requestByTab.get(tab)?.();
    const entry = byTab.get(tab);
    if (entry) endAccess(entry);
    forgetFiles(tab.linkedBrowser);
    detachBrowserTabs(tab);
    if (containers.has(tab.userContextId) && !event.detail?.adoptedBy) removeEmptyContainers(tab);
  });
  win.addEventListener(
    "unload",
    () => {
      win.gBrowser.removeTabsProgressListener(progress);
      removeEmptyContainers(null, win);
      for (const group of groups) if (group.parent.ownerDocument.defaultView === win) endGroup(group);
      for (const row of pages.values()) if (row.tab.ownerDocument.defaultView === win) endAccess(row);
    },
    { once: true }
  );
}

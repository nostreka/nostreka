// SPDX-License-Identifier: MPL-2.0

import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { ContextualIdentityService } from "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { activeBrowserRun, sharedReference, startBrowserAccess } from "./Nostreka.sys.mjs";
import { host, allHosts, hostFor, broker } from "./NostrekaHost.sys.mjs";
import { devServerURI, isDevServerURI, releaseDevServer } from "./NostrekaDevServer.sys.mjs";
import { diagnose, supportsDiagnostic } from "./NostrekaDiagnostics.sys.mjs";

ChromeUtils.registerWindowActor("NostrekaPage", {
  parent: { esModuleURI: "resource:///modules/NostrekaBrowser.sys.mjs" },
  child: { esModuleURI: "resource:///modules/NostrekaPageChild.sys.mjs" },
  matches: ["http://*/*", "https://*/*"],
  safeForUntrustedWebProcess: true,
});

// Only the parent process assigns tab ids. Neither sync nor session restore can
// create a grant. A document can relinquish its own grant, never acquire one.
const pages = new Map();
const updates = new WeakMap();
function updateParent(parent) {
  updates.get(parent.ownerDocument.defaultView)?.(parent);
}
const groups = new Set();
const resuming = new Map();
const offers = new Map();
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
const pl = /^pl\b/i.test(Services.locale.requestedLocale) || /-PL$/i.test(Services.locale.regionalPrefsLocales[0]);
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
function current(group) {
  const { owner, threadId, parent } = group;
  const thread = owner.threads.get(threadId);
  return groups.has(group) && owner.ready && hostFor(owner.environmentId) === owner &&
    owner.account === group.account && (owner.browserRouteId ?? owner.routeId) === group.routeId &&
    (!group.browserId || activeBrowserRun(owner, threadId, group.runId)) &&
    thread?.activeRunId === group.runId && !thread.settledAt && !thread.archivedAt &&
    parent.isConnected && !parent.closing && threadOf(parent, owner) === threadId;
}
const attached = (item) =>
  item?.owner.ready &&
  (item.group ? current(item.group) : item.owner === host && item.runId &&
    host.threads.get(item.threadId)?.activeRunId === item.runId && host.account === item.account) &&
  item.parent.isConnected &&
  !item.parent.closing &&
  item.tab.isConnected &&
  !item.tab.closing &&
  pages.get(item.id) === item &&
  threadOf(item.parent, item.owner) === item.threadId &&
  item.tab.userContextId === item.container;
function onSharedSite(item) {
  const browser = item.tab.linkedBrowser;
  const uri = browser.currentURI;
  const principal = browser.browsingContext?.currentWindowGlobal?.documentPrincipal;
  return isWeb(uri) && uri.prePath === item.origin && principal?.isContentPrincipal &&
    principal.originNoSuffix === item.origin && !principal.originAttributes.privateBrowsingId &&
    principal.originAttributes.userContextId === item.container;
}
const live = item => attached(item) && !item.held && !item.group?.login &&
  (!item.personal || item.navigating || onSharedSite(item));
const failure = (tag = "PreviewAutomationControlInterruptedError") => {
  throw Object.assign(new Error("Page unavailable"), { tag });
};

export class NostrekaPageParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    const item = pages.get(data?.id);
    if (item?.actor !== this || !live(item)) return false;
    if (name === "Check") return this.manager.isCurrentGlobal;
    if (name === "TakeBack") {
      // The child cleared this grant before notifying us. A click may already
      // be navigating away, so do not wait for a second ack from that page.
      item.actor = null;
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
    // Keep the status visible while consent or an error occupies the same grid row.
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
  if (!live(item) || !isWeb(uri) || item.devServerTarget || isDevServerURI(uri)) return;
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

function returnLabel(count) {
  if (count === 1) return pl ? "Oddaj kartę" : "Give tab back";
  if (count === 2) return pl ? "Oddaj obie karty" : "Give both tabs back";
  if (!pl) return `Give all ${count} tabs back`;
  const noun = new Intl.PluralRules("pl").select(count) === "few" ? "karty" : "kart";
  return `Oddaj wszystkie ${count} ${noun}`;
}

function showControls(item) {
  const { group, tab, held } = item;
  const login = group?.login;
  const buttons = [];
  let text;
  if (item.personal) {
    const target = item.owner.name + " · " + item.owner.threads.get(item.threadId)?.title;
    if (held) {
      text = item.stopping ? (pl ? "Wstrzymuję…" : "Pausing…")
        : (pl ? "Agent nie widzi karty. Po wznowieniu zobaczy Twoje konto na "
          : "The tab is private. Resuming shares your signed-in page on ") + item.origin;
      buttons.push([item.control ? returnLabel(1) : (pl ? "Wznów podgląd" : "Resume viewing"),
        () => giveBack(item), item.stopping || !onSharedSite(item)]);
    } else {
      text = item.control ? (pl ? "Steruje agent" : "Agent in control")
        : (pl ? "Obserwuje agent" : "Agent watching");
      buttons.push([pl ? "Logowanie" : "Sign in", () => takeOver(item, true)]);
      if (item.control) buttons.push([pl ? "Przejmij kartę" : "Take over tab", () => takeOver(item)]);
    }
    text += " · " + target;
    buttons.push([pl ? "Zakończ udostępnianie" : "Stop sharing", () => endAccess(item)]);
  } else if (login) {
    const count = members(group).length;
    if (login.stopping) text = pl ? "Wstrzymuję…" : "Pausing…";
    else if (login.returning) text = pl ? "Oddaję karty…" : "Returning tabs…";
    else {
      const sites = new Set([login.domain]);
      for (const row of members(group)) {
        const uri = row.tab.linkedBrowser.currentURI;
        if (isWeb(uri)) sites.add(uri.asciiHost);
      }
      text = (pl ? "Sterujesz Ty · Po oddaniu kart agent może korzystać z zalogowanych kont."
        : "You’re in control · Giving the tabs back lets the agent use signed-in accounts.") +
        " · " + [...sites].join(", ");
      buttons.push([returnLabel(count), () => giveBack(item)]);
    }
  } else {
    const uri = tab.linkedBrowser.currentURI;
    const web = isWeb(uri);
    if (held) {
      text = pl ? "Sterujesz Ty" : "You’re in control";
      buttons.push([returnLabel(1), () => giveBack(item), item.stopping]);
    } else {
      text = pl ? "Steruje agent" : "Agent in control";
      buttons.push(
        [pl ? "Otwórz u mnie" : "Open in my profile", () => openInProfile(item),
          !web || !!item.devServerTarget || isDevServerURI(uri)],
        [pl ? "Przejmij kartę" : "Take over tab", () => takeOver(item)]
      );
    }
    buttons.push([pl ? "Logowanie" : "Sign in", () => pauseForLogin(item), !web]);
  }
  if (!item.personal)
    buttons.push([pl ? "Zachowaj karty i zakończ dostęp" : "Keep tabs and end access", () => endGroup(group)]);
  item.bar?.remove();
  item.bar = notice(tab, text, buttons);
  item.bar.toggleAttribute("data-login", !!login || (item.personal && held));
  tab.setAttribute("aria-description", text);
  tab.setAttribute("nostreka-access", held ? "human" : item.control ? "control" : "watch");
}

function stopActor(item) {
  const context = item.tab.linkedBrowser?.browsingContext;
  if (item.previousScheme !== undefined) {
    if (context && !context.isDiscarded) {
      try { context.prefersColorSchemeOverride = item.previousScheme; }
      catch { /* The browsing context may have been replaced during navigation. */ }
    }
    delete item.previousScheme;
  }
  for (const finish of item.waiters ?? []) finish();
  const { actor, id } = item;
  item.actor = null;
  if (!actor) return Promise.resolve(true);
  try {
    return actor.sendQuery("Stop", { id }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

function hold(item) {
  revokePending(item);
  if (item.held) return item.stopping;
  item.held = true;
  item.tab.removeAttribute("nostreka-current");
  item.tab.removeAttribute("nostreka-collapsed");
  item.stopping = stopActor(item).then(stopped => {
    if (!stopped) return endAccess(item);
    item.stopping = null;
    if (item.personal) blockInput(item, false);
    if (attached(item) && !item.group?.login) showControls(item);
  });
  updateParent(item.parent);
  return item.stopping;
}

function takeOver(item, login = false) {
  if (!live(item) || (!item.personal && !item.control)) return;
  hold(item);
  if (login) blockInput(item, true);
  showControls(item);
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
  for (const item of members(group)) {
    blockInput(item, group.login?.stopping || group.login?.returning);
    showControls(item);
  }
}

async function pauseForLogin(item) {
  const { group } = item;
  const uri = item.tab.linkedBrowser.currentURI;
  if (!attached(item) || group.login || !isWeb(uri)) return;
  // Close the parent gate synchronously, including status and new tabs. Keep
  // content inert until the child processes have drained their message queues.
  const login = { domain: uri.asciiHost, stopping: true };
  group.login = login;
  const stopped = members(group).map(hold);
  for (const row of members(group)) releaseDevServer(row);
  showGroup(group);
  if (group.browserId) stopped.push(stopChannel(group));
  try {
    await Promise.all(stopped);
  } catch {
    return endGroup(group);
  }
  if (!current(group)) return endGroup(group);
  login.stopping = false;
  showGroup(group);
}

// The old item remains invalid even if a pending query finishes after handoff.
function returnTab(item) {
  const { tab } = item;
  pages.delete(item.id);
  const next = {
    ...item, id: uuid(), since: Date.now(), generation: item.generation + 1, held: false, needsSnapshot: true,
    pending: false, waiters: null, bound: null, navigating: false,
  };
  pages.set(next.id, next);
  byTab.set(tab, next);
  blockInput(next, false);
  showControls(next);
  bindCurrent(next);
  updateParent(next.parent);
}

async function giveBack(item) {
  const { group } = item;
  const login = group?.login;
  if (!attached(item) || !item.held || item.stopping || login?.stopping || login?.returning) return;
  if (item.personal && !onSharedSite(item)) return;
  if (!login) return returnTab(item);
  const { owner, threadId, runId } = group;
  const tabs = members(group);
  if (!tabs.every(attached)) return endGroup(group);
  login.returning = true;
  showGroup(group);
  try {
    if (!group.browserId) {
      // Discard requests queued before handoff, including open without a tab ID.
      const epoch = browserGrantEpoch(owner, threadId, runId);
      const ready = await broker("resumeBrowserTabs", { environmentId: owner.environmentId, threadId, runId });
      if (ready !== true || !epoch.current() || !current(group) || group.login !== login || !tabs.every(attached)) {
        return endGroup(group);
      }
      delete group.login;
      tabs.forEach(returnTab);
      return;
    }
    const started = await startBrowserAccess(owner, threadId, runId, "control", undefined, browserId => {
      if (!current(group) || !tabs.every(attached) || group.login !== login || browserId === group.browserId) return false;
      login.nextId = browserId;
      resuming.set(browserId, { group, tabs });
      return true;
    });
    if (!started || group.login === login) endGroup(group);
  } catch {
    // A failed approval cannot leave this container open to another channel.
    endGroup(group);
  } finally {
    resuming.delete(login.nextId);
  }
}

function release(item) {
  if (!pages.delete(item.id)) return;
  releaseDevServer(item);
  const { tab } = item;
  byTab.delete(tab);
  stopActor(item);
  item.bar.remove();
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
  updateParent(item.parent);
}

function endGroup(group, notify = true, settled = false) {
  if (!groups.delete(group)) return;
  revokePending(group);
  for (const item of members(group)) {
    release(item);
    if (settled && !item.personal && !item.held && item.control)
      item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab, { animate: false });
  }
  updateParent(group.parent);
  if (notify && group.browserId && !group.login) stopChannel(group).catch(() => {});
}

function endAccess(item) {
  if (item.group) endGroup(item.group);
  else if (pages.has(item.id)) {
    revokePending(item);
    release(item);
  }
}

function createGroup(parent, owner, threadId, runId, access, browserId) {
  const { account } = owner;
  const routeId = owner.browserRouteId ?? owner.routeId;
  const group = { parent, owner, threadId, runId, access, browserId, account, routeId };
  groups.add(group);
  updateParent(parent);
  return group;
}

function grant(parent, tab, control, group, session) {
  const owner = group?.owner ?? host;
  const threadId = threadOf(parent, owner);
  const thread = owner.threads.get(threadId);
  if (
    !thread?.activeRunId ||
    thread.settledAt ||
    thread.archivedAt ||
    !owner.ready ||
    !tab.linkedPanel ||
    byTab.has(tab) ||
    (group && (!current(group) || group.login)) ||
    requests.has(requestKey(owner, threadId))
  )
    failure();
  const container = tab.userContextId;
  const personal = !group || group.personalTab === true;
  const item = { id: uuid(), since: Date.now(), generation: 1, parent, tab, container, threadId, control, group,
    session, owner, personal, runId: thread.activeRunId, account: owner.account };
  if (control || personal) showControls(item);
  else {
    const text = (pl ? "Obserwuje agent · " : "Visible to ") + thread.title;
    item.bar = notice(tab, text, [[pl ? "Zakończ udostępnianie" : "Stop sharing", () => endAccess(item)]]);
    tab.setAttribute("nostreka-access", "watch");
    tab.setAttribute("aria-description", text);
  }
  byTab.set(tab, item);
  pages.set(item.id, item);
  return item;
}

function openChild(parent, request, uri, control, group) {
  const { threadId, agentSessionId } = request;
  const owner = group?.owner ?? host;
  if (!owner.ready || threadOf(parent, owner) !== threadId || !parent.isConnected || parent.closing ||
      (group && (!current(group) || group.login || group.personalTab)) || requests.has(requestKey(owner, threadId)))
    failure();
  const win = parent.ownerDocument.defaultView;
  const gb = win.gBrowser;
  const userContextId = group ? containerFor(group) : 0;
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
  const item = grant(parent, tab, control, group, agentSessionId);
  tab.setAttribute("nostreka-child", "true");
  refreshSyncedChildren(tab);
  if (uri) navigate(item, uri);
  // Agent requests stay in the background. Only Follow may update an existing split.
  return item;
}

function openDevServer(item, target, deadline) {
  if (!live(item) || item.personal || !item.control || item.pending || Date.now() >= deadline) failure();
  releaseDevServer(item);
  const uri = devServerURI(item, target, current);
  try { navigate(item, uri, true); }
  catch (error) {
    releaseDevServer(item);
    throw error;
  }
}

function navigate(item, uri, devServer = false) {
  // Only the initial, explicitly approved URL may be loaded in a personal tab.
  if (!uri || !attached(item) || item.held || item.group?.login || (item.personal && item.origin)) failure();
  if (!devServer && item.devServerTarget) releaseDevServer(item);
  item.origin = uri.prePath;
  item.navigating = true;
  item.tab.linkedBrowser.loadURI(uri, {
    triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
      userContextId: item.container,
    }),
    loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL,
  });
}

function ask(parent, request, uri, existingOwner) {
  const { threadId, timeoutMs } = request;
  const owner = existingOwner ?? host;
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
      existingOwner
        ? owner.name + " · " + title + " · " + (pl
          ? `Udostępnić tę kartę z Twoją sesją na ${uri.prePath} do końca tury?`
          : `Share this tab with your session on ${uri.prePath} until this turn ends?`)
        : (pl ? `Otworzyć ${uri.prePath} w Twoim profilu dla rozmowy „${title}”?`
          : `Open ${uri.prePath} in your profile for ${title}?`),
      [
        [pl ? "Odrzuć" : "Decline", () => finish(null)],
        [pl ? "Pozwól obserwować" : "Let agent watch", () => finish(false)],
        [pl ? "Oddaj sterowanie" : "Give control", () => finish(true)],
      ]
    );
    bar.setAttribute("data-approval", "true");
    if (!existingOwner) bar.querySelector("span").title = uri.spec;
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

function status(item, list, session, group) {
  if ((item && !live(item)) || (group && (!current(group) || group.login))) failure();
  const browserId = group?.browserId;
  const browser = item?.tab.linkedBrowser;
  const active = item && describe(item, session);
  return {
    available: true,
    ...(browserId && { browser: "Nostreka " + browserId.slice(0, 8), browserAccess: group.access }),
    visible: active?.visible ?? false,
    tabId: active?.tabId ?? null,
    url: active?.url ?? null,
    title: active?.url ? browser.contentTitle : null,
    loading: !!(item?.navigating || browser?.webProgress?.isLoadingDocument),
    ...(active && {
      control: { owner: active.owner, ownedByCaller: active.ownedByCaller, generation: item.generation },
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
    ((item.personal || !item.control) && item.origin !== principal.originNoSuffix)
  )
    failure();
  const actor = current.getActor("NostrekaPage");
  if (item.actor !== actor) {
    item.actor = actor;
    item.bound = actor.sendQuery("Grant", { id: item.id, since: item.since, control: item.control, isolated: !item.personal });
  }
  return item.bound;
}

function bindCurrent(item) {
  try {
    bind(item).catch(() => {});
  } catch {
    /* A navigation may not have a document yet. */
  }
}

function checkActor(item, actor) {
  if (!live(item) || item.actor !== actor || !actor.manager.isCurrentGlobal) failure();
}

async function snapshot(item, actor, input) {
  if (input.pixelsRequired !== false && item.personal) failure();
  const browser = item.tab.linkedBrowser;
  const state = await actor.sendQuery("snapshot", { id: item.id });
  checkActor(item, actor);
  if (!state) failure();
  const { width, height } = browser.getBoundingClientRect();
  let screenshot = { width: Math.round(width), height: Math.round(height) };
  if (input.pixelsRequired !== false) {
    const bitmap = await actor.manager.drawSnapshot(
      null,
      Math.min(1, 1280 / Math.max(1, width)),
      "white"
    );
    try {
      checkActor(item, actor);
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
      checkActor(item, actor);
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
  checkActor(item, actor);
  return {
    url: visibleURL(item, browser.currentURI),
    title: browser.contentTitle || "",
    loading: browser.webProgress.isLoadingDocument,
    ...state,
    screenshot,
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

export function browserStarted({ environmentId, browserId, scope, watchUrl, personalTab }) {
  const owner = hostFor(environmentId);
  const { threadId, runId, access } = scope;
  const thread = owner?.threads.get(threadId);
  if (!owner?.ready || (owner === host && !owner.browserRouteId) || !browserId || !runId || thread?.activeRunId !== runId ||
      thread.archivedAt || thread.settledAt || !["watch", "control"].includes(access)) return false;
  const existing = groupFor(owner, threadId);
  const offer = offers.get(browserId);
  if (personalTab || offer) {
    if (existing || !personalTab || !offer || watchUrl !== undefined ||
        offer.owner !== owner || offer.threadId !== threadId || offer.runId !== runId ||
        offer.access !== access || !offer.current()) return false;
    offers.delete(browserId);
    offer.connected();
    const group = createGroup(offer.parent, owner, threadId, runId, access, browserId);
    group.personalTab = true;
    try {
      shareTab(offer, group);
      return true;
    } catch {
      endGroup(group, false);
      return false;
    }
  }
  const resume = resuming.get(browserId);
  if (existing || resume) {
    if (!resume || resume.group !== existing || access !== "control" || !current(existing) ||
        existing.login?.nextId !== browserId || !resume.tabs.every(attached)) return false;
    existing.browserId = browserId;
    delete existing.login;
    resume.tabs.forEach(returnTab);
    return true;
  }
  const parent = findParent(threadId, owner);
  if (!parent) return false;
  // Share URL is a separate choice. Only this option loads a fresh page.
  const uri = access === "watch" ? newURL({ url: watchUrl }) : null;
  if (access === "watch" && (!uri || pages.size >= 36)) return false;
  const group = createGroup(parent, owner, threadId, runId, access, browserId);
  if (uri) openChild(parent, { threadId, input: {} }, uri, false, group);
  return true;
}

export function browserAccess(environmentId, threadId) {
  const owner = hostFor(environmentId);
  const runId = owner?.threads.get(threadId)?.activeRunId;
  if (!runId) return null;
  const group = groupFor(owner, threadId);
  // Launcher shares belong to the run, outside its isolated tab group.
  const children = Array.from(pages.values()).filter(item =>
    item.owner === owner && item.threadId === threadId && attached(item));
  if (!children.length && (!group || !current(group))) return null;
  return { access: group?.access ?? (children.some(item => item.control) ? "control" : "watch"),
    personal: children.some(item => item.personal), isolated: !!group && !group.personalTab,
    end: () => {
      if (owner.threads.get(threadId)?.activeRunId === runId) endBrowserAccess(threadId, false, owner);
    },
    held: children.length === 1 && children[0].held,
    paused: !!group?.login || (children.length > 0 && children.every(item => item.personal && item.held)) };
}

function stopChannel({ owner, threadId, browserId }) {
  return broker("stopBrowserTabs", { environmentId: owner.environmentId, threadId, browserId });
}

function stopBrowserAccess(browserId) {
  if (!browserId) return;
  for (const group of groups) if (group.browserId === browserId) endGroup(group);
}

export async function browserRequest(request, { environmentId, browserId }) {
  const { threadId, agentSessionId, tabId, tabIdExplicit, operation, input } = request;
  const owner = hostFor(environmentId);
  const thread = owner?.threads.get(threadId);
  if (!owner?.ready || !thread?.activeRunId || thread.settledAt || thread.archivedAt ||
      typeof agentSessionId !== "string" || !agentSessionId)
    failure();
  const runId = thread.activeRunId;
  let group = groupFor(owner, threadId);
  if (group && (!current(group) || group.login)) failure();
  if (browserId) {
    if (group?.browserId !== browserId ||
        (group.access !== "control" && !["status", "snapshot", "waitFor"].includes(operation)) ||
        input.profileId === "shared") failure();
  } else if (owner !== host || owner.browserRouteId || group?.browserId) failure();
  const parent = group?.parent ?? findParent(threadId, owner);
  if (!parent) failure();
  const list = [];
  for (const page of pages.values()) {
    if (page.owner !== owner || page.threadId !== threadId || (browserId && page.group !== group) || !attached(page)) continue;
    if (page.session && page.session !== agentSessionId) {
      if (page.personal) endAccess(page);
      continue;
    }
    if (page.personal) page.session ??= agentSessionId;
    list.push(page);
  }
  // An implicit host tab id is still a target. Never substitute a live sibling
  // for a tab that has been taken over, closed or given a new id.
  let item = tabId ? list.find(p => p.id === tabId) : list.length === 1 ? list[0] : null;
  if ((tabId && !item) || (tabIdExplicit && !tabId)) failure("PreviewAutomationTabNotFoundError");
  if (group?.personalTab && (!item || !live(item))) failure();
  if (item?.personal && !["status", "snapshot", "waitFor", "hover", "setColorScheme",
    "click", "type", "press", "select", "scroll"].includes(operation)) failure("PreviewAutomationUnsupportedClientError");
  if (tabId && item.held) failure();
  if (operation === "status") return status(item?.held ? null : item, list, agentSessionId, group);

  const shared = input.profileId === "shared";
  const devServer = input.target?.kind === "environment-port";
  if (devServer && (shared || input.url || !["open", "navigate"].includes(operation))) failure();
  const fresh = operation === "open" && (shared || input.reuseExistingTab === false);
  if (!fresh && (item?.held || item?.pending || (!tabId && list.length > 1))) failure();
  if (!fresh && item?.needsSnapshot && operation !== "snapshot") failure();
  const deadline = Date.now() + request.timeoutMs - 250;
  if (operation === "open") {
    if (input.profileId && !["agent", "shared"].includes(input.profileId)) failure();
    const uri = devServer ? null : newURL(input);
    const newTab = !item?.group || fresh;
    if (newTab) {
      if (list.length >= 12 || pages.size >= 36) failure();
      if (shared) {
        const epoch = browserGrantEpoch(owner, threadId, runId);
        const control = await ask(parent, request, uri);
        if (control === null || !epoch.current() || owner.threads.get(threadId)?.activeRunId !== runId ||
            groupFor(owner, threadId) !== group || group?.login || (tabId && !live(item))) failure();
        item = openChild(parent, request, uri, control);
      } else {
        // A second agent session cannot open a fresh tab into an approved cookie jar.
        if (!runId || (group?.session && group.session !== agentSessionId)) failure();
        group ??= createGroup(parent, owner, threadId, runId, "control");
        group.session = agentSessionId;
        item = openChild(parent, request, uri, true, group);
      }
      list.push(item);
    } else if (uri) navigate(item, uri);
    if (devServer) {
      try {
        openDevServer(item, input.target, deadline);
      } catch (error) {
        if (newTab && live(item) && item.tab.linkedBrowser.currentURI.spec === "about:blank") {
          item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab, { animate: false });
        }
        throw error;
      }
    }
    activePage(item);
    if (uri || devServer) await loaded(item, Math.min(deadline, Date.now() + 12000));
    return status(item, list, agentSessionId, group);
  }
  if (!item) failure("PreviewAutomationTabNotFoundError");
  item.session ??= agentSessionId;
  if (operation !== "close") activePage(item);
  if (!live(item)) failure();
  if (operation === "close" || operation === "navigate") {
    if (item.personal || !item.control) failure();
    if (operation === "close") {
      item.tab.ownerDocument.defaultView.gBrowser.removeTab(item.tab);
      return {};
    }
    if (devServer) openDevServer(item, input.target, deadline);
    else navigate(item, newURL(input));
    if (input.readiness !== "none") await loaded(item, deadline);
    return status(item, list, agentSessionId, group);
  }
  if (!item.control && !["snapshot", "waitFor"].includes(operation)) failure();
  item.pending = true;
  try {
    const bound = bind(item);
    const actor = item.actor;
    if (!await bound || Date.now() > deadline) failure();
    checkActor(item, actor);
    if (operation === "snapshot") {
      const result = await snapshot(item, actor, input);
      checkActor(item, actor);
      item.needsSnapshot = false;
      return result;
    }
    if (supportsDiagnostic(operation)) {
      const result = await diagnose({ item, actor, request, deadline, live });
      checkActor(item, actor);
      return result;
    }
    if (!["type", "click", "press", "select", "scroll"].includes(operation))
      failure("PreviewAutomationUnsupportedClientError");
    const result = await actor.sendQuery(operation, { id: item.id, input });
    if (!live(item)) failure();
    if (!result) failure("PreviewAutomationInvalidSelectorError");
    return result;
  } finally {
    item.pending = false;
  }
}

export function browserStopped(frame) {
  for (const group of groups) {
    // The launcher stream can finish after a Fleet opening has taken its place.
    if (frame?.direct && group.browserId) continue;
    if (frame?.browserId) {
      if (group.browserId !== frame.browserId) continue;
      // The stop we requested for sign-in ends the channel, not the held tabs.
      if (group.login?.stopping) continue;
    } else if (frame && group.owner.environmentId !== frame.environmentId) continue;
    endGroup(group, false);
  }
  if (frame?.browserId) {
    offers.delete(frame.browserId);
  } else {
    for (const epoch of grantEpochs.values()) {
      if (frame?.direct && !epoch.direct) continue;
      if (!frame || epoch.owner.environmentId === frame.environmentId) revokePending(epoch);
    }
  }
  if (!frame || (!frame.browserId && frame.environmentId === host.environmentId)) {
    for (const item of pages.values()) if (!item.group) release(item);
  }
}

export function endBrowserAccess(threadId, settled = false, owner = host, activeRunId) {
  const group = groupFor(owner, threadId);
  const thread = owner.threads.get(threadId);
  settled ||= !!(thread?.settledAt || thread?.archivedAt);
  if (group && (settled || group.runId !== activeRunId)) endGroup(group, true, settled);
  const epoch = grantEpochs.get(requestKey(owner, threadId));
  if (epoch?.owner === owner && (settled || epoch.runId !== activeRunId)) revokePending(epoch);
  if (owner !== host) return;
  for (const item of pages.values()) {
    if (!item.group && item.threadId === threadId && (settled || item.runId !== activeRunId)) release(item);
  }
}

export function detachBrowserTabs(tab) {
  for (const group of groups) if (group.parent === tab) endGroup(group);
  const ref = sharedReference(tab);
  const epoch = ref?.threadId && grantEpochs.get(requestKey(ref, ref.threadId));
  if (epoch) revokePending(epoch);
  for (const row of pages.values()) if (row.parent === tab) endAccess(row);
}

function canShare(tab) {
  const browser = tab?.linkedBrowser;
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
    onSharedSite({ tab, origin: browser.currentURI?.prePath, container: tab.userContextId }) &&
    !isDevServerURI(browser.currentURI)
  );
}

function shareTarget(parent) {
  if (!parent?.isConnected || parent.closing) return;
  const ref = sharedReference(parent);
  if (!ref?.threadId) return;
  const { threadId, environmentId } = ref;
  const owner = hostFor(environmentId);
  const thread = owner?.threads.get(threadId);
  const runId = thread?.activeRunId;
  if (!owner?.ready || !runId || thread.archivedAt || thread.settledAt ||
      requests.has(requestKey(owner, threadId))) return;
  const group = groupFor(owner, threadId);
  if (group?.login || ((owner !== host || owner.browserRouteId) && (group || !activeBrowserRun(owner, threadId, runId)))) return;
  return { parent, owner, threadId, runId, title: thread.title };
}

function shareTab({ tab, parent, access }, group) {
  const entry = grant(parent, tab, access === "control", group);
  entry.origin = tab.linkedBrowser.currentURI.prePath;
  tab.setAttribute("nostreka-child", "true");
  refreshSyncedChildren(tab);
  updateParent(parent);
  try {
    bind(entry).then(ok => { if (!ok) endAccess(entry); }, () => endAccess(entry));
  } catch (error) {
    endAccess(entry);
    throw error;
  }
}

async function offer(tab, target) {
  const { parent, owner, threadId, runId } = target;
  const { account } = owner;
  const routeId = owner.browserRouteId ?? owner.routeId;
  const win = tab.ownerDocument.defaultView;
  const browser = tab.linkedBrowser;
  const document = browser.browsingContext?.currentWindowGlobal;
  const uri = browser.currentURI;
  const expires = Date.now() + 60_000;
  const current = () => {
    const row = shareTarget(parent);
    return Date.now() < expires && row?.owner === owner && row.threadId === threadId && row.runId === runId &&
      owner.account === account && (owner.browserRouteId ?? owner.routeId) === routeId && !win.closed && parent.ownerDocument === win.document &&
      tab.ownerDocument === win.document && tab.linkedBrowser === browser && canShare(tab) &&
      document === browser.browsingContext?.currentWindowGlobal && uri.equals(browser.currentURI);
  };
  if (!current()) return;
  const epoch = browserGrantEpoch(owner, threadId, runId);
  win.gBrowser.selectedTab = tab;
  let pending, connecting;
  const cancel = () => {
    epoch.connecting.delete(cancel);
    connecting.remove();
    requestByTab.delete(tab);
    if (!pending) return;
    if (offers.delete(pending)) stopChannel({ owner, threadId, browserId: pending }).catch(() => {});
    else stopBrowserAccess(pending);
  };
  try {
    const control = await ask(tab, { threadId, timeoutMs: 60_000 }, uri, owner);
    if (control === null || !epoch.current() || !current() || win.gBrowser.selectedTab !== tab) return;
    const access = control ? "control" : "watch";
    connecting = notice(tab, pl ? "Łączę z agentem…" : "Connecting to agent…", [[pl ? "Anuluj" : "Cancel", cancel]]);
    requestByTab.set(tab, cancel);
    epoch.connecting.add(cancel);
    const selected = () => epoch.current() && requestByTab.get(tab) === cancel && current() && win.gBrowser.selectedTab === tab;
    const offer = { ...target, tab, access, current: selected, connected: () => epoch.connecting.delete(cancel) };
    if (owner === host && !owner.browserRouteId) {
      // Discard queued local requests from before the user chose the tab.
      const ready = await broker("resumeBrowserTabs", { environmentId: owner.environmentId, threadId, runId });
      if (ready !== true) failure();
      if (selected()) shareTab(offer);
      return;
    }
    await startBrowserAccess(owner, threadId, runId, access, undefined, browserId => {
      if (!selected()) return false;
      pending = browserId;
      offers.set(browserId, offer);
      return true;
    }, true);
  } catch {
    if (requestByTab.get(tab) !== cancel || !current()) return;
    const bar = notice(tab, pl ? "Nie udało się udostępnić karty." : "Couldn’t share this tab.",
      [["OK", () => bar.remove()]]);
    win.setTimeout(() => bar.remove(), 6000);
  } finally {
    epoch.connecting.delete(cancel);
    if (requestByTab.get(tab) === cancel) requestByTab.delete(tab);
    connecting?.remove();
    offers.delete(pending);
  }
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
        !child.tab.hasAttribute("nostreka-child") || !attached(child) ||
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
    updateParent(item.parent);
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
      updateParent(parent);
    }];
  }
  if (target?.control && live(target)) {
    actions.takeOver = [pl ? "Przejmij kartę" : "Take over tab", () => takeOver(target)];
  }
  return actions;
}

function sharingMenu(win, addRemoteWatch) {
  const doc = win.document;
  const context = doc.getElementById("tabContextMenu");
  const menu = doc.createXULElement("menu");
  menu.id = "nostreka-share-tab";
  menu.label = pl ? "Udostępnij agentowi" : "Share with agent";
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
    if (!item) return;
    if (!item.personal && item.control && !item.held) takeOver(item);
    else endAccess(item);
  });
  stop.id = "nostreka-stop-sharing";
  const track = action(context, "Follow agent", () => {
    const parent = win.TabContextMenu.contextTab;
    browserActions(parent).follow?.[1]();
  });
  track.id = "nostreka-follow-agent";
  const visible = (parent, children) => !parent.hasAttribute("nostreka-folded") &&
    children.some(p => !p.tab.hasAttribute("nostreka-collapsed"));
  const collapse = action(context, "Hide agent tabs", () => {
    const parent = win.TabContextMenu.contextTab;
    const group = childrenOf(parent);
    const hide = visible(parent, group);
    if (!hide) parent.removeAttribute("nostreka-folded");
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
    stop.label = item && !item.personal && item.control
      ? item.held ? (pl ? "Zakończ dostęp" : "End access") : (pl ? "Przejmij kartę" : "Take over tab")
      : (pl ? "Zakończ udostępnianie" : "Stop sharing");
    const children = childrenOf(tab);
    const tracking = browserActions(tab).follow;
    track.hidden = !tracking;
    if (tracking) track.label = tracking[0];
    collapse.hidden = !children.length || children.some((p) => p.tab.splitView);
    collapse.label = visible(tab, children)
      ? (pl ? "Ukryj karty agenta" : "Hide agent tabs")
      : (pl ? "Pokaż karty agenta" : "Show agent tabs");
    menu.hidden = true;
    popup.replaceChildren();
    if (canShare(tab) && addRemoteWatch?.(popup, tab)) menu.hidden = false;
    if (!canShare(tab)) return;
    for (const parent of tabsIn(win)) {
      const target = shareTarget(parent);
      if (!target) continue;
      const label = (pl ? "Udostępnij kartę · " : "Share tab · ") + target.owner.name + " · " + target.title;
      action(popup, label, () => offer(tab, target));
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
    void offer(tab, destination);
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

export function initBrowser(win, addRemoteWatch, onChange) {
  updates.set(win, onChange);
  sharingMenu(win, addRemoteWatch);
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
  const progress = {
    onStateChange(browser, webProgress, request, flags) {
      const { STATE_STOP, STATE_IS_NETWORK, STATE_IS_DOCUMENT } = Ci.nsIWebProgressListener;
      if (!pages.size || !webProgress?.isTopLevel || !(flags & STATE_STOP) ||
          !(flags & (STATE_IS_NETWORK | STATE_IS_DOCUMENT))) return;
      const item = byTab.get(win.gBrowser.getTabForBrowser(browser));
      if (!item) return;
      checkLoaded(item);
      if (item.personal && item.held) showControls(item);
      if (live(item)) bindCurrent(item);
    },
    onLocationChange(browser, webProgress, _, uri) {
      if (!webProgress.isTopLevel) return;
      const tab = win.gBrowser.getTabForBrowser(browser);
      if (tab && !tab.hasAttribute("nostreka-view")) requestByTab.get(tab)?.();
      const item = byTab.get(tab);
      if (!item) return;
      if (item.group?.login) {
        if (!item.group.login.returning) showGroup(item.group);
        return;
      }
      if (item.devServerTarget && uri.spec !== "about:blank" && uri.prePath !== item.origin) releaseDevServer(item);
      if (item.personal || item.control) showControls(item);
      if (item.held || (uri.spec === "about:blank" && (!item.personal || item.navigating))) return;
      if (!isWeb(uri) || !live(item) || ((item.personal || !item.control) && item.origin !== uri.prePath)) {
        endAccess(item);
        return;
      }
      item.navigating = false;
      checkLoaded(item);
      bindCurrent(item);
    },
  };
  win.gBrowser.addTabsProgressListener(progress);
  win.addEventListener("TabSelect", (event) => event.target.removeAttribute("nostreka-collapsed"));
  win.addEventListener("TabClose", (event) => {
    const tab = event.target;
    requestByTab.get(tab)?.();
    const entry = byTab.get(tab);
    if (entry) {
      if (entry.personal) endAccess(entry);
      else release(entry);
      const { group } = entry;
      if (group?.login) {
        if (group.login.returning || !members(group).length) endGroup(group);
        else showGroup(group);
      }
    }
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

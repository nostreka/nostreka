// SPDX-License-Identifier: MPL-2.0

import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { WebChannel } from "resource://gre/modules/WebChannel.sys.mjs";
import { SessionHistory } from "resource://gre/modules/sessionstore/SessionHistory.sys.mjs";
import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import {
  allHosts,
  connect,
  defaultHost,
  dispatch,
  broker,
  viewOrigin,
  catalog,
  catalogPending,
  catalogTopic,
  homeOffline,
  selectedHome,
  host,
  hostFor,
  hostRoutes,
  hostsTopic,
  managed,
  moveThread,
  projectFor,
  ensureClient,
  startHost,
  protectLocal,
  readLocal,
  sharedPanel,
} from "./NostrekaHost.sys.mjs";

import { createTetBrowser, installTet } from "./NostrekaTet.sys.mjs";
import { installConversations, keepSectionOrder, showUndo } from "./NostrekaConversations.sys.mjs";
import { isWorkingMoveError, moveByPlan, moveChangesAccess, movedNote, moveReviewLines, tetOfflineMoveNote, workingMoveNote } from "./NostrekaIntegration.sys.mjs";
export { sortSidebarRows, sidebarInsertionPoint } from "./NostrekaConversations.sys.mjs";
import { remoteSignIn } from "./NostrekaRemoteSignIn.sys.mjs";
import { hideScreen, installScreens, isScreen, isSettings, settingsURL, wantsTab } from "./NostrekaScreens.sys.mjs";
import { installScreenshots } from "./NostrekaScreenshots.sys.mjs";
import { locale, polish as pl, t } from "./NostrekaLanguage.sys.mjs";
import { acceptPromptLinks, maxPrompt, retryPromptLinks } from "./NostrekaLinks.sys.mjs";
import { installShortcuts } from "./NostrekaShortcuts.sys.mjs";
import { installMenu, menuAction } from "./NostrekaMenu.sys.mjs";
import { snoozeChoices, allSpaces, jobKey, jobRequest, pageBackText, pageNeed, pageRequestOf, phraseReason, sees, spaceActivity, spaceLabel, waitingBySpace } from "./NostrekaIntegration.sys.mjs";
import { updateNotifications } from "./NostrekaNotifications.sys.mjs";
import { guidanceRevokedTopic, statusTopic, sync } from "./NostrekaSync.sys.mjs";
import { guidanceAccess } from "./NostrekaGuidance.sys.mjs";
import {
  initBrowser,
  browserParent,
  detachBrowserTabs,
  browserStarted,
  browserRequest,
  browserStopped,
  browserConnected,
  offerAgentTabs,
  agentTabsHost,
  updateBrowserAccess,
  endBrowserAccess,
  browserAccess,
  browserGrantEpoch,
  browserActions,
  notice as browserNotice,
} from "./NostrekaBrowser.sys.mjs";

const icon = "chrome://branding/content/icon32.png";
const sessionKey = "nostreka-view";
const placeholder = "about:blank#nostreka-conversation";
const windows = new Set();
const screens = new WeakMap();
const views = new WeakMap();
const mirrored = new Map();
const identities = new WeakMap();
const closing = new WeakMap();
const allowClose = new WeakSet();
const reopening = new WeakSet();
let bridge, bridgeOrigin;
const sessions = new Map();
const panels = new WeakMap();
const panelViews = new WeakMap();
const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);

function ownerOf(view) {
  if (!view || view.shared) return;
  if (view.mode === "browser") return browserRoutes().find(route =>
    route.id === view.routeId && route.host === view.threadTab.remoteBrowser.browser);
  if (view.mode === "tet") {
    const owner = homeHost();
    return owner && view.environmentId === owner.environmentId && view.account === owner.account ? owner : undefined;
  }
  if (contactOwner && view.environmentId === contactOwner.environmentId && view.account === contactOwner.account &&
      (view.mode === "spaces" || view.mode === "space" || view.item || view.fileRef || view.originRef)) return contactOwner;
  // A local draft made before the first handshake cannot move to a remote host.
  const owner = view.environmentId ? hostFor(view.environmentId) : host.enabled && host;
  if (owner && view.account === owner.account) return owner;
}

function page(view) {
  view.id ??= uuid();
  return viewOrigin + (view.attachmentId ? "/file.html" : "/index.html") + "?view=" + view.id;
}

function spaceOf(view) {
  return catalog?.assignments.find(row => row.ref.environmentId === view.environmentId &&
    row.ref.threadId === (view.parentThreadId || view.threadId))?.spaceId || view.spaceId || "personal";
}

function needsHome(view, source = catalog) {
  const threadId = view?.parentThreadId || view?.threadId;
  return view && (view.threadTab?.kind === "tasks" || view.mode === "tet" || view.mode === "spaces" || view.mode === "space" || view.originRef || view.item ||
    (view.fileRef && view.fileRef.source !== "seszat") || (view.spaceId && view.spaceId !== "personal") ||
    (threadId && source?.assignments.some(({ ref, spaceId }) => spaceId !== "personal" && ref.threadId === threadId &&
      ref.environmentId === view.environmentId)));
}

function isContactThread(owner, threadId) {
  if (!threadId || !catalog?.contact) return false;
  return catalog.contact.environmentId === owner.environmentId && catalog.contact.threadId === threadId;
}

function tabs(win) {
  return win.gZenWorkspaces.allStoredTabs.filter((tab) => tab.isConnected && !tab.closing);
}

function viewFor(tab) {
  return views.get(tab) || (tab.id && mirrored.get(tab.id)) || null;
}

function remember(tab, view) {
  if (!Object.hasOwn(view, "account")) view.account = hostFor(view.environmentId)?.account;
  if (view.sealedDocument && (!view.fileTab || [...windows].some(win =>
    tabs(win).some(other => other !== tab && viewFor(other)?.fileTab === view.fileTab)))) view.fileTab = uuid();
  if (view.threadId) ownerOf(view)?.returnedThreads?.delete(view.threadId);
  views.set(tab, view);
  tab.setAttribute("nostreka-view", "true");
  tab.toggleAttribute("nostreka-tet", view.mode === "tet");
  if (view.screen) hideScreen(tab);
  if (tab.selected) panels.get(tab.ownerDocument.defaultView)?.selected();
  if (tab.hasAttribute("zen-developer-mode")) {
    tab.removeAttribute("zen-developer-mode");
    tab.removeAttribute("zen-developer-sublabel");
    tab.removeAttribute("zen-show-sublabel");
    tab.ownerDocument.defaultView.gZenBrowserToolbar?.toggle(tab.linkedBrowser, "developer", false);
  }
  setBrowserHistory(tab, false);
  if (tab.id) {
    mirrored.set(tab.id, view);
  }
  saveView(tab, view);
  mark(tab);
  // Views are mutated in place. Compare only the identity shared with Connect.
  const { threadId, attachmentId, shared } = view;
  const previous = identities.get(tab);
  if (previous?.threadId !== threadId || previous?.attachmentId !== attachmentId || previous?.shared !== shared) {
    identities.set(tab, { threadId, attachmentId, shared });
    if (sync.sharing) sync.changed();
  }
}

function saveView(tab, view) {
  // Keep the host identity, never a credential or plaintext draft.
  const { environmentId, threadId, projectId, sourceId, attachmentId } = view;
  // The session file must not reveal a name from Fleet.
  const owner = ownerOf(view);
  view.hostName = owner?.ownName || owner?.name || view.hostName;
  SessionStore.setCustomTabValue(
    tab,
    sessionKey,
    JSON.stringify({
      environmentId,
      threadId,
      browserClaimedAt: view.browserClaimedAt,
      parentThreadId: view.parentThreadId,
      threadTab: view.threadTab?.kind === "file"
        ? { kind: "file", sealedPosition: view.threadTab.sealedPosition } : view.threadTab,
      separateThreadTab: view.separateThreadTab || undefined,
      pinnedFile: view.pinnedFile,
      projectId,
      sourceId,
      attachmentId,
      hostName: view.hostName,
      lastPlacement: view.lastPlacement,
      catalogBound: view.catalogBound,
      endedAgent: view.endedAgent,
      sealedDocument: view.sealedDocument,
      fileTab: view.fileTab,
      sealedDraft: view.mode === "tet" || view.mode === "space" ? undefined : view.sealedDraft,
      sealedPending: view.mode === "tet" ? undefined : view.sealedPending,
      mode: view.mode,
      screen: view.screen,
      routeId: view.routeId,
      spaceId: view.spaceId,
      spaceProjectId: view.spaceProjectId,
      all: view.all,
      originRef: view.originRef,
      item: view.item,
      fileRef: view.fileRef,
      inspecting: view.inspecting,
      account: view.account,
      shared: view.shared,
    })
  );
}

function setBrowserHistory(tab, enabled) {
  // Native search owns these destinations. A Places hit would open an unprivileged loopback URL.
  const browser = tab.linkedBrowser;
  browser.toggleAttribute("disableglobalhistory", !enabled);
  if (tab.linkedPanel && browser.browsingContext) {
    browser.browsingContext.useGlobalHistory = enabled;
  }
}

// A tab can navigate away or be reused. Restore the browser's own transparency setting.
function setBrowserSurface(browser, view) {
  const enabled = !!view && !panelViews.has(browser) && !view.attachmentId;
  if (enabled === browser.hasAttribute("nostreka-surface")) return;
  if (enabled) {
    const transparent = browser.hasAttribute("transparent");
    browser.setAttribute("nostreka-surface", transparent ? "preserve" : "restore-opaque");
    if (!transparent) browser.setAttribute("transparent", "true");
  } else {
    if (browser.getAttribute("nostreka-surface") === "restore-opaque") browser.removeAttribute("transparent");
    browser.removeAttribute("nostreka-surface");
  }
}

function forget(tab) {
  detachBrowserTabs(tab);
  const view = viewFor(tab);
  closeThreadTabs(tab, view);
  release(view);
  if (view?.sealedDraft && view.mode !== "tet") {
    try { discardFiles(draft(view).files); } catch { /* Retry cleanup when the profile is unlocked. */ }
  }
  identities.delete(tab);
  views.delete(tab);
  mirrored.delete(tab.id);
  SessionStore.deleteCustomTabValue(tab, sessionKey);
  setBrowserHistory(tab, true);
  notice(tab, null, false);
  tab.linkedBrowser.removeAttribute("nostreka-new-thread");
  tab.removeAttribute("nostreka-view");
  tab.removeAttribute("nostreka-tet");
  if (tab.selected) panels.get(tab.ownerDocument.defaultView)?.selected();
  tab.removeAttribute("nostreka-thread");
  tab.removeAttribute("nostreka-helper");
  tab.removeAttribute("aria-label");
  tab.removeAttribute("nostreka-thread-tab");
  tab.removeAttribute("nostreka-separate");
  tab.removeAttribute("nostreka-temporary");
  tab.removeAttribute("nostreka-ended");
  tab.removeAttribute("nostreka-finished-count");
  tab.removeAttribute("nostreka-has-tabs");
  tab.removeAttribute("nostreka-count");
  tab.querySelector(".nostreka-commands")?.remove?.();
  setCloseHeld(tab, false);
  tabSnapshots.delete(tab);
  tab.removeAttribute("nostreka-folded");
  tab.removeAttribute("nostreka-show-ended");
  tab.querySelector(".nostreka-fold")?.remove();
  tab.querySelector(".nostreka-finished")?.remove();
  tab.removeAttribute("nostreka-fold-hidden");
  tab.removeAttribute("nostreka-tab-attention");
  tab.removeAttribute("nostreka-status");
  tab.removeAttribute("nostreka-offline-host");
  tab.removeAttribute("nostreka-pr-attention");
  tab.removeAttribute("nostreka-unread");
  tab.removeAttribute("nostreka-pinned");
  lastTabSpace.delete(tab);
  tab.querySelector(".nostreka-space")?.remove();
  tab.removeAttribute("nostreka-space-id");
  tab.removeAttribute("nostreka-space-name");
  tab.removeAttribute("nostreka-show-space");
  tab.removeAttribute("nostreka-space-hidden");
  tab.removeAttribute("nostreka-bg-tooltip");
  tab.removeAttribute("aria-description");
  tab.removeAttribute("tooltiptext");
}

// Connect carries an identity. Only this profile can resolve it to a host,
// and only a live shell can confirm that this person has the thread.
export function sharedDestination() {
  // A restored tab receives a fresh native binding before its document loads.
  return placeholder;
}

export function sharedReference(tab) {
  const view = viewFor(tab);
  if (!view) return undefined;
  if (view.threadTab) return null;
  const owner = hostFor(view.environmentId);
  if (!view.shared && owner && view.account !== owner.account) return null;
  if (view.mode === "spaces" || view.item || (view.originRef && (view.mode || !view.threadId)) ||
      (view.fileRef && !view.fileRef.fileId?.endsWith("-html"))) return null;
  if (view.attachmentId)
    return { environmentId: view.environmentId, attachmentId: view.attachmentId };
  if (!view.threadId) return null;
  return { environmentId: view.environmentId, threadId: view.threadId };
}

export function adoptThread(id, ref) {
  for (const win of windows) {
    const current = win.document.getElementById(id);
    if (current) continue;
    // Two computers can open the same thread under different tab IDs.
    // Reuse even a pending reference. Only restore() can bind it to a person.
    const existing = tabs(win).find((tab) => {
      const view = viewFor(tab);
      return view?.environmentId === ref.environmentId && view.threadId === ref.threadId &&
        !view.threadTab && !view.attachmentId && (view.shared || ownerOf(view));
    });
    if (existing) {
      const view = viewFor(existing);
      mirrored.delete(existing.id);
      existing.id = id;
      remember(existing, view);
    }
  }
}

export function bindReference(id, ref) {
  for (const win of windows) {
    const tab = win.document.getElementById(id);
    if (!win.gBrowser.isTab(tab)) continue;
    if (!viewFor(tab) && !SessionStore.getCustomTabValue(tab, sessionKey)) {
      remember(tab, { ...ref, shared: true, account: undefined });
    }
    restore(tab);
  }
}

// A restart with different data or project directories leaves a copyable draft.
function missingDraftProject(view, owner) {
  if (!view.projectId || !view.sealedDraft || !owner?.ready || view.threadId) return false;
  const project = owner.projects.get(view.projectId);
  return !project || !!project.archivedAt;
}

function notice(tab, owner, offline) {
  if (!tab.linkedPanel || tab.closing) return;
  const browser = tab.linkedBrowser;
  const stack = browser.parentNode;
  const old = stack?.querySelector(".nostreka-offline");
  if (!offline) {
    if (old) {
      browser.removeAttribute("inert");
      old.remove();
    }
    return;
  }
  if (!stack || (!tab.selected && !tab.splitView)) return;
  const document = tab.ownerDocument;
  const win = document.defaultView;
  const element = (tag) => document.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const view = viewFor(tab);
  const file = !!view.attachmentId;
  // A locked Fleet hides the draft of its computer, which has no account when it is the person's own.
  const hasDraft = view.sealedDraft && !owner?.denied && (owner ||
    (!view.account && !hostFor(view.environmentId) && !draftAccess()["host " + view.environmentId]));
  const reconnect = owner && !owner.denied && !owner.ready;
  let heading = view.threadTab ? t("View unavailable", "Widok niedostępny") : file
    ? t("File unavailable", "Plik niedostępny") : t("Thread unavailable", "Wątek niedostępny");
  if (missingDraftProject(view, owner)) heading = t("Folder unavailable", "Folder niedostępny");
  else if (owner?.setup) heading = t("Set up local threads", "Skonfiguruj lokalne wątki");
  else if (reconnect) heading = t(owner.name + " is offline", owner.name + " jest offline");
  else if (owner?.denied) heading = owner.account ? t("Access denied", "Brak dostępu")
    : t("Pair with " + owner.name + " again", "Sparuj ponownie z " + owner.name);
  else if (hasDraft) heading = t("Saved draft", "Zapisany szkic");
  if (old?.querySelector("h2").textContent === heading) return;
  const panel = element("section");
  panel.className = "nostreka-offline";
  panel.setAttribute("role", "status");
  const title = element("h2");
  title.textContent = heading;
  const text = element("p");
  if (view.mode === "browser") {
    text.textContent = t("Check remote tab access for this computer in Fleet.", "Sprawdź dostęp tego komputera do zdalnych kart we Flocie.");
  } else if (owner?.setup) {
    text.textContent = t(owner.setup, "Ten komputer jest już połączony zdalnie.") +
      (view.sealedDraft ? t("\nYour draft stays here.", "\nSzkic pozostanie tutaj.") : "");
  } else if (hasDraft) {
    text.textContent = owner?.ready
      ? t("This folder is no longer available. Copy the text into a new thread.",
        "Ten folder nie jest już dostępny. Skopiuj tekst do nowego wątku.")
      : t("Your draft is saved on this computer. You can edit it when the computer reconnects.",
        "Szkic jest zapisany na tym komputerze. Możesz go edytować po ponownym połączeniu z komputerem.");
  } else if (view.threadTab && owner?.ready) {
    text.textContent = t("This item is no longer available in the thread.", "Ten element nie jest już dostępny w wątku.");
  } else if (view.threadTab && reconnect) {
    text.textContent = t("This tab will reconnect automatically.", "Ta karta połączy się ponownie automatycznie.");
  } else if (reconnect) {
    text.textContent = file
      ? t("This file will reopen when the computer reconnects.", "Plik otworzy się ponownie, gdy komputer odzyska połączenie.")
      : t("This tab will reconnect automatically. Your draft stays on this computer.",
        "Karta połączy się ponownie automatycznie. Szkic pozostanie na tym komputerze.");
  } else if (owner?.ready) {
    text.textContent = file
      ? t("This version is unavailable on the connected computer.", "Ta wersja jest niedostępna na połączonym komputerze.")
      : t("The computer hasn’t made this thread available to your account.", "Twoje konto nie ma dostępu do tego wątku na tym komputerze.");
  } else {
    text.textContent = file
      ? t("Connect to the computer that holds this file to open it here.", "Aby otworzyć plik, połącz się z komputerem, na którym jest zapisany.")
      : t("Connect to the computer that owns this thread to open it here.", "Aby otworzyć wątek, połącz się z komputerem, na którym jest zapisany.");
  }
  const button = element("button");
  button.textContent = reconnect && owner !== host ? t("Reconnect now", "Połącz ponownie") : t("This computer & Sync", "Ten komputer i Sync");
  if (view.mode === "browser") button.textContent = t("Open Fleet", "Otwórz Flotę");
  button.addEventListener("click", () => {
    if (view.mode === "browser") openSettings(win, "fleet-browser");
    else if (reconnect && owner !== host) connect(owner);
    else openSettings(win, "computer");
  });
  panel.append(title, text);
  if (hasDraft) {
    const preview = element("textarea");
    preview.readOnly = true;
    preview.setAttribute("aria-label", t("Saved draft", "Zapisany szkic"));
    preview.dir = "auto";
    try {
      preview.value = readLocal(view.sealedDraft).text;
      if (preview.value) panel.append(preview);
    } catch {
      text.textContent = t("The browser couldn’t unlock this draft.", "Przeglądarce nie udało się odblokować szkicu.");
    }
  }
  if (view.threadTab && owner?.ready) {
    const parent = threadParent(win, view);
    if (parent) {
      const back = element("button");
      back.textContent = t("Back to thread", "Wróć do wątku");
      back.addEventListener("click", () => focusTab(win, parent).catch(unavailable));
      panel.append(back);
    }
  } else panel.append(button);
  browser.setAttribute("inert", "true");
  if (old) old.replaceWith(panel);
  else stack.append(panel);
}

// A computer without a connection. Fleet can still know its name.
function computerName(view) {
  return sync.computerNames[view.lastPlacement?.routeId] || view.hostName || t("Computer", "Komputer");
}

function threadFor(view) {
  if (view?.mode === "browser") return;
  return ownerOf(view)?.threads.get(view.parentThreadId || view.threadId);
}

function busy(thread) {
  return (
    thread.activeRunId || thread.pendingRuntimeRequest || thread.pendingBackgroundTasks?.length
  );
}

function hasWork(thread) {
  return busy(thread) || thread.runningSubagentCount || thread.workState;
}

function status(thread) {
  if (!thread) {
    return "offline";
  }
  if (thread.pendingRuntimeRequest) return "waiting";
  return thread.workState ?? (busy(thread) || thread.runningSubagentCount ? "running" : "");
}

// A failure the person has not seen gives way only to work in progress and questions.
function shownStatus(thread) {
  const state = status(thread);
  return thread?.outcome && (!state || state === "background") ? thread.outcome : state;
}

// Settling detaches the provider. Unawaited commands and monitors do not hold it,
// but still protect the thread from bulk Clear, moves and archival.
function blocksSettlement(thread) {
  return thread.activeRunId || thread.pendingRuntimeRequest ||
    (thread.holdsCompletion ?? thread.pendingBackgroundTasks?.length);
}

function backgroundLabel(thread, open, pl) {
  const parts = [pl ? "W tle" : "In the background"];
  if (open && thread.backgroundDescription) parts.push(thread.backgroundDescription);
  if (thread.lastRunEnded) {
    const minutes = Math.max(0, Math.floor((Date.now() - thread.lastRunEnded) / 60000));
    const elapsed = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
      .format(minutes < 60 ? -minutes : -Math.floor(minutes / 60), minutes < 60 ? "minute" : "hour");
    parts.push((pl ? "Ostatni przebieg zakończony " : "Last run ended ") + elapsed);
  }
  return parts.join(" · ");
}

function syncTabTooltip(tab) {
  if (!views.has(tab)) return;
  const bg = tab.getAttribute("nostreka-bg-tooltip") || "";
  const spaceName = tab.hasAttribute("nostreka-show-space") ? tab.getAttribute("nostreka-space-name") : "";
  const tip = spaceName ? [tab.label, spaceName, bg].filter(Boolean).join(" · ") : bg;
  if (tip) {
    if (tab.getAttribute("tooltiptext") !== tip) tab.setAttribute("tooltiptext", tip);
  } else if (tab.hasAttribute("tooltiptext")) {
    tab.removeAttribute("tooltiptext");
  }
}

function describeThread(tab, state, thread, open, unread, offline) {
  const label = state === "background" ? backgroundLabel(thread, open, pl) :
    state === "waiting" ? (pl ? "Czeka na Ciebie" : "Waiting for you") :
    state === "running" ? (pl ? "W toku" : "Working") :
    state === "failed" ? (pl ? "Nieudane" : "Failed") :
    state === "limit" ? (pl ? "Limit osiągnięty" : "Limit reached") : offline;
  const text = [label, unread && (pl ? "Nieprzeczytane" : "Unread")].filter(Boolean).join(" · ");
  if (text) tab.setAttribute("aria-description", text);
  else tab.removeAttribute("aria-description");
  if (state === "background") tab.setAttribute("nostreka-bg-tooltip", text);
  else tab.removeAttribute("nostreka-bg-tooltip");
  syncTabTooltip(tab);
  return label;
}

// Keep the last known Space grouping while the catalog refreshes, never flashing a wrong one.
let lastGroupCatalog = null;
const lastTabSpace = new WeakMap();
const tempMoveViews = new Map();
// Views without a tab, for one action on a thread. See `offScreen`.
const offScreenViews = new Map();

function groupCatalog() {
  if (catalog && !catalogPending) {
    if (lastGroupCatalog?.source !== catalog || lastGroupCatalog?.spacesRef !== catalog.spaces) {
      const spaces = catalog.spaces.filter(s => !s.parentId);
      const allById = new Map(catalog.spaces.map(s => [s.id, s]));
      const topById = new Map(spaces.map(s => [s.id, s]));
      const fallback = topById.get("personal") || spaces[0] || null;
      lastGroupCatalog = { source: catalog, spacesRef: catalog.spaces, account: catalog.account, spaces, allById, topById, fallback };
    }
    return lastGroupCatalog;
  }
  if (!catalogPending && !homeHost()) lastGroupCatalog = null;
  return lastGroupCatalog;
}

function topLevelSpaces() {
  return groupCatalog()?.spaces ?? [];
}

function resolveGroupSpace(rawId, group = groupCatalog()) {
  if (!group?.spaces.length || rawId === null) return null;
  const raw = group.allById.get(rawId);
  return group.topById.get(raw?.parentId || rawId) || group.fallback;
}

function tabSpaceId(tab, group = groupCatalog()) {
  const view = viewFor(tab);
  if (!view || view.mode || view.attachmentId || view.threadTab || !group?.spaces.length) return;
  if (catalog && !catalogPending) {
    const owner = ownerOf(view);
    const placement = sidebarPlacement(view, owner);
    if (placement === null) return null;
    if (catalog.threadSpaces && (view.threadId || view.parentThreadId) && placement === undefined) {
      const remembered = lastTabSpace.get(tab);
      return remembered?.account === catalog.account ? remembered.spaceId : undefined;
    }
    const resolved = resolveGroupSpace(placement || view.spaceId || "personal", group);
    if (resolved) lastTabSpace.set(tab, { account: catalog.account, spaceId: resolved.id });
    return resolved?.id;
  }
  const remembered = lastTabSpace.get(tab);
  return remembered?.account === group.account ? remembered.spaceId : undefined;
}

// The catalog lookup can omit an offline host. Only reuse a placement from
// the same home, and respect explicit nulls when Tet cannot verify a thread.
function sidebarPlacement(view, owner) {
  const threadId = view.parentThreadId || view.threadId;
  const homes = catalog?.threadSpaces;
  if (!threadId || !homes) return;
  const key = JSON.stringify([view.environmentId, threadId]);
  if (owner?.ready || Object.hasOwn(homes, key)) return homes[key];
  const assignment = catalog.assignments.find(({ ref }) =>
    ref.environmentId === view.environmentId && ref.threadId === threadId);
  if (assignment) return assignment.spaceId;
  if (view.lastPlacement?.home === catalog.account) return view.lastPlacement?.spaceId;
}

const placeholderLabels = new Set(["", "Conversation", "Nostreka", "about:blank", placeholder,
  "Offline", "Unavailable", "Niedostępne", "New conversation", "New thread", "Nowy wątek", "Finished", "Zakończono", "Zakończone"]);

function sidebarState(tab, view, owner, thread, item) {
  const saved = view.lastPlacement;
  const placement = sidebarPlacement(view, owner);
  const space = catalog?.spaces.find(s => s.id === (placement || view.spaceId || "personal"));
  if (view.mode || view.attachmentId || !(view.threadId || view.parentThreadId)) {
    return { space, hidden: !view.mode && catalogPending,
      offline: !owner?.ready && !owner?.denied };
  }
  const routeId = owner ? owner.routeId : saved?.routeId;
  const routeRemoved = routeId && hostRoutes && !hostRoutes.has(routeId);
  const denied = owner?.denied || routeRemoved || (!owner && !!hostFor(view.environmentId));
  const differentAccount = saved && (saved.account !== view.account || (catalog && saved.home !== catalog.account));
  const bound = view.catalogBound || !!(catalog || catalogPending);
  // A reconnect can beat Tet’s lookup. Mask until it arrives without losing
  // the previous placement if the host drops again before the refresh.
  const unlisted = catalog?.threadSpaces && placement === undefined;
  const unverified = placement === null || (!unlisted && placement && !space);
  const hidden = denied || catalogPending || unlisted || unverified || (!catalog && (bound || needsHome(view)));
  const live = owner?.ready && thread && (!view.threadTab || item);
  const offline = !owner?.ready && !denied && saved && !differentAccount && saved.home === catalog?.account &&
    (owner ? owner.routeId === saved.routeId : hostRoutes?.has(saved.routeId));

  // Persist only confirmed placement and layout, never a title. A
  // restored label may arrive before the grant and the matching Tet home.
  if (live && !hidden) {
    if (!saved || saved.account !== view.account || saved.home !== catalog?.account ||
        saved.spaceId !== placement || saved.routeId !== owner.routeId) {
      view.lastPlacement = { account: view.account, home: catalog?.account, spaceId: placement, routeId: owner.routeId };
    }
    delete view.offlineLabel;
  } else if (denied || (!catalogPending && (unverified || differentAccount || (catalog === null && bound)))) {
    delete view.lastPlacement;
    delete view.offlineLabel;
  } else if (view.threadTab?.kind !== "tasks" && view.lastPlacement && tab.label && !placeholderLabels.has(tab.label.trim())) {
    view.offlineLabel ||= tab.label;
  }
  const ended = item ? (item.kind === "agent" && !item.live) || undefined : view.endedAgent;
  if (view.lastPlacement !== saved || !!view.catalogBound !== bound || view.endedAgent !== ended) {
    view.catalogBound = bound || undefined;
    view.endedAgent = ended;
    saveView(tab, view);
  }
  return { space, hidden: hidden || (!live && !offline), offline };
}

function mark(tab) {
  const view = viewFor(tab);
  if (!view) {
    return;
  }
  if (!views.has(tab)) {
    remember(tab, view);
    return;
  }
  const thread = threadFor(view);
  const owner = ownerOf(view);
  tab.linkedBrowser.toggleAttribute("nostreka-new-thread",
    !view.mode && !view.threadId && !view.threadTab && !view.sending && !view.sealedPending &&
    !view.attachmentId && !view.item && !view.fileRef && !view.originRef);
  const item = view.threadTab && threadTabDescriptor(view);
  if (view.mode === "browser") return markThreadTab(tab, view, owner, item, false);
  const { space, hidden, offline } = sidebarState(tab, view, owner, thread, item);
  const hostName = owner?.name || computerName(view);
  if (offline && !owner?.offlineTimer && !owner?.setup && !view.attachmentId && !view.mode) {
    tab.setAttribute("nostreka-offline-host", hostName);
  } else tab.removeAttribute("nostreka-offline-host");
  if (view.threadTab) {
    markThreadTab(tab, view, owner, item, hidden, space);
    return;
  }
  if (view.threadId && !view.mode && !view.attachmentId && !tabSnapshots.has(tab)) {
    tab.setAttribute("nostreka-folded", "true");
    tabSnapshots.set(tab, undefined);
  }
  if (tabSnapshots.has(tab) && tabSnapshots.get(tab) !== thread && (thread || owner?.ready || owner?.denied)) {
    tabSnapshots.set(tab, thread);
    if (thread?.tabs?.length) tab.setAttribute("nostreka-has-tabs", thread.tabs.length);
    else tab.removeAttribute("nostreka-has-tabs");
    tab.toggleAttribute("nostreka-tab-attention", !!thread?.tabs?.some(t => t.attention));
    const finished = thread?.tabs?.filter(t => t.kind === "agent" && !t.live).length;
    if (finished) tab.setAttribute("nostreka-finished-count", finished);
    else tab.removeAttribute("nostreka-finished-count");
    if (owner?.ready) scheduleThreadTabs(tab);
  }
  const unread = !!(owner?.ready && !view.attachmentId && thread?.unread);
  tab.toggleAttribute("nostreka-thread", !view.attachmentId && !view.mode);
  // A thread of the caretaker is an ordinary tab once the person opens it.
  tab.toggleAttribute("nostreka-helper", !!(view.threadId && !view.mode && !view.attachmentId &&
    catalog?.hiddenHelpers?.[JSON.stringify([view.environmentId, view.threadId])] === true));
  tab.toggleAttribute("nostreka-pr-attention", !view.mode && !view.attachmentId && !!thread?.pullRequests?.some(pr => pr.attention));
  tab.toggleAttribute("nostreka-unread", unread);
  tab.toggleAttribute("nostreka-pinned", !!thread?.pinned && !view.attachmentId);
  if (view.attachmentId) {
    const file = owner?.byVersion.get(view.attachmentId);
    const offline = !owner?.offlineTimer &&
      (!owner?.ready || (!catalog && needsHome(view)) || (!file && !view.fileRef && !view.item));
    notice(tab, owner, offline);
    if (offline) tab.setAttribute("nostreka-status", "offline");
    else tab.removeAttribute("nostreka-status");
    let title = offline || owner.denied ? t("File", "Plik") : file?.title || view.title || t("File", "Plik");
    if (file?.versions.length > 1)
      title = `v${file.versions.indexOf(view.attachmentId) + 1} · ${title}`;
    if (tab.label !== title && !tab.zenStaticLabel)
      tab.ownerDocument.defaultView.gBrowser._setTabLabel(tab, title, {
        isContentTitle: true,
        _zenChangeLabelFlag: true,
      });
    return;
  }
  if (!owner?.ready) closing.delete(view);
  if ((view.resuming || view.inspecting) && thread && !thread.settledAt && !thread.archivedAt) {
    view.resuming = false;
    view.inspecting = false;
  }
  const state =
    !owner?.ready || missingDraftProject(view, owner)
      ? owner?.offlineTimer ? "" : "offline"
      : view.sending
        ? "running"
        : view.threadId
          ? shownStatus(thread)
          : "";
  notice(tab, owner, state === "offline" && (!viewOrigin || !owner || owner.denied || owner.setup || missingDraftProject(view, owner)));
  if (state) tab.setAttribute("nostreka-status", state);
  else tab.removeAttribute("nostreka-status");
  const open = !hidden && !view.shared && (!space || space.open);
  const commands = !view.sending && !view.mode && !hidden && thread?.backgroundCommands;
  const count = commands && !thread.workState && !thread.activeRunId && !thread.pendingRuntimeRequest &&
    !thread.runningSubagentCount && !thread.holdsCompletion && commands.filter(item => !item.awaited).length;
  commandBadge(tab, count);
  setCloseHeld(tab, keepVisible(tab) && (view.sending || (canSettle(owner, thread) && hasWork(thread))), state,
    !view.sending && thread, open);
  const description = describeThread(tab, state, thread, open, unread,
    state === "offline" && (owner?.setup ||
      (missingDraftProject(view, owner)
        ? t("Folder unavailable", "Folder niedostępny")
        : owner
          ? owner.name + (owner.denied ? t(" · Access denied", " · Brak dostępu") : t(" · Offline. Reconnecting…", " · Offline. Łączę ponownie…"))
          : offline ? hostName + t(" · Offline. Open Fleet to reconnect.", " · Offline. Otwórz Flotę, żeby połączyć ponownie.") : t("Computer unavailable. Open Fleet to pair.", "Komputer niedostępny. Otwórz Flotę, żeby go sparować."))));
  const content = tab.querySelector(".tab-content");
  const group = groupCatalog();
  const groupSpace = !hidden && !view.mode && group?.spaces.length
    ? resolveGroupSpace(space?.id || tabSpaceId(tab, group) || "personal", group)
    : null;
  let marker = content?.querySelector(".nostreka-space");
  if (hidden || view.mode || !content || !groupSpace) {
    marker?.remove();
    tab.removeAttribute("nostreka-space-name");
    tab.removeAttribute("nostreka-space-id");
  } else {
    if (!marker) {
      marker = tab.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "span");
      marker.className = "nostreka-space";
      content.querySelector(".tab-label-container")?.after(marker);
    }
    const label = spaceLabel(groupSpace, t);
    if (marker.textContent !== label) marker.textContent = label;
    if (tab.getAttribute("nostreka-space-name") !== label) tab.setAttribute("nostreka-space-name", label);
    if (tab.getAttribute("nostreka-space-id") !== groupSpace.id) tab.setAttribute("nostreka-space-id", groupSpace.id);
    if (catalog && !catalogPending) lastTabSpace.set(tab, { account: catalog.account, spaceId: groupSpace.id });
  }
  if (hidden || thread?.title || state === "offline" || view.mode === "spaces" || view.originRef || !view.threadId) {
    const source = view.originRef;
    const archive = source && catalog?.history.find(row => row.ref.source === source.source &&
      row.ref.threadId === source.threadId && row.ref.environmentId === source.environmentId);
    let title = thread?.title || (view.mode === "space" ? view.pathTitle || view.title || spaceName(view) : view.mode === "spaces" ? view.pathTitle || "Spaces" :
      source ? archive?.title || t("History", "Historia") : t("New thread", "Nowy wątek"));
    if (view.mode === "tet") title = "Tet";
    else if (view.threadId && !thread?.title && view.offlineLabel) title = view.offlineLabel;
    else if (!thread && !view.mode && view.sealedDraft) title = t("Draft · ", "Szkic · ") + hostName;
    if (hidden) title = state === "offline" ? t("Unavailable", "Niedostępne") : description ||
      t("Finished", "Zakończone");
    if (tab.label !== title && (!tab.zenStaticLabel || hidden)) {
      tab.ownerDocument.defaultView.gBrowser._setTabLabel(tab, title, {
        isContentTitle: true,
        _zenChangeLabelFlag: true,
      });
    }
  }
  syncTabTooltip(tab);
  if (tab.hasAttribute("nostreka-helper")) {
    tab.setAttribute("aria-label", t("Tet’s helper: ", "Pomocnik Teta: ") + tab.label);
  } else tab.removeAttribute("aria-label");
}

function bound(browser) {
  const win = browser?.ownerDocument.defaultView;
  if (!windows.has(win)) return null;
  const tab = win.gBrowser.getTabForBrowser(browser);
  const view = tab && !tab.closing ? viewFor(tab) : panelViews.get(browser);
  return view && { win, tab, browser, view };
}

function authorized(context, principal, owner) {
  if (!viewOrigin || !context || context !== context.top || principal?.originNoSuffix !== viewOrigin ||
      principal.originAttributes.privateBrowsingId) return false;
  const current = context.currentWindowGlobal;
  if (!current?.documentPrincipal.equals(principal)) return false;
  const item = bound(context.embedderElement);
  if (!item || !owner || ownerOf(item.view) !== owner || owner.denied) return false;
  return !!item.view.id && current.documentURI.specIgnoringRef === page(item.view);
}

export function hostLabel(browser, uri) {
  if (uri?.specIgnoringRef === settingsURL) return browser.contentTitle || null;
  const item = bound(browser);
  if (!item) return null;
  const { view } = item;
  const owner = ownerOf(view);
  if (uri?.spec === placeholder) return view.attachmentId ? t("File", "Plik") : t("Thread", "Wątek");
  const current = browser.browsingContext?.currentWindowGlobal;
  if (!current || !uri?.equals(current.documentURI) ||
      !authorized(browser.browsingContext, current.documentPrincipal, owner)) return null;
  if (view.threadTab?.kind === "tasks") return spaceAddress(view.threadTab.spaceId);
  if (view.mode === "browser") return remoteTabLabel(view);
  if (view.path?.length) return view.path.join(" › ");
  if (view.mode === "space") return spaceName(view);
  return view.attachmentId ? t("Files · ", "Pliki · ") + owner.name : view.mode === "spaces" ? "Spaces" : owner?.name;
}

function updateAddress(win) {
  const browser = win.gBrowser.selectedBrowser;
  const box = win.gURLBar.inputField.parentElement;
  const label = hostLabel(browser, browser.currentURI);
  if (label) {
    box.setAttribute("nostreka-address", label);
  } else {
    box.removeAttribute("nostreka-address");
  }
}

function release(view) {
  if (!view?.id) return;
  if (view.helperBrowser) closeHelper(view);
  view.draftCheck?.reject(new Error("View closed"));
  view.management?.close();
  // The page can no longer send the answer it offers to take back.
  const { heldAnswer } = view, entry = sessions.get(view.id);
  delete view.heldAnswer;
  const sent = entry && heldAnswer && handle(entry, heldAnswer.method, heldAnswer.params).catch(unavailable);
  const { id } = view, close = () => broker("close", { id }).catch(() => {});
  // Closing the view stops what is still on its way.
  if (sessions.delete(id)) sent ? sent.then(close) : close();
}

function valid(entry) {
  if (!entry || sessions.get(entry.view.id) !== entry ||
      entry.browser.browsingContext?.currentWindowGlobal !== entry.document) return false;
  return authorized(entry.context.browsingContext, entry.context.principal, ownerOf(entry.view));
}

function rootEntry(entry) {
  while (entry.view.tetParent) entry = entry.view.tetParent;
  return entry;
}

function inFront(entry) {
  if (entry.win.document.hidden || entry.view.helperBrowser) return false;
  const { win, tab, browser } = rootEntry(entry);
  return tab ? tab === win.gBrowser.selectedTab : !browser.parentNode.hidden;
}

function push(entry, event) {
  if (!valid(entry)) return;
  if (entry.view.threadTab && !threadTabDescriptor(entry.view)) return;
  if (event.state) {
    const attached = entry.browserTab;
    decorateState(entry, event.state);
    if (attached && !event.state.threadTab) return refreshThreadTab(entry.win, entry.tab);
  }
  bridge.send({ event }, entry.context);
}

function draftHosts({ view, tab }) {
  if (!tab || view.mode || view.threadId || view.threadTab || view.originRef || view.attachmentId || view.sealedPending) return;
  return allHosts().filter(h => !h.denied && h.environmentId)
    .map(({ environmentId, name, ready, offlineTimer }) => ({ environmentId, name, ready, quiet: !!offlineTimer }));
}

const localDocument = /\.(?:pdf|docx?|xlsx?|pptx?|od[pts]|png|jpe?g|gif|webp|avif|heic|bmp|mp[34]|mov|webm|wav|m4a|ogg|zip)$/i;

function decorateState(entry, state) {
  const { view } = entry;
  if (view.mode === "browser") {
    const descriptor = threadTabDescriptor(view);
    state.threadTab = descriptor && { ...descriptor, title: t("Remote tab", "Zdalna karta") };
    state.threadTabs = [state.threadTab];
    const target = remotePageTarget(pageOf(view));
    state.relatedThread = !!target.thread && !target.hidden;
    state.host = target.personal ? t("Personal tab", "Karta osobista") : t("Remote tab", "Zdalna karta");
    entry.browserState = state;
    return;
  }
  if (view.threadTab?.kind === "tasks") return;
  if (view.mode === "space") {
    Object.assign(state, fieldState(view));
    entry.activity = state.document ? undefined : activity(entry);
    state.activity = entry.activity;
  }
  if (view.tetParent) {
    state.backToTet = !view.parentThreadId;
    state.nativeTabs = false;
  }
  if (view.mode === "tet") {
    view.jobPages = state.threadTabs;
    view.helpers = state.matters?.filter(m => m.thread && !m.added && !m.adopted).map(m => m.thread);
    state.tetPopover = !entry.tab;
    if (!entry.tab) state.tetSplitBlocked = panels.get(entry.win).splitBlocked();
  }
  if (view.threadTab && view.threadTab.kind !== "agent") {
    // The client keeps this page in the view while the new preview catalog
    // is pending. Confirmed expiry or removal ends that exception.
    if (entry.browserTab && !state.threadTabs?.some(t => t.remoteBrowser && t.remoteBrowserState !== "expired" &&
        t.tabId === view.threadTab.tabId))
      delete entry.browserTab;
    state.threadTab = threadTabDescriptor(view);
    state.separateThreadTab = !!view.separateThreadTab;
    return;
  }
  if (state.handoff?.state === "departed") state.draft = publicDraft(view);
  state.localHost = state.environmentId === host.environmentId;
  if (state.localFiles) state.canOpenLocally = localDocument.test(state.document?.name);
  if (state.mode === "thread") {
    const fallback = Services.prefs.getBoolPref(timelinePref(view), false);
    state.timelineDetails = state.threadId ?
      Services.prefs.getBoolPref(timelinePref(view, state.threadId), fallback) : fallback;
    if (view.showCommands && state.backgroundCommands?.length) {
      state.showCommands = true;
      delete view.showCommands;
    }
    entry.work = { mode: state.mode, environmentId: state.environmentId, threadId: state.threadId,
      driver: state.currentModel?.driver, host: state.host, spaceId: state.spaceId,
      projectId: state.projectId, project: state.project };
  }
  state.guidanceAccess = guidanceAccess(view);
  state.draftHosts = draftHosts(entry);
}

Services.obs.addObserver(() => {
  for (const entry of sessions.values()) {
    const hosts = entry.ready && draftHosts(entry);
    if (hosts) push(entry, { type: "draftHosts", hosts });
  }
}, hostsTopic);

// Keep queued edits in the browser process across Settings reloads, never in profile storage.
const queuedGuidance = new Map();
export const guidanceDrafts = {
  getItem: key => queuedGuidance.get(key),
  setItem: (key, value) => queuedGuidance.set(key, value),
  removeItem: key => queuedGuidance.delete(key),
};

function updateGuidanceAccess(_subject, topic, grant) {
  const revoked = topic === guidanceRevokedTopic ? grant || null : undefined;
  if (revoked === null) queuedGuidance.clear();
  else if (revoked) {
    for (const key of queuedGuidance.keys()) {
      const editor = JSON.parse(key.slice("nostreka.guidance.".length))[2];
      if (editor === revoked) queuedGuidance.delete(key);
    }
  }
  for (const entry of sessions.values()) {
    if (entry.ready && (entry.view.mode === "tet" || !entry.view.mode))
      push(entry, { type: "guidanceAccess", access: guidanceAccess(entry.view), revoked });
  }
}
Services.obs.addObserver(updateGuidanceAccess, statusTopic);
Services.obs.addObserver(() => { for (const win of windows) updatePhraseNotice(win); }, statusTopic);
// An empty thread list says whether Connect is still connecting or unreachable.
Services.obs.addObserver(() => {
  for (const win of windows) {
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (view?.mode !== "browser") continue;
      if (!ownerOf(view) && view.id) clearView(view, tab);
      else restore(tab);
    }
    win.dispatchEvent(new win.CustomEvent("NostrekaFilesChanged"));
  }
}, statusTopic);
Services.obs.addObserver(updateGuidanceAccess, guidanceRevokedTopic);

// The popup and full view share Tet's draft. Each helper has a separate recipient.
// Tet's conversations and the field of a Space keep their drafts outside the tab, so closing it loses nothing.
const sharedDraft = view => view.mode === "tet" || view.mode === "space" || !!view.tetParent;

function key(view) {
  return "nostreka.tetDraft." + encodeURIComponent(view.account || "local") + "." +
    encodeURIComponent(view.environmentId || "default") +
    (view.mode === "space" ? ".space." + encodeURIComponent(view.spaceId) : view.threadId ? ".helper." + encodeURIComponent(view.threadId) : ".personal");
}

function persist(entry) {
  const { tab, view } = entry;
  if (!sharedDraft(view)) return remember(tab, view);
  const { sealedDraft, sealedPending } = view;
  const pref = key(view);
  if (sealedDraft || sealedPending) Services.prefs.setStringPref(pref, JSON.stringify({ sealedDraft, sealedPending }));
  else Services.prefs.clearUserPref(pref);
  for (const other of sessions.values()) {
    if (other.view === view || !sharedDraft(other.view) || key(other.view) !== pref) continue;
    const changed = other.view.sealedDraft !== sealedDraft;
    Object.assign(other.view, { sealedDraft, sealedPending });
    if (changed && view.mode === "tet" && sealedDraft && other.view.spaceId !== view.spaceId) {
      other.view.spaceId = view.spaceId;
      void ready(other).then(state => push(other, { type: "state", state })).catch(() => {});
    }
    if (changed) push(other, { type: "draft", draft: publicDraft(view) });
  }
}

function loadTetDraft(view) {
  const saved = JSON.parse(Services.prefs.getStringPref(key(view), "{}"));
  view.sealedDraft = saved.sealedDraft;
  view.sealedPending = saved.sealedPending;
  if (view.mode === "tet") view.spaceId = draft(view).tetSpaceId ?? view.spaceId;
}

function draft(view) {
  return view.sealedDraft ? readLocal(view.sealedDraft) : { text: "" };
}

// The text of a Space's page and its pending message belong to the Space, not to a tab. All its windows share them.
const spaceField = ({ account, environmentId, spaceId }) => ({ mode: "space", account, environmentId, spaceId });
// Texts on their way to a computer, and what the last check of an unconfirmed one could see.
const sendingFields = new Map();
const checkedFields = new Map();

function fieldPending(field) {
  loadTetDraft(field);
  return field.sealedPending && readLocal(field.sealedPending);
}

function fieldState(view) {
  const pending = view.sealedPending && readLocal(view.sealedPending);
  const text = sendingFields.get(key(view));
  return { sending: text === undefined ? !!pending && !pending.unconfirmed && !pending.edited : draft(view).text.trim() === text,
    unconfirmed: !!pending?.unconfirmed };
}

function showField(field) {
  for (const entry of sessions.values()) {
    if (entry.ready && entry.view.mode === "space" && key(entry.view) === key(field)) push(entry, { type: "field", ...fieldState(entry.view) });
  }
}

function saveField(field, { pending, clear }) {
  loadTetDraft(field);
  if (pending !== undefined) field.sealedPending = pending ? protectLocal(pending) : undefined;
  if (clear) field.sealedDraft = undefined;
  persist({ view: field });
  showField(field);
}

// What the client reports about a text on its way, as `native` keeps it for a composer.
function keepStart({ field, text, ...starter }, { action, pending, recovered, clearDraft }) {
  const stored = fieldPending(field);
  if (action === "checkpoint") {
    // Another window may already hold the next text.
    saveField(field, { pending: draft(field).text.trim() === text ? pending : { ...pending, edited: true } });
  } else if (action === "ack" && stored && stored.commandId === (recovered ?? starter.commandId)) {
    saveField(field, { pending: null, clear: clearDraft && !stored.edited });
  }
}

function publicDraft(view) {
  const { text, quote, reply, source, files, point, spaceId } = draft(view);
  return { text, quote, reply, source, point, spaceId, files: files?.map(({ id, name, mime, missing, version, size, revision }) =>
    ({ id, name, mime, missing, version, size, revision })) };
}

const chosenRevision = ({ itemId, revisionId, spaceId, collection, path, version }) => ({ itemId, revisionId, spaceId, collection, path, version });

function edited(old, params, sending = false) {
  const files = (params.files || []).map(({ id, name, revision }) => {
    const file = old.files?.find(item => item.id === id);
    // Library drafts carry only public identifiers. Resolve access and bytes at send time.
    if (!file && !sending && revision && typeof name === "string" && typeof id === "string") {
      return { id, name, mime: "application/octet-stream", revision: chosenRevision(revision) };
    }
    if (!file) throw new Error("Unrecognized attachment");
    return file;
  });
  const result = { text: String(params.text || ""), files, point: params.point, reply: params.reply, choice: old.choice,
    runtimeMode: old.runtimeMode };
  if (params.quote) result.quote = String(params.quote);
  if (params.source && params.source === old.source) result.source = old.source;
  if (!sending && !params.source && old.source && params.quote) result.source = old.source;
  return result;
}

// A drop or clipboard image grants bytes, never a path. Keep its sealed data
// out of SessionStore and out of the draft rewritten on every keystroke.
const storage = PathUtils.join(PathUtils.profileDir, "nostreka-drafts");
const storedPath = id => PathUtils.join(storage, id);

// The loopback origin changes at startup. Keep Space drafts in the same
// encrypted profile storage as attachments, independent of the tab lifetime.
let fileDraftIO = Promise.resolve();
async function fileDraftPath(view, name, tab) {
  const scope = [view.account, view.environmentId, view.spaceId, name];
  if (tab) scope.push(tab);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(scope)));
  return storedPath("space-" + ChromeUtils.base64URLEncode(digest, { pad: false }));
}

async function fileDraft(view, value) {
  const { name, revisionId } = readLocal(view.sealedDocument);
  if (!name || revisionId) throw new Error("No current file");
  const path = await fileDraftPath(view, name, view.fileTab);
  if (value === undefined) {
    if (!(await IOUtils.exists(path))) {
      const legacy = await fileDraftPath(view, name);
      if (!(await IOUtils.exists(legacy))) return null;
      await IOUtils.move(legacy, path, { noOverwrite: true });
    }
    return readLocal(await IOUtils.readUTF8(path));
  }
  if (value === null) return IOUtils.remove(path, { ignoreAbsent: true });
  await IOUtils.makeDirectory(storage, { permissions: 0o700 });
  await IOUtils.writeUTF8(path, protectLocal(value), { tmpPath: path + ".tmp" });
}

function discardFiles(files, keep = []) {
  for (const file of files || []) {
    if (file.stored && !keep.some(f => f.id === file.id))
      IOUtils.remove(storedPath(file.id), { ignoreAbsent: true }).catch(() => {});
  }
}

async function sweepDrafts() {
  if (SessionStore.canRestoreLastSession || !(await IOUtils.exists(storage))) return;
  const cutoff = Date.now() - 5 * 60 * 1000;
  const spaceCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const candidates = new Set();
  for (const path of await IOUtils.getChildren(storage)) {
    const name = PathUtils.filename(path);
    const space = /^space-[a-zA-Z0-9_-]{43}$/.test(name);
    if (!space && !/^[a-f0-9-]{36}$/i.test(name)) continue;
    const info = await IOUtils.stat(path);
    if (info.type === "regular" && info.lastModified < (space ? spaceCutoff : cutoff)) candidates.add(path);
  }
  if (!candidates.size || !windows.size) return;
  const token = Cc["@mozilla.org/security/internalkeytoken;1"].createInstance(Ci.nsIPKCS11Token);
  if (token.hasPassword && !token.isLoggedIn) return;
  // Finish reading every reference before deleting anything. A locked profile
  // or incomplete session state must leave the entire directory intact.
  const protectedPaths = [];
  function keep(saved) {
    if (!saved) return;
    const view = JSON.parse(saved);
    if (view.sealedDocument) {
      const { name, revisionId } = readLocal(view.sealedDocument);
      if (name && !revisionId) {
        protectedPaths.push(fileDraftPath(view, name));
        if (view.fileTab) protectedPaths.push(fileDraftPath(view, name, view.fileTab));
      }
    }
    for (const file of draft(view).files ?? []) {
      if (file.stored) candidates.delete(storedPath(file.id));
    }
  }
  for (const win of SessionStore.getWindows({ private: false })) {
    for (const tab of win.gZenWorkspaces.allStoredTabs) keep(SessionStore.getCustomTabValue(tab, sessionKey));
    for (const { state } of SessionStore.getClosedTabDataForWindow(win)) keep(state.extData?.[sessionKey]);
  }
  for (const group of SessionStore.getSavedTabGroups()) {
    for (const { state } of group.tabs) keep(state.extData?.[sessionKey]);
  }
  for (const win of SessionStore.getClosedWindowData()) {
    for (const tab of win.tabs) keep(tab.extData?.[sessionKey]);
  }
  for (const { state } of SessionStore.getClosedTabDataFromClosedWindows()) keep(state.extData?.[sessionKey]);
  for (const pref of Services.prefs.getChildList("nostreka.tetDraft.")) keep(Services.prefs.getStringPref(pref));
  for (const path of await Promise.all(protectedPaths)) candidates.delete(path);
  for (const path of candidates) await IOUtils.remove(path, { ignoreAbsent: true });
}

async function selectedFile(file) {
  if (!file.stored) return file;
  const base64 = readLocal(await IOUtils.readUTF8(storedPath(file.id)));
  return { name: file.name, mime: file.mime, base64 };
}

function saveDraft(entry, next, replace = false, before = draft(entry.view)) {
  const { view } = entry;
  if (view.sealedPending && !view.sending) {
    const pending = readLocal(view.sealedPending);
    if (!pending.edited) view.sealedPending = protectLocal({ ...pending, edited: true });
  }
  if (view.mode === "tet") next = { ...next, tetSpaceId: spaceOf(view) };
  view.sealedDraft = next.text || next.files?.length || next.source || next.quote || next.reply || next.point || next.choice || next.runtimeMode
    ? protectLocal(next) : undefined;
  persist(entry);
  discardFiles(before.files, next.files);
  if (replace) push(entry, { type: "draft", draft: publicDraft(view) });
}

async function native(frame) {
  const entry = sessions.get(frame.id);
  const starter = !entry && offScreenViews.get(frame.id);
  if (starter) {
    if (frame.ref) starter.ref = frame.ref;
    if (frame.action === "checkpoint") starter.commandId = frame.pending.commandId;
    if (starter.field) keepStart(starter, frame);
    return true;
  }
  if (!entry && frame.action === "placement" && tempMoveViews.has(frame.id)) {
    const tab = tempMoveViews.get(frame.id);
    const view = tab?.isConnected && !tab.closing ? viewFor(tab) : null;
    if (view) {
      view.spaceId = frame.spaceId;
      saveView(tab, view);
      mark(tab);
    }
    return true;
  }
  if (!valid(entry)) throw new Error("View changed");
  const { view } = entry;
  if (view.threadTab && view.threadTab.kind !== "agent") throw new Error("Read-only thread tab");
  if (frame.action === "checkpoint") {
    view.sealedPending = protectLocal(frame.pending);
    view.sending = frame.pending.kind === "work" ? true : frame.pending.ref?.threadId || true;
  } else if (frame.action === "ack") {
    if (frame.recovered) {
      const pending = view.sealedPending && readLocal(view.sealedPending);
      if (pending?.commandId !== frame.recovered) throw new Error("Send changed");
      if (pending.edited) frame.clearDraft = false;
    } else if ((view.mode === "tet" || view.tetParent) && entry.submitting?.draft !== view.sealedDraft) {
      // The other composer may already hold the next message.
      frame.clearDraft = false;
    }
    if (frame.ref && !view.threadTab && view.mode !== "tet") {
      view.inspecting = false;
      view.threadId = frame.ref.threadId;
      view.environmentId = frame.ref.environmentId;
      if (!frame.recovered && entry.tab) claimBrowser(entry.tab);
    }
    view.sealedPending = undefined;
    delete view.sending;
    if (frame.clearDraft) {
      const { choice, files } = draft(view);
      discardFiles(files);
      view.sealedDraft = choice ? protectLocal({ text: "", choice }) : undefined;
      if (frame.recovered) push(entry, { type: "draft", draft: publicDraft(view) });
    }
  } else if (frame.action === "placement") {
    view.spaceId = frame.spaceId;
    if (entry.tab) mark(entry.tab);
  } else throw new Error("Unexpected native action");
  persist(entry);
  return true;
}

function event(frame) {
  if (frame.event === "browserChanged") {
    for (const win of windows) win.dispatchEvent(new win.CustomEvent("NostrekaBrowserChanged"));
    return;
  }
  if (frame.event === "unsent") {
    // The message comes back to the message box of its thread, so the thread needs a tab. Tet always has a place of its own.
    const owner = frame.mode === "thread" && hostFor(frame.environmentId), thread = owner?.threads.get(frame.threadId);
    const win = [...windows].find(w => !w.closed);
    if (win && thread && ![...windows].some(w => openTabFor(w, owner, thread.id))) openView(win, threadView(owner, thread), true);
    return;
  }
  if (frame.event === "view" && frame.update.state && !frame.update.state.loading) offScreenViews.get(frame.id)?.loaded();
  const entry = sessions.get(frame.id);
  if (!entry) return;
  if (frame.event === "view") {
    if (frame.update.type === "clear") clearView(entry.view, entry.tab, frame.update.keepDraft);
    else push(entry, frame.update);
  }
  if (frame.event === "finished") {
    delete entry.view.sending;
    if (entry.tab) mark(entry.tab);
  }
}

function load(browser, view) {
  // Saved threads arrive before the bridge listens. Loading then would lose the page's first request.
  if (!viewOrigin || bridgeOrigin !== viewOrigin || !browser?.isConnected) return;
  if (view.helperBrowser) load(view.helperBrowser, panelViews.get(view.helperBrowser));
  const url = page(view);
  if (browser.currentURI?.specIgnoringRef === url) return setBrowserSurface(browser, view);
  if (view.loading === url) return;
  view.loading = url;
  if (!view.attachmentId && !view.mode && view.threadId) {
    const owner = ownerOf(view);
    if (owner && !owner.denied && owner.environmentId) {
      broker("warm", { environmentId: owner.environmentId, threadId: view.threadId, focusId: view.focusId }).catch(() => {});
    }
  }
  browser.loadURI(Services.io.newURI(url), {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}

function timelinePref(view, threadId) {
  return threadId ? modelPref(view, "timelineDetails") + "." + encodeURIComponent(threadId) :
    "nostreka.timelineDetails." + encodeURIComponent(view.account || "local");
}

function managementPanel(owner, view) {
  const id = sync.services.find(r => r.id === owner.routeId && !r.pending)?.host;
  const route = id && sync.services.find(r => r.service === "manage" && r.host === id && r.device === sync.fleet?.recipient && !r.pending);
  if (owner.routeId ? !route : owner !== host) throw new Error("Management unavailable");
  const panel = sharedPanel(route?.id, () => { if (view.management === panel) delete view.management; });
  return panel;
}

function modelPref(view, name) {
  return "nostreka." + name + "." + encodeURIComponent(view.account || "local") + "." +
    encodeURIComponent(view.environmentId);
}

function ready(entry) {
  const { view } = entry;
  const owner = ownerOf(view);
  if (!owner || owner.denied) throw new Error("Host unavailable");
  const { id, threadId, mode, projectId, originRef, focusId, section, query, item, all, show } = view;
  if (mode === "browser") {
    return broker("open", { id, mode, routeId: owner.id, page: pageOf(view) }).then(state => {
      if (!valid(entry)) throw new Error("This view changed");
      decorateState(entry, state);
      return state;
    });
  }
  const environmentId = view.environmentId = owner.environmentId;
  if (sharedDraft(view)) loadTetDraft(view);
  const spaceId = spaceOf(view);
  const threadTab = view.threadTab && threadTabDescriptor(view);
  if (view.threadTab && !threadTab) throw new Error("Thread tab unavailable");
  if (threadTab?.kind === "tasks") {
    return broker("open", { id, environmentId: homeHost().environmentId, mode: "space",
      spaceId: threadTab.spaceId, section: { threads: threadTab.threads } }).then(state => {
      if (!valid(entry) || !threadTabDescriptor(view)) throw new Error("This view changed");
      return state;
    });
  }
  if (threadTab && threadTab.kind !== "agent") {
    return broker("open", { id, environmentId, threadId: view.parentThreadId, spaceId, threadTab }).then(state => {
      if (!valid(entry) || !threadTabDescriptor(view)) throw new Error("This view changed");
      decorateState(entry, state);
      return state;
    });
  }
  if (view.attachmentId) {
    const ref = view.fileRef || owner.byVersion.get(view.attachmentId)?.refs.find(row => row.fileId === view.attachmentId);
    if (!ref && !item) throw new Error("File not found");
    return broker("file", { ref, item, spaceId }).then(file => {
      if (!valid(entry)) throw new Error("This file changed");
      if (entry.tab && file.name) {
        view.title = file.name;
        mark(entry.tab);
      }
      return file;
    });
  }
  const position = view.sealedDocument && readLocal(view.sealedDocument);
  if (position) view.title = position.name;
  if (!sharedDraft(view) && threadId && !view.sealedDraft && !view.sealedPending &&
      catalog?.hiddenHelpers?.[JSON.stringify([environmentId, threadId])] === false) {
    // Add to chats can happen while this device is offline. Move the draft on first open.
    loadTetDraft(view);
    if (view.sealedDraft || view.sealedPending) {
      saveView(entry.tab, view);
      Services.prefs.clearUserPref(key(view));
    }
  }
  const pending = view.sealedPending && readLocal(view.sealedPending);
  return broker("open", { id, environmentId, threadId: threadTab?.childId ?? threadId,
    parentThreadId: view.parentThreadId, mode, spaceId, spaceProjectId: view.spaceProjectId, projectId,
    chatModes: JSON.parse(Services.prefs.getStringPref(modelPref(view, "chatModes"), "{}")),
    autoTiers: JSON.parse(Services.prefs.getStringPref(modelPref(view, "autoTiers"), "{}")),
    pending: mode === "space" ? undefined : pending, choice: draft(view).choice ?? null, runtimeMode: draft(view).runtimeMode, originRef, focusId, section: position || section, query, all, show }).then(state => {
    if (!valid(entry) || (threadTab && !threadTabDescriptor(view))) throw new Error("This view changed");
    delete view.focusId;
    if (view.show === show) delete view.show;
    decorateState(entry, state);
    if (mode === "space" && pending) void recoverField(entry.win, view);
    return { ...state, draft: publicDraft(view) };
  });
}

async function attach(entry) {
  const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
  picker.init(entry.win.browsingContext, t("Attach files", "Załącz pliki"), Ci.nsIFilePicker.modeOpenMultiple);
  const selected = await new Promise(resolve => picker.open(resolve));
  if (selected !== Ci.nsIFilePicker.returnOK || !valid(entry)) return;
  const next = draft(entry.view);
  for (const file of picker.files) {
    file.normalize();
    let mime = "application/octet-stream";
    try { mime = Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService).getTypeFromFile(file); } catch {}
    (next.files ??= []).push({ id: uuid(), name: file.leafName, path: file.path, size: file.fileSize,
      modified: file.lastModifiedTime, mime });
  }
  saveDraft(entry, next, true);
}

const occupied = next => next.text || next.files?.length || next.quote || next.reply || next.source || next.point;

async function storeFile({ name, mime, base64 }, id = uuid()) {
  await IOUtils.makeDirectory(storage, { permissions: 0o700 });
  await IOUtils.writeUTF8(storedPath(id), protectLocal(base64), { mode: "create" });
  const size = base64.length * 3 / 4 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
  return { id, name, mime, size, stored: true };
}

// A message that waits for a connection, or came back, returns to the empty draft. The client drops it only then.
async function takeWaiting(entry, id) {
  const { view } = entry;
  const call = method => broker("call", { id: view.id, method, params: { id } });
  if (view.sending || occupied(draft(view))) return false;
  const { files, tried, ...message } = await call("takeWaiting");
  const added = [];
  for (const file of files) added.push(file.base64 === undefined ? { id: uuid(), ...file } : await storeFile(file));
  const { choice, runtimeMode, ...next } = draft(view);
  if (!valid(entry) || view.sending || occupied(next)) {
    discardFiles(added);
    return false;
  }
  saveDraft(entry, { ...message, text: String(message.text ?? ""), files: added, choice, runtimeMode }, true);
  await call("dropWaiting");
  return true;
}

async function attachFiles(entry, files, restore, current = () => valid(entry)) {
  const added = [];
  try {
    if (entry.view.sending || files.length > 100) throw new Error();
    for (const { name, mime, base64 } of files) {
      if (typeof name !== "string" || !name || /[\\/\p{Cc}]/u.test(name) || typeof mime !== "string" ||
          typeof base64 !== "string" || base64.length > 69905068 || !current()) throw new Error();
      added.push(await storeFile({ name, mime, base64 }));
    }
    if (!current() || entry.view.sending) throw new Error();
    const next = draft(entry.view);
    if (restore) {
      if (occupied(next)) {
        discardFiles(added);
        return false;
      }
      next.text = String(restore.text ?? "");
      next.reply = restore.reply;
      next.quote = restore.quote;
      next.source = restore.source;
      next.point = restore.point;
    }
    (next.files ??= []).push(...added);
    saveDraft(entry, next, true);
    return true;
  } catch {
    discardFiles(added);
    throw Object.assign(new Error(t("Couldn’t attach these files. Choose them again.", "Nie udało się załączyć tych plików. Wybierz je ponownie.")), { userSafe: true });
  }
}

async function attachPage(entry) {
  const browser = entry.win.gBrowser.selectedBrowser;
  const uri = browser.currentURI;
  if (!["http", "https"].includes(uri.scheme) || uri.userPass || bound(browser)) {
    throw Object.assign(new Error(t("Choose an ordinary web page to share.", "Wybierz zwykłą stronę internetową.")), { userSafe: true });
  }
  const current = browser.browsingContext.currentWindowGlobal;
  const quote = await current.getActor("NostrekaPage").sendQuery("ShareText");
  if (!valid(entry) || current !== browser.browsingContext.currentWindowGlobal) return;
  const next = draft(entry.view);
  next.quote = quote;
  const url = new URL(uri.spec);
  next.source = url.origin + url.pathname;
  saveDraft(entry, next, true);
}

async function handle(entry, method, params, current = () => valid(entry)) {
  const { win, view, tab } = entry;
  const owner = ownerOf(view);
  const tet = panels.get(win);
  const { id } = view;
  const call = (action, data) => broker("call", { id, method: action, params: data });
  if (method === "ready") return ready(entry);
  const separate = params?.separate === true;
  if (method === "place" && ["space", "spaces"].includes(view.mode)) {
    // Where the person is on the page, for the address and the name of its tab. Kept in memory only.
    view.path = params.path.map(String);
    view.pathTitle = params.title && String(params.title);
    view.inner = params.inner === true;
    if (tab) { mark(tab); if (tab.selected) updateAddress(win); }
    return;
  }
  if (view.mode === "space" || view.threadTab?.kind === "tasks") {
    const spaceId = view.threadTab?.spaceId ?? view.spaceId;
    if (method === "answerTask" || method === "answerThread") delete view.heldAnswer;
    if (view.threadTab && !threadTabDescriptor(view)) throw new Error("Task unavailable");
    if (method === "openSpaces") return openSpaces(win, spaceId, params.section, undefined, separate);
    if (method === "spaceStorageStatus" || method === "recreateSpaceFolder") return call(method, params);
    if (method === "taskThreads") return taskThreads(view.all ? allSpaces : spaceId, params.ids);
    if (method === "openTaskThread") {
      const match = taskThreads(view.all ? allSpaces : spaceId, [params.threadId]).find(t => t.environmentId === params.environmentId);
      if (!match) throw new Error("Thread unavailable");
      return openLinkedThread(win, hostFor(match.environmentId), match.threadId, match.parentThreadId);
    }
    if (method === "spaceFileDraft" && view.mode === "space" && listedSpace(spaceId)) {
      const result = fileDraftIO.then(() => fileDraft(view, params.value));
      fileDraftIO = result.catch(() => {});
      return result;
    }
    if (method === "openSpaceFile" && view.mode === "space") {
      // Only open known document/media formats at a path resolved by the local owner socket.
      const path = await call("localSpaceFile", {});
      if (!current() || !localDocument.test(path))
        throw new Error("Unsupported local file");
      const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      file.initWithPath(path);
      if (!file.isFile() || file.isSymlink() || file.isExecutable()) throw new Error("Unsupported local file");
      file.launch();
      return;
    }
    if (method === "fileLayout") {
      if (["list", "compact", "grid"].includes(params.value)) Services.prefs.setStringPref("nostreka.fileLayout", params.value);
      return Services.prefs.getStringPref("nostreka.fileLayout", "list");
    }
    // Several files go to one folder. The page never learns its path. Trying the rest again keeps the folder.
    if (method === "chooseDownloadFolder" && view.mode === "space") {
      if (params.again && view.downloadFolder) return true;
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      picker.init(win.browsingContext, pl ? "Wybierz folder na pliki" : "Choose a folder for the files", Ci.nsIFilePicker.modeGetFolder);
      const result = await new Promise(resolve => picker.open(resolve));
      if (!current() || result !== Ci.nsIFilePicker.returnOK) return false;
      view.downloadFolder = picker.file.path;
      return true;
    }
    if (view.mode === "space" && (method === "downloadSavedFile" || method === "downloadSpaceFile" && params.chosen)) {
      if (!view.downloadFolder) throw new Error("Choose a folder first");
      const saved = method === "downloadSavedFile";
      const file = saved ? { id: params.id, versionId: params.versionId, name: String(params.name).split("/").at(-1) } :
        await call("spaceFilesStat", { path: params.path });
      if (!current()) return;
      if (!saved && (file.kind !== "file" || file.revisionId !== params.revisionId))
        throw Object.assign(new Error(pl ? "Plik się zmienił. Odśwież widok." : "File changed. Refresh the view."), { userSafe: true, status: 409 });
      return broker(method, { id, file, destination: PathUtils.join(view.downloadFolder, file.name), beside: true });
    }
    if (method === "downloadSpaceFile" || method === "downloadSpaceText") {
      const local = method === "downloadSpaceText";
      const file = local ? { name: params.path.split("/").at(-1), text: params.text }
        : await call("spaceFilesStat", { path: params.path });
      if (!current()) return;
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      if (!local && (file.kind !== "file" || file.revisionId !== params.revisionId))
        throw Object.assign(new Error(pl ? "Plik się zmienił. Odśwież widok." : "File changed. Refresh the view."), { userSafe: true, status: 409 });
      picker.init(win.browsingContext, pl ? "Zapisz plik" : "Save file", Ci.nsIFilePicker.modeSave);
      picker.defaultString = file.name;
      const result = await new Promise(resolve => picker.open(resolve));
      if (!current() || ![Ci.nsIFilePicker.returnOK, Ci.nsIFilePicker.returnReplace].includes(result)) return;
      // Only the native picker supplies a filesystem destination to the broker.
      return broker(method, { id, file, destination: picker.file.path, replace: result === Ci.nsIFilePicker.returnReplace });
    }
    // The home named the source of the task shown here, which can be in another project.
    if (method === "projectTasks" && view.threadTab) {
      const task = await call(method, params);
      view.taskSource = task?.source;
      return task;
    }
    if (method.startsWith("spaceFiles") || ["library", "previewSaved", "savedChunk", "fileSearch", "messageFiles", "fileHistory", "separateFile", "mergeFiles", "chooseFileVersion", "restoreFileVersion", "undoFileCorrection", "deletedFiles", "deleteFile", "restoreFile", "purgeFile", "copyFile", "fileCopies", "useFileCopy", "spaceTasks", "spaceDocuments", "spaceTopics", "editSpaceTopics", "spaceDecisions", "documentDecisions", "projectTasks", "projectDocuments", "resolveTaskProposal", "documentLinks", "citedSource", "taskBoard", "createTask", "changeTasks", "answerTask", "caretaker", "delivery", "frictionReports"].includes(method))
      return call(method, params);
    if (method === "openFileSource" && view.mode === "space") {
      const { ref } = params, contact = ref?.source === "tet" || isContactThread(ref, ref?.threadId);
      const target = await broker("resolve", { ref, spaceId: contact ? "personal" : spaceId, contact });
      if (current()) await openReference(win, target, separate);
      return;
    }
    if (method === "askFiles" && view.mode === "space") {
      const files = params.files.map(({ id, name, revision }) => ({ id: String(id), name: String(name), mime: "application/octet-stream",
        revision: chosenRevision(revision) }));
      return void await openDraft(win, "", { files }, listedSpace(params.spaceId) ? params.spaceId : spaceId, undefined, params.spaceProjectId);
    }
    if (method === "openTet" && view.mode === "space") {
      const target = params.spaceId && listedSpace(params.spaceId) ? params.spaceId : spaceId;
      return openTet(win, target, params.threadId ? { threadId: params.threadId } : undefined);
    }
    // The page of a Space links to its projects.
    const { taskSource: source } = view, { document } = params;
    const opensSource = !!source?.spaceId && params.spaceId === source.spaceId && document?.name === source.name &&
      [undefined, source.revisionId].includes(document.revisionId);
    if (method === "openSpace") return openSpace(win, view.threadTab && !opensSource ? spaceId : params.all ? allSpaces : params.spaceId, params.document, separate, params.show);
    if (method === "holdAnswer") {
      const { answer } = params;
      view.heldAnswer = ["answerTask", "answerThread"].includes(answer?.method) ? answer : undefined;
      return;
    }
    if (method === "draft" && view.mode === "space") {
      saveDraft(entry, { text: String(params.text || ""), spaceId: params.spaceId });
      return showField(view);
    }
    if (method === "startThread" && view.mode === "space") return startThread(win, tab, view, params.text, view.all ? params.spaceId : spaceId, params.spaceProjectId ?? null);
    if (method === "peekThreads" && view.mode === "space") {
      const { environmentId, threadIds } = params;
      const shown = new Set(activity(entry).threads.filter(row => row.environmentId === environmentId).map(row => row.threadId));
      return broker("peekThreads", { environmentId, threadIds: threadIds.filter(id => shown.has(id)) });
    }
    if (method === "openWaiting" && view.mode === "space") {
      const asked = view.all ? params.spaceId : spaceId;
      const row = otherWaiting(waitingInSpaces(win)).find(row => row.key === params.key && holder(row.spaceId) === holder(asked));
      // The question can be gone or another one by now. The conversation says so.
      if (!row && listedSpace(asked) && params.key?.startsWith("tet/")) return openTetRequest(win, asked, jobRequest(params.key), true);
      if (!row?.open) throw new Error("Thread unavailable");
      return void await row.open();
    }
    // An imported chat has no thread on any computer.
    if (method === "openListedThread" && params.originRef && view.mode === "space") {
      const { source, environmentId, threadId } = params.originRef;
      const row = catalog?.history.find(row => row.ref.source === source && row.ref.environmentId === environmentId && row.ref.threadId === threadId);
      if (!listedSpace(row?.spaceId) || (!view.all && holder(row.spaceId) !== holder(spaceId))) throw new Error("Thread unavailable");
      return void await openReference(win, { ref: row.ref, spaceId: row.spaceId }, separate);
    }
    if (["openListedThread", "answerThread", "closeThread"].includes(method) && view.mode === "space") {
      const { environmentId, threadId } = params;
      const listed = listedThreads().find(row => row.environmentId === environmentId && row.threadId === threadId);
      const target = hostFor(environmentId);
      if (!listedSpace(listed?.spaceId) || (!view.all && holder(listed.spaceId) !== holder(spaceId)) || !target) throw new Error("Thread unavailable");
      return listedThread(win, target, threadId, listed.spaceId, method, params);
    }
    if (method === "editSpace" && view.mode === "space") return call(method, params);
    if (method === "createProject" && view.mode === "space") {
      const created = await call(method, params);
      await spaceListed(created.id);
      return created;
    }
    if (!["openLink", "openTask", "openSource"].includes(method)) throw new Error("Unavailable in project view");
  }
  if (view.attachmentId) throw new Error("Inactive file view");
  if (view.threadTab) {
    if (method === "closeThreadTab") {
      win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
      return;
    }
    if (!threadTabDescriptor(view)) throw new Error("This item is unavailable");
    if (view.mode === "browser" && method === "openIntegrationSettings") return openSettings(win, "integrations-signins");
  }
  if (view.threadTab && view.threadTab.kind !== "agent") {
    // Only conversations have a composer.
    switch (method) {
      case "visit": return;
      case "inviteRemoteTab": return inviteRemoteTab(entry, params);
      case "separateThreadTab": {
        if (view.threadTab.kind !== "preview" || typeof params.separate !== "boolean" ||
            await call(method, params) !== true || !current() || !threadTabDescriptor(view)) {
          throw new Error("Preview unavailable");
        }
        placePreview(win, tab, view, params.separate);
        // Ask for fresh state without reopening the view or its media socket.
        await broker("update", { id });
        return true;
      }
      case "openThreadTab": case "openLink": case "openTask": case "openSource": case "threadTabComment":
      case "inspectThread": case "readThreadResource": case "previewFile": case "workDetail": case "waitingRequests": break;
      case "openFile":
        if (!params.ref?.fileId) throw new Error("Missing file");
        break;
      case "threadMediaOpen": case "threadMediaSend": case "threadMediaRead":
      case "threadMediaControl": case "threadMediaClose": case "threadSessionClose": case "threadSessionReopen": case "remoteSignIn":
      case "threadTabOpened": case "openIntegrationSettings":
        if (!["preview", "device"].includes(view.threadTab.kind)) throw new Error("Inactive media");
        break;
      default: throw new Error("Read-only thread tab");
    }
  }
  switch (method) {
    case "remoteSignIn": {
      const { id: viewer, epoch, login, passkey, open, visible, host, ended, hidden, kept } = params;
      return remoteSignIn(win, tab ?? win.gBrowser.selectedTab, { viewer, ended, hidden, login, passkey,
        open: open === true, visible: visible === true, host, kept: kept === true,
        reply: command => call("remoteSignIn", { id: viewer, epoch, command }) });
    }
    case "openThreadTab": return openThreadTab(entry, params);
    case "threadTabComment": return threadTabComment(entry, params);
    case "threadDeviceOpen": {
      const result = await call(method, params);
      if (result?.tab && valid(entry)) view.openingDevice = threadTabKey(result.tab);
      return result;
    }
    case "threadMediaOpen": {
      const page = view.threadTab && threadTabDescriptor(view);
      const attachment = view.mode !== "browser" && page?.remoteBrowser && page.tabId === params.tab?.tabId &&
        { owner, routeId: owner.routeId, threadId: threadFor(view).id, page };
      const result = await call(method, params);
      if (current()) entry.viewerId = result.id;
      // Only a live, verified viewer can outlast the work-host connection.
      // This stays on the document session and never enters SessionStore.
      if (attachment && current()) entry.browserTab = attachment;
      return result;
    }
    case "threadMediaRead": {
      const result = await call(method, params);
      if (view.mode === "browser" && current() && result?.message?.type === "control") {
        const { generation, private: signingIn } = result.message;
        if (typeof generation === "number" && (typeof view.generation !== "number" || generation >= view.generation)) {
          view.generation = generation;
        }
        if (typeof signingIn === "boolean" && Boolean(view.remotePage?.private) !== signingIn) {
          view.remotePage = signingIn
            ? { title: "", origin: "", private: true }
            : remotePageMeta({ ...view.remotePage, private: false });
          if (tab) {
            mark(tab);
            if (win.gBrowser.selectedTab === tab) updateAddress(win);
          }
        }
      }
      return result;
    }
    case "threadMediaSend": case "threadMediaControl": case "threadMediaClose": case "threadSessionClose":
    case "threadSessionReopen": case "threadTabOpened":
      return call(method, params);
    case "visit":
      // Rewinding the read marker also makes the visible transcript report a visit.
      if (view.unreadRunId && view.unreadRunId === threadFor(view)?.latestRunId) return;
      if ((tab || view.tetParent) && inFront(entry)) return call(method, params);
      return;
    case "getGuidance": case "editGuidance": case "undoGuidance": case "resolveGuidanceProposal":
      if (managed || (owner !== host || !host.ready) &&
          !(owner && (homeHost() === host && host.ready || method === "resolveGuidanceProposal" || guidanceAccess(view)?.grant))) break;
      if (params.sharing) break;
      return call(method, params);
    case "openIntegrationSettings":
      // Without an id, the person asked for the sites a remote browser stays signed in to.
      return openSettings(win, params.id ? "integrations" : "integrations-signins", { integrationId: params.id });
    case "openTetSettings":
      return openSettings(win, "tet");
    case "openGuidanceSettings":
      // A thread follows the Rules & Skills of Personal, whichever open Space it is in.
      return openSettings(win, "guidance", { spaceId: view.mode === "tet" ? spaceOf(view) : "personal", work: entry.work });
    case "openDictationSettings":
      if (!owner || (!tab && !view.tetParent)) break;
      return openSettings(win, "dictation", { providerEnvironmentId: owner.environmentId });
    // The first choice of an engine, made where the person wants to speak. The computer checks every method again.
    case "dictationManage": {
      if (!owner || !inFront(entry)) break;
      if (params.close) {
        view.management?.close();
        delete view.management;
        return;
      }
      if (typeof params.method !== "string" || !params.method.startsWith("dictation.")) break;
      view.management ??= managementPanel(owner, view);
      return view.management.request(params.method, params.input);
    }
    case "dictation": {
      const state = await call(method, params);
      if (!valid(entry) || !inFront(entry)) break;
      // This page is part of the browser and the person has just pressed its microphone, so asking again would only
      // name a local address. The permission lasts long enough to open the microphone, and the browser shows it's on.
      if (state.ready) Services.perms.addFromPrincipal(entry.context.principal, "microphone", Services.perms.ALLOW_ACTION,
        Services.perms.EXPIRE_TIME, Date.now() + 15000);
      return { ...state, microphone: Services.prefs.getStringPref("nostreka.microphone", ""),
        told: toldVoices().includes(state.environmentId + ":" + state.engine) };
    }
    // The person has seen which computer and service transcribe for Tet.
    case "dictationTold": {
      const { environmentId, engine } = params;
      if (typeof environmentId !== "string" || typeof engine !== "string") break;
      Services.prefs.setStringPref("nostreka.dictationTold", JSON.stringify([...new Set([...toldVoices(), environmentId + ":" + engine])]));
      return;
    }
    case "openLocalSettings":
      return openSettings(win, "computer");
    case "openProviderSettings":
      if (!owner || (!tab && !view.tetParent)) break;
      return openSettings(win, "providers", { providerEnvironmentId: owner.environmentId });
    case "draft":
      if (!view.sending) {
        const old = draft(view);
        saveDraft(entry, edited(old, params), false, old);
      }
      return;
    case "draftStatus":
      if (view.draftCheck && view.draftCheck.token === params.token) view.draftCheck.resolve({ entry, status: params.status });
      return;
    case "timelineDetails":
      if (typeof params.details !== "boolean" || !entry.work) break;
      if (!params.threadOnly) Services.prefs.setBoolPref(timelinePref(view), params.details);
      if (entry.work.threadId) Services.prefs.setBoolPref(timelinePref(view, entry.work.threadId), params.details);
      return;
    case "modelFavorites": {
      if (!tab && !view.tetParent) break;
      const pref = modelPref(view, "modelFavorites");
      const ids = new Set(JSON.parse(Services.prefs.getStringPref(pref, "[]")));
      if (/^[A-Za-z0-9_-]{43}$/.test(params.id) && typeof params.favorite === "boolean") {
        if (params.favorite) ids.add(params.id);
        else ids.delete(params.id);
        Services.prefs.setStringPref(pref, JSON.stringify([...ids]));
      }
      return [...ids];
    }
    case "chooseModel": {
      const choice = await call(method, params);
      if (!valid(entry)) throw new Error("View changed");
      if (params.autoTier) {
        Services.prefs.setStringPref(modelPref(view, "autoTiers"), JSON.stringify(choice.autoTiers || {}));
        saveDraft(entry, { ...draft(view), choice: null });
        return;
      }
      if (params.setMode) {
        const pref = modelPref(view, "chatModes");
        const modes = JSON.parse(Services.prefs.getStringPref(pref, "{}"));
        modes[params.setMode] = choice[params.setMode];
        Services.prefs.setStringPref(pref, JSON.stringify(modes));
        return;
      }
      saveDraft(entry, { ...draft(view), choice });
      return;
    }
    case "choosePermissions": {
      const runtimeMode = await call(method, params);
      if (!valid(entry)) throw new Error("View changed");
      saveDraft(entry, { ...draft(view), runtimeMode });
      return;
    }
    case "curateModels": {
      await call(method, params);
      if (valid(entry)) await openTet(win, spaceOf(view));
      return;
    }
    case "send": {
      const submitted = view.sealedDraft;
      const message = edited(draft(view), params, true);
      message.targetRunId = params.targetRunId;
      message.queue = params.queue;
      message.freshContext = params.freshContext === true;
      message.selected = params.selected;
      message.files = await Promise.all(message.files.map(selectedFile));
      if (!current()) throw new Error("View changed");
      entry.submitting = { draft: submitted };
      try { return await call(method, message); }
      finally { entry.submitting = false; }
    }
    case "respond": {
      // Answer attachments come from the page's File objects, never native paths or the message draft.
      const files = params.files?.map(({ name, mime, base64 }) => ({ name, mime, base64 }));
      return call(method, { ...params, files });
    }
    case "takeWaiting": return takeWaiting(entry, params.id);
    case "attach": return attach(entry);
    case "attachFiles": return attachFiles(entry, params.files, params.restore);
    case "previewDraft": {
      const file = draft(view).files?.find(f => f.id === params.id);
      if (!file || file.missing || !file.mime?.startsWith("image/")) break;
      const selected = await selectedFile(file);
      if (selected.base64) return selected;
      return call("previewDraft", { file: selected });
    }
    case "attachTab": if (!tab) return attachPage(entry); break;
    case "handoffOptions": return call(method, params);
    case "openHandoff": {
      const move = threadFor(view)?.handoff;
      if (!tab || view.mode || view.threadTab || move?.state !== "departed") break;
      const { environmentId, threadId } = move;
      await call("reference", { ref: { source: "seszat", environmentId, threadId } });
      if (!current()) return;
      const target = hostFor(environmentId);
      const thread = target?.threads.get(threadId);
      if (!thread || target.denied) break;
      const existing = openTabFor(win, target, threadId);
      const next = existing ? viewFor(existing) : threadView(target, thread);
      const transfer = view.sealedDraft && !view.sealedPending && !next.sealedDraft && !next.sealedPending && !thread.readOnly;
      if (transfer) {
        const { choice, ...content } = draft(view);
        next.sealedDraft = protectLocal(content);
      }
      if (!existing) openView(win, next);
      else {
        if (transfer) {
          remember(existing, next);
          const other = sessions.get(next.id);
          if (other?.ready) push(other, { type: "draft", draft: publicDraft(next) });
        }
        await focusTab(win, existing);
      }
      // The new tab now owns any local attachment files.
      if (transfer) { delete view.sealedDraft; persist(entry); }
      return;
    }
    case "switchComputer": {
      const target = hostFor(params.environmentId);
      if (!tab || win.gBrowser.selectedTab !== tab || view.mode || view.threadId || view.threadTab || view.originRef ||
          view.sending || entry.submitting || view.sealedPending || closing.has(view) ||
          !canDraft(target) || !allHosts().includes(target)) break;
      if (target === owner) return;
      // Bind a fresh view so late events from the original host cannot affect the draft.
      const { choice, ...content } = draft(view);
      const next = { environmentId: target.environmentId, account: target.account, spaceId: spaceOf(view), spaceProjectId: view.spaceProjectId,
        projectId: projectFor(target)?.id ?? null, sourceId: view.sourceId, sealedDraft: protectLocal(content) };
      release(view);
      remember(tab, next);
      load(tab.linkedBrowser, next);
      return;
    }
    case "chooseProject":
      // A home that runs the reply itself takes no project.
      if ((tab || view.tetParent) && !view.parentThreadId && !view.threadTab && (!view.originRef || view.threadId || contactOwner))
        return chooseProject(owner, entry);
      break;
    case "openTetTab":
      if (!tab) {
        const page = win.gBrowser.selectedTab;
        if (params.beside && tet.splitBlocked()) return;
        const target = tetTab(win, view);
        await focusTet(win, target);
        if (params.beside && !page.splitView) splitBeside(win, page, target);
      }
      return;
    case "shrinkTet":
      if (tab && view.mode === "tet") {
        const companion = tab.splitView && tab.group?.tabs.find(other => other !== tab && !other.closing);
        if (companion) win.gBrowser.selectedTab = companion;
        allowClose.add(tab);
        win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true, closeWindowWithLastTab: false });
        tet.full = false;
        openTetPopup(win, spaceOf(view), view.originRef);
      }
      return;
    case "dismiss": if (!tab) tet.dismiss(); return;
    case "openSpaces": return openSpaces(win, spaceOf(view), params.section, undefined, separate);
    case "openSpace": return openSpace(win, params.spaceId, undefined, separate, params.show);
    case "newThread": await openDraft(win, "", {}, params.spaceId); return;
    case "openTet":
      if (view.tetParent) return closeHelper(rootEntry(entry).view, true);
      return openTet(win, spaceOf(view));
    case "openTask": {
      const { spaceId, issue } = await call("resolveTask", { uid: params.uid });
      if (current()) return openSpace(win, spaceId, { issue }, separate);
      return;
    }
    case "openSource": {
      const { space, itemId, revisionId, line } = params;
      const cited = { space, itemId, revisionId, line };
      const { spaceId, name } = await call("citedSource", cited);
      if (current()) return openSpace(win, spaceId, { name, cited }, separate);
      return;
    }
    case "openLink": {
      const url = new URL(params.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) break;
      const parent = view.threadTab ? threadParent(win, view) : view.threadId && !view.mode && tab;
      if (parent) {
        const page = win.gBrowser.addTab(url.href, { relatedToCurrent: true, skipAnimation: true,
          triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}) });
        await focusTab(win, page);
        if (params.beside !== false) splitBeside(win, parent, page);
        return;
      }
      return win.openTrustedLinkIn(url.href, "tab", { relatedToCurrent: true });
    }
    case "forkThread": {
      const target = await call(method, params);
      if (valid(entry)) return openReference(win, target);
      return;
    }
    case "openRef": {
      if (params.ref?.source === "seszat" && params.ref.environmentId === view.environmentId) {
        if (view.tetParent && params.ref.threadId === view.threadId) {
          if (params.ref.messageId) return call("focusMessage", { messageId: params.ref.messageId });
          return;
        }
        const agent = threadTabDescriptor(view, { kind: "agent", childId: params.ref.threadId });
        if (agent) return openThreadTab(entry, { tab: agent, beside: true, focusId: params.ref.messageId });
      }
      const target = await call("reference", { ref: params.ref });
      if (!valid(entry)) return;
      const { ref } = target;
      if (view.tetParent && view.parentThreadId && ref.source === "seszat" && ref.environmentId === view.environmentId &&
          ref.threadId === view.parentThreadId) {
        closeHelper(view.tetParent.view, true);
        if (ref.messageId) return broker("update", { id: view.tetParent.view.id, focusId: ref.messageId });
        return;
      }
      if (view.mode === "tet" && ref.source === "seszat" && !target.contact && !target.document &&
          (catalog?.hiddenHelpers?.[JSON.stringify([ref.environmentId, ref.threadId])] ??
            view.helpers?.some(h => h.environmentId === ref.environmentId && h.threadId === ref.threadId)) === true) {
        return openHelper(entry, ref);
      }
      return openReference(win, target, separate);
    }
    case "deleteThread": return deleteThread(entry, params);
    case "openSaved":
      return viewFile(win, owner, { item: { id: params.id, versionId: params.versionId },
        spaceId: spaceOf(view), attachmentId: "saved-" + (params.versionId || params.id) });
    case "openFile": {
      const target = await call("reference", { ref: params.ref });
      if (!valid(entry)) return;
      const { ref } = target;
      const source = ref.source === "seszat" && !target.contact ? hostFor(ref.environmentId) : homeHost();
      if (ref.source === "seszat" && source?.byVersion.has(ref.fileId)) {
        return openResult(win, ref.fileId, source, { view: view.threadTab ? { threadId: view.threadTab.childId || view.parentThreadId } : view });
      }
      return viewFile(win, source, { fileRef: ref, spaceId: target.spaceId,
        attachmentId: ref.fileId || ref.messageId });
    }
    case "switchSpace": {
      if (!catalog?.spaces.some(space => space.id === params.spaceId)) break;
      if (view.sending || view.sealedPending || view.threadTab) break;
      if (view.mode === "tet") {
        view.spaceId = params.spaceId;
        if (view.sealedDraft) saveDraft(entry, draft(view));
        push(entry, { type: "state", state: await ready(entry) });
        return;
      }
      if ((view.mode && view.mode !== "spaces") || view.threadId || view.originRef) break;
      view.spaceId = params.spaceId;
      delete view.spaceProjectId;
      if (view.mode === "spaces") {
        view.section = params.section;
        delete view.query;
      }
      persist(entry);
      push(entry, { type: "state", state: await ready(entry) });
      return;
    }
    case "setThreadProject": {
      const result = await call(method, params);
      if (valid(entry) && !view.threadId && !view.originRef) {
        view.spaceProjectId = params.projectId ?? undefined;
        persist(entry);
      }
      return result;
    }
    case "checkProviders": case "previewFile": case "readThreadResource": case "inspectThread": case "changePermissions": case "devLink": case "editQueued": case "promoteQueued": case "resumeQueue": case "refreshPullRequests": case "retryFileDelivery": case "savedChunk": case "workDetail": case "waitingRequests":
    case "spaceStorageStatus": case "setSpaceStorage": case "recreateSpaceFolder":
    case "resolveIntegrationAction":
    case "searchSettings": case "memoryPages": case "contactMemory": case "reminders": case "watches": case "changeReminder": case "collection": case "quietHours": case "backgroundSettings": case "autonomySettings": case "tetModel":
    case "backgroundCommand": case "threadCommand": case "retryMessage": case "rewindMessage": case "limitRecovery": case "skills": case "dictate":
    case "stop": case "cancelQueued": case "retryTet": case "focusMessage": case "react": case "older": case "watch": case "pause":
    case "resume": case "cancel": case "readNotification": case "helper": case "startWork":
    case "steerWork": case "stopWork": case "editSpace": case "spaceDeletePreview": case "deleteSpace": case "createSpace":
    case "createProject": case "previewProjectMove":
    case "conversationLookup": case "threadFiles":
    case "previewMove": case "move": case "fileSearch": case "messageFiles": case "fileHistory": case "separateFile": case "mergeFiles": case "chooseFileVersion": case "restoreFileVersion": case "undoFileCorrection":
      case "search": case "library": case "saveFile":
    case "saveNote": case "undoSave": case "moveSaved": case "askMemory":
      return call(method, params);
  }
  throw new Error("Unknown conversation action");
}

function toldVoices() {
  try { return JSON.parse(Services.prefs.getStringPref("nostreka.dictationTold", "[]")); } catch { return []; }
}

function receive(_, message, context) {
  const item = bound(context.browsingContext?.embedderElement);
  if (!item || !authorized(context.browsingContext, context.principal, ownerOf(item.view))) return;
  const { requestId, method, params } = message || {};
  if (typeof requestId !== "string" || typeof method !== "string" || !params) return;
  const { view } = item;
  let entry = sessions.get(view.id);
  if (method === "ready") {
    delete view.loading;
    entry = { ...item, context, document: context.browsingContext.currentWindowGlobal };
    sessions.set(view.id, entry);
    updateAddress(item.win);
  }
  if (!valid(entry)) return;
  const reply = response => {
    if (valid(entry)) bridge.send({ requestId, ...response }, context);
  };
  handle(entry, method, params).then(value => {
    reply({ value });
    if (method === "ready") {
      entry.ready = true;
      if (view.pendingHandoff) {
        delete view.pendingHandoff;
        push(entry, { type: "handoff" });
      }
      if (view.pendingDelete) {
        delete view.pendingDelete;
        push(entry, { type: "deleteThread" });
      }
      if (view.pendingComment) {
        push(entry, view.pendingComment);
        delete view.pendingComment;
      }
      if (view.pendingRequest) {
        push(entry, view.pendingRequest);
        delete view.pendingRequest;
      }
      if (view.pendingHelp) {
        push(entry, view.pendingHelp);
        delete view.pendingHelp;
      }
      if (view.draftCheck) push(entry, { type: "draftStatus", token: view.draftCheck.token });
    }
  }, error => {
    if (method === "ready" && view.tetParent && valid(entry)) {
      closeHelper(view.tetParent.view, true);
      push(view.tetParent, { type: "helperUnavailable" });
      return;
    }
    if (method === "ready" && valid(entry)) view.draftCheck?.reject(error);
    reply({ error: error.userSafe ? error.message : t("The action is unavailable. Try again.", "Nie udało się. Spróbuj ponownie."),
      status: error.userSafe ? error.status : undefined });
  });
}

function listening() {
  sync.directoryChanged(true);
  bridge?.stopListening();
  bridge = new WebChannel("nostreka", Services.io.newURI(viewOrigin));
  bridge.listen(receive);
  bridgeOrigin = viewOrigin;
  for (const win of windows) {
    for (const tab of tabs(win)) if (viewFor(tab)) restore(tab);
    const browser = panels.get(win)?.browser;
    if (browser && panelViews.has(browser)) load(browser, panelViews.get(browser));
  }
}

// A Tet home can own Spaces without a worker session.
let contactOwner;
function homeHost() {
  return contactOwner || hostFor(catalog?.homeEnvironmentId);
}

function catalogChanged() {
  const previous = contactOwner;
  const executor = hostFor(catalog?.homeEnvironmentId);
  if (catalog && (catalog.remote || catalog.tetOnly || !executor || executor.denied)) {
    if (contactOwner?.account !== catalog.account || contactOwner?.environmentId !== catalog.homeEnvironmentId) {
      contactOwner = { name: "Tet", account: catalog.account, environmentId: catalog.homeEnvironmentId,
        threads: new Map(), files: [], byVersion: new Map() };
    }
    contactOwner.ready = catalog.available;
  } else contactOwner = undefined;
  const owner = homeHost();
  const thread = owner?.threads.get(catalog?.contact?.threadId);
  for (const win of windows) {
    // Restored tabs can predate the first catalog from a remote home.
    if (owner && !owner.denied) for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (view?.mode === "tet" && (!view.id || ownerOf(view) !== owner)) restore(tab);
      if (view?.mode === "space" && contactOwner && contactOwner !== previous) restore(tab, contactOwner);
    }
    const tet = panels.get(win);
    const panel = panelViews.get(tet?.browser);
    if (tet?.browser && owner && (!panel?.id || ownerOf(panel) !== owner)) mountTet(win, tet.browser);
    // An older Tet home sends no presence. A home reached through Connect has no thread here.
    const { running = status(thread) === "running", topic, job, failed } = catalog?.contactPresence ?? {};
    tet?.status({ enabled: !!owner && !owner.denied,
      offline: !catalog?.offlineTimer && !owner?.offlineTimer && (!owner?.ready || !catalog?.available),
      waiting: thread ? status(thread) === "waiting" : catalog?.contactWaiting, unread: catalog?.unread || 0, running, topic, job, failed });
    win.dispatchEvent(new win.CustomEvent("NostrekaFilesChanged"));
  }
  updateNotifications(notices(), { onScreen, open: row => openNotice(row).catch(unavailable) });
  for (const entry of sessions.values()) {
    if (entry.ready && entry.browserState && valid(entry)) {
      const target = remotePageTarget(pageOf(entry.view));
      if (entry.browserState.relatedThread !== (!!target.thread && !target.hidden))
        push(entry, { type: "state", state: entry.browserState });
    }
    if (entry.ready && entry.view.mode === "space" && entry.view.sealedPending) void recoverField(entry.win, entry.view);
  }
  refreshActivity();
}

function refreshActivity() {
  for (const entry of sessions.values()) {
    if (!entry.ready || !entry.activity) continue;
    const next = activity(entry);
    if (JSON.stringify(next) === JSON.stringify(entry.activity)) continue;
    entry.activity = next;
    push(entry, { type: "activity", activity: next });
  }
}

// Threads as the web list describes them, for the page of a Space.
function listedThreads() {
  if (!catalog?.threadSpaces || catalogPending) return [];
  // An imported chat filed in a project belongs to its closed conversations.
  const imported = (catalog.history ?? []).filter(row => row.projectId && !row.isDocument && !row.live)
    .map(row => ({ originRef: row.ref, spaceId: row.spaceId, projectId: row.projectId, title: row.title, date: row.createdAt, archived: true }));
  return allHosts().flatMap(owner => owner.denied ? [] : [...owner.threads.values()].flatMap(thread => {
    const key = JSON.stringify([owner.environmentId, thread.id]);
    const hiddenHelper = catalog.hiddenHelpers?.[key];
    if (thread.scheduledInBackground || thread.nested || isContactThread(owner, thread.id) || (thread.createdBy === "system" && hiddenHelper === undefined)) return [];
    const spaceId = catalog.threadSpaces[key], state = status(thread);
    return [{ environmentId: owner.environmentId, threadId: thread.id, spaceId, projectId: catalog.threadProjects?.[key], hiddenHelper, title: thread.title, date: thread.lastMessageAt,
      waiting: state === "waiting", running: state === "running", background: state === "background",
      outcome: !state || state === "background" ? thread.outcome : undefined, unread: thread.unread, notices: thread.notices,
      backgroundDescription: listedSpace(spaceId)?.open ? thread.backgroundDescription : undefined,
      // The same rule as the close button of a tab.
      stoppable: !!hasWork(thread) || !canSettle(owner, thread), settled: !!thread.settledAt, archived: !!thread.archivedAt }];
  })).concat(imported);
}

// Tet's own question belongs to the conversation with Tet, not to a Space.
const waitingInSpaces = win => conversationRows(win, undefined, "personal", true).filter(row => !row.tet);

// What waits for the person besides threads and tasks: an integration's request, a sign-in, a job Tet passes on.
function otherWaiting(rows) {
  return rows.filter(row => !row.issue && !row.refs.length).map(row =>
    ({ ...row, key: row.action ? "action/" + row.action.id : row.integration ? "integration/" + row.integration : row.job }));
}

function activity({ win, view }) {
  const spaces = catalog?.spaces ?? [], waiting = catalog && !catalogPending ? waitingInSpaces(win) : [];
  return spaceActivity(view.all ? allSpaces : view.spaceId, spaces, listedThreads(), {
    decisions: catalog?.decisions, waiting: otherWaiting(waiting), loading: threadSources().loading, counts: waitingBySpace(spaces, waiting) });
}

async function offScreen(win, spec, run, starter = {}) {
  const id = uuid();
  const { promise, resolve, reject } = Promise.withResolvers();
  promise.catch(() => {});
  const timer = win.setTimeout(() => reject(new Error("Thread unavailable")), 20000);
  starter.loaded = resolve;
  offScreenViews.set(id, starter);
  try {
    const state = await broker("open", { ...spec, id });
    if (state.loading) await promise;
    win.clearTimeout(timer);
    return await run(id);
  } finally {
    win.clearTimeout(timer);
    offScreenViews.delete(id);
    broker("close", { id }).catch(() => {});
  }
}

async function listedThread(win, owner, threadId, spaceId, method, params) {
  const thread = owner.threads.get(threadId);
  if (method === "openListedThread") return void await openWaitingThread(win, owner, thread);
  if (method === "closeThread") {
    if (params.settled === false) {
      await dispatch(owner, { type: "thread.unsettle", threadId, reason: "user" });
      const closed = params.tab && SessionStore.getClosedTabDataForWindow(win).find(row => row.state.zenSyncId === params.tab);
      if (!closed || openTabFor(win, owner, threadId)) return;
      // The person stays on the page. Restoring a tab also selects it.
      const { selectedTab } = win.gBrowser;
      SessionStore.undoCloseById(closed.closedId, false, win);
      win.gBrowser.selectedTab = selectedTab;
      return;
    }
    if (!canSettle(owner, thread) || hasWork(thread)) throw new Error("Thread is working");
    const tab = openTabFor(win, owner, threadId)?.id;
    await dispatch(owner, { type: "thread.settle", threadId, onlyIfIdle: true });
    // The page hands this back with Undo, so nothing here outlives the offer.
    return { tab };
  }
  // The thread may have no tab. Its request is answered through a view of its own, which has to know it first.
  const { requestId, answers } = params;
  await offScreen(win, { environmentId: owner.environmentId, threadId, spaceId }, id =>
    broker("call", { id, method: "respond", params: { threadId, requestId, answers, files: [], questionIds: [] } }));
}

// Starts a thread with exactly this text. The Space keeps the text and its pending message until the computer has it,
// and no other draft changes.
async function startThread(win, tab, view, text, spaceId, spaceProjectId = null) {
  if (!listedSpace(spaceId)) throw new Error("Space unavailable");
  const candidateProject = spaceProjectId ? listedSpace(spaceProjectId) : listedSpace(spaceId);
  const resolvedProjectId = candidateProject?.parentId ? candidateProject.id : null;
  const field = spaceField(view), id = key(field);
  if (sendingFields.has(id)) throw Object.assign(new Error("This view cannot send now."), { userSafe: true, status: 409 });
  const earlier = fieldPending(field);
  // An unconfirmed text goes out again under its own IDs to the same computer and Space, which accepts it once.
  const again = earlier && !earlier.edited ? earlier : undefined;
  const owner = again ? hostFor(again.ref.environmentId) : newThreadHost(win);
  if (!owner && !again) return;
  if (!canDraft(owner)) throw Object.assign(new Error((owner?.name || "The computer") + " is offline."), { userSafe: true, status: 503 });
  const { environmentId, account } = owner;
  const choices = name => JSON.parse(Services.prefs.getStringPref(modelPref({ environmentId, account }, name), "{}"));
  const starter = { field, text };
  let ref;
  sendingFields.set(id, text);
  showField(field);
  try {
    ref = await offScreen(win, { environmentId, projectId: again ? again.projectId : projectFor(owner)?.id ?? null, spaceId: again?.spaceId ?? holder(spaceId), spaceProjectId: resolvedProjectId,
      choice: again?.choice ?? null, chatModes: choices("chatModes"), autoTiers: choices("autoTiers"), pending: again }, async id => {
      // It may have arrived although the reply was lost.
      const arrived = again && await broker("call", { id, method: "sendOutcome", params: again });
      if (arrived) keepStart(starter, { action: "ack", recovered: again.commandId, clearDraft: true });
      else if (!starter.ref) await broker("call", { id, method: "send", params: { text, files: [] } });
      return arrived || starter.ref;
    }, starter);
  } catch (error) {
    const stored = fieldPending(field);
    if (stored && stored.commandId === starter.commandId) {
      // Only an answer from the computer says that the text did not arrive.
      const refused = error.status && ![410, 502].includes(error.status);
      saveField(field, { pending: refused ? earlier ?? null : { ...stored, unconfirmed: true } });
    }
    throw error;
  } finally {
    sendingFields.delete(id);
    showField(field);
  }
  // The computer announces the thread shortly after it accepts the message. Stay out of the way if the person moved on.
  for (let i = 0; ref && !win.closed && i < 100 && !owner.threads.has(ref.threadId); i++) await new Promise(resolve => win.setTimeout(resolve, 100));
  if (ref && !win.closed && win.gBrowser.selectedTab === tab) await openThread(win, owner, ref.threadId).catch(unavailable);
}

// Asks the computer whether an unconfirmed text arrived, once for each change in what it could answer.
async function recoverField(win, view) {
  const field = spaceField(view), id = key(field), pending = fieldPending(field);
  if (!pending?.ref || sendingFields.has(id)) return;
  const owner = hostFor(pending.ref.environmentId);
  const seen = [pending.commandId, !!canDraft(owner), !!owner?.threads.has(pending.ref.threadId)].join();
  if (checkedFields.get(id) === seen) return;
  checkedFields.set(id, seen);
  sendingFields.set(id, pending.edited ? null : draft(field).text.trim());
  let ref;
  try {
    const { projectId, spaceId, ref: { environmentId } } = pending;
    ref = canDraft(owner) && await offScreen(win, { environmentId, projectId, spaceId, choice: null }, id =>
      broker("call", { id, method: "sendOutcome", params: pending }));
  } catch { /* It stays unconfirmed. */ }
  finally { sendingFields.delete(id); }
  const stored = fieldPending(field);
  if (stored?.commandId !== pending.commandId) return;
  saveField(field, ref ? { pending: null, clear: !stored.edited } : { pending: { ...stored, unconfirmed: true } });
}

// What waits for the person now, in the words of the phone. A thread Tet started speaks through Tet's card.
function notices() {
  const rows = (catalog?.notices ?? []).map(notice => ({ ...notice, tet: true }));
  for (const { environmentId, threads } of allHosts()) {
    for (const thread of threads.values()) {
      if (!thread.notices) continue;
      const key = JSON.stringify([environmentId, thread.id]);
      if (catalog?.hiddenHelpers?.[key] !== undefined) continue;
      const placement = catalog?.threadSpaces?.[key];
      const space = catalog?.spaces.find(s => s.id === placement);
      const open = catalog ? space && space.visibleToOthers !== false : !selectedHome;
      // Tet places a new thread within a moment. Wait for it, so a hidden Space never shows its title.
      const later = catalogPending || (catalog?.available && placement === undefined);
      for (const { plain, page, ...notice } of thread.notices) {
        rows.push({ ...notice, later, environmentId, threadId: thread.id, page: open ? page : undefined,
          ...(open ? { title: notice.title ?? thread.title } : { title: "Nostreka", body: plain }) });
      }
    }
  }
  return rows;
}

function onScreen({ tet, environmentId, threadId }) {
  const win = Services.focus.activeWindow;
  return [...sessions.values()].some(({ win: owner, browser, view }) => owner === win && browser.docShellIsActive &&
    (tet ? view.mode === "tet" && !view.helperBrowser : view.environmentId === environmentId && view.threadId === threadId));
}

// A request can be answered or have moved to another tab since it was announced. The conversation knows, so it
// goes on from there. A locked or loading view hears of it once it is ready.
function followRequest(view, requestId, show) {
  if (!view || !requestId) return;
  const event = { type: "followRequest", requestId, show }, entry = sessions.get(view.id);
  if (entry?.ready && valid(entry)) push(entry, event);
  else view.pendingRequest = event;
}

async function openTetRequest(win, spaceId, requestId, show) {
  await openTet(win, spaceId);
  const panel = panels.get(win);
  followRequest(panel?.full ? viewFor(existingTetTab(win)) : panelViews.get(panel?.browser), requestId, show);
}

// A row leads to the question itself, and says so if it was answered since.
async function openWaitingThread(win, owner, thread, focusId) {
  const requestId = !focusId && status(thread) === "waiting" && pageRequestOf(thread);
  await openThread(win, owner, thread.id, focusId);
  const tab = requestId && openTabFor(win, owner, thread.id);
  if (tab) followRequest(viewFor(tab), requestId, true);
}

async function openNotice({ tet, environmentId, threadId, requestId, tag }) {
  let win = BrowserWindowTracker.orderedWindows.find(w => windows.has(w));
  if (!win) {
    win = await BrowserWindowTracker.promiseOpenWindow();
    await win.gZenWorkspaces.promiseInitialized;
  }
  if (win.windowState === win.STATE_MINIMIZED) win.restore();
  win.focus();
  // Only a page request has a tag.
  if (tag && !tet) {
    const owner = hostFor(environmentId);
    if (!owner?.threads.has(threadId)) throw new Error("Thread unavailable");
    const tab = openTabFor(win, owner, threadId) ?? openView(win, threadView(owner, owner.threads.get(threadId)), true);
    followRequest(viewFor(tab), requestId);
    return focusTab(win, tab);
  }
  if (!tet) return openHostThread(win, environmentId, threadId);
  if (tag) return openTetRequest(win, "personal", requestId);
  // An integration's request can come from another thread.
  const request = requestId && conversationRows(win, undefined, "personal", true).find(row => row.action?.id === requestId);
  return request?.open ? request.open() : openTet(win);
}

function tetView(owner, spaceId = "personal", originRef, focusId) {
  const view = { mode: "tet", environmentId: owner.environmentId, account: owner.account, spaceId, originRef, focusId };
  loadTetDraft(view);
  return view;
}

function existingTetTab(win) {
  return tabs(win).find(tab => viewFor(tab)?.mode === "tet");
}

function tetTab(win, { spaceId, originRef, focusId }) {
  const owner = homeHost();
  if (!owner || owner.denied) throw new Error("Tet unavailable");
  const tet = panels.get(win);
  tet.dismiss();
  const tab = existingTetTab(win);
  if (!tab) {
    const target = openView(win, tetView(owner, spaceId, originRef, focusId), true);
    tet.full = true;
    return target;
  }
  const view = viewFor(tab);
  if (ownerOf(view) !== owner || view.spaceId !== spaceId || view.originRef || originRef) {
    release(view);
    remember(tab, tetView(owner, spaceId, originRef, focusId));
  }
  restore(tab);
  return tab;
}

function mountTet(win, browser, spaceId = "personal", ref) {
  const owner = homeHost();
  if (!owner || owner.denied || !viewOrigin) return;
  const previous = panelViews.get(browser);
  if (previous) release(previous);
  const view = tetView(owner, spaceId, ref?.source === "tet" ? ref : undefined, ref?.messageId);
  panelViews.set(browser, view);
  load(browser, view);
}

// Keep Tet's document, scroll position and unfinished replies alive underneath the conversation.
function openHelper(entry, ref, parentThreadId) {
  const { win, view, browser } = entry;
  const owner = hostFor(ref.environmentId);
  const thread = owner?.threads.get(ref.threadId);
  if (!owner || owner.denied || !thread || (parentThreadId ? thread.parentId !== parentThreadId : thread.nested))
    throw new Error("Helper unavailable");
  if (view.helperBrowser) return;
  const child = createTetBrowser(win.document, thread.title || t("Helper", "Pomocnik"));
  child.setAttribute("class", "nostreka-helper-view");
  const helper = { ...threadView(owner, thread, ref.messageId), account: owner.account, tetParent: entry, parentThreadId };
  panelViews.set(child, helper);
  view.helperBrowser = child;
  try {
    browser.parentNode.append(child);
    browser.setAttribute("inert", "true");
    load(child, helper);
    child.focus();
  } catch (error) {
    closeHelper(view, true);
    throw error;
  }
}

function closeHelper(view, focus = false) {
  const child = view?.helperBrowser;
  const helper = panelViews.get(child);
  if (!helper) return;
  const { browser } = helper.tetParent;
  release(helper);
  panelViews.delete(child);
  delete view.helperBrowser;
  child.remove();
  browser.removeAttribute("inert");
  if (focus) {
    browser.docShellIsActive = true;
    browser.focus();
  }
}

async function focusTet(win, tab, focusId) {
  closeHelper(viewFor(tab));
  await focusTab(win, tab, focusId);
  if (!focusId && tab.selected) push(sessions.get(viewFor(tab)?.id), { type: "focus" });
}

async function openTet(win, spaceId = "personal", ref) {
  const tet = panels.get(win);
  const owner = homeHost();
  if (!tet || !owner || owner.denied) return;
  if (!tet.full) return openTetPopup(win, spaceId, ref);
  const tab = tetTab(win, { spaceId, originRef: ref?.source === "tet" ? ref : undefined, focusId: ref?.messageId });
  await focusTet(win, tab, ref?.messageId);
}

function openTetPopup(win, spaceId = "personal", ref) {
  const tet = panels.get(win);
  tet.open();
  const browser = tet.browser;
  const previous = panelViews.get(browser);
  if (!previous || previous.spaceId !== spaceId || ref || previous.originRef || previous.sealedPending ||
      ownerOf(previous) !== homeHost()) {
    mountTet(win, browser, spaceId, ref);
  } else closeHelper(previous, true);
}

export async function reviewModels(win) {
  if (!windows.has(win) || !homeHost()) return;
  await openTet(win, "personal");
  const tet = panels.get(win);
  const view = tet?.full ? viewFor(win.gBrowser.selectedTab) : panelViews.get(tet?.browser);
  if (view?.mode !== "tet" || view.sending || view.sealedPending) return;
  const { entry, status } = await checkDraft(win, view);
  if (!status || !valid(entry) || view.sending || view.sealedPending) return;
  const prompt = pl
    ? "Przejrzyj bieżące ustawienia modeli i automatycznego wyboru modelu. Co warto zmienić i dlaczego?"
    : "Review my current models and Auto routing settings. What would you change and why?";
  const next = draft(view);
  if (!next.text?.endsWith(prompt)) {
    next.text = [next.text, prompt].filter(Boolean).join("\n\n");
    saveDraft(entry, next, true);
  }
  push(entry, { type: "focus" });
}

function installPanel(win, button) {
  const controller = installTet(win, button, {
    closeBar,
    currentTab: () => existingTetTab(win),
    focusFull: tab => (tab ? focusTet(win, tab) : openTet(win)).catch(unavailable),
    created: browser => mountTet(win, browser),
    removed(browser) {
      release(panelViews.get(browser));
      panelViews.delete(browser);
    },
    opened(browser) {
      ensureClient();
      const view = panelViews.get(browser);
      if (!view?.id || ownerOf(view) !== homeHost()) return mountTet(win, browser);
      push(sessions.get(view.id), { type: "focus", tetSplitBlocked: controller.splitBlocked() });
    },
  });
  panels.set(win, controller);
  catalogChanged();
}

function connected(owner) {
  browserConnected(owner);
  refreshFiles(owner, true);
  catalogChanged();
  for (const win of windows) {
    for (const tab of tabs(win)) if (!viewFor(tab)?.attachmentId) restore(tab, owner);
    const browser = panels.get(win)?.browser;
    if (browser && !panelViews.has(browser)) mountTet(win, browser);
  }
  showPendingWork(owner);
  if (owner.standingBrowserTabs) offerAgentTabs(owner);
  retryPromptLinks();
}

// `keepDraft` takes the draft off the screen and leaves it sealed in the profile.
function clearView(view, tab, keepDraft = false) {
  if (view.tetParent) return closeHelper(view.tetParent.view);
  const entry = sessions.get(view.id);
  if (entry) bridge?.send({ event: { type: "clear" } }, entry.context);
  release(view);
  delete view.id;
  delete view.loading;
  delete view.title;
  delete view.offlineLabel;
  delete view.lastPlacement;
  delete view.query;
  delete view.pendingComment;
  delete view.pendingHelp;
  delete view.pendingRequest;
  if (view.mode === "tet") {
    delete view.originRef;
    delete view.focusId;
    delete view.jobPages;
    delete view.helpers;
    view.spaceId = "personal";
  }
  if (!keepDraft) {
    try { discardFiles(draft(view).files); } catch { /* Clear access even if the draft cannot be decrypted. */ }
  }
  // A shared draft has its own place and comes back from there.
  if (!keepDraft || sharedDraft(view)) {
    delete view.sealedDraft;
    delete view.sealedPending;
  }
  delete view.sending;
  if (tab) {
    remember(tab, view);
    mark(tab);
  }
  if (entry?.win.document.getElementById("nostreka-shot"))
    entry.win.dispatchEvent(new entry.win.CustomEvent("NostrekaFilesChanged"));
}

function clearViews(matches, keepDraft) {
  for (const { view } of sessions.values()) {
    const helper = panelViews.get(view.helperBrowser);
    if (helper && matches(helper)) closeHelper(view);
  }
  for (const win of windows) {
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (view && matches(view)) clearView(view, tab, keepDraft);
    }
    const panel = panels.get(win);
    const view = panelViews.get(panel?.browser);
    if (view && matches(view)) {
      clearView(view, undefined, keepDraft);
      panelViews.delete(panel.browser);
      panel.dismiss();
    }
  }
}

function dropDrafts({ environmentId, account }) {
  // A tab that nobody opened since the restart still has its draft.
  for (const win of windows) for (const tab of tabs(win)) if (!viewFor(tab)) restore(tab);
  clearViews(view => !view.shared && view.environmentId === environmentId && view.account === account);
  Services.prefs.deleteBranch("nostreka.tetDraft." + encodeURIComponent(account || "local") + "." +
    encodeURIComponent(environmentId) + ".");
}

// Whose drafts wait for which computer. A grant can end while Fleet is locked and nothing here knows the computer.
const accessPref = "nostreka.draftAccess";
const draftAccess = () => JSON.parse(Services.prefs.getStringPref(accessPref, "{}"));

function registered(service, { environmentId, account, operator, direct }) {
  const access = draftAccess(), name = service + " " + environmentId, previous = access[name];
  // Without Connect in between, no grant decides about these drafts.
  if (direct) {
    if (!previous) return;
    delete access[name];
    return Services.prefs.setStringPref(accessPref, JSON.stringify(access));
  }
  if (previous && previous.account !== account) dropDrafts({ environmentId, account: previous.account });
  else if (previous && previous.operator === operator) return;
  access[name] = { environmentId, account, operator };
  Services.prefs.setStringPref(accessPref, JSON.stringify(access));
}

const draftOperators = () => Object.values(draftAccess()).map(entry => entry.operator).filter(Boolean);

// `routes` are all the grants this computer has left. The conversation client does the same with waiting messages.
function endAccess(routes) {
  const access = draftAccess();
  for (const [name, entry] of Object.entries(access)) {
    const [service] = name.split(" ");
    if (!entry.operator || sync.keptOperators.includes(entry.operator) || routes.some(route => route.side === "device" && route.host === entry.operator && route.service === service)) continue;
    dropDrafts(entry);
    delete access[name];
    Services.prefs.setStringPref(accessPref, JSON.stringify(access));
  }
}

function homeRemoved(previous, lost) {
  clearViews(view => needsHome(view, previous), true);
  const entry = lost && draftAccess()["tet " + lost];
  if (entry) dropDrafts(entry);
}

function disconnected(owner, lost) {
  browserStopped({ environmentId: owner.environmentId });
  cancelBrowserPrompts();
  if (owner.denied) {
    clearViews(view => ownerOf(view) === owner, true);
    if (lost) dropDrafts(owner);
  }
  refreshAvailability();
}

function refreshAvailability() {
  for (const win of windows) {
    tabs(win).forEach(mark);
    updateAddress(win);
    win.dispatchEvent(new win.CustomEvent("NostrekaFilesChanged"));
  }
  catalogChanged();
}

function changed(owner, threads) {
  catalogChanged();
  cancelBrowserPrompts();
  let refresh = false;
  for (const thread of threads.values()) {
    updateBrowserAccess(thread.id, owner);
    if (thread.settledAt || thread.archivedAt) closeSettled(owner, thread);
    // The agent can bring the thread back just as its run ends.
    else if (hasWork(thread) || owner.returnedThreads?.has(thread.id)) showWork(owner, thread);
    else if (thread.latestRunId) refresh = true;
  }
  if (owner.standingBrowserTabs) offerAgentTabs(owner, threads.values());
  if (refresh) refreshFiles(owner);
  for (const win of windows) {
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (view?.separateThreadTab && ownerOf(view) === owner &&
          (threads.has(view.parentThreadId) || !owner.threads.has(view.parentThreadId))) {
        refreshThreadTab(win, tab);
      }
      if (!view?.threadId || ownerOf(view) !== owner) continue;
      const removed = !owner.threads.has(view.threadId);
      if (removed) updateBrowserAccess(view.threadId, owner);
      if (removed || threads.has(view.threadId)) mark(tab);
    }
  }
}

function showPendingWork(owner) {
  for (const thread of owner.threads.values()) {
    if (hasWork(thread) || owner.returnedThreads?.has(thread.id)) showWork(owner, thread);
  }
}

// A worker snapshot can precede Tet's placement. Recheck active work when it
// arrives, including a finished helper just added from Tet without an open tab.
function refreshWork(previous) {
  if (!catalog || catalogPending) return;
  for (const owner of allHosts()) {
    if (!owner.ready || owner.denied) continue;
    showPendingWork(owner);
  }
  if (!previous?.hiddenHelpers || previous.account !== catalog.account) return;
  for (const { ref, helper } of catalog.assignments) {
    if (!helper?.added || !previous.hiddenHelpers[JSON.stringify([ref.environmentId, ref.threadId])]) continue;
    const owner = hostFor(ref.environmentId);
    const thread = owner?.threads.get(ref.threadId);
    for (const { view } of sessions.values()) {
      const child = panelViews.get(view.helperBrowser);
      if (child?.environmentId === ref.environmentId && child.threadId === ref.threadId) closeHelper(view);
    }
    if (thread && !owner.denied && !thread.archivedAt && !thread.settledAt) showWork(owner, thread);
  }
}

// Connect can send a tab from a browser that saw the worker but had no Tet catalog.
// Use the receiving browser's placement for both ways a tab can appear on its own.
export function canAutoOpenThread({ environmentId, threadId }) {
  if (catalogPending || (!catalog && (selectedHome || sync.tetRouteId || sync.hasHomePin))) return false;
  const key = JSON.stringify([environmentId, threadId]);
  return !hostFor(environmentId)?.threads.get(threadId)?.scheduledInBackground &&
    !catalog?.hiddenHelpers?.[key] && (!catalog?.threadSpaces || !!catalog.threadSpaces[key]);
}

// A host can keep working through a browser restart or navigation away from the thread.
function showWork(owner, thread) {
  if (
    !owner?.ready ||
    thread.settledAt || thread.archivedAt ||
    isContactThread(owner, thread.id) ||
    thread.createdBy === "system" ||
    thread.nested
  ) {
    return;
  }
  for (const win of windows) {
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (view?.shared && view.environmentId === owner.environmentId && view.threadId === thread.id) {
        restore(tab, owner);
      }
      if (ownerOf(view) === owner && (view.threadId === thread.id || view.sending === thread.id)) {
        owner.returnedThreads?.delete(thread.id);
        return;
      }
    }
  }
  if (!canAutoOpenThread({ environmentId: owner.environmentId, threadId: thread.id })) return;
  const win = Array.from(windows).find((w) => !w.closed);
  if (win) {
    const tab = win.gBrowser.addTrustedTab(placeholder, {
      createLazyBrowser: true,
      inBackground: true,
      skipAnimation: true,
    });
    // Zen assigns a Space on TabBrowserInserted. A lazy job can sync before its first visit.
    tab.setAttribute("zen-workspace-id", win.gZenWorkspaces.activeWorkspace);
    remember(tab, { environmentId: owner.environmentId, threadId: thread.id });
    if (owner.standingBrowserTabs) offerAgentTabs(owner, [thread]);
  }
}

function unavailable() {
  console.warn("Nostreka: could not open the requested item");
}

async function focusTab(win, tab, focusId) {
  const space = tab.getAttribute("zen-workspace-id");
  if (space && space !== win.gZenWorkspaces.activeWorkspace) {
    await win.gZenWorkspaces.changeWorkspaceWithID(space);
  }
  win.gBrowser.selectedTab = tab;
  // Selecting the tab under Tet's popover again does not close it.
  panels.get(win)?.dismiss();
  tab.linkedBrowser.focus();
  if (focusId) {
    const view = viewFor(tab);
    if (sessions.has(view.id)) await broker("update", { id: view.id, focusId });
    else view.focusId = focusId;
  }
}

function openView(win, view, background = false) {
  ensureClient();
  const tab = win.gBrowser.addTrustedTab(placeholder, { skipAnimation: true, inBackground: background });
  remember(tab, view);
  if (!background) win.gBrowser.selectedTab = tab;
  restore(tab);
  return tab;
}

// Nostreka's own screens stay out of the list of tabs, unless the person asks for a separate tab.
function openScreen(win, view, separate) {
  if (separate) return openView(win, view);
  ensureClient();
  const tab = win.gBrowser.addTrustedTab(placeholder, { skipAnimation: true, inBackground: true });
  remember(tab, { ...view, screen: true });
  screens.get(win).enter(tab);
  win.gBrowser.selectedTab = tab;
  restore(tab);
  return tab;
}

function openSpaces(win, spaceId = "personal", section = "history", query, separate = false) {
  const owner = homeHost();
  if (!owner) return openSettings(win, "computer");
  const old = !separate && tabs(win).filter(tab => isScreen(tab) && viewFor(tab)?.mode === "spaces");
  openScreen(win, { environmentId: owner.environmentId, account: owner.account, mode: "spaces", spaceId, section, query }, separate);
  for (const tab of old || []) win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
}

const spaceAddress = id => "nostreka://space/" + id;
// A host that just dropped keeps its last known state for a moment. See deferOffline.
const away = owner => !owner?.ready && !owner?.offlineTimer;
const listedSpace = id => catalog?.spaces.find(s => s.id === id);
// The page opens a project right after creating it, but the list with it comes separately.
function spaceListed(id) {
  if (listedSpace(id)) return;
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      Services.obs.removeObserver(check, catalogTopic);
      resolve();
    };
    const check = () => { if (listedSpace(id)) done(); };
    const timer = setTimeout(done, 10_000);
    Services.obs.addObserver(check, catalogTopic);
  });
}
const spaceName = ({ all, spaceId }) => all ? t("All Spaces", "Wszystkie Spaces") : listedSpace(spaceId)?.name ?? "Space";
// Threads belong to Spaces, so one started from a project goes to the Space that holds it.
const holder = id => listedSpace(id)?.parentId ?? id;

// Runs `action` with a view of this tab's thread, opening one for a tab that has not loaded yet.
async function withThreadView(tab, view, owner, spaceId, action) {
  if (sessions.has(view.id)) return action(view.id);
  const id = uuid();
  tempMoveViews.set(id, tab);
  try {
    await broker("open", { id, environmentId: owner.environmentId, threadId: view.threadId, spaceId, originRef: view.originRef });
    return await action(id);
  } finally {
    tempMoveViews.delete(id);
    broker("close", { id }).catch(() => {});
  }
}

const threadWorks = view => {
  const thread = threadFor(view);
  return view.sending || (thread && (busy(thread) || thread.runningSubagentCount));
};

// What dropping this tab's thread on a Space changes, for the drag to show.
async function previewTabMove(tab, targetSpaceId) {
  const view = viewFor(tab), owner = view && ownerOf(view);
  const target = catalog?.spaces.find(s => s.id === targetSpaceId && !s.parentId);
  if (!target || !owner?.ready || homeOffline || view.mode || view.attachmentId || view.threadTab ||
      !(view.threadId || view.originRef) || isContactThread(owner, view.threadId) || threadWorks(view)) return;
  const plan = await withThreadView(tab, view, owner, tabSpaceId(tab) || spaceOf(view), id =>
    broker("call", { id, method: "previewMove", params: { spaceId: targetSpaceId } }));
  return { plan, lines: moveReviewLines(plan, target.name, t) };
}

// `seen` is the plan whose consequences the drag has shown. `undo` marks the way back, and the plan that restores what was.
async function moveTabToSpace(win, tab, targetSpaceId, notify, seen, undo) {
  const view = viewFor(tab);
  if (!view || view.mode || view.attachmentId || view.threadTab) return false;
  if (!catalog || catalogPending || homeOffline || catalog.available === false) {
    notify?.(tetOfflineMoveNote(t));
    return false;
  }
  const target = catalog.spaces.find(s => s.id === targetSpaceId && !s.parentId);
  const currentSpaceId = tabSpaceId(tab) || spaceOf(view);
  if (!target || currentSpaceId === targetSpaceId) return false;
  const workingNote = workingMoveNote(t);
  if (!view.threadId && !view.originRef) {
    if (view.sending) { notify?.(workingNote); return false; }
    view.spaceId = targetSpaceId;
    saveView(tab, view);
    const entry = sessions.get(view.id);
    if (valid(entry)) push(entry, { type: "state", state: await ready(entry) });
    mark(tab);
    return true;
  }
  const owner = ownerOf(view);
  if (!owner || isContactThread(owner, view.threadId)) return false;
  if (threadWorks(view)) {
    notify?.(workingNote);
    return false;
  }
  if (!sessions.has(view.id) && !owner.ready) { unavailable(); return false; }
  const gone = () => win.closed || !tab.isConnected || tab.closing || viewFor(tab) !== view;
  const agreed = plan => {
    const flags = Services.prompt.BUTTON_POS_0 * Services.prompt.BUTTON_TITLE_IS_STRING +
      Services.prompt.BUTTON_POS_1 * Services.prompt.BUTTON_TITLE_IS_STRING + Services.prompt.BUTTON_POS_1_DEFAULT;
    return Services.prompt.confirmEx(win, t("Move to ", "Przenieść do ") + spaceLabel(target, t) + "?",
      moveReviewLines(plan, target.name, t).join("\n\n"), flags, t("Move", "Przenieś"), t("Cancel", "Anuluj"), null, null, {}) === 0;
  };
  try {
    return await withThreadView(tab, view, owner, currentSpaceId, async id => {
      const call = (method, preview) => broker("call", { id, method, params: { spaceId: targetSpaceId, preview } });
      let plan = seen ?? await call("previewMove"), moved;
      if (gone() || (!seen && plan.preview !== undo && moveChangesAccess(plan, target.name) && !agreed(plan))) return false;
      while (!moved) {
        const result = await moveByPlan(plan, () => call("previewMove"), preview => call("move", preview));
        if (result.changed && (gone() || !agreed(result.changed))) return false;
        ({ moved, changed: plan = plan } = result);
      }
      if (catalog && !catalogPending) lastTabSpace.set(tab, { account: catalog.account, spaceId: targetSpaceId });
      mark(tab);
      if (undo !== undefined) return { note: t("Move undone", "Cofnięto przeniesienie") };
      return { note: movedNote(spaceLabel(target, t), plan, t),
        undo: notify => moveTabToSpace(win, tab, currentSpaceId, notify, undefined, moved.undo ?? null) };
    });
  } catch (error) {
    if (isWorkingMoveError(error)) notify?.(workingNote);
    else if (error?.status === 503 && /tet/i.test(error.message || "")) notify?.(tetOfflineMoveNote(t));
    else if (error?.userSafe && error.message) notify?.(error.message);
    else unavailable();
    return false;
  }
}

// `id` can be `allSpaces`. That page belongs to Personal, but is a screen of its own.
function openSpace(win, id, position, separate = false, show) {
  const owner = homeHost(), all = id === allSpaces || undefined, spaceId = all ? "personal" : id;
  if (!owner || !listedSpace(spaceId)) throw new Error("Space unavailable");
  const place = position ? JSON.stringify(position) : undefined;
  // Back to the page the person left, with its place in it. A task opens over its page, so it needs a fresh one.
  const tab = !separate && !position?.issue && tabs(win).find(other => {
    const view = viewFor(other);
    return view?.mode === "space" && view.screen && view.spaceId === spaceId && view.all === all && view.place === place &&
      !!view.sealedDocument === !!position && ownerOf(view) === owner;
  });
  if (tab) {
    const view = viewFor(tab), entry = sessions.get(view.id);
    if (show && entry?.ready && valid(entry)) push(entry, { type: "show", show });
    else if (show) view.show = show;
    screens.get(win).enter(tab);
    return void focusTab(win, tab);
  }
  openScreen(win, { environmentId: owner.environmentId, account: owner.account, mode: "space", spaceId, all, show, place,
    title: position?.name, sealedDocument: position && protectLocal(position) }, separate);
}

function viewFile(win, owner, values) {
  if (!owner?.ready) return unavailable();
  openView(win, { environmentId: owner.environmentId, account: owner.account, ...values });
}

async function openReference(win, { ref, spaceId, contact, document }, separate) {
  if (contact || ref.source === "tet") return openTet(win, spaceId, ref);
  if (document) return openSpace(win, spaceId, document, separate);
  if (ref.source === "library") {
    return viewFile(win, homeHost(), { spaceId, attachmentId: "saved-" + ref.messageId,
      item: { id: ref.threadId, versionId: ref.messageId } });
  }
  if (ref.source === "seszat") return openThread(win, hostFor(ref.environmentId), ref.threadId, ref.messageId);
  if (["chatgpt", "backup"].includes(ref.source)) {
    let owner = homeHost();
    if (contactOwner) {
      const row = catalog.history.find(row => row.ref.source === ref.source &&
        row.ref.environmentId === ref.environmentId && row.ref.threadId === ref.threadId);
      const worker = hostFor(row?.live?.environmentId ?? ref.environmentId);
      owner = canDraft(worker) ? worker : allHosts().find(canDraft) ?? owner;
    }
    openView(win, { environmentId: owner.environmentId, account: owner.account, spaceId,
      originRef: ref, focusId: ref.messageId, inspecting: true });
  }
}

/** Opens the message or file a memory entry comes from. Settings has no conversation of its own to do it. */
export function openMemorySource(win, ref) {
  return openReference(win, { ref, spaceId: "personal", contact: isContactThread(ref, ref.threadId) });
}

function openTabFor(win, owner, threadId, except) {
  if (!owner || !threadId) return;
  return tabs(win).find(
    (tab) => tab !== except && ownerOf(viewFor(tab)) === owner && viewFor(tab).threadId === threadId
  );
}

// Agent tabs have their own drafts. Only the root tab settles a conversation.
// Children keep a local reference. Titles, preview URLs and access come from
// the current host snapshot, never a restored tab or a page request.
function threadTabRef({ kind, tabId, hostId, deviceId, childId, runId, spaceId }) {
  switch (kind) {
    case "tasks": return { kind, spaceId };
    case "agent": return { kind, childId };
    case "preview": return { kind, tabId };
    case "device": return { kind, hostId, deviceId };
    case "changes": return typeof runId === "string" ? { kind, runId } : { kind };
  }
}

function threadTabKey(tab) {
  if (tab.kind === "file") return "file:" + tab.position?.path;
  if (tab.kind === "changes") return "changes";
  return JSON.stringify(threadTabRef(tab));
}

function taskThreads(spaceId, ids) {
  const all = spaceId === allSpaces, reader = listedSpace(spaceId);
  if ((!all && !reader) || catalogPending) return [];
  return allHosts().flatMap(owner => {
    if (!owner.ready || owner.denied) return [];
    const { environmentId, threads } = owner;
    return ids.flatMap(threadId => {
      const row = threads.get(threadId);
      if (!row || (row.nested && !row.parentId)) return [];
      const root = row.parentId || threadId;
      if (!threads.has(root) || threads.get(root).nested || isContactThread(owner, root)) return [];
      const id = catalog.threadSpaces[JSON.stringify([environmentId, root])];
      const space = catalog.spaces.find(s => s.id === id);
      if (!space || !(all || sees(reader, space))) return [];
      return [{ environmentId, threadId, parentThreadId: row.parentId, title: row.title }];
    });
  });
}

function taskTabs(view, thread, space) {
  const root = thread?.id || view.parentThreadId;
  if (!catalog?.taskLinks || catalogPending || !root) return [];
  const id = space?.id ?? catalog.threadSpaces[JSON.stringify([view.environmentId, root])];
  space ??= catalog.spaces.find(s => s.id === id);
  if (!space) return [];
  const ids = new Set([root, ...(thread?.tabs ?? []).filter(t => t.kind === "agent").map(t => t.childId)]);
  // One row per Space lists the tasks this conversation and its subagents touched, open ones counted.
  const rows = new Map();
  for (const { spaceId, title, threadIds, closed } of catalog.taskLinks) {
    const project = listedSpace(spaceId);
    if (!threadIds?.some(key => ids.has(key)) || (id !== spaceId && !(title && project && sees(space, project)))) continue;
    if (!rows.has(spaceId)) rows.set(spaceId, { kind: "tasks", spaceId, threads: [...ids], open: 0 });
    if (!closed) rows.get(spaceId).open++;
  }
  const label = t("Tasks", "Zadania");
  return Array.from(rows.values(), row => ({ ...row, title: [label,
    row.spaceId !== id && spaceLabel(listedSpace(row.spaceId), t), row.open].filter(Boolean).join(" · ") }));
}

function threadTabDescriptor(view, ref = view.threadTab) {
  if (view.mode === "browser") {
    if (ref === view.threadTab && ownerOf(view)) return { ...ref, title: remoteTabLabel(view) };
    return;
  }
  const thread = threadFor(view);
  const owner = ownerOf(view);
  if (!thread || thread.nested || owner.denied || (!catalog && needsHome(view))) return;
  if (ref.kind === "preview" && (thread.settledAt || thread.archivedAt)) return;
  const entry = ref.kind === "preview" && ref === view.threadTab && sessions.get(view.id);
  const held = entry?.view === view && entry.browserTab;
  const page = held && held.owner === owner && held.routeId === owner.routeId &&
    held.threadId === thread.id && held.page.tabId === ref.tabId ? held.page : undefined;
  if (!owner.ready) return page;
  if (ref.kind === "tasks") return taskTabs(view, thread).find(tab => tab.spaceId === ref.spaceId);
  if (ref.kind === "agent") {
    const child = owner.threads.get(ref.childId);
    if (!child || child.parentId !== thread.id) return;
    return { kind: "agent", childId: child.id, title: child.title || "Subagent", live: child.live, status: child.status };
  }
  if (ref.kind === "file") {
    if (!ref.position) {
      try { ref.position = readLocal(ref.sealedPosition); } catch { return; }
    }
    return { kind: "file", position: ref.position, title: ref.position.path.split(/[\\/]/).at(-1), pinned: !!view.pinnedFile };
  }
  const key = threadTabKey(ref);
  const item = thread.tabs?.find(tab => threadTabKey(tab) === key);
  if (ref.kind === "changes") return { ...item, ...ref, title: item?.title || "Changes" };
  return item ?? page;
}

function markThreadTab(tab, view, owner, item, hidden, space) {
  const { kind } = view.threadTab;
  tab.setAttribute("nostreka-thread-tab", kind);
  tab.toggleAttribute("nostreka-separate", !!view.separateThreadTab);
  tab.toggleAttribute("nostreka-ended", !!view.endedAgent);
  tab.toggleAttribute("nostreka-temporary", kind === "file" && !view.pinnedFile);
  tab.toggleAttribute("nostreka-tab-attention", !!item?.attention);
  const unavailable = !item && !owner?.offlineTimer;
  const child = kind === "agent" && item && owner.threads.get(item.childId);
  const state = unavailable ? "offline" : child?.workState ?? (item?.live ? (item.status === "waiting" ? "waiting" : "running") : "");
  if (state) tab.setAttribute("nostreka-status", state);
  else tab.removeAttribute("nostreka-status");
  notice(tab, owner, unavailable);
  let title = item?.title || view.offlineLabel || t("Unavailable", "Niedostępne");
  // Tet can revoke a cross-Space link even while the worker is offline.
  if (!hidden && !item && kind === "tasks") {
    const task = taskTabs(view, threadFor(view), space).find(t => t.spaceId === view.threadTab.spaceId);
    if (task) title = task.title;
    else hidden = true;
  }
  describeThread(tab, state, child, !hidden && !view.shared && (!space || space.open), false,
    unavailable && (owner?.name || computerName(view)) +
      (owner?.denied ? t(" · Access denied", " · Brak dostępu") : owner?.ready || hidden ? t(" · Unavailable", " · Niedostępne") : " · Offline"));
  if (item?.kind === "changes") {
    if (title === "Changes") title = t("Changes", "Zmiany");
    if (item.plus || item.minus) title += "  +" + (item.plus || 0) + " −" + (item.minus || 0);
  }
  if (hidden) title = t("Unavailable", "Niedostępne");
  if (tab.label !== title && (!tab.zenStaticLabel || hidden)) {
    tab.ownerDocument.defaultView.gBrowser._setTabLabel(tab, title, { isContentTitle: true, _zenChangeLabelFlag: true });
  }
}

function threadParent(win, view) {
  if (!view.parentThreadId) return;
  return tabs(win).find(tab => belongsTo(view, viewFor(tab)));
}

function belongsTo(child, parent) {
  return parent?.threadId && child?.parentThreadId === parent.threadId &&
    child.environmentId === parent.environmentId && child.account === parent.account;
}

// Separation is local layout only. Keep the same host, thread, document
// and viewer. SessionStore never supplies authority to control a preview.
function placePreview(win, tab, view, separate) {
  let parent = threadParent(win, view);
  if (separate) {
    if (tab.splitView && parent?.group && tab.group === parent.group) {
      const selected = win.gBrowser.selectedTab;
      win.gZenViewSplitter.removeTabFromGroup(tab, undefined, { forUnsplit: true, changeTab: false });
      if (win.gBrowser.selectedTab !== selected) win.gBrowser.selectedTab = selected;
      besideTabs.delete(parent);
    }
    tab.removeAttribute("nostreka-fold-hidden");
  } else {
    parent ??= openView(win, threadView(ownerOf(view), threadFor(view)), true);
    parent.removeAttribute("nostreka-folded");
  }
  view.separateThreadTab = separate;
  remember(tab, view);
  if (parent) scheduleThreadTabs(parent);
}

function threadChildren(parent) {
  const view = viewFor(parent);
  return tabs(parent.ownerDocument.defaultView).filter(tab => belongsTo(viewFor(tab), view));
}

function closeThreadTabs(tab, view) {
  if (!view?.threadId) return;
  const win = tab.ownerDocument.defaultView;
  if (openTabFor(win, ownerOf(view), view.threadId, tab)) return;
  for (const child of threadChildren(tab)) {
    const current = viewFor(child);
    if (current.separateThreadTab || current.sealedDraft || current.sealedPending) continue;
    win.gBrowser.removeTab(child, { animate: false, skipSessionStore: true });
  }
}

function addThreadTab(parent, ref, pinnedFile) {
  const win = parent.ownerDocument.defaultView;
  const { threadId, environmentId, account, spaceId } = viewFor(parent);
  const zenWorkspaceId = parent.getAttribute("zen-workspace-id") || win.gZenWorkspaces.activeWorkspace;
  const tab = win.gBrowser.addTrustedTab(placeholder, {
    zenWorkspaceId, ownerTab: parent, createLazyBrowser: true, inBackground: true, skipAnimation: true,
  });
  tab.setAttribute("zen-workspace-id", zenWorkspaceId);
  remember(tab, { environmentId, account, spaceId, parentThreadId: threadId, threadTab: ref, pinnedFile });
  return tab;
}

function refreshThreadTab(win, child) {
  const current = viewFor(child);
  if (threadTabDescriptor(current)) return restore(child);
  if (current.id) clearView(current, child, true);
  else mark(child);
  if (!child.selected && !child.splitView && !current.sealedDraft && !current.sealedPending && current.threadTab.kind !== "file") {
    win.gBrowser.removeTab(child, { animate: false, skipSessionStore: true });
  }
}

// Older sessions can have several sync IDs for the same verified thread.
// Never discard an editor that may still have an unsaved change.
function removeDuplicateThreadTabs(win, parent, owner, threadId) {
  const copies = tabs(win).filter(tab => {
    const view = viewFor(tab);
    return view?.threadId === threadId && ownerOf(view) === owner && !view.threadTab &&
      !view.mode && !view.attachmentId && !view.originRef &&
      tab.getAttribute("zen-workspace-id") === parent.getAttribute("zen-workspace-id");
  });
  if (copies.length < 2) return;
  const spare = copies.filter(tab => {
    const view = viewFor(tab);
    return !tab.splitView && !tab.pinned && !view.sealedDraft && !view.sealedPending &&
      !view.sending && !view.resuming && !sessions.has(view.id);
  });
  const keep = spare.length === copies.length ? copies.find(tab => tab.selected) ?? copies[0] : null;
  for (const tab of spare) {
    if (tab === keep) continue;
    // Closing a redundant view must not settle the conversation on the host.
    allowClose.add(tab);
    win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
  }
}

// Draft edits call mark() too. Reconcile only on a new host snapshot or
// an explicit expansion, after SessionStore has bound restored children.
const tabSnapshots = new WeakMap();
const queuedParents = new WeakSet();
function scheduleThreadTabs(parent, revealEnded = false) {
  if (revealEnded && parent.hasAttribute("nostreka-show-ended")) {
    const view = viewFor(parent);
    for (const item of threadFor(view)?.tabs || []) {
      if (item.kind === "agent" && !item.live) view.dismissedTabs?.delete(threadTabKey(item));
    }
  }
  if (queuedParents.has(parent)) return;
  queuedParents.add(parent);
  SessionStore.promiseAllWindowsRestored.then(() => {
    queuedParents.delete(parent);
    const win = parent.ownerDocument.defaultView;
    const view = viewFor(parent);
    const owner = ownerOf(view);
    if (!windows.has(win) || !parent.isConnected || parent.closing || !view?.threadId || !owner?.ready) return;
    const thread = threadFor(view);
    if (thread?.nested) return;
    if (thread) removeDuplicateThreadTabs(win, parent, owner, thread.id);
    if (parent.closing || !parent.isConnected) return;
    const wanted = new Map();
    for (const item of thread?.tabs || []) {
      if (item.kind === "preview" && (thread.settledAt || thread.archivedAt)) continue;
      wanted.set(threadTabKey(item), item);
    }
    for (const task of taskTabs(view, thread)) wanted.set(threadTabKey(task), task);
    const dismissed = view.dismissedTabs;
    for (const key of dismissed || []) if (!wanted.has(key)) dismissed.delete(key);
    const children = threadChildren(parent);
    for (const child of children) {
      const current = viewFor(child);
      if (current.separateThreadTab) wanted.delete(threadTabKey(current.threadTab));
    }
    const available = [...wanted.keys()].filter(key => !dismissed?.has(key)).length;
    if (available) parent.setAttribute("nostreka-has-tabs", available);
    else parent.removeAttribute("nostreka-has-tabs");
    parent.toggleAttribute("nostreka-tab-attention", Array.from(wanted.values()).some(t => t.attention));
    for (const child of children) {
      const current = viewFor(child);
      if (current.separateThreadTab) continue;
      wanted.delete(threadTabKey(current.threadTab));
      // The next catalog refresh will reconcile task links once Tet has looked up the parent.
      if (current.threadTab.kind === "tasks" && (catalogPending || catalog === undefined ||
          (catalog?.threadSpaces && sidebarPlacement(view, owner) === undefined))) continue;
      refreshThreadTab(win, child);
    }
    const workspace = parent.getAttribute("zen-workspace-id");
    if (parent.hidden || parent.hasAttribute("nostreka-folded") ||
        (workspace && workspace !== win.gZenWorkspaces.activeWorkspace)) return;
    for (const [key, item] of wanted) {
      if (!key || dismissed?.has(key) || item.remoteBrowserState === "expired") continue;
      if (item.kind === "agent" && !item.live && !parent.hasAttribute("nostreka-show-ended")) continue;
      addThreadTab(parent, threadTabRef(item));
    }
  }).catch(unavailable);
}

// Only replace the pair we opened. Leave a manually edited split alone.
const besideTabs = new WeakMap();
function splitBeside(win, parent, tab) {
  if (win.gBrowser.selectedTab !== tab || parent === tab || tab.splitView ||
      parent.getAttribute("zen-workspace-id") !== tab.getAttribute("zen-workspace-id") ||
      [parent, tab].some(t => !t.isConnected || t.closing || t.hidden || t.pinned)) return;
  if (parent.splitView) {
    const previous = besideTabs.get(parent);
    if (!previous?.splitView || parent.group !== previous.group || parent.group?.tabs.length !== 2) return;
    win.gZenViewSplitter.removeTabFromGroup(previous, undefined, { forUnsplit: true, changeTab: false });
  }
  win.gZenViewSplitter.splitTabs([parent, tab], undefined, 1);
  if (parent.splitView && parent.group === tab.group) besideTabs.set(parent, tab);
}

// The person followed an agent's request to this page. Its view hears of that once. A restored
// tab or a reload only shows the page, because taking control has to be somebody's choice.
function helpOnPage(tab, { asked, taken, private: hidden, note }) {
  const view = viewFor(tab);
  const event = { type: "pageHelp", help: { asked, taken, private: hidden, note } };
  const entry = sessions.get(view.id);
  if (entry?.ready && valid(entry)) push(entry, event);
  else view.pendingHelp = event;
}

async function openThreadTab(entry, { tab: requested, beside, pinned, focusId, help }) {
  const { win, view } = entry;
  if (view.mode === "browser") {
    if (requested === null) return showRemoteThread(win, pageOf(view), beside && entry.tab);
    const pages = await sync.browserAdmin(sync.fleet, ownerOf(view).host, "catalog");
    const next = pages.find(row => row.remote.tab === requested?.tabId);
    if (next && valid(entry) && inFront(entry)) await showRemotePage(win, next);
    return;
  }
  if (view.tetParent) {
    if (requested === null && view.parentThreadId) return closeHelper(view.tetParent.view, true);
    if (requested?.kind !== "agent" || view.parentThreadId || !threadTabDescriptor(view, requested))
      throw new Error("Subagent unavailable");
    return openHelper(entry, { environmentId: view.environmentId, threadId: requested.childId, messageId: focusId }, view.threadId);
  }
  if (requested === null && view.threadTab) return openThread(win, ownerOf(view), view.parentThreadId);
  let parent = view.threadTab ? threadParent(win, view) : entry.tab;
  let tet;
  if (view.mode === "tet") {
    const page = view.jobPages?.find(t => t.tabId === requested?.tabId && t.kind === "preview");
    const owner = page && hostFor(page.job.environmentId);
    const job = owner?.threads.get(page.job.threadId);
    if (!owner?.ready || !job?.tabs?.some(t => t.kind === "preview" && t.tabId === page.tabId))
      throw new Error("Job page unavailable");
    requested = page;
    parent = openTabFor(win, owner, job.id) ?? openView(win, threadView(owner, job), true);
    tet = entry.tab || tetTab(win, view);
  }
  const root = parent && viewFor(parent);
  if (!root?.threadId || root.mode || !ownerOf(root)?.ready || !threadFor(root)) throw new Error("Missing thread");
  if (requested === null) return focusTab(win, parent);
  let ref = threadTabRef(requested);
  if (requested.kind === "file") {
    const { path, line, endLine, column, anchor, fromDisk } = requested.position;
    if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\0")) throw new Error("Invalid file");
    const position = { path, line, endLine, column, anchor, fromDisk };
    ref = { kind: "file", position, sealedPosition: protectLocal(position) };
  }
  if (!ref) throw new Error("Invalid tab");
  const descriptor = threadTabDescriptor(root, ref);
  const key = threadTabKey(ref);
  // deviceOpen can resolve just before the device subscription publishes
  // its delta. The tab stays inert until the host actually lists this device.
  if (!descriptor && root.openingDevice !== key) throw new Error("Unavailable tab");
  if (ref.kind === "device") delete root.openingDevice;
  root.dismissedTabs?.delete(key);
  const children = threadChildren(parent);
  let tab = children.find(child => threadTabKey(viewFor(child).threadTab) === key);
  if (ref.kind !== "preview" || (help?.asked?.page.tabId ?? help?.note?.tabId) !== ref.tabId) help = null;
  if (tab && help) helpOnPage(tab, help);
  if (tab && viewFor(tab).separateThreadTab && !tet) return focusTab(win, tab, focusId);
  parent.removeAttribute("nostreka-folded");
  if (descriptor?.kind === "agent" && !descriptor.live) {
    parent.setAttribute("nostreka-show-ended", "true");
    scheduleThreadTabs(parent, true);
  }
  if (!tab && ref.kind === "file" && !pinned) {
    tab = children.find(child => child.hasAttribute("nostreka-temporary"));
  }
  let update;
  if (!tab) {
    tab = addThreadTab(parent, ref, ref.kind === "file" && pinned ? true : undefined);
    if (help) helpOnPage(tab, help);
  }
  else if (ref.kind === "file" || ref.kind === "changes") update = updateThreadTab(tab, ref, pinned);
  tab.removeAttribute("nostreka-fold-hidden");
  await focusTab(win, tab, focusId);
  if (tet || beside) splitBeside(win, tet || parent, tab);
  return update;
}

async function updateThreadTab(tab, ref, pinned) {
  const view = viewFor(tab);
  view.threadTab = ref;
  if (ref.kind === "file" && pinned) view.pinnedFile = true;
  remember(tab, view);
  const entry = sessions.get(view.id);
  if (entry?.ready && valid(entry)) {
    const state = await ready(entry);
    if (view.threadTab === ref) push(entry, { type: "state", state });
  }
}

async function threadTabComment({ win, view }, { path, line, pick }) {
  const parent = threadParent(win, view);
  if (!parent || !["changes", "file", "preview"].includes(view.threadTab?.kind) ||
      typeof path !== "string" || typeof line !== "string") throw new Error("Invalid comment");
  const root = viewFor(parent);
  await focusTab(win, parent);
  if (parent.closing || viewFor(parent) !== root || !ownerOf(root)?.ready) throw new Error("Thread unavailable");
  const entry = sessions.get(root.id);
  const comment = { type: "threadTabComment", path, line, pick };
  if (entry?.ready && valid(entry)) push(entry, comment);
  else root.pendingComment = comment; // A discarded parent reloads on selection.
}

function reopenDraft(win, closedId) {
  const tab = SessionStore.undoCloseById(closedId, false, win);
  if (!tab?.isConnected || tab.closing) throw new Error("Draft tab unavailable");
  if (viewFor(tab)) return tab;
  // SessionStore returns the tab before our window listeners restore its view.
  return new Promise((resolve, reject) => {
    const listeners = new win.AbortController();
    const done = event => {
      if (event.type !== "unload" && event.target !== tab) return;
      listeners.abort();
      // restore() closes a duplicate itself and focuses the live draft.
      if (event.type === "TabClose" && !allowClose.has(tab)) reject(new Error("Draft tab closed"));
      else resolve(tab);
    };
    for (const type of ["SSTabRestoring", "SSTabRestored", "TabClose", "unload"]) {
      win.addEventListener(type, done, { signal: listeners.signal });
    }
  });
}

// Why the list can be empty: threads are still on their way, or their computer cannot be reached.
function threadSources() {
  const online = new Set(sync.fleet?.onlineRoutes);
  const offline = new Set();
  // The list of computers itself arrives a moment after the browser starts.
  let loading = catalogPending ? !homeOffline :
    !hostRoutes && (sync.status === "connecting" || (sync.status === "ready" && !!sync.fleet));
  if (!hostRoutes && sync.status === "offline") offline.add("Connect");
  if (catalogPending && homeOffline) offline.add("Tet");
  const known = new Set();
  for (const owner of allHosts()) {
    known.add(owner.routeId);
    if (owner.ready || owner.denied || owner.setup) continue;
    if (owner === host || owner.offlineTimer || online.has(owner.routeId)) loading = true;
    else offline.add(owner.name);
  }
  // A computer that has slept since this browser started has no connection yet, only a grant.
  for (const route of sync.services) {
    if (!hostRoutes?.has(route.id) || known.has(route.id) || sync.hasLocalHost(route.id)) continue;
    if (online.has(route.id)) loading = true;
    else offline.add(sync.computerNames[route.id] || t("Computer", "Komputer"));
  }
  return { loading, offline: [...offline] };
}

// Never persist the list. The latest tab state is authoritative even when the
// user already sent or cleared a draft from an earlier close of that thread.
// What the person is needed for on a page, in the words of the list.
function needOf({ notices }) {
  const page = notices?.find(notice => notice.page)?.page;
  return page && pageNeed(page, t);
}

function conversationRows(win, scope, contactSpace = scope, waiting = false, selectedActions) {
  const rows = [];
  const id = ref => JSON.stringify([ref.environmentId, ref.threadId]);
  const homes = catalog?.threadSpaces;
  const history = waiting ? [] : catalog?.history.filter(row => (!scope || row.spaceId === scope) && !row.isDocument) || [];
  const linked = new Map(history.filter(row => row.live).map(row => [id(row.live), row]));
  const local = new Map();
  function collect(view, open, closedId) {
    if (!view || view.threadTab || view.attachmentId || view.mode || view.originRef && !view.threadId) return;
    const owner = ownerOf(view);
    const spaceId = homes?.[id(view)] || view.spaceId || "personal";
    if (!owner || owner.denied || (scope && spaceId !== scope)) return;
    if (view.threadId) {
      if (local.has(id(view)) || !owner.threads.has(view.threadId)) return;
      local.set(id(view), null);
    }
    if (!view.sealedDraft || view.sealedPending) return;
    try {
      const { text, quote, files } = draft(view);
      const sample = text?.trim() || quote || files?.[0]?.name;
      if (!sample) return;
      const row = { draft: sample, open, closedId, view };
      if (view.threadId) local.set(id(view), row);
      else rows.push({ ...row, spaceId, source: owner.name, refs: [], time: 0 });
    } catch { /* A locked profile still has its thread list. */ }
  }
  // Updating the count must not load closed tabs or decrypt drafts.
  if (!waiting) {
    for (const tab of tabs(win)) collect(viewFor(tab), () => focusTab(win, tab));
    for (const closed of SessionStore.getClosedTabDataForWindow(win)) {
      const saved = closed.state?.extData?.[sessionKey];
      if (!saved) continue;
      try {
        const view = JSON.parse(saved);
        collect(view, () => {
          const owner = ownerOf(view);
          if (owner && !owner.denied) return reopenDraft(win, closed.closedId);
        }, closed.closedId);
      } catch { /* Ignore incomplete session data. */ }
    }
  }
  for (const owner of allHosts()) {
    if (owner.denied) continue;
    for (const thread of owner.threads.values()) {
      if (waiting && (thread.scheduledInBackground || status(thread) !== "waiting")) continue;
      if (thread.nested || isContactThread(owner, thread.id)) continue;
      const ref = { source: "seszat", environmentId: owner.environmentId, threadId: thread.id };
      const key = id(ref);
      const hiddenHelper = catalog?.hiddenHelpers?.[key];
      if (thread.createdBy === "system" && hiddenHelper === undefined) continue;
      const past = linked.get(key);
      const spaceId = homes ? homes[key] : "personal";
      if (!spaceId || (scope && spaceId !== scope)) continue;
      const saved = local.get(key);
      rows.push({ spaceId, hiddenHelper, scheduledInBackground: thread.scheduledInBackground, title: past?.title || thread.title, source: owner.name, refs: past ? [ref, past.ref] : [ref],
        time: Date.parse(thread.lastMessageAt) || 0, need: needOf(thread), preview: thread.handedBack ? pageBackText(t) : thread.preview, draft: saved?.draft,
        shareUnavailable: !!(thread.archivedAt || thread.settledAt),
        closedId: saved?.closedId,
        ask: thread.notices?.find(notice => ["question", "approval"].includes(notice.kind))?.id,
        status: away(owner) ? "offline" : shownStatus(thread), unread: thread.unread,
        prAttention: thread.pullRequests?.some(pr => pr.attention),
        background: thread.workState === "background" &&
          backgroundLabel(thread, !homes || listedSpace(spaceId)?.open, pl),
        async open(hit) {
          if (hit?.source === "seszat") await broker("resolve", { ref: hit, spaceId });
          if (hostFor(owner.environmentId) !== owner || owner.denied || !owner.threads.has(thread.id)) return;
          if (hit && (spaceOf(ref) !== spaceId || isContactThread(owner, thread.id))) return;
          if (saved && !hit) return saved.open();
          if (["chatgpt", "backup"].includes(hit?.source)) return openReference(win, { ref: hit, spaceId });
          return openWaitingThread(win, owner, owner.threads.get(thread.id), hit?.messageId);
        } });
    }
  }
  const home = homeHost();
  if (!home || home.denied) return rows;
  for (const row of history) {
    if (!["chatgpt", "backup"].includes(row.ref.source) || row.live && hostFor(row.live.environmentId)?.threads.has(row.live.threadId)) continue;
    const { spaceId } = row;
    rows.push({ spaceId, title: row.title, source: row.ref.source === "backup" ? "Nostreka" : "ChatGPT", refs: [row.ref], time: Date.parse(row.createdAt) || 0,
      open: ref => openReference(win, { ref: ref || row.ref, spaceId }) });
  }
  const spaceId = contactSpace;
  const contact = catalog.contact;
  const thread = home.threads.get(contact?.threadId);
  if (waiting) {
    for (const action of catalog.integrationActions ?? []) {
      const threadId = action.origin?.threadId;
      if (!threadId || (action.status !== "pending" && !selectedActions?.has(action.id))) continue;
      if (threadId === contact?.threadId) {
        rows.push({ action, spaceId: action.spaceId, title: "Tet", refs: [], status: "waiting", time: Date.parse(action.createdAt),
          open: () => openTet(win, "personal", { messageId: "integration/" + action.id }) });
        continue;
      }
      const owner = allHosts().find(h => !h.denied && h.threads.has(threadId));
      const thread = owner?.threads.get(threadId);
      rows.push({ action, spaceId: action.spaceId, title: thread?.title, refs: [], status: "waiting",
        time: Date.parse(action.createdAt), open: owner && (() => {
          if (owner.denied || !owner.threads.has(threadId)) throw new Error("Thread unavailable");
          return openLinkedThread(win, owner, threadId, thread.parentId);
        }) });
    }
    for (const job of catalog.waitingJobs ?? []) {
      const owner = hostFor(job.environmentId);
      if (owner && !owner.denied && owner.threads.has(job.threadId)) continue;
      rows.push({ spaceId: job.spaceId, title: job.title, source: "Tet", refs: [], status: "waiting", time: 0,
        preview: job.page && pageNeed(job.page, t), job: jobKey(job),
        open: () => openTetRequest(win, job.spaceId, job.requestId, true) });
    }
    for (const { id, spaceId, name } of catalog.integrationSignIns ?? []) {
      rows.push({ spaceId, title: name, integration: id, refs: [], status: "waiting", time: 0,
        source: t("Sign in required", "Wymagane logowanie"),
        open: () => openSettings(win, "integrations", { integrationId: id }) });
    }
    for (const { spaceId, title, issue } of catalog.decisions ?? []) {
      rows.push({ spaceId, title, issue, source: "Kata", refs: [], status: "waiting", time: 0,
        open: () => openSpace(win, spaceId, { issue }) });
    }
    if (!(thread ? status(thread) === "waiting" : catalog.contactWaiting)) return rows;
  }
  const earlier = history.filter(row => row.spaceId === spaceId && row.ref.source === "tet");
  const panel = { account: home.account, environmentId: home.environmentId, spaceId };
  let sample;
  if (!waiting) {
    try { loadTetDraft(panel); sample = draft(panel).text?.trim(); } catch { /* Locked profile. */ }
  }
  rows.push({ spaceId, title: "Tet", tet: true, source: home.name, unread: !!catalog.unread,
    refs: [contact, ...earlier.map(row => row.ref)].filter(Boolean), draft: sample, preview: thread?.preview,
    time: Date.parse(thread?.lastMessageAt || catalog.contactLastMessageAt || earlier[0]?.createdAt) || 0,
    status: (!catalog.available && !catalog.offlineTimer) || away(home) ? "offline" : thread ? status(thread) : catalog.contactWaiting ? "waiting" : "",
    async open(ref) {
      const targetSpace = ref?.source === "tet" ? "personal" : spaceId;
      if (ref) await broker("resolve", { ref, spaceId: targetSpace, contact: true });
      if (home !== homeHost() || home.denied) return;
      return openTet(win, targetSpace, ref);
    } });
  return rows;
}

function browserRoutes() {
  const device = sync.fleet?.recipient;
  return !device || sync.routeError ? [] : sync.services.filter(r =>
    !r.pending && r.service === "browser" && r.device === device);
}

function browserPeer(owner) {
  const routeId = owner?.routeId ?? owner?.browserRouteId;
  return routeId && sync.services.find(route => route.id === routeId && route.service === "host" &&
    route.device === sync.fleet?.recipient && !route.pending)?.host;
}

function visibleThread(owner, thread) {
  const placement = sidebarPlacement({ environmentId: owner.environmentId, threadId: thread.id }, owner);
  const space = catalog?.spaces.find(s => s.id === (placement || "personal"));
  return !catalogPending && (catalog || !(selectedHome || sync.tetRouteId || sync.hasHomePin)) &&
    placement !== null && (!catalog?.threadSpaces || placement !== undefined) &&
    (!placement || !!space);
}

function remotePageMeta(page) {
  if (!page || (!page.title && !page.origin && !page.private)) return undefined;
  return { title: page.title || "", origin: page.origin || "", private: !!page.private };
}

function remotePageHidden({ remote, environmentId }, owner, threadId = remote.thread) {
  if (remote.peer === "@personal") return false;
  const usesHome = !!(catalog || catalogPending || selectedHome || sync.tetRouteId || sync.hasHomePin);
  if (!usesHome) return false;
  if (catalogPending || !catalog) return true;
  const raw = sidebarPlacement({ environmentId, threadId }, owner);
  const placement = raw !== undefined ? raw :
    catalog.assignments?.find(({ ref }) => ref.environmentId === environmentId && ref.threadId === threadId)?.spaceId;
  const space = placement && catalog.spaces.find(s => s.id === placement);
  if (space) return false;
  return catalog.spaces.some(s => s.visibleToOthers === false);
}

function remoteTabLabel(view) {
  const page = view.remotePage;
  if (!page) return t("Remote tab", "Zdalna karta");
  if (page.private) return t("Private tab", "Karta prywatna");
  const { concealed } = remotePageTarget({ environmentId: view.environmentId, remote: view.threadTab.remoteBrowser });
  if (concealed) return t("Remote tab", "Zdalna karta");
  const site = page.origin ? page.origin.replace(/^https?:\/\//i, "").replace(/\/.*$/, "") : "";
  return page.title || site || page.origin || t("Remote tab", "Zdalna karta");
}

// A work host can identify the conversation but is never needed to see the page.
function remotePageTarget({ remote, environmentId }) {
  if (remote.peer === "@personal") return { personal: true, concealed: false };
  const owner = hostFor(environmentId);
  const source = owner?.threads.get(remote.thread);
  const parentId = source?.parentId ?? remote.thread;
  if (!owner?.ready || owner.denied || (hostRoutes && owner.routeId && !hostRoutes.has(owner.routeId))) {
    const concealed = remotePageHidden({ remote, environmentId }, owner, parentId);
    return { offline: true, hidden: concealed, concealed };
  }
  const thread = source?.parentId ? owner.threads.get(source.parentId) : source;
  if (!thread || thread.nested || thread.archivedAt || thread.settledAt) {
    const concealed = remotePageHidden({ remote, environmentId }, owner, thread?.id ?? parentId);
    return { hidden: concealed, concealed };
  }
  const item = thread.tabs?.find(tab => tab.kind === "preview" && tab.tabId === remote.tab && tab.remoteBrowserState !== "expired" &&
    sameBrowserTab(tab.remoteBrowser, remote));
  const peer = browserPeer(owner);
  if ((peer || !item) && peer !== remote.peer) {
    const concealed = remotePageHidden({ remote, environmentId }, owner, thread.id);
    return { hidden: concealed, concealed };
  }
  return { owner, thread, item, hidden: !visibleThread(owner, thread),
    concealed: remotePageHidden({ remote, environmentId }, owner, thread.id) };
}

function sameBrowserTab(a, b) {
  return a && a.tab === b.tab && a.worker === b.worker && a.browser === b.browser &&
    a.peer === b.peer && a.thread === b.thread;
}

function pageOf(view) {
  return { environmentId: view.environmentId, remote: threadTabDescriptor(view).remoteBrowser };
}

function showRemoteThread(win, page, beside) {
  const { owner, thread, hidden } = remotePageTarget(page);
  if (!thread || hidden) throw new Error("Thread unavailable.");
  if (!beside) return openThread(win, owner, thread.id);
  const parent = openTabFor(win, owner, thread.id) ?? openView(win, threadView(owner, thread), true);
  splitBeside(win, parent, beside);
}

function showRemotePage(win, page, replace) {
  const { remote, environmentId, generation } = page;
  const route = browserRoutes().find(r => r.host === remote.browser);
  if (!route || !windows.has(win)) throw new Error("Browser unavailable.");
  const remotePage = remotePageMeta(page);
  const existing = tabs(win).find(tab => {
    const view = viewFor(tab);
    return view?.mode === "browser" && view.routeId === route.id && view.environmentId === environmentId &&
      sameBrowserTab(view.threadTab.remoteBrowser, remote);
  });
  if (existing && !replace) {
    const current = viewFor(existing);
    if (JSON.stringify(current.remotePage) !== JSON.stringify(remotePage)) {
      current.remotePage = remotePage;
      mark(existing);
      if (win.gBrowser.selectedTab === existing) updateAddress(win);
    }
    return focusTab(win, existing);
  }
  const view = { mode: "browser", environmentId, routeId: route.id, generation, account: null, separateThreadTab: true,
    remotePage, threadTab: { kind: "preview", tabId: remote.tab, remoteBrowser: remote } };
  if (!replace) { openView(win, view); return; }
  release(viewFor(replace));
  remember(replace, view);
  restore(replace);
}

async function currentRemotePage({ environmentId, remote }) {
  const rows = await sync.browserAdmin(sync.fleet, remote.browser, "catalog");
  const page = rows.find(row => row.environmentId === environmentId && sameBrowserTab(row.remote, remote));
  if (!page) throw new Error("Remote tab unavailable.");
  return page;
}

function remoteTabsFor(win) {
  return {
    routes: browserRoutes,
    connected: () => !!sync.fleet,
    configured: () => sync.fleet?.hosts?.some(h => h.services.includes("browser")),
    setup: () => openSettings(win, "fleet-browser"),
    create: () => newRemoteTab(win),
    load: route => sync.browserAdmin(sync.fleet, route.host, "catalog"),
    async closeUnused(pages) {
      const fleet = sync.fleet;
      let closed = 0;
      for (const [host, group] of Map.groupBy(pages, page => page.remote.browser)) {
        const result = await sync.browserAdmin(fleet, host, "closeUnused", { pages: group }).catch(() => null);
        closed += result?.closed ?? 0;
      }
      return { closed };
    },
    // Another device can change a personal tab’s invitation. Follow only the same live document.
    reconcile(pages) {
      for (const tab of tabs(win)) {
        const view = viewFor(tab);
        if (view?.mode !== "browser" || !ownerOf(view)) continue;
        const old = view.threadTab.remoteBrowser;
        const next = pages.find(({ personal, environmentId, remote }) =>
          remote.browser === old.browser && remote.worker === old.worker && remote.tab === old.tab &&
          (personal || (environmentId === view.environmentId && sameBrowserTab(old, remote))));
        if (!next) continue;
        if (typeof next.generation === "number" && typeof view.generation === "number" && next.generation < view.generation) continue;
        if (next.personal && (next.environmentId !== view.environmentId || !sameBrowserTab(old, next.remote))) {
          showRemotePage(win, next, tab);
        } else {
          const meta = remotePageMeta(next);
          if (JSON.stringify(view.remotePage) !== JSON.stringify(meta)) {
            view.remotePage = meta;
            mark(tab);
            if (win.gBrowser.selectedTab === tab) updateAddress(win);
          }
        }
        if (typeof next.generation === "number") viewFor(tab).generation = next.generation;
      }
    },
    describe(page) {
      const { thread, hidden, concealed, offline, personal } = remotePageTarget(page);
      const masked = page.private || concealed;
      const title = page.private ? t("Private tab", "Karta prywatna") :
        (!masked && (page.title || page.origin)) || t("Remote tab", "Zdalna karta");
      const controller = page.controller === "you" ? t("You", "Ty") :
        page.controller === "another-viewer" ? t("Another device", "Inne urządzenie") : "Agent";
      const reason = personal ? t("Personal", "Osobista") : offline ? t("Computer offline", "Komputer offline") :
        !thread ? t("Thread unavailable", "Wątek niedostępny") : "";
      const tag = JSON.stringify(["page", page.environmentId, page.remote.tab]);
      const waiting = !!thread?.notices?.some(notice => notice.tag === tag);
      return { title, waiting, detail: [waiting && t("Waiting for you", "Czeka na Ciebie"), reason, controller,
        !masked && !hidden && thread?.title].filter(Boolean).join(" · "), site: !masked && page.origin, locked: !!(page.private || concealed) };
    },
    async open(page) {
      const route = browserRoutes().find(r => r.host === page.remote.browser);
      if (!route) throw new Error("Browser unavailable");
      const live = await currentRemotePage(page);
      if (!browserRoutes().some(r => r.id === route.id)) throw new Error("Browser unavailable");
      return showRemotePage(win, live);
    },
  };
}

function publicAddress(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port || url.username || url.password || url.href.length > 4096) return;
  const name = url.hostname.replace(/\.$/, "");
  if (!name.includes(".") || /\.(localhost|local|internal)$/.test(name) ||
      /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.[\d.]+$/.test(name)) return;
  return url.href;
}

function pickInvite(win, from) {
  const choices = [], filed = [];
  if (from) choices.push({ label: t("Personal · Only you", "Osobista · Tylko Ty"), target: null });
  for (const owner of allHosts()) {
    const peer = browserPeer(owner);
    const device = peer && sync.fleet.devices[peer];
    if (!canDraft(owner) || !owner.threadMenu?.operate || !device || device.browserAccess === false ||
        (device.household && !device.browserAccess)) continue;
    const { environmentId } = owner;
    const routeId = owner.routeId ?? owner.browserRouteId;
    const title = t("New thread", "Nowy wątek");
    choices.push({ label: title + " · " + owner.name, target: { environmentId, routeId, peer, create: true, title } });
    for (const thread of owner.threads.values()) {
      if (thread.scheduledInBackground || thread.nested || thread.archivedAt || thread.settledAt || thread.readOnly || thread.recipient || thread.fenced ||
          catalog?.hiddenHelpers?.[JSON.stringify([environmentId, thread.id])] ||
          isContactThread(owner, thread.id) || !visibleThread(owner, thread)) continue;
      const target = { environmentId, routeId, peer, threadId: thread.id };
      const space = listedSpace(catalog?.threadSpaces?.[JSON.stringify([environmentId, thread.id])]);
      const row = { label: [thread.title || title, space?.archived && spaceLabel(space, t), owner.name].filter(Boolean).join(" · "), target };
      if (from?.threadId === thread.id && from.environmentId === environmentId) choices.splice(1, 0, row);
      else (space?.archived ? filed : choices).push(row);
    }
  }
  choices.push(...filed);
  const title = t("Invite agent", "Zaproś agenta");
  if (!choices.length) {
    if (Services.prompt.confirm(win, title, t("No computer with browser access is online. Open Fleet?",
      "Żaden komputer z dostępem do przeglądarki nie jest online. Otworzyć Flotę?"))) openSettings(win, "fleet");
    return;
  }
  const index = {};
  if (Services.prompt.select(win, from ? t("New remote tab", "Nowa zdalna karta") : title,
    t("The agent in the selected thread can see this page. You keep control until you hand it over. No turn starts.",
      "Agent w wybranym wątku zobaczy tę stronę. Sterujesz nią, dopóki jej nie oddasz. Zaproszenie nie uruchamia tury."),
    choices.map(row => row.label), index)) return choices[index.value].target;
}

function invitePage(win, page, target) {
  return sync.browserAdmin(sync.fleet, page.remote.browser, "invite", { page, target, ref: win.crypto.randomUUID() });
}

async function inviteRemoteTab(entry, { id, epoch, detach }) {
  const { view, win, tab } = entry;
  const current = () => valid(entry) && inFront(entry) && id && id === entry.viewerId;
  if (!current()) throw new Error("Viewer unavailable.");
  const page = await currentRemotePage(pageOf(view));
  if (!current() || !page.personal || page.generation !== epoch || detach !== (page.remote.peer !== "@personal"))
    throw new Error("Tab changed.");
  const target = detach ? null : pickInvite(win);
  if (target === undefined || !current()) return;
  const next = await invitePage(win, page, target);
  if (valid(entry)) showRemotePage(win, next, view.mode === "browser" ? tab : undefined);
}

export async function newRemoteTab(win, address, from) {
  const title = t("New remote tab", "Nowa zdalna karta");
  const fleet = sync.fleet;
  const primary = fleet?.hosts.find(h => h.placement === "open" && h.services.includes("browser"));
  if (!primary || !browserRoutes().some(r => r.host === primary.id)) {
    if (Services.prompt.confirm(win, title, t("Set up a remote browser or enable access for this computer in Fleet.",
      "Skonfiguruj zdalną przeglądarkę lub włącz dostęp dla tego komputera we Flocie."))) await openSettings(win, "fleet-browser");
    return;
  }
  const input = { value: address ?? "https://" };
  let url = publicAddress(address);
  const prompt = Services.prompt;
  const help = t("Enter a public HTTPS address. This tab is yours until you invite an agent.",
    "Wpisz publiczny adres HTTPS. Tylko Ty widzisz kartę, dopóki nie zaprosisz agenta.");
  while (!url) {
    if (!prompt.prompt(win, title, help, input, null, {})) return;
    url = publicAddress(input.value.trim());
    if (!url) prompt.alert(win, title, t("Use a public HTTPS address without credentials.", "Użyj publicznego adresu HTTPS bez danych logowania."));
  }
  const target = from ? pickInvite(win, from) : null;
  if (target === undefined) return;
  const ref = win.crypto.randomUUID();
  while (fleet === sync.fleet && windows.has(win)) {
    let page;
    try { page = await sync.browserAdmin(fleet, primary.id, "personal", { url, ref }); }
    catch (error) {
      if (error.status === 426) {
        if (prompt.confirm(win, title, t("Update the remote browser in Fleet to open personal tabs.",
          "Zaktualizuj zdalną przeglądarkę we Flocie, aby otwierać karty osobiste."))) await openSettings(win);
        return;
      }
      if (!win.closed && prompt.confirm(win, title, t("Couldn’t open the remote tab. Try again?", "Nie udało się otworzyć zdalnej karty. Spróbować ponownie?"))) continue;
      return;
    }
    if (target) {
      try { page = await invitePage(win, page, target); }
      catch {
        if (!win.closed) prompt.alert(win, title, t("Check who can see this tab. The invitation couldn’t be confirmed.",
          "Sprawdź, kto widzi kartę. Nie udało się potwierdzić zaproszenia."));
      }
    }
    if (fleet === sync.fleet && windows.has(win)) showRemotePage(win, page);
    return;
  }
}

function openLinkedThread(win, host, threadId, parentThreadId) {
  if (!parentThreadId) return openThread(win, host, threadId);
  const parent = openTabFor(win, host, parentThreadId) ??
    openView(win, threadView(host, host.threads.get(parentThreadId)), true);
  return openThreadTab({ win, tab: parent, view: viewFor(parent) }, { tab: { kind: "agent", childId: threadId } });
}

export function openHostThread(win, environmentId, threadId) {
  const owner = hostFor(environmentId);
  const thread = owner?.threads.get(threadId);
  if (!thread || !windows.has(win)) throw new Error("Thread unavailable");
  return openLinkedThread(win, owner, threadId, thread.parentId);
}

async function openThread(win, owner, threadId, focusId) {
  const thread = owner?.threads.get(threadId);
  if (!owner || !windows.has(win) || !thread || thread.nested) return;
  if (isContactThread(owner, threadId)) return openTet(win, "personal", focusId ? { threadId, messageId: focusId } : undefined);
  const existing = openTabFor(win, owner, threadId);
  const tab = existing ?? openView(win, threadView(owner, thread, focusId));
  claimBrowser(tab);
  if (existing) return focusTab(win, existing, focusId);
}

// Background restoration and window focus do not choose a desktop.
function claimBrowser(tab, explicit = false) {
  const view = viewFor(tab);
  const owner = ownerOf(view);
  if (!owner?.standingBrowserTabs || !view.threadId || view.threadTab) return;
  const thread = owner.threads.get(view.threadId);
  // Only an explicit move needs to replace an already claimed live channel.
  const replace = explicit || !view.browserClaimedAt;
  view.browserClaimedAt = Date.now();
  saveView(tab, view);
  if (thread) offerAgentTabs(owner, [thread], replace ? tab : undefined);
}

export function browserClaimedAt(tab) {
  return viewFor(tab)?.browserClaimedAt ?? 0;
}

function threadView(owner, thread, focusId) {
  const threadId = thread.id;
  const originRef = catalog?.history.find(row => row.live?.threadId === threadId &&
    row.live.environmentId === owner.environmentId)?.ref;
  return { environmentId: owner.environmentId, threadId, focusId, originRef,
    inspecting: !!(thread.settledAt || thread.archivedAt) };
}

// Only Undo Close Tab can override a settlement. A session restore or a
// stale sidebar from a sleeping computer must respect the host's decision.
export function willReopen(tab) {
  reopening.add(tab);
}

function restore(tab, reconnect) {
  const win = tab.ownerDocument.defaultView;
  if (!windows.has(win) || tab.closing || !tab.isConnected) {
    return;
  }
  let view = viewFor(tab);
  if (!view) {
    const saved = SessionStore.getCustomTabValue(tab, sessionKey);
    if (!saved) {
      return;
    }
    // An unscoped saved draft must never inherit a newly mapped person.
    view = { account: undefined, ...JSON.parse(saved) };
    if (view.mode === "tet") {
      const existing = tabs(win).find(other => other !== tab && viewFor(other)?.mode === "tet");
      if (existing) {
        const focus = reopening.delete(tab) || tab.selected;
        allowClose.add(tab);
        win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
        if (focus) focusTet(win, existing).catch(unavailable);
        return;
      }
    }
    if (view.threadTab?.kind !== "preview" || view.separateThreadTab !== true) delete view.separateThreadTab;
    remember(tab, view);
  }
  if (!viewOrigin) ensureClient();
  if (view.mode === "tet") {
    const home = homeHost();
    if (!home || home.denied) return;
    if (ownerOf(view) !== home) {
      release(view);
      view = tetView(home);
      remember(tab, view);
    } else loadTetDraft(view);
  }
  // Only an incoming reference can wait for its first identity. A draft
  // created on this computer must keep the original account, even offline.
  if (view.shared && !view.sealedDraft && !view.sealedPending) {
    const target = hostFor(view.environmentId);
    if (target?.ready && (target.threads.has(view.threadId) ||
        target.byVersion.has(view.attachmentId))) {
      delete view.shared;
      view.account = target.account;
      remember(tab, view);
    }
  }
  const owner = ownerOf(view);
  if (owner && !view.environmentId && owner.environmentId) {
    view.environmentId = owner.environmentId;
    remember(tab, view);
  }
  mark(tab);
  if (!owner || owner.denied || (reconnect && owner !== reconnect) ||
      missingDraftProject(view, owner) || !viewOrigin) return;
  const thread = threadFor(view);
  if (view.threadTab) {
    if (!threadTabDescriptor(view)) return;
  } else if (thread && reopening.delete(tab)) {
    const existing = openTabFor(win, owner, thread.id, tab);
    if (existing) {
      allowClose.add(tab);
      win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
      focusTab(win, existing).catch(unavailable);
      return;
    }
    view.inspecting = !!(thread.settledAt || thread.archivedAt);
  }
  if (!view.threadTab && !view.inspecting && !view.sealedDraft && (thread?.settledAt || thread?.archivedAt)) {
    closeSettled(owner, thread);
    return;
  }
  if (view.attachmentId && !owner.ready) return;
  if (tab.linkedPanel && !tab.hasAttribute("pending")) load(tab.linkedBrowser, view);
}

async function projectForFolder(owner, folder) {
  if (owner !== host) throw new Error("Pick a folder on its own computer");
  const existing = Array.from(owner.projects.values()).find(
    (p) => p.workspaceRoot === folder && !p.archivedAt
  );
  if (existing) return existing.id;
  if (folder.trim() !== folder) throw new Error("Ambiguous directory name");
  const created = await dispatch(owner, {
    type: "project.create",
    projectId: Services.uuid.generateUUID().toString().slice(1, -1),
    title: PathUtils.filename(folder) || folder,
    workspaceRoot: folder,
  });
  return created.id;
}

async function chooseProject(owner, entry) {
  const { win, tab, view } = entry;
  const thread = threadFor(view);
  const projectId = thread ? thread.projectId : view.projectId;
  const space = win.gZenWorkspaces.activeWorkspace;
  const current = () => {
    const now = threadFor(view);
    return (
      ownerOf(view) === owner && owner.ready &&
      (!tab || (tab.isConnected && !tab.closing && viewFor(tab) === view)) &&
      (!entry.context || (valid(entry) && inFront(entry))) &&
      !view.sending &&
      !closing.has(view) &&
      win.gZenWorkspaces.activeWorkspace === space &&
      (view.threadId
        ? now &&
          now.id === thread?.id &&
          now.projectId === projectId &&
          now.worktreePath === thread.worktreePath &&
          !busy(now) &&
          !now.settledAt &&
          !now.archivedAt
        : !thread && view.projectId === projectId)
    );
  };
  if (!current() || win.gDialogBox.isOpen) return;

  // Only browser chrome can pick a path. A remote host can offer its own projects.
  await win.gDialogBox.open("chrome://browser/content/nostreka/project.xhtml", {
    name: owner.name,
    local: owner === host,
    projectId,
    worktree: thread?.worktreePath,
    projects: [{ id: null, title: t("No folder", "Bez folderu"), workspaceRoot: "" },
      ...Array.from(owner.projects.values()).filter((p) => !p.archivedAt)],
    async choose({ id, workspaceRoot }) {
      if (!current()) throw new Error("Conversation changed");
      if (id) {
        const target = owner.projects.get(id);
        if (!target || target.archivedAt || target.workspaceRoot !== workspaceRoot)
          throw new Error("Project changed");
      } else if (id !== null) {
        id = await projectForFolder(owner, workspaceRoot);
        if (!current()) throw new Error("Conversation changed");
      }
      if (id !== projectId) {
        if (thread) {
          await moveThread(owner, thread.id, id);
        } else {
          await broker("update", { id: view.id, projectId: id });
          view.projectId = id;
          remember(tab, view);
        }
      }
    },
  });
}

// The computer for a new thread. Asks when the wanted one cannot take it. Nothing when the person changed their mind.
function newThreadHost(win, owner = defaultHost()) {
  const source = win.gBrowser.selectedTab;
  if (!canDraft(owner)) {
    const available = allHosts().filter(canDraft);
    if (available.length) {
      const index = {};
      if (!Services.prompt.select(win, pl ? "Nowy wątek" : "New thread", pl ? "Wybierz komputer" : "Choose computer",
          available.map(h => h.name), index)) return;
      owner = available[index.value];
      if (!windows.has(win) || win.gBrowser.selectedTab !== source || !canDraft(owner) || !allHosts().includes(owner)) return;
    }
  }
  if (owner && !owner.denied) return owner;
  void openSettings(win, "computer");
}

async function openDraft(win, text = "", selection = {}, spaceId = "personal", wanted, spaceProjectId) {
  if (!windows.has(win)) return;
  const source = win.gBrowser.selectedTab;
  const owner = newThreadHost(win, wanted);
  if (!owner) return;
  const projectId = projectFor(owner)?.id ?? null;
  return openView(win, { environmentId: owner.environmentId, projectId, spaceId: holder(spaceId), spaceProjectId,
    sourceId: selection.quote ? source.id : undefined, sealedDraft: protectLocal({ text, ...selection }) });
}

// A computer that is still connecting gets a moment before the person has to choose another one.
let promptTimer, promptsLate = false;
function openPrompts(links) {
  const win = BrowserWindowTracker.orderedWindows.find(w => windows.has(w));
  if (!win || !links.length) return !!win;
  function wanted({ here }) {
    if (!here) return defaultHost();
    if (host.enabled && canDraft(host)) return host;
    // Connect can reach this computer over the network while its personal host is offline.
    const local = allHosts().find(owner => owner.loopback || (owner.routeId && sync.hasLocalHost(owner.routeId)));
    // Null, unlike undefined, never stands for the default computer.
    return local ?? (host.enabled ? host : null);
  }
  if (!promptsLate && links.some(link => !canDraft(wanted(link)))) {
    promptTimer ??= setTimeout(() => {
      promptsLate = true;
      retryPromptLinks();
    }, 15000);
    return true;
  }
  clearTimeout(promptTimer);
  promptTimer = undefined;
  promptsLate = false;
  win.focus();
  for (const link of links.splice(0)) {
    if (link.prompt.length > maxPrompt) {
      Services.prompt.alert(win, "Nostreka", t(`This prompt is longer than ${maxPrompt} characters, so it wasn’t opened.`,
        `Ten prompt ma ponad ${maxPrompt} znaków, więc nie został otwarty.`));
    } else openDraft(win, link.prompt, {}, "personal", wanted(link)).catch(unavailable);
  }
  return true;
}

function fileKey(owner, file) {
  return owner.environmentId + "/" + file.versions[0];
}

// The first attachment identifies a document even after it gains new revisions.
// Only this reference belongs in a Space. The file stays on its original host.
function fileInSpace(win, spaceId, owner, file) {
  const space = win.gZenWorkspaces.getWorkspaceFromId(spaceId);
  if (!space) return;
  const keys = space.nostrekaFiles || [];
  const key = fileKey(owner, file);
  if (keys.includes(key)) return;
  win.gZenWorkspaces.saveWorkspace({ ...space, nostrekaFiles: [...keys, key] });
  if (sync.sharing) sync.changed();
}

export function libraryFiles(win, all) {
  if (!windows.has(win)) return [];
  const current = new Set(win.gZenWorkspaces.getActiveWorkspace()?.nostrekaFiles);
  const result = [];
  for (const owner of allHosts()) {
    for (const file of owner.files) {
      const key = fileKey(owner, file);
      if (!all && !current.has(key)) continue;
      const thread = owner.threads.get(file.threadId);
      result.push({
        key,
        title: file.title,
        host: owner.name,
        offline: away(owner),
        versions: file.versions.length,
        conversation: thread?.title,
        open: (revision) =>
          openResult(win, file.versions[revision ? revision - 1 : 0], owner, {
            latest: !revision,
          }).catch(unavailable),
        openThread: () => openThread(win, owner, file.threadId).catch(unavailable),
      });
    }
  }
  if (catalog) {
    for (const item of catalog.files) {
      const owner = homeHost();
      if (!owner || item.kind !== "document") continue;
      result.push({ key: "saved/" + item.id, title: item.name, host: owner.name,
        offline: away(owner), versions: 1, conversation: t("Saved in Spaces", "Zapisane w Spaces"),
        open: () => viewFile(win, owner, { spaceId: item.spaceId, item: { id: item.id },
          attachmentId: "saved-" + item.id, title: item.name }),
        openThread: () => openSpaces(win, item.spaceId, "files") });
    }
  }
  return result.reverse();
}

function refreshFiles(owner, reconnect = false) {
  const files = owner.files;
  for (const win of windows) {
    const byThread = new Map();
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (ownerOf(view) !== owner && !(view?.shared && view.environmentId === owner.environmentId)) continue;
      if (view?.threadId) byThread.set(view.threadId, tab.getAttribute("zen-workspace-id"));
      if (view?.attachmentId) restore(tab, reconnect ? owner : undefined);
    }
    for (const file of files) {
      const id = byThread.get(file.threadId);
      if (id) fileInSpace(win, id, owner, file);
    }
    win.dispatchEvent(new win.CustomEvent("NostrekaFilesChanged"));
  }
}

async function openResult(win, id, owner, { view, latest = false } = {}) {
  const file = owner.byVersion.get(id);
  if (!file || (view && view.threadId !== file.threadId) || !windows.has(win)) return unavailable();
  if (latest) id = file.versions.at(-1);
  const fileRef = file.refs.find(ref => ref.fileId === id);
  if (!fileRef) return unavailable();
  const space = win.gZenWorkspaces.activeWorkspace;
  fileInSpace(win, space, owner, file);
  const existing = tabs(win).find((tab) => {
    const other = viewFor(tab);
    return (
      other?.attachmentId === id &&
      ownerOf(other) === owner &&
      (tab.hasAttribute("zen-essential") || tab.getAttribute("zen-workspace-id") === space)
    );
  });
  if (existing) return focusTab(win, existing);
  const source =
    view && (tabs(win).find((tab) => tab.id === view.sourceId) || win.gBrowser.selectedTab);
  const result = win.gZenUIManager.openAndChangeToTab(placeholder);
  remember(result, { environmentId: owner.environmentId, attachmentId: id, fileRef,
    spaceId: spaceOf({ environmentId: owner.environmentId, threadId: file.threadId }) });
  restore(result);
  if (
    source?.isConnected &&
    source.ownerDocument.defaultView === win &&
    !source.hidden &&
    !source.splitView
  ) {
    win.gZenViewSplitter.splitTabs([source, result], undefined, 1);
  }
}

export function keepVisible(tab) {
  const view = viewFor(tab);
  return Boolean((view?.sending || (view?.threadId && !tab.hasAttribute("nostreka-helper"))) &&
    !view.threadTab && !allowClose.has(tab));
}

function closeSettled(owner, thread, { includeInspectors = false, skipSessionStore = false } = {}) {
  if (!owner.ready || blocksSettlement(thread)) return;
  endBrowserAccess(thread.id, owner);
  for (const win of windows) {
    for (const other of tabs(win)) {
      const view = viewFor(other);
      if (
        ownerOf(view) === owner &&
        view.threadId === thread.id &&
        !view.sending &&
        !view.resuming && (!view.inspecting || includeInspectors)
      ) {
        allowClose.add(other);
        const request = closing.get(view);
        const options = other === request?.tab ? request.options : { animate: false };
        win.gBrowser.removeTab(other, skipSessionStore ? { ...options, skipSessionStore } : options);
        if (other === request?.tab && (other.closing || !other.isConnected)) request.onSettled?.(thread.settledAt);
      }
    }
  }
}

// Keep a snapshot for batches larger than the user's Recently Closed limit.
function tabUndo(win, tab) {
  const id = tab.id;
  const state = JSON.parse(SessionStore.getTabState(tab));
  // The SessionStore cache can still be empty after a recent navigation.
  const context = tab.linkedBrowser.browsingContext;
  if (!tab.hasAttribute("pending") && context?.sessionHistory?.count) {
    const { entries, index } = SessionHistory.collectFromParent(context.currentURI.spec, true, context.sessionHistory);
    Object.assign(state, { entries, index });
  }
  const tabIndex = tab.index;
  return () => {
    if (win.document.getElementById(id)) return;
    const closed = SessionStore.getClosedTabDataForWindow(win).find(row => row.state.zenSyncId === id);
    if (closed && SessionStore.undoCloseById(closed.closedId, false, win)) return;
    const restored = win.gBrowser.addTrustedTab(null, {
      skipLoad: true, tabIndex, userContextId: state.userContextId, zenWorkspaceId: state.zenWorkspace,
    });
    willReopen(restored);
    SessionStore.setTabState(restored, state);
  };
}

export function clearTabs(win, pages) {
  if (!windows.has(win)) return false;
  const undo = pages.map(tab => tabUndo(win, tab));
  win.gBrowser.removeTabs(pages, { animate: false, closeWindowWithLastTab: false });
  for (const [i, tab] of pages.entries()) {
    if (tab.closing || !tab.isConnected) showUndo(win, undo[i]);
  }
  return true;
}

function canClearThread(tab) {
  const view = viewFor(tab);
  const owner = ownerOf(view);
  if (!owner?.ready || owner.denied || tab.selected || tab.pinned || tab.closing ||
      tab.hasAttribute("nostreka-helper") || tab.hasAttribute("nostreka-status") ||
      view.sealedDraft || view.sealedPending || view.sending || view.resuming || closing.has(view)) return false;
  if (!view.threadId) return true;
  const thread = threadFor(view);
  const selected = tab.ownerDocument.defaultView.gBrowser.selectedTab;
  return !!thread && !thread.pinned && !thread.unread && !hasWork(thread) &&
    !!selected && !belongsTo(viewFor(selected), view) && browserParent(selected) !== tab;
}

function clearThread(win, tab) {
  if (!canClearThread(tab)) return;
  const view = viewFor(tab);
  const undo = tabUndo(win, tab);
  const options = { animate: false, closeWindowWithLastTab: false };
  // Only count an acknowledged settlement that actually removed this view.
  if (holdClose(tab, options, settledAt => {
    showUndo(win, async () => {
      const owner = ownerOf(view);
      const thread = threadFor(view);
      if (!owner?.ready || !thread) throw new Error("Host disconnected");
      if (thread.settledAt === settledAt && settledAt) {
        await dispatch(owner, { type: "thread.unsettle", threadId: thread.id, reason: "user" });
      }
      if (!win.closed && !openTabFor(win, owner, thread.id)) undo();
    });
  })) return;
  win.gBrowser.removeTab(tab, options);
  if (tab.closing || !tab.isConnected) showUndo(win, undo);
}

function canSettle(owner, thread) {
  return owner?.ready && thread && !thread.readOnly && !thread.recipient && owner.threadMenu?.operate !== false;
}

// Detaching the provider can kill even an unawaited command. Only the explicit
// menu action may do that, never a quick close or bulk Clear.
function canStopOnSettle(thread) {
  return thread.pendingBackgroundTasks?.length && !blocksSettlement(thread) && !thread.runningSubagentCount && !thread.workState;
}

function showCommands(tab) {
  const view = viewFor(tab);
  if (!threadFor(view)?.backgroundCommands?.length) return;
  const win = tab.ownerDocument.defaultView;
  win.gBrowser.selectedTab = tab;
  const entry = sessions.get(view.id);
  if (entry?.ready && valid(entry)) push(entry, { type: "showCommands" });
  else view.showCommands = true;
}

function commandBadge(tab, count) {
  let button = tab.querySelector(".nostreka-commands");
  if (!count) return button?.remove?.();
  if (!button) {
    button = tab.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "button");
    button.className = "nostreka-commands";
    button.onmousedown = event => event.stopPropagation();
    button.onclick = event => {
      event.stopPropagation();
      showCommands(tab);
    };
    tab.querySelector(".tab-label-container")?.after(button);
  }
  button.textContent = count + (pl ? " w tle" : " in background");
}

function setCloseHeld(tab, held, state, thread, open) {
  const button = tab.closeButton;
  if (!button || (!held && !button.hasAttribute("aria-disabled"))) return;
  if (held) {
    // Fluent translates newly inserted tabs asynchronously and would overwrite this tooltip.
    button.removeAttribute("data-l10n-id");
    button.setAttribute("aria-disabled", thread?.backgroundCommands?.length ? "false" : "true");
    if (thread?.backgroundCommands?.length) {
      button.setAttribute("tooltiptext", pl ? "Pokaż polecenia w tle" : "Show background commands");
      return;
    }
    if (thread?.runningSubagentCount || thread?.hasPendingAgents) {
      button.setAttribute("tooltiptext", pl ? "Agenci nadal pracują" : "Agents are still working");
      return;
    }
    if (thread && canStopOnSettle(thread)) {
      const name = (open && thread.backgroundDescription) || (pl ? "Polecenie" : "A command");
      button.setAttribute("tooltiptext", pl
        ? `${name} nadal działa. Aby je zatrzymać, kliknij prawym przyciskiem i wybierz „Dokończ wątek i zatrzymaj polecenie”.`
        : `${name} is still running. To stop it, right-click and choose “Settle thread and stop its command”.`);
      return;
    }
    button.setAttribute("tooltiptext", state === "background"
      ? (pl ? "W tle nadal trwa zadanie" : "A task is still running in the background")
      : (pl ? "Wątek nadal pracuje lub czeka na Ciebie" : "This thread is working or waiting for you"));
  } else {
    button.removeAttribute("aria-disabled");
    button.removeAttribute("tooltiptext");
    button.setAttribute("data-l10n-id", "tabbrowser-close-tabs-button");
  }
}

export function holdClose(tab, options, onSettled) {
  if (!keepVisible(tab)) return false;
  const view = viewFor(tab);
  const owner = ownerOf(view);
  const thread = threadFor(view);
  if (view.sending) return true;
  if (!canSettle(owner, thread)) return false;
  if (thread.backgroundCommands?.length) {
    showCommands(tab);
    return true;
  }
  if (hasWork(thread)) return true;
  if (view.inspecting) return false;
  if (view.resuming || closing.has(view)) return true;
  // The command can be acknowledged before the shell reports the settlement.
  // Wait for that event so even an immediate Undo sees the correct state.
  closing.set(view, { tab, options, onSettled });
  dispatch(owner, {
    type: "thread.settle",
    threadId: thread.id,
    onlyIfIdle: true,
  }).catch(() => {
    // Host rechecks pending work inside the serialized settlement command.
    closing.delete(view);
    mark(tab);
  });
  return true;
}

function contextView(win) {
  const browser = win.gContextMenu?.browser;
  const tab = browser && win.gBrowser.getTabForBrowser(browser);
  return tab && viewFor(tab);
}

function selectedResult(win, view) {
  const browser = win.gContextMenu?.browser;
  if (!browser || win.gContextMenu.onPassword) return null;
  const owner = ownerOf(view);
  const attachmentId = view?.attachmentId;
  if (
    !attachmentId ||
    !owner?.ready ||
    browser.currentURI.specIgnoringRef !== page(view)
  )
    return null;
  const file = owner.byVersion.get(attachmentId);
  if (!file || !owner.threads.has(file.threadId)) return null;
  return {
    owner,
    attachmentId,
    threadId: file.threadId,
    title: file.title,
    version: file.versions.indexOf(attachmentId) + 1,
  };
}

async function discussResult(win, { owner, ...file }, quote) {
  await openThread(win, owner, file.threadId);
  const tab = openTabFor(win, owner, file.threadId);
  if (!tab || !owner.ready) return unavailable();
  const view = viewFor(tab);
  const ref = owner.byVersion.get(file.attachmentId)?.refs.find(row => row.fileId === file.attachmentId);
  if (!ref) return unavailable();
  const next = draft(view);
  if (!next.files?.some(row => row.id === ref.fileId)) {
    (next.files ??= []).push({ ref, id: ref.fileId, version: file.version, mime: "text/html", name: file.title + ".html" });
  }
  if (quote) next.quote = [next.quote, quote].filter(Boolean).join("\n");
  saveDraft(sessions.get(view.id) || { tab, view }, next, true);
}

function canDraft(owner) {
  return owner?.ready && !owner.denied;
}

// The editor may still have a debounced edit, or be mounting in a background
// tab. Its reply follows any draft writes on the same WebChannel.
async function checkDraft(win, view, signal) {
  if (signal?.aborted || view.draftCheck) throw new Error("Draft unavailable");
  const check = view.draftCheck = { ...Promise.withResolvers(), token: uuid() };
  const cancel = () => check.reject(new Error("Draft unavailable"));
  const timer = win.setTimeout(cancel, 12000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const entry = sessions.get(view.id);
    if (entry?.ready) push(entry, { type: "draftStatus", token: check.token });
    return await check.promise;
  } finally {
    delete view.draftCheck;
    signal?.removeEventListener("abort", cancel);
    win.clearTimeout(timer);
  }
}

function screenshotTargets(win, browser) {
  const source = bound(browser)?.view;
  const primary = defaultHost();
  const accounts = new Map([...allHosts(), homeHost()].filter(canDraft).map(owner => [owner, owner.account]));
  let destination = ownerOf(source);
  const allowed = owner => canDraft(owner) && accounts.has(owner) && accounts.get(owner) === owner.account &&
    (!destination || destination === owner) && (!source || ownerOf(source) === owner);
  const spaces = () => catalog?.spaces.filter(s => !s.parentId).sort((a, b) => !!a.archived - !!b.archived) || [{ id: "personal", name: "Personal" }];

  function list(spaceId) {
    const rows = [];
    if (![...accounts.keys()].some(allowed) || !spaces().some(s => s.id === spaceId)) return rows;
    for (const row of conversationRows(win, spaceId)) {
      const ref = row.refs[0];
      if (!row.tet && ref && ref.source !== "seszat") continue;
      const owner = row.tet ? homeHost() : ref ? hostFor(ref.environmentId) : ownerOf(row.view);
      if (row.scheduledInBackground || !allowed(owner) || row.status === "offline") continue;
      rows.push({ row, owner, spaceId, title: row.title || row.draft, host: owner.name });
    }
    rows.sort((a, b) => b.row.time - a.row.time);
    if (primary === defaultHost() && allowed(primary)) rows.push({ spaceId, owner: primary, host: primary.name });
    return rows;
  }

  async function attach({ row, owner, spaceId }, file, signal) {
    const ref = row?.refs[0];
    const live = () => allowed(owner) && spaces().some(s => s.id === spaceId) &&
      (row?.tet ? homeHost() === owner && catalog?.available :
        hostFor(owner.environmentId) === owner && (!ref || owner.threads.has(ref.threadId) &&
          !isContactThread(owner, ref.threadId) && spaceOf(ref) === spaceId));
    if (!live() || signal.aborted || (!row && defaultHost() !== owner)) throw new Error("Access changed");
    let tab, view;
    if (row?.tet) {
      const panel = panels.get(win).prepare();
      view = panelViews.get(panel);
      if (view?.spaceId !== spaceId || view.originRef || ownerOf(view) !== owner) {
        mountTet(win, panel, spaceId);
        view = panelViews.get(panel);
      }
    } else {
      if (ref) tab = openTabFor(win, owner, ref.threadId);
      else if (row) tab = tabs(win).find(t => viewFor(t) === row.view);
      if (!tab && row?.closedId != null) {
        // Undo selects the restored tab synchronously. Keep the article selected.
        const page = win.gBrowser.selectedTab;
        const reopening = reopenDraft(win, row.closedId);
        win.gBrowser.selectedTab = page;
        tab = await reopening;
      } else if (!tab && (!row || ref)) {
        tab = openView(win, ref ? threadView(owner, owner.threads.get(ref.threadId)) :
          { environmentId: owner.environmentId, account: owner.account, spaceId,
            projectId: projectFor(owner)?.id ?? null }, true);
      }
      if (!tab?.isConnected || tab.closing) throw new Error("Draft closed");
      if (tab.hasAttribute("pending")) {
        win.gBrowser.insertBrowser(tab);
        win.gBrowser.tabContainer.dispatchEvent(new win.CustomEvent("TabSplitViewActivate", { detail: { tabs: [tab] } }));
      }
      view = viewFor(tab);
    }
    function discardEmpty() {
      if (!row && tab.isConnected && !tab.closing && !tab.selected && viewFor(tab) === view &&
          !view.threadId && !view.sealedDraft && !view.sealedPending && !view.sending) {
        win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
      }
    }
    const available = () => live() && ownerOf(view) === owner && spaceOf(view) === spaceId &&
      !view.sending && !view.sealedPending && !closing.has(view) && (row?.tet || view.threadId === ref?.threadId);
    let entry, revision;
    const current = () => !signal.aborted && available() && valid(entry) && view.sealedDraft === revision &&
      (!row?.tet || JSON.parse(Services.prefs.getStringPref(key(view), "{}")).sealedDraft === revision);
    try {
      if (!available()) throw new Error("Draft unavailable");
      const check = await checkDraft(win, view, signal);
      entry = check.entry;
      revision = view.sealedDraft;
      if (!check.status || !current()) throw new Error("Draft changed");
      await attachFiles(entry, [file], null, current);
    } catch (error) {
      discardEmpty();
      throw error;
    }
    destination = owner;
    revision = view.sealedDraft;
    const imageId = draft(view).files.at(-1).id;
    return {
      live, current, imageId, discardEmpty, draft: publicDraft(view),
      async thumbnail(id) {
        const file = draft(view).files?.find(f => f.id === id);
        if (!file?.stored || file.mime !== "image/png" || !current()) return;
        const { base64 } = await selectedFile(file);
        if (current()) return "data:image/png;base64," + base64;
      },
      edit(text, removeId) {
        if (!current()) throw new Error("Draft changed");
        const next = draft(view);
        next.text = text;
        if (removeId) next.files = next.files.filter(f => f.id !== removeId);
        saveDraft(entry, next, true);
        revision = view.sealedDraft;
        return publicDraft(view);
      },
      async send(text) {
        if (!current()) throw new Error("Draft changed");
        const { status } = await checkDraft(win, view, signal);
        if (!current() || !status?.canSend || text.length > 120000) return false;
        const message = { ...publicDraft(view), text, queue: status.queue, targetRunId: status.targetRunId,
          freshContext: status.freshContext };
        // A previous selection may already have its own, unchecked source.
        delete message.source;
        await handle(entry, "send", message, current);
        push(entry, { type: "draft", draft: publicDraft(view) });
        return true;
      },
      open() {
        if (!live() || ownerOf(view) !== owner) return;
        if (row?.tet) return openTet(win, spaceId);
        else if (tab.isConnected && !tab.closing && viewFor(tab) === view) return focusTab(win, tab);
      },
    };
  }
  return { list, attach, spaces, space: holder(spaceOf(source || {})), page: !source };
}

function addToDraft(tab, view, quote, source) {
  const next = draft(view);
  next.quote = [next.quote, quote].filter(Boolean).join("\n");
  next.source = source;
  const entry = sessions.get(view.id) || { tab, view };
  saveDraft(entry, next, true);
  push(entry, { type: "focus" });
}

function pickSelection(win, pick, browser, quote) {
  const pageTab = win.gBrowser.getTabForBrowser(browser);
  if (!pageTab || !pick) return;
  const current = browser.browsingContext.currentWindowGlobal;
  const url = new URL(browser.currentURI.spec);
  const source = ["http:", "https:"].includes(url.protocol) && !bound(browser)
    ? url.origin + url.pathname : undefined;
  const primary = defaultHost();
  // A refresh while the sheet is open must not redirect the quote to a different account.
  const accounts = new Map([...allHosts(), homeHost()].filter(canDraft).map(owner => [owner, owner.account]));
  const available = owner => canDraft(owner) && accounts.has(owner) && accounts.get(owner) === owner.account;
  pick(quote, available(primary), async (spaceId, row, beside) => {
    const currentPage = () => windows.has(win) && pageTab.isConnected && !pageTab.closing &&
      pageTab.linkedBrowser === browser && browser.browsingContext?.currentWindowGlobal === current;
    if (!currentPage()) return;
    let tab;
    if (!row) {
      if (defaultHost() !== primary || !available(primary)) return unavailable();
      tab = await openDraft(win, "", { quote, source }, spaceId);
    } else {
      const ref = row.refs[0];
      const owner = row.tet ? homeHost() : hostFor(ref.environmentId);
      const allowed = () => available(owner) && (row.tet ? homeHost() === owner && catalog?.available :
        hostFor(ref.environmentId) === owner && owner.threads.has(ref.threadId) &&
        !isContactThread(owner, ref.threadId) && spaceOf(ref) === spaceId);
      if (!allowed()) return unavailable();
      // Open the draft, including a recently closed tab, never an archived search hit.
      const panel = panels.get(win);
      if (row.tet && panel.fullForSelection(pageTab, beside)) {
        tab = tetTab(win, { spaceId });
        await focusTab(win, tab);
      } else await row.open();
      if (!currentPage() || !allowed()) return unavailable();
      if (row.tet && !tab) {
        if (panelViews.get(panel.browser)?.originRef) mountTet(win, panel.browser, spaceId);
      } else {
        tab ??= openTabFor(win, owner, ref.threadId);
        if (!tab || win.gBrowser.selectedTab !== tab) return unavailable();
      }
      const view = tab ? viewFor(tab) : panelViews.get(panel.browser);
      if (ownerOf(view) !== owner || spaceOf(view) !== spaceId || view.sending || view.sealedPending) return unavailable();
      addToDraft(tab, view, quote, source);
    }
    if (beside && tab && !pageTab.splitView && browser.browsingContext?.currentWindowGlobal === current) {
      splitBeside(win, pageTab, tab);
    }
  });
}

function addSelectionAction(win, pick) {
  const { document } = win;
  const menu = document.getElementById("contentAreaContextMenu");
  const item = document.createXULElement("menuitem");
  const ask = pl ? "Zapytaj o zaznaczenie" : "Ask about selection";
  item.id = "context-nostreka";
  item.setAttribute("label", ask);
  menu.insertBefore(item, document.getElementById("context-searchselect"));
  menu.addEventListener("popupshowing", (event) => {
    if (event.target === menu) {
      const view = contextView(win);
      const result = selectedResult(win, view);
      const selected = win.gContextMenu?.isTextSelected;
      item.hidden = view?.attachmentId
        ? !result
        : !pick || !selected || win.gContextMenu.onPassword ||
          !(allHosts().some(canDraft) || (catalog?.available && canDraft(homeHost())));
      item.setAttribute(
        "label",
        result
          ? (selected ? t("Discuss selection in version ", "Omów zaznaczenie w wersji ") : t("Discuss version ", "Omów wersję ")) + result.version
          : ask
      );
    }
  });
  item.addEventListener("command", () => {
    const context = win.gContextMenu;
    const quote = (context?.isTextSelected && context.selectionInfo?.fullText) || "";
    const view = contextView(win);
    if (view?.attachmentId) {
      const result = selectedResult(win, view);
      if (result) discussResult(win, result, quote).catch(unavailable);
      return;
    }
    if (!quote || context.onPassword) {
      return;
    }
    pickSelection(win, pick, context.browser, quote);
  });
}

function openImport(win) {
  if (win.gURLBar.hasAttribute("zen-newtab")) {
    closeBar(win);
  }
  return win.gDialogBox.open("chrome://browser/content/nostreka/import.xhtml");
}

function suggestImport() {
  return !sync.connected && !Services.prefs.getBoolPref("nostreka.import.completed", false);
}

const importAction = {
  label: t("Import browser data", "Importuj dane przeglądarki"),
  icon: "chrome://browser/skin/import.svg",
  command: openImport,
  extraPayload: { prettyName: t("From Chrome, Firefox or Zen", "Z Chrome, Firefoksa lub Zena") },
};

const settingsContexts = new WeakMap();
export function settingsContext(browser) {
  return settingsContexts.get(browser?.permanentKey);
}

// A section can name one of its parts, as in "integrations-agents".
export async function openSettings(win, section = "fleet", context) {
  if (!windows.has(win)) return;
  ensureClient();
  if (win.gURLBar.hasAttribute("zen-newtab")) closeBar(win);
  const url = settingsURL + "#" + section;
  const browser = win.gBrowser;
  const separate = wantsTab(win.event);
  const from = browser.selectedTab;
  const existing = !separate && Array.from(browser.tabs).find(tab => !tab.closing && isSettings(tab));
  const tab = existing || browser.addTrustedTab(url, { skipAnimation: true, inBackground: true });
  if (!separate && (!existing || isScreen(tab))) screens.get(win).showSettings(tab, from);
  if (["guidance", "providers", "integrations", "dictation"].includes(section.split("-")[0])) {
    settingsContexts.set(tab.linkedBrowser.permanentKey, context);
  }
  await focusTab(win, tab);
  const page = existing && tab.linkedBrowser.contentWindow;
  if (page?.document.readyState === "complete") {
    await page.gotoPref("pane" + section[0].toUpperCase() + section.slice(1));
    page.dispatchEvent(new page.Event("nostreka-settings-context"));
  } else if (existing) {
    tab.linkedBrowser.loadURI(Services.io.newURI(url), {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
  }
}

export async function openProviderSignIn(win, address) {
  const url = URL.parse(address);
  if (!windows.has(win) || win.closed || !url || url.username || url.password ||
      !["https:", "http:"].includes(url.protocol)) return;
  screens.get(win).keepSettingsTab(win.gBrowser.selectedTab);
  const tab = win.gBrowser.addTab(url.href, {
    triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}),
    inBackground: false, skipAnimation: true,
  });
  setBrowserHistory(tab, false);
  await focusTab(win, tab);
  return tab;
}

export async function openSettingsLink(win, kind, ids = []) {
  if (win.closed || !windows.has(win)) return;
  const install = kind === "install";
  // The account page of the Connect server this browser is paired with, not the default one.
  const account = kind === "devices" && sync.origin
    ? sync.origin + "/login" + (ids.length ? "#block=" + ids.join(".") : "")
    : kind === "password" && sync.origin ? sync.origin + "/login#password" : null;
  const link = kind === "signIn" ? sync.signIn : kind === "localPair" ? sync.localPair : kind === "freshSignIn" ? sync.freshSignIn : null;
  if (!install && !account && (!link || link.url !== sync.origin + "/sign-in#" + link.id)) return;
  const url = install ? "https://github.com/nostreka/nostreka/blob/main/HOST.md#install-nostreka-ai" : account ?? link.url;
  const tab = win.gBrowser.addTab(url, {
    triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}),
    inBackground: false, skipAnimation: true,
  });
  if (!install) {
    // Keep sign-in and device IDs out of history and synced tabs.
    tab.setAttribute("nostreka-sign-in", "true");
    setBrowserHistory(tab, false);
  }
  await focusTab(win, tab);
}

const localAction = {
  label: t("Set up local AI", "Skonfiguruj lokalne AI"),
  icon,
  command: win => openSettings(win, "computer"),
  extraPayload: { prettyName: t("On this computer, no account needed", "Na tym komputerze, bez konta") },
};

const connectAction = {
  label: t("Sign in to Nostreka", "Zaloguj się do Nostreki"),
  icon: "chrome://browser/skin/device-desktop.svg",
  command: win => openSettings(win),
  extraPayload: { prettyName: t("Connect your devices", "Połącz urządzenia") },
};

// Only the passphrase can finish some updates, and automatic unlock never asks for it. Say so on the page the
// person looks at. Fleet has the field.
const phraseNotices = new WeakMap();
function updatePhraseNotice(win) {
  const tab = win.gBrowser.selectedTab, shown = phraseNotices.get(win);
  const text = !isSettings(tab) && tab.linkedPanel ? phraseReason(sync.phraseNotice, t) : "";
  if (shown?.tab === tab && shown.text === text) return;
  shown?.bar.remove();
  phraseNotices.delete(win);
  if (!text) return;
  const bar = browserNotice(tab, text, [
    [t("Enter passphrase", "Wpisz frazę"), () => openSettings(win, "fleet")],
    [t("Later", "Później"), () => { sync.dismissPhraseNeeds().catch(error => { console.error(error); }); }],
  ]);
  bar.setAttribute("role", "status");
  phraseNotices.set(win, { tab, text, bar });
}

function browserReason(owner, threadId) {
  if (!owner?.ready || hostFor(owner.environmentId) !== owner) return "offline";
  const thread = owner.threads.get(threadId);
  if (!thread?.activeRunId || thread.archivedAt || thread.settledAt) {
    if (thread?.runningSubagentCount) return "subagents";
    if (thread?.pendingBackgroundTasks?.length) return "background";
    return "idle";
  }
  const routeId = owner.browserRouteId ?? owner.routeId;
  if (owner.staleBrowserRoute) return "stale";
  if (!routeId) return "no-route";
  if (owner.loopback || owner.browserRouteId) return sync.hasLocalHost(routeId) ? null : "stale";
  const fleet = sync.fleet;
  return fleet && sync.services.some(route => route.id === routeId && route.service === "host" &&
    !route.pending && route.device === fleet.recipient) ? null : "no-route";
}

// Each run needs a fresh scoped channel for the tabs the user attached.
export function activeBrowserRun(owner, threadId, runId) {
  return !!runId && !browserReason(owner, threadId) && owner.threads.get(threadId).activeRunId === runId;
}

export async function startBrowserAccess(owner, threadId, runId, access, onPrepared, personalTab = false, standing) {
  const { environmentId, account } = owner;
  const routeId = owner.browserRouteId ?? owner.routeId;
  const fleet = sync.fleet;
  const epoch = browserGrantEpoch(owner, threadId, runId);
  const current = () => epoch.current() && sync.fleet === fleet &&
    (owner.browserRouteId ?? owner.routeId) === routeId && owner.account === account &&
    activeBrowserRun(owner, threadId, runId);
  if (!current()) throw new Error("Inactive browser request");
  const grant = await broker("prepareBrowserTabs", { environmentId, routeId, threadId, runId, access, personalTab, standing });
  const { browserId } = grant;
  const target = { environmentId, threadId, browserId };
  let started = false;
  try {
    if (!current() || !browserId || grant.environmentId !== environmentId || grant.routeId !== routeId ||
        grant.threadId !== threadId || grant.runId !== runId || grant.access !== access) {
      throw new Error("Browser request changed");
    }
    if ((await onPrepared(browserId)) !== true || !current()) return false;
    startingBrowsers.set(browserId, frame => current() && frame.environmentId === environmentId &&
      frame.scope?.threadId === threadId && frame.scope.runId === runId && frame.scope.access === access &&
      frame.personalTab === personalTab);
    await broker("startBrowserTabs", target);
    started = startingBrowsers.has(browserId) && current();
    return started;
  } finally {
    startingBrowsers.delete(browserId);
    if (!started) await broker("stopBrowserTabs", target).catch(() => {});
  }
}

const browserPrompts = new Map();
const startingBrowsers = new Map();

for (const topic of [hostsTopic, statusTopic]) Services.obs.addObserver(cancelBrowserPrompts, topic);
function cancelBrowserPrompts() {
  for (const prompt of browserPrompts.values()) {
    if (!prompt.current()) prompt.cancel();
  }
}

// Seszat pastes the HTML fragment as a thread chip. Other apps get the same link as plain text.
function copyThread(environmentId, { id: threadId, title }) {
  const segment = id => encodeURIComponent(id).replace(/[.!~*'()]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const link = "seszat://threads/" + segment(environmentId) + "/" + segment(threadId);
  const label = title.replace(/[[\]\\\s]+/g, " ").trim().slice(0, 200) || "thread";
  const contextId = /^[a-z0-9_-]{1,121}$/i.test(threadId) ? "thread_" + threadId : uuid();
  const record = { version: 1, kind: "thread", environmentId, threadId, contextId, label, title: label };
  const fragment = JSON.stringify({ version: 1, source: { environmentId }, records: [record] });
  const html = `<pre data-t3-context-fragment="${encodeURIComponent(fragment)}">${link}</pre>`;
  const transfer = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
  transfer.init(null);
  for (const [type, text] of [["text/plain", link], ["text/html", html]]) {
    const value = Cc["@mozilla.org/supports-string;1"].createInstance(Ci.nsISupportsString);
    value.data = text;
    transfer.setTransferData(type, value);
  }
  Services.clipboard.setData(transfer, null, Ci.nsIClipboard.kGlobalClipboard);
}


function installRemoteMenus(win) {
  const doc = win.document;
  const create = t("New remote tab…", "Nowa zdalna karta…");
  const remote = t("Open in remote tab", "Otwórz w zdalnej karcie");
  const local = t("Open a local copy", "Otwórz kopię lokalnie");
  function add(menu, label, action, before) {
    const item = doc.createXULElement("menuitem");
    item.label = label;
    item.addEventListener("command", () => Promise.try(action).catch(() => {
      if (!win.closed) Services.prompt.alert(win, label,
        t("This tab is unavailable. Refresh Remote tabs and try again.", "Karta jest niedostępna. Odśwież zdalne karty i spróbuj ponownie."));
    }));
    menu.insertBefore(item, before ?? null);
    return item;
  }
  add(doc.getElementById("zenCreateNewPopup"), create, () => newRemoteTab(win));
  const links = doc.getElementById("contentAreaContextMenu");
  const link = add(links, remote, () => {
    const url = publicAddress(win.gContextMenu?.linkURL);
    if (url) return newRemoteTab(win, url);
  }, doc.getElementById("context-openlinkintab")?.nextSibling);
  links.addEventListener("popupshowing", event => {
    if (event.target === links) link.hidden = !win.gContextMenu?.onLink || !publicAddress(win.gContextMenu.linkURL);
  });
  const menu = doc.getElementById("tabContextMenu");
  menu.addEventListener("popupshowing", event => {
    if (event.target !== menu) return;
    for (const item of menu.querySelectorAll(".nostreka-remote-action")) item.remove();
    const tab = win.TabContextMenu.contextTab;
    if (!tab) return;
    const view = viewFor(tab);
    const action = (label, run) => add(menu, label, run, menu.firstChild).classList.add("nostreka-remote-action");
    if (!view) {
      const url = publicAddress(tab.linkedBrowser.currentURI?.spec);
      if (url) action(remote, () => newRemoteTab(win, url));
    } else if (view.threadId && !view.mode && !view.attachmentId && !view.threadTab) {
      action(create, () => newRemoteTab(win, undefined, view));
    } else if (view.threadTab?.kind === "preview" && threadTabDescriptor(view)?.remoteBrowser) {
      const source = pageOf(view);
      action(local, async () => {
        const page = await currentRemotePage(source);
        const url = publicAddress(await sync.browserAdmin(sync.fleet, page.remote.browser, "address", { page }));
        if (!url || viewFor(tab) !== view || tab.closing) throw new Error("Address unavailable.");
        await focusTab(win, win.gBrowser.addTab(url, { triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}) }));
      });
      const target = remotePageTarget(source);
      if (target.thread && !target.hidden) {
        if (tab.splitView) action(t("Show tab alone", "Pokaż samą kartę"), () => {
          win.gZenViewSplitter.removeTabFromGroup(tab, undefined, { forUnsplit: true, changeTab: false });
          return focusTab(win, tab);
        });
        else action(t("Show beside thread", "Pokaż obok wątku"), async () => {
          await focusTab(win, tab);
          showRemoteThread(win, source, tab);
        });
        action(t("Open thread", "Otwórz wątek"), () => showRemoteThread(win, source));
      }
    }
  });
}

// An older home ties an imported chat to its thread for good. Without the thread, nobody could reply to that chat again.
function tiedToChat(view, owner, threadId) {
  return !catalog?.continuationsFollow && (!!view.originRef || !!catalog?.history?.some(row =>
    row.live?.threadId === threadId && row.live.environmentId === owner.environmentId));
}

async function deleteThread(entry, { files, pending }) {
  const { win, view } = entry;
  const owner = ownerOf(view), { threadId } = view, thread = owner?.threads.get(threadId);
  if (view.mode || view.attachmentId || view.threadTab || !owner?.ready || !owner.threadMenu?.operate || !thread || thread.nested ||
      thread.readOnly || thread.recipient || isContactThread(owner, threadId) || tiedToChat(view, owner, threadId) ||
      busy(thread) || thread.runningSubagentCount || view.sending || view.resuming || closing.has(view))
    throw Object.assign(new Error("This thread changed."), { userSafe: true });
  const { deleted, kept, failed } = await broker("deleteThread", { environmentId: owner.environmentId, threadId, files, pending });
  closeSettled(owner, thread, { includeInspectors: true, skipSessionStore: true });
  const note = failed ? t("Thread deleted. Couldn’t confirm that its files were deleted too. Check Files and Trash.",
    "Usunięto wątek. Nie udało się potwierdzić usunięcia jego plików. Sprawdź Pliki i Kosz.") : kept &&
    t(`Thread deleted. Files in the trash: ${deleted}. Files that stay, because they changed or are used elsewhere: ${kept}.`,
      `Usunięto wątek. Pliki w koszu: ${deleted}. Pliki, które zostały, bo zmieniły się albo są używane gdzie indziej: ${kept}.`);
  if (note && !win.closed) Services.prompt.alert(win, thread.title, note);
}

function installThreadMenu(win) {
  const doc = win.document;
  const menu = doc.getElementById("tabContextMenu");
  const prompt = Services.prompt;
  menu.addEventListener("popupshowing", event => {
    if (event.target !== menu) return;
    for (const item of menu.querySelectorAll(".nostreka-thread-action")) item.remove();
    const tab = win.TabContextMenu.contextTab;
    const view = tab && viewFor(tab);
    const conversation = !!view?.threadId && !view.mode && !view.attachmentId && !view.threadTab;
    menu.toggleAttribute("nostreka-thread", conversation);
    if (!conversation) return;
    const owner = ownerOf(view);
    const thread = owner?.threads.get(view.threadId);
    if (!owner?.ready || !thread || thread.nested || isContactThread(owner, thread.id)) return;
    const { id: threadId, title, settledAt, archivedAt } = thread;
    const section = doc.createDocumentFragment();
    const current = () => tab.isConnected && !tab.closing && viewFor(tab) === view && ownerOf(view) === owner &&
      owner.ready && view.threadId === threadId && owner.threads.has(threadId);
    const canOrganize = () => current() && owner.threadMenu?.operate && !owner.threads.get(threadId).readOnly &&
      !view.sending && !view.resuming && !closing.has(view);
    const writable = () => canOrganize() && !owner.threads.get(threadId).recipient;
    const tied = tiedToChat(view, owner, threadId);
    function organize(type, fields) {
      if (!canOrganize()) throw new Error("Conversation changed");
      return dispatch(owner, { type, threadId, ...fields });
    }
    function send(type, fields) {
      if (!writable()) throw new Error("Conversation changed");
      return dispatch(owner, { type, threadId, ...fields });
    }
    function action(parent, label, run, disabled = false) {
      const item = doc.createXULElement(run ? "menuitem" : "menu");
      item.label = label;
      item.disabled = disabled;
      parent.append(item);
      if (!run) {
        const popup = doc.createXULElement("menupopup");
        item.append(popup);
        return popup;
      }
      item.addEventListener("command", async () => {
        if (disabled || !current()) return;
        try {
          await run();
        } catch {
          if (!win.closed) prompt.alert(win, label, pl ? "Nie udało się wykonać tej czynności." : "Could not complete this action.");
        }
      });
    }
    const separator = () => section.append(doc.createXULElement("menuseparator"));
    const idle = !busy(thread) && !thread.runningSubagentCount;
    const edit = writable();
    const markUnread = thread.canMarkUnread && idle;
    if (canOrganize() && !archivedAt) {
      if (thread.pinned) action(section, pl ? "Odepnij wątek" : "Unpin thread", () => organize("thread.unpin"));
      else action(section, pl ? "Przypnij wątek" : "Pin thread", () => organize("thread.pin"));
      if (edit) {
        if (settledAt) action(section, pl ? "Cofnij dokończenie wątku" : "Un-settle thread",
          () => send("thread.unsettle", { reason: "user" }));
        else {
          const stop = canStopOnSettle(thread);
          const label = stop ? (pl ? "Dokończ wątek i zatrzymaj polecenie" : "Settle thread and stop its command")
            : (pl ? "Dokończ wątek" : "Settle thread");
          action(section, label, () => {
            const latest = owner.threads.get(threadId);
            if ((busy(latest) || latest.runningSubagentCount) && !(stop && canStopOnSettle(latest))) throw new Error("Conversation changed");
            return send("thread.settle");
          }, !idle && !stop);
        }
      }
      if (Date.parse(thread.snoozedUntil) > Date.now()) {
        action(section, pl ? "Wybudź wątek" : "Wake thread", () => organize("thread.unsnooze", { reason: "user" }));
      } else {
        const snooze = action(section, pl ? "Uśpij" : "Snooze", null, !thread.canSnooze);
        const until = snoozedUntil => organize("thread.snooze", { snoozedUntil });
        for (const { label, minutes, wake } of snoozeChoices(owner.threadMenu.presets, locale, pl)) {
          action(snooze, label, () => until((minutes ? new Date(Date.now() + minutes * 60000) : wake).toISOString()));
        }
        action(snooze, pl ? "Bezterminowo" : "Indefinitely", () => until("9999-12-31T23:59:59.000Z"));
        snooze.append(doc.createXULElement("menuseparator"));
        action(snooze, pl ? "Niestandardowe…" : "Custom…", () => {
          const input = { value: "" };
          if (!prompt.prompt(win, title, pl ? "Uśpij do (RRRR-MM-DD GG:MM)" : "Snooze until (YYYY-MM-DD HH:MM)", input, null, {})) return;
          const wake = new Date(input.value.trim().replace(" ", "T"));
          if (!(wake > new Date())) return prompt.alert(win, title, pl ? "Wybierz przyszłą datę." : "Choose a future time.");
          return until(wake.toISOString());
        });
      }
      if (edit || markUnread) separator();
      if (edit) {
        const rename = pl ? "Zmień nazwę wątku" : "Rename thread";
        action(section, rename, () => {
          const input = { value: title };
          if (!prompt.prompt(win, rename, pl ? "Tytuł wątku" : "Thread title", input, null, {})) return;
          const next = input.value.trim();
          if (next && next !== title) return send("thread.metadata.update", { title: next });
        });
        action(section, thread.regenerating ? (pl ? "Ponowne generowanie…" : "Regenerating…")
          : (pl ? "Wygeneruj ponownie tytuł" : "Regenerate title"),
        () => send("thread.metadata.update", { regenerateTitle: true }), thread.regenerating);
      }
      if (markUnread) action(section, pl ? "Oznacz jako nieprzeczytane" : "Mark unread", async () => {
        if (tab.selected) view.unreadRunId = thread.latestRunId;
        try {
          await organize("thread.mark-unread");
        } catch (error) {
          delete view.unreadRunId;
          throw error;
        }
      });
      if (edit && owner.threadMenu.move) action(section, pl ? "Zmień lokalizację roboczą…" : "Change working location…",
        () => chooseProject(owner, { win, tab, view }), !idle || !!settledAt);
      if (edit && owner.threadMenu.handoff && !thread.fenced && !tied && !archivedAt &&
          !catalog?.assignments?.some(a => a.helper && a.ref.threadId === threadId && a.ref.environmentId === owner.environmentId)) {
        const reason = thread.subagentsWorking || thread.runningSubagentCount ? (pl ? "Podagenci pracują" : "Subagents are working") :
          !idle || thread.handoffBlocked ? (pl ? "Wątek pracuje" : "Thread is busy") : "";
        const label = pl ? "Przenieś na inny komputer" : "Move to another computer";
        action(section, label + (reason ? " · " + reason : "…"), async () => {
          await focusTab(win, tab);
          if (!writable()) return;
          const entry = sessions.get(view.id);
          if (entry?.ready) push(entry, { type: "handoff" });
          else view.pendingHandoff = true;
        }, !!reason);
      }
      separator();
    }
    const copy = action(section, pl ? "Kopiuj" : "Copy");
    const clipboard = Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper);
    const path = thread.worktreePath || thread.workspaceRoot || owner.projects.get(thread.projectId)?.workspaceRoot;
    action(copy, pl ? "Ścieżka" : "Path", () => clipboard.copyString(path), !path);
    if (thread.branch) action(copy, pl ? "Gałąź" : "Branch", () => clipboard.copyString(thread.branch));
    action(copy, pl ? "Wątek" : "Thread", () => copyThread(owner.environmentId, thread));
    action(copy, pl ? "Identyfikator wątku" : "Thread ID", () => clipboard.copyString(threadId));
    if (edit) {
      separator();
      if (archivedAt) action(section, pl ? "Przywróć wątek z archiwum" : "Unarchive thread", () => send("thread.unarchive"));
      else action(section, pl ? "Zarchiwizuj wątek" : "Archive thread", async () => {
        await send("thread.archive");
        if (settledAt) closeSettled(owner, thread, { includeInspectors: true });
      }, !idle);
      if (!tied) action(section, pl ? "Usuń…" : "Delete…", async () => {
        // The page of the thread asks, because it also knows the files that only this thread uses.
        await focusTab(win, tab);
        if (!writable()) return;
        const entry = sessions.get(view.id);
        if (entry?.ready) push(entry, { type: "deleteThread" });
        else view.pendingDelete = true;
      }, !idle);
    }
    separator();
    for (const item of section.children) item.classList.add("nostreka-thread-action");
    menu.prepend(section);
  });
}

function installBrowserAccess(win, pickThread) {
  const doc = win.document;
  const headingText = pl ? "Karty agenta" : "Agent tabs";
  const reasons = {
    offline: pl ? "Komputer jest offline." : "The computer is offline.",
    idle: pl ? "Rozpocznij turę, aby zezwolić na karty." : "Start a turn to allow tabs.",
    subagents: pl ? "Pracują tylko subagenci." : "Only subagents are working.",
    child: pl ? "Dostęp do kart ustawisz w głównym wątku." : "Manage tab access in the parent thread.",
    background: pl ? "Trwają tylko zadania w tle." : "Only background tasks are running.",
    "no-route": pl ? "Brak połączenia z tym komputerem we Flocie." : "Fleet has no connection to this computer.",
    stale: pl ? "Lokalny dostęp wygasł. Odblokuj Flotę ponownie." : "Local access expired. Unlock Fleet again.",
  };

  function target(tab) {
    if (!tab || tab.closing || !tab.isConnected) return null;
    const view = viewFor(tab);
    if (!view?.threadId) return null;
    const owner = ownerOf(view);
    const threadId = sharedReference(tab)?.threadId;
    const thread = owner?.threads.get(threadId);
    if (!threadId || !activeBrowserRun(owner, threadId, thread?.activeRunId)) return null;
    return { tab, owner, threadId, runId: thread.activeRunId, title: thread.title };
  }

  async function request({ tab, owner, threadId, runId, title }) {
    if (browserPrompts.has(tab) || browserAccess(owner.environmentId, threadId)) return;
    if (!activeBrowserRun(owner, threadId, runId)) return;
    const epoch = browserGrantEpoch(owner, threadId, runId);
    const current = () => epoch.current() && !win.closed && tab.isConnected && !tab.closing && ownerOf(viewFor(tab)) === owner &&
      sharedReference(tab)?.threadId === threadId && activeBrowserRun(owner, threadId, runId);
    if (!current()) return;
    const { promise, resolve } = Promise.withResolvers();
    const cancel = () => resolve(false);
    browserPrompts.set(tab, { current, cancel });
    const listeners = new win.AbortController();
    const { signal } = listeners;
    win.addEventListener("unload", cancel, { signal });
    tab.addEventListener("TabClose", cancel, { signal });
    const timer = win.setTimeout(cancel, 60000);
    let bar;
    try {
      await focusTab(win, tab);
      if (!current()) return;
      await startBrowserAccess(owner, threadId, runId, "control", async () => {
        if (!current() || !tab.linkedPanel || win.gBrowser.selectedTab !== tab) return false;
        const scope = pl ? "Agent może otwierać własne karty i obsługiwać je w kolejnych turach."
          : "The agent can open its own tabs and use them across turns.";
        const allow = pl ? "Zezwól na karty" : "Allow tabs";
        bar = browserNotice(tab, owner.name + " · " + title + " · " + scope, [
          [pl ? "Anuluj" : "Cancel", cancel],
          [allow, () => resolve(true)],
        ]);
        bar.setAttribute("data-approval", "true");
        bar.setAttribute("role", "group");
        bar.setAttribute("aria-label", bar.firstChild.textContent);
        const approved = await promise;
        bar.remove();
        return approved && current() && win.gBrowser.selectedTab === tab;
      });
    } catch {
      if (current()) {
        const error = browserNotice(tab, pl ? "Nie udało się połączyć kart. Spróbuj ponownie." :
          "Couldn’t connect the tabs. Try again.", [["OK", () => error.remove()]]);
        win.setTimeout(() => error.remove(), 6000);
      }
    } finally {
      bar?.remove();
      win.clearTimeout(timer);
      listeners.abort();
      browserPrompts.delete(tab);
    }
  }

  const context = doc.getElementById("tabContextMenu");
  const menu = doc.createXULElement("menu");
  menu.id = "nostreka-agent-tabs";
  menu.label = headingText;
  menu.setAttribute("aria-label", headingText);
  const popup = doc.createXULElement("menupopup");
  menu.append(popup);
  context.append(menu);
  context.addEventListener("popupshowing", event => {
    if (event.target !== context) return;
    const tab = win.TabContextMenu.contextTab;
    const view = tab && viewFor(tab);
    menu.hidden = !!(!view || view.mode || view.attachmentId || view.item || (view.originRef && !view.threadId) || view.fileRef ||
      (view.threadTab && view.threadTab.kind !== "agent") || !tab.linkedPanel || tab.closing);
    popup.replaceChildren();
    if (menu.hidden) return;
    const owner = ownerOf(view);
    const threadId = sharedReference(tab)?.threadId;
    const reason = view.threadTab && owner?.ready ? "child" : browserReason(owner, threadId);
    const access = owner && threadId && browserAccess(owner.environmentId, threadId);
    const actions = Object.values(browserActions(tab));
    if (threadId && owner?.standingBrowserTabs && agentTabsHost(owner) && !view.threadTab) {
      actions.push([pl ? "Otwieraj nowe karty tutaj" : "Open new tabs here", () => claimBrowser(tab, true)]);
    }
    let destination;
    if (access) {
      destination = pl ? "Ta Nostreka" : "This Nostreka";
      if (access.connecting) destination += pl ? " · Łączenie…" : " · Connecting…";
      else if (access.failed) destination += pl ? " · Brak połączenia" : " · Disconnected";
      else if (access.paused) destination += pl ? " · Dostęp wstrzymany" : " · Access paused";
      else if (access.held) destination += pl ? " · Sterujesz kartą" : " · You control the tab";
      else if (access.access === "watch") destination += pl ? " · Tylko podgląd" : " · View only";
      else if (access.personal && access.isolated) destination += pl
        ? " · Profil agenta i udostępnione karty" : " · Agent profile and shared tabs";
      else if (access.personal) destination += pl ? " · Udostępniona karta" : " · Shared tab";
      else destination += pl ? " · Profil agenta" : " · Agent profile";
      actions.push([pl ? "Zakończ dostęp" : "End access", access.end]);
    } else {
      destination = !reason || reason === "no-route" || reason === "stale"
        ? (pl ? "Poza tą Nostreką" : "Outside this Nostreka") : (pl ? "Niedostępne" : "Unavailable");
      if (reason) destination += " · " + reasons[reason];
      else {
        const row = target(tab);
        if (row) actions.push([pl ? "Zezwól na karty…" : "Allow agent tabs…", () => request(row), browserPrompts.has(tab)]);
      }
    }
    const status = doc.createXULElement("menuitem");
    status.label = destination;
    status.disabled = true;
    popup.append(status);
    for (const [label, run, disabled] of actions) {
      const item = doc.createXULElement("menuitem");
      item.label = label;
      item.disabled = !!disabled;
      item.addEventListener("command", run);
      popup.append(item);
    }
  });

  return (source, onPick) => {
    const failed = () => {
      if (!source.isConnected || source.closing || win.closed) return;
      const error = browserNotice(source, pl ? "Wątek jest niedostępny." : "Thread unavailable.",
        [["OK", () => error.remove()]]);
      win.setTimeout(() => error.remove(), 6000);
    };
    if (!pickThread || catalogPending) return failed();
    const accounts = new Map(allHosts().map(owner => [owner, owner.account]));
    pickThread(async row => {
      if (!windows.has(win) || !source.isConnected || source.closing) return;
      const { environmentId, threadId } = row.refs[0];
      const owner = hostFor(environmentId);
      const thread = owner?.threads.get(threadId);
      if (catalogPending || !owner?.ready || owner.denied || !accounts.has(owner) || accounts.get(owner) !== owner.account ||
          !thread || thread.nested || thread.createdBy === "system" || thread.archivedAt || thread.settledAt ||
          isContactThread(owner, threadId) || spaceOf(row.refs[0]) !== row.spaceId) return failed();
      const key = JSON.stringify([environmentId, threadId]);
      if (catalog?.threadSpaces && catalog.threadSpaces[key] !== row.spaceId) return failed();
      const parent = openTabFor(win, owner, threadId) ?? openView(win, threadView(owner, thread), true);
      if (sharedReference(parent)?.threadId !== threadId) return failed();
      return onPick(parent);
    });
  };
}

function addFleetButton(win) {
  const button = win.document.createElementNS("http://www.w3.org/1999/xhtml", "button");
  button.id = "nostreka-sign-in";
  button.type = "button";
  button.setAttribute("skipintoolbarset", "true");
  const label = win.document.createElementNS(button.namespaceURI, "span");
  button.append(label);
  button.addEventListener("click", () => openSettings(win));
  const doc = win.document;
  const footer = doc.getElementById("zen-sidebar-foot-buttons");
  const menu = doc.getElementById("PanelUI-button");
  // Move the real menu so its shortcuts, badge, popup anchor and customization stay native.
  function place() {
    if (doc.documentElement.matches("[zen-sidebar-expanded=true]:not([customizing])")) {
      footer.prepend(button);
      footer.append(menu);
    } else {
      footer.before(button);
      if (menu.parentElement === footer) doc.getElementById("nav-bar").append(menu);
    }
  }
  const layout = new win.MutationObserver(place);
  layout.observe(doc.documentElement, { attributeFilter: ["zen-sidebar-expanded", "zen-single-toolbar", "customizing"] });
  win.addEventListener("unload", () => layout.disconnect(), { once: true });
  place();
  label.textContent = button.title = t("Fleet", "Flota");
  button.setAttribute("aria-label", button.title);
}

export function initWindow(win) {
  const isPrivate = PrivateBrowsingUtils.isWindowPrivate(win);
  win.delayedStartupPromise.then(() => {
    if (!win.closed) installMenu(win, isPrivate ? null : {
      fleet: () => openSettings(win), import: () => openImport(win),
    });
  });
  if (isPrivate) return;
  win.gZenWorkspaces.promiseInitialized.then(() => {
    if (win.closed) {
      return;
    }
    screens.set(win, installScreens(win, {
      inner(tab) {
        const view = viewFor(tab);
        return !!view?.inner && valid(sessions.get(view.id));
      },
      back(tab) { push(sessions.get(viewFor(tab).id), { type: "back" }); },
    }));
    addFleetButton(win);
    // Dim the landscape exactly as far as the panel reaches, also while it is being resized.
    const panel = win.document.getElementById("navigator-toolbox");
    const landscape = win.document.getElementById("zen-browser-background");
    new win.ResizeObserver(() => landscape.style.setProperty("--nostreka-panel", panel.offsetWidth + "px")).observe(panel);
    // Refresh elapsed time on demand, even if a watch has sent no new events for hours.
    win.gBrowser.tabContainer.addEventListener("mouseover", event => {
      const tab = event.target.closest(".tabbrowser-tab[nostreka-status=background]");
      if (tab && !tab.contains(event.relatedTarget)) mark(tab);
    });
    if (!windows.size) {
      SessionStore.promiseAllWindowsRestored.then(() => {
        Services.tm.idleDispatchToMainThread(() => {
          fileDraftIO = fileDraftIO.then(sweepDrafts).catch(() => {});
        });
      });
    }
    windows.add(win);
    SessionStore.promiseAllWindowsRestored.then(() => acceptPromptLinks(openPrompts));
    Promise.allSettled([sync.init(win), startHost({
      initialRoutes: () => sync.initialRoutes(),
      signedOut: () => ["off", "denied"].includes(sync.status),
      directory: lost => sync.directoryChanged(lost),
      directState: event => sync.directStateChanged(event),
      connected,
      disconnected,
      registered,
      endAccess,
      draftOperators,
      keptOperators: () => sync.keptOperators,
      refreshAvailability,
      listening,
      event,
      native,
      catalog(previous) {
        for (const window of windows) {
          for (const tab of tabs(window)) {
            if (!tab.hasAttribute("nostreka-thread") && !tab.hasAttribute("nostreka-thread-tab")) continue;
            mark(tab);
            if (viewFor(tab)?.threadId && !catalogPending) scheduleThreadTabs(tab);
          }
          updateAddress(window);
        }
        catalogChanged();
        refreshWork(previous);
        sync.refreshThreads(canAutoOpenThread);
      },
      homeRemoved,
      files: refreshFiles,
      changed,
      browserConnected,
      browserStarted: frame => !!startingBrowsers.get(frame.browserId)?.(frame) && browserStarted(frame),
      browserRequest,
      browserStopped(frame) {
        startingBrowsers.delete(frame?.browserId);
        browserStopped(frame);
      },
    })]).then(() => {
      startupRead = true;
      refreshNewTab();
    });
    const checkScreenshot = installScreenshots(win, browser => screenshotTargets(win, browser));
    const progress = {
      onLocationChange(browser, webProgress, request, uri) {
        if (!webProgress.isTopLevel) {
          return;
        }
        if (browser === win.gBrowser.selectedBrowser) {
          checkScreenshot();
          updateAddress(win);
        }
        if (sync.sharing) sync.changed("tabs");
        const tab = win.gBrowser.getTabForBrowser(browser);
        const view = tab && viewFor(tab);
        const ownPage = viewOrigin && view?.id && uri.specIgnoringRef === page(view);
        setBrowserSurface(browser, ownPage ? view : null);
        if (uri.spec === "about:blank" || uri.spec === placeholder) {
          return;
        }
        if (!view) {
          return;
        }
        const owner = ownerOf(view);
        if (!viewOrigin || !view.id) return;
        if (!ownPage) {
          const thread = threadFor(view) || owner?.threads.get(view.sending);
          forget(tab);
          if (thread && hasWork(thread)) showWork(owner, thread);
        } else delete view.loading;
      },
    };
    win.gBrowser.addTabsProgressListener(progress);
    win.addEventListener(
      "unload",
      () => {
        for (const entry of sessions.values()) if (entry.win === win) release(entry.view);
        for (const tab of win.gZenWorkspaces.allStoredTabs) mirrored.delete(tab.id);
        windows.delete(win);
        win.gBrowser.removeTabsProgressListener(progress);
      },
      { once: true }
    );
    win.addEventListener("SSTabRestoring", (event) => restore(event.target));
    win.addEventListener("SSTabRestored", (event) => restore(event.target));
    win.addEventListener("TabClose", (event) => {
      const tab = event.target;
      const view = viewFor(tab);
      const target = event.detail?.adoptedBy;
      if (target && view?.mode === "tet") {
        // The docshell swap transfers SessionStore data after TabClose, without SSTabRestored.
        target.ownerDocument.defaultView.setTimeout(() => restore(target), 0);
      } else if (!target) {
        if (view?.threadTab && threadTabDescriptor(view)) {
          const parent = threadParent(win, view);
          if (parent) (viewFor(parent).dismissedTabs ??= new Set()).add(threadTabKey(view.threadTab));
          if (parent && view.separateThreadTab) scheduleThreadTabs(parent);
        } else closeThreadTabs(tab, view);
      }
      release(view);
      mirrored.delete(tab.id);
    });
    win.addEventListener("TabBrowserDiscarded", (event) => {
      release(viewFor(event.target));
    });
    for (const tab of tabs(win)) {
      restore(tab);
    }
    const conversations = installConversations(win, {
      locale,
      remoteTabs: managed ? null : remoteTabsFor(win),
      parentOf(tab) {
        const view = viewFor(tab);
        if (view?.separateThreadTab) return null;
        return view?.threadTab ? threadParent(win, view) : browserParent(tab);
      },
      expand: scheduleThreadTabs,
      canClearThread,
      clearThread: tab => clearThread(win, tab),
      hasHome: () => !!homeHost(),
      openSpace: (id, separate) => openSpace(win, id, undefined, separate),
      space: () => holder(spaceOf(viewFor(win.gBrowser.selectedTab) || {})),
      shortcutSpace(browser) {
        if (browser !== win.gBrowser.selectedBrowser && browser !== panels.get(win)?.browser) return;
        const view = bound(browser)?.view;
        if (view && !view.attachmentId && view.mode !== "spaces" && valid(sessions.get(view.id))) return holder(spaceOf(view));
      },
      spaces: () => catalog?.spaces ?? [],
      groupSpaces: () => topLevelSpaces(),
      spaceOfTab: tab => tabSpaceId(tab),
      previewTabMove,
      moveTabToSpace: (tab, spaceId, notify, seen) => moveTabToSpace(win, tab, spaceId, notify, seen),
      selectedSpaceMode: () => {
        const view = viewFor(win.gBrowser.selectedTab);
        // An empty name is every Space, on their page or in the list to manage them.
        if (view?.all || view?.mode === "spaces") return "";
        return view?.mode === "space" ? holder(view.spaceId) : null;
      },
      syncTooltip: syncTabTooltip,
      decide: params => broker("resolveIntegrationAction", params),
      waitingRows: selected => ({ rows: catalogPending ? [] : conversationRows(win, undefined, "personal", true, selected),
        partial: catalog?.decisionsPartial }),
      entries: (scope, contactSpace) => {
        ensureClient();
        return catalogPending ? [] : conversationRows(win, scope, contactSpace);
      },
      sources: threadSources,
      peek: (environmentId, threadIds) => broker("peekThreads", { environmentId, threadIds }),
      expired: refreshActivity,
      selected: () => viewFor(win.gBrowser.selectedTab) || {},
      wake: () => broker("wakeHosts"),
      search: (spaceId, query, wait) => broker("searchConversations", { spaceId, query, wait }),
      similar: (spaceId, query) => broker("similarThreads", { spaceId, query }),
      create: id => openDraft(win, "", {}, id),
      onError: unavailable,
    });
    if (conversations) {
      installPanel(win, conversations.tetButton);
      installShortcuts(win, conversations.nextWaiting);
    }
    initBrowser(win, installBrowserAccess(win, conversations?.pickThread));
    installThreadMenu(win);
    if (!managed) installRemoteMenus(win);
    keepSectionOrder(win);
    // A document title change must respect both offline labels and private Spaces.
    win.addEventListener("TabAttrModified", tabLabelChanged);
    win.gBrowser.tabContainer.addEventListener("dblclick", event => {
      if (event.button !== 0 || event.target.closest(".tab-close-button")) return;
      const tab = event.target.closest(".tabbrowser-tab[nostreka-temporary]");
      if (!tab) return;
      event.preventDefault();
      event.stopPropagation();
      updateThreadTab(tab, viewFor(tab).threadTab, true).catch(unavailable);
    }, true);
    win.addEventListener("TabSelect", () => {
      updateAddress(win);
      updatePhraseNotice(win);
      const tab = win.gBrowser.selectedTab;
      const view = viewFor(tab);
      if (view) {
        delete view.unreadRunId;
        restore(tab);
      }
    });
    addSelectionAction(win, conversations?.pickSelection);
    addDraftShortcuts(win);
  });
}

function tabLabelChanged({ target, detail }) {
  if (detail.changed.includes("label") && target.selected && isSettings(target)) updateAddress(target.ownerDocument.defaultView);
  const view = viewFor(target);
  if (detail.changed.includes("label") && (view?.threadId || view?.threadTab || view?.attachmentId || view?.path)) mark(target);
}

let createdTime;
const queryMatches = new WeakMap();

function closeBar(win) {
  win.gURLBar._zenHandleUrlbarClose?.(true, true);
  win.gURLBar.view.close();
  win.gBrowser.selectedBrowser.focus();
}

export function browserMenuAction(query, win) {
  return menuAction(query, win, closeBar);
}

function addDraftShortcuts(win) {
  const bar = win.gURLBar;
  const editing = (event) =>
    bar.hasAttribute("zen-newtab") &&
    event.composedPath().includes(bar.inputField) &&
    !bar.searchMode;
  win.addEventListener(
    "keydown",
    (event) => {
      if (
        event.key !== "Enter" ||
        (!editing(event) && !(bar.value.startsWith(spaceAddress("")) && event.composedPath().includes(bar.inputField))) ||
        event.isComposing ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        bar.view.selectedRowIndex > 0
      ) {
        return;
      }
      const text = bar.value.trim();
      // The selected row says what Enter opens. Only a field that is still loading its rows has none.
      if (!text && bar.view.selectedRowIndex === 0) return;
      if (text.startsWith(spaceAddress(""))) {
        event.preventDefault();
        event.stopPropagation();
        closeBar(win);
        const id = text.slice(spaceAddress("").length);
        if (id === allSpaces || listedSpace(id)) openSpace(win, id);
        else unavailable();
        return;
      }
      if (!allHosts().length) return;
      const action = text && localMatches(text, win).find(match => match.exact);
      if (text && !action) return;
      event.preventDefault();
      event.stopPropagation();
      closeBar(win);
      if (action) {
        action.command(win);
      } else {
        openDraft(win).catch(unavailable);
      }
    },
    true
  );
  win.addEventListener(
    "paste",
    (event) => {
      if (!editing(event) || !allHosts().length) {
        return;
      }
      const text = event.clipboardData?.getData("text/plain");
      if (text && /[\r\n]/.test(text.trim())) {
        event.preventDefault();
        event.stopPropagation();
        const { selectionStart, selectionEnd, value } = bar.inputField;
        const prompt = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
        closeBar(win);
        openDraft(win, prompt).catch(unavailable);
      }
    },
    true
  );
}

// Treat long-settled conversations as archive results. A real T3 archive
// command would also revoke guest access and stop pull request watches.
const archiveAfter = 30 * 24 * 60 * 60 * 1000;

const groupNames = { Thread: t("Thread", "Wątek"), Settled: t("Settled", "Dokończone"), Archived: t("Archived", "Zarchiwizowane") };
function threadGroup(thread, cutoff) {
  if (thread.archivedAt) return "Archived";
  if (!thread.settledAt || busy(thread)) return "Thread";
  return Date.parse(thread.settledAt) <= cutoff && Date.parse(thread.updatedAt) <= cutoff
    ? "Archived"
    : "Settled";
}

const addressLike = /^(?:[a-z][\w+.-]*:|(?:[^\s./]+\.)+[^\s./]+(?:\/|$))/i;
function localMatches(query, win) {
  const owners = allHosts();
  const contactKey = catalog?.contact && catalog.contact.environmentId + "/" + catalog.contact.threadId;
  const cutoff = Date.now() - archiveAfter;
  const text = query.trim().toLowerCase();
  const matches = [];
  if (text) {
    const filesPrefix = PathUtils.toFileURI(host.filesPath) + "/";
    const trimmed = query.trim();
    const bare = trimmed.replace(/\/$/, "");
    for (const tab of tabs(win)) {
      if (viewFor(tab) || tab.hasAttribute("zen-empty-tab") ||
          win.gZenWorkspaces.isSpaceLocked(tab.getAttribute("zen-workspace-id"))) {
        continue;
      }
      const uri = tab.linkedBrowser?.currentURI;
      const address = uri?.spec?.replace(/^https?:\/\//, "").replace(/\/$/, "");
      const sameAddress = uri?.spec === trimmed || address === bare;
      // File names resolve to the latest revision, even if an older one is still open.
      if (
        !sameAddress &&
        uri?.scheme === "file" &&
        uri.spec.startsWith(filesPrefix)
      ) {
        continue;
      }
      if (sameAddress || tab.label?.toLowerCase() === text) {
        matches.push({
          label: tab.label,
          icon: tab.image || icon,
          sameAddress,
          command: (window) => focusTab(window, tab),
          extraPayload: { prettyName: t("Switch to tab", "Przejdź do karty") },
        });
      }
    }
  }
  if (text) {
    for (const { id, name, parentId, archived } of catalog?.spaces ?? []) {
      if (parentId || !name.toLowerCase().includes(text)) continue;
      matches.push({ label: name, icon, space: !archived, archived, command: window => openSpace(window, id),
        extraPayload: { prettyName: spaceLabel({ name: "Space", archived }, t) } });
    }
  }
  for (const owner of owners)
    for (const thread of owner.threads.values()) {
      const key = JSON.stringify([owner.environmentId, thread.id]);
      const hidden = catalog?.hiddenHelpers?.[key];
      if (thread.scheduledInBackground && !text) continue;
      if (hidden === undefined ? thread.createdBy === "system" : hidden && !text) continue;
      if (hidden !== undefined && !listedSpace(catalog.threadSpaces[key])) continue;
      if (!thread.nested && thread.title.toLowerCase().includes(text) &&
          owner.environmentId + "/" + thread.id !== contactKey) {
        const group = threadGroup(thread, cutoff);
        const filed = !!listedSpace(catalog?.threadSpaces?.[key])?.archived;
        matches.push({
          label: thread.title,
          icon,
          current: group === "Thread" && !filed,
          archived: group === "Archived" || filed,
          recent: Date.parse(thread.lastMessageAt),
          thread,
          owner,
          ref: { source: "seszat", environmentId: owner.environmentId, threadId: thread.id },
          command: (window) =>
            away(owner)
              ? openSettings(window, "computer")
              : openThread(window, owner, thread.id).catch(unavailable),
          extraPayload: {
            prettyName:
              (away(owner) ? "Offline" : groupNames[group]) + (filed ? " · " + t("Archived Space", "Space w archiwum") : "") +
              (owner === host && owners.length === 1 ? "" : " · " + owner.name),
          },
        });
      }
    }
  if (text) {
    for (const owner of owners)
      for (const file of owner.files) {
        if (file.title.toLowerCase().includes(text)) {
          matches.push({
            label: file.title,
            icon,
            file,
            owner,
            command: (window) =>
              away(owner)
                ? openSettings(window, "computer")
                : openResult(window, file.versions[0], owner, { latest: true }).catch(unavailable),
            extraPayload: {
              prettyName:
                (away(owner) ? "Offline" : t("Files", "Pliki")) + (owner === host ? "" : " · " + owner.name),
            },
          });
        }
      }
  }
  if (catalog) {
    for (const row of catalog.history) {
      if (!row.title.toLowerCase().includes(text) || (row.live && row.ref.source !== "tet")) continue;
      matches.push({ label: row.title, icon, ref: row.ref, recent: Date.parse(row.createdAt), archived: true,
        command: window => openReference(window, row).catch(unavailable),
        createdAt: row.createdAt,
        extraPayload: { prettyName: row.ref.source === "tet" ? "Tet" : row.ref.source === "backup" ? "Nostreka" : "ChatGPT" } });
    }
    for (const file of catalog.files) {
      if (!text || !file.name.toLowerCase().includes(text)) continue;
      matches.push({ label: file.name, icon,
        command: window => viewFile(window, homeHost(), { spaceId: file.spaceId,
          item: { id: file.id }, attachmentId: "saved-" + file.id, title: file.name }),
        extraPayload: { prettyName: (file.kind === "note" ? t("Saved note", "Zapisana notatka") : t("Saved file", "Zapisany plik")) +
          (listedSpace(file.spaceId)?.archived ? " · " + t("Archived Space", "Space w archiwum") : "") } });
    }
  }
  const byName = Map.groupBy(matches, (match) => match.label.toLowerCase());
  for (const group of byName.values()) {
    if (group.length > 1) {
      for (const match of group) {
        const { thread, file, owner, extraPayload } = match;
        if (thread) {
          match.createdAt = thread.createdAt;
          const project = owner.projects.get(thread.projectId)?.title || t("No folder", "Bez folderu");
          extraPayload.prettyName += " · " + project;
        } else if (file) {
          const title = owner.threads.get(file.threadId)?.title || file.threadId.slice(0, 8);
          extraPayload.prettyName += " · " + title + " · v" + file.versions.length;
        }
      }
    }
  }
  const exact = byName.get(text);
  const address = addressLike.test(query.trim());
  const destination =
    matches.find((match) => match.sameAddress) || (!address && exact?.length === 1 && exact[0]);
  if (destination) {
    destination.exact = true;
  }
  return matches.sort(
    (a, b) =>
      Number(!!b.exact) - Number(!!a.exact) ||
      Number(!!b.space) - Number(!!a.space) ||
      Number(!!b.current) - Number(!!a.current) ||
      Number(!!a.archived) - Number(!!b.archived) ||
      (a.thread && b.thread ? b.recent - a.recent : 0)
  );
}

export function isConversationQuery(context, win) {
  return (
    ((windows.has(win) && allHosts().length) ||
      (!context.searchString && !sync.connected)) &&
    win &&
    !context.isPrivate &&
    !context.searchMode &&
    win.gURLBar.hasAttribute("zen-newtab")
  );
}

function matchesFor(context, win) {
  const query = context.searchString;
  const cached = queryMatches.get(context);
  if (cached && cached.win === win && cached.query === query) return cached.matches;
  const matches = localMatches(query, win);
  queryMatches.set(context, { win, query, matches });
  return matches;
}

// An exact local destination must not fall through to web search.
function priority(query, matches) {
  if (!query) return 1;
  return matches[0]?.exact ? 2 : 0;
}

export function conversationPriority(context, win) {
  if (!isConversationQuery(context, win)) return 0;
  const query = context.searchString;
  const matches = query ? matchesFor(context, win) : [];
  return priority(query, matches);
}

function formatDates(actions) {
  for (const action of actions) {
    if (!action.createdAt) continue;
    createdTime ??= new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
    action.extraPayload.prettyName += " · " + createdTime.format(new Date(action.createdAt));
    delete action.createdAt;
  }
  return actions;
}

// Only what stops a new thread from starting is worth a note beside it.
function newThreadNote() {
  const owner = defaultHost();
  if (!owner) return t("Choose a computer", "Wybierz komputer");
  if (owner.setup) return t("Set up local threads", "Skonfiguruj lokalne wątki");
  if (away(owner)) return owner.name + " · Offline";
}

// Until this profile's saved computers and account are read, having none does not mean a fresh start.
let startupRead = false;
let offered;

// An open new tab field keeps the actions it was opened with, so ask again when what they depend on changes.
// Another row than the one selected at the start means that the person is already choosing.
function atStart({ selectedRowIndex, selectedResult, visibleResults }) {
  return selectedRowIndex < 0 || selectedResult.payload.selectFirst ||
    (!selectedRowIndex && !visibleResults.at(-1).payload.selectFirst);
}
function refreshNewTab() {
  const state = JSON.stringify([startupRead, sync.connected, !!catalog, allHosts().map(h => [h.environmentId, h.ready])]);
  if (state === offered) return;
  offered = state;
  for (const { gURLBar: bar } of windows) {
    if (bar.hasAttribute("zen-newtab") && bar.focused && !bar.value && !bar.searchMode && atStart(bar.view)) bar.search("");
  }
}
for (const topic of [hostsTopic, statusTopic, catalogTopic]) Services.obs.addObserver(refreshNewTab, topic);

const titleLimit = 3;
const threadLimit = 5;

// Pages come first. A `position` counts from the end of the list: threads stand last, above New thread.
export function conversationActions(context, win) {
  const query = context.searchString;
  if (!win?.gURLBar.hasAttribute("zen-newtab") || PrivateBrowsingUtils.isWindowPrivate(win)) {
    return { actions: [], priority: 0 };
  }
  const text = query.trim();
  const setup = startupRead && !text && !sync.connected
    ? [...(!managed && !allHosts().length ? [localAction] : []), ...(suggestImport() ? [importAction] : []), connectAction] : [];
  if ((!allHosts().length && !catalog) || !windows.has(win)) {
    return { actions: setup, priority: priority(query, []) };
  }
  const matches = text ? matchesFor(context, win) : [];
  const actions = matches.slice(0, titleLimit).map(match => ({ ...match, position: -2 }));
  actions.push({
    label: text ? t(`New thread: “${text}”`, `Nowy wątek: „${text}”`) : t("New thread", "Nowy wątek"),
    icon,
    position: -1,
    command: (window) => openDraft(window, query).catch(unavailable),
    extraPayload: { prettyName: newThreadNote(), ...(!text && { selectFirst: true, shortcutContent: "↵" }) },
  });
  return { actions: [...setup, ...formatDates(actions)], priority: priority(query, matches) };
}

// An address says nothing about a thread, so it stays in the browser.
export function canRecallThreads(context, win) {
  const text = context.searchString.trim();
  return text.length > 2 && text.length <= 200 && !addressLike.test(text) && isConversationQuery(context, win);
}

/** Threads that use the typed words or are close to them in meaning, also settled ones. Each stands once, below those found by title. */
export async function recalledThreads(context, win) {
  const query = context.searchString.trim();
  // Tet can be offline or still indexing, and a computer can be asleep. Whatever answers in time is enough.
  const soon = request => Promise.race([request, new Promise(done => win.setTimeout(done, 3000, []))]).catch(() => []);
  const lists = await Promise.all([
    soon(broker("searchConversations", { query }).then(({ hits }) => hits.filter(hit => !hit.contact).map(hit => hit.ref))),
    soon(broker("similarThreads", { query }).then(({ refs }) => refs)),
  ]);
  const key = ref => JSON.stringify([ref.source, ref.environmentId, ref.threadId]);
  const known = new Map(localMatches("", win).map(match => [key(match.ref), match]));
  // An imported conversation continued here is one thread.
  for (const { ref, live } of catalog?.history ?? []) {
    const match = live && known.get(key({ source: "seszat", ...live }));
    if (match) known.set(key(ref), match);
  }
  const titles = matchesFor(context, win).slice(0, titleLimit);
  const titled = new Set(titles.map(match => match.ref && key(match.ref)));
  const ranks = new Map();
  for (const refs of lists) {
    const found = new Set(refs.map(ref => known.get(key(ref))).filter(match => match && !titled.has(key(match.ref))));
    for (const [i, match] of [...found].entries()) ranks.set(match, (ranks.get(match) ?? 0) + 1 / (61 + i));
  }
  return formatDates([...ranks].sort((a, b) => b[1] - a[1]).slice(0, threadLimit - titles.length).map(([match]) => match));
}

// SPDX-License-Identifier: MPL-2.0

import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { WebChannel } from "resource://gre/modules/WebChannel.sys.mjs";
import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import {
  allHosts,
  connect,
  defaultHost,
  dispatch,
  fileURL,
  host,
  hostFor,
  moveThread,
  projectFor,
  rememberProject,
  readFiles,
  startHost,
  protectLocal,
  readLocal,
} from "./NostrekaHost.sys.mjs";

import { sync } from "./NostrekaSync.sys.mjs";
import {
  initBrowser,
  detachBrowserTabs,
  browserRequest,
  browserStopped,
  endBrowserAccess,
} from "./NostrekaBrowser.sys.mjs";

const icon = "chrome://branding/content/icon32.png";
const sessionKey = "nostreka-view";
const placeholder = "about:blank#nostreka-conversation";
const windows = new Set();
const views = new WeakMap();
const mirrored = new Map();
const closing = new WeakMap();
const allowClose = new WeakSet();
const reopening = new WeakSet();
const previousDocuments = new WeakSet();
const bridges = new Map();

function ownerOf(view) {
  // Only a new local draft can predate its host's first handshake.
  if (view?.sealedDraft && !view.environmentId && host.enabled) return host;
  return view && hostFor(view.environmentId);
}

function route(owner, threadId) {
  return "/" + encodeURIComponent(owner.environmentId) + "/" + encodeURIComponent(threadId);
}

function tabs(win) {
  return win.gZenWorkspaces.allStoredTabs.filter((tab) => tab.isConnected && !tab.closing);
}

function viewFor(tab) {
  return views.get(tab) || (tab.id && mirrored.get(tab.id)) || null;
}

function remember(tab, view) {
  views.set(tab, view);
  tab.setAttribute("nostreka-view", "true");
  if (tab.hasAttribute("zen-developer-mode")) {
    tab.removeAttribute("zen-developer-mode");
    tab.ownerDocument.defaultView.gZenBrowserToolbar?.toggle(tab.linkedBrowser, "developer", false);
  }
  setBrowserHistory(tab, false);
  if (tab.id) {
    mirrored.set(tab.id, view);
  }
  // Keep the host identity, never a credential or plaintext draft.
  const { environmentId, threadId, projectId, sourceId, attachmentId } = view;
  view.hostName = ownerOf(view)?.name || view.hostName;
  SessionStore.setCustomTabValue(
    tab,
    sessionKey,
    JSON.stringify({
      environmentId,
      threadId,
      projectId,
      sourceId,
      attachmentId,
      hostName: view.hostName,
      sealedDraft: view.sealedDraft,
    })
  );
  mark(tab);
  if (view.threadId || view.attachmentId) sync.changed();
}

function setBrowserHistory(tab, enabled) {
  // Native search owns these destinations. A Places hit would open an unprivileged loopback URL.
  const browser = tab.linkedBrowser;
  browser.toggleAttribute("disableglobalhistory", !enabled);
  if (tab.linkedPanel && browser.browsingContext) {
    browser.browsingContext.useGlobalHistory = enabled;
  }
}

function forget(tab) {
  detachBrowserTabs(tab);
  views.delete(tab);
  mirrored.delete(tab.id);
  SessionStore.deleteCustomTabValue(tab, sessionKey);
  setBrowserHistory(tab, true);
  notice(tab, null, false);
  tab.removeAttribute("nostreka-view");
  tab.removeAttribute("nostreka-status");
  tab.removeAttribute("aria-description");
}

// Connect carries an identity. Only this profile can resolve it to a host,
// and only a live shell can confirm that this person has the thread.
export function sharedDestination(ref) {
  const owner = ownerOf(ref);
  if (ref.attachmentId) return (owner?.ready && fileURL(owner, ref.attachmentId)) || placeholder;
  return owner?.ready && threadFor(ref)
    ? owner.origin + route(owner, ref.threadId) + "?nostreka=1"
    : placeholder;
}

export function sharedReference(tab) {
  const view = viewFor(tab);
  if (!view) return undefined;
  if (view.attachmentId)
    return { environmentId: view.environmentId, attachmentId: view.attachmentId };
  if (!view.threadId) return null;
  return { environmentId: view.environmentId, threadId: view.threadId };
}

export function adoptThread(id, ref) {
  for (const win of windows) {
    const current = win.document.getElementById(id);
    if (current) continue;
    // The host can report a running thread on both computers before either
    // has received the other's tab. Keep the existing document and draft.
    const existing = tabs(win).find((tab) => {
      const view = viewFor(tab);
      return view?.environmentId === ref.environmentId && view.threadId === ref.threadId;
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
    if (!viewFor(tab)) remember(tab, { ...ref });
    restore(tab);
  }
}

// A restart with different data or project directories leaves a copyable draft.
function initialProject(view, owner) {
  let target;
  try {
    target = readLocal(view.sealedDraft).target;
  } catch {
    return; // A locked profile is handled by the offline notice.
  }
  if (target?.location === (owner.home || owner.origin) && target.folder === owner.project) {
    return projectFor(owner, target.space);
  }
}

function missingDraftProject(view, owner) {
  if (!view.sealedDraft || !owner?.ready) return false;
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
  if (!stack || !tab.selected) return;
  const document = tab.ownerDocument;
  const win = document.defaultView;
  const element = (tag) => document.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const view = viewFor(tab);
  const file = !!view.attachmentId;
  const reconnect = owner && !owner.denied && !owner.ready;
  let heading = file ? "File unavailable" : "Conversation unavailable";
  if (missingDraftProject(view, owner)) heading = "Project unavailable";
  else if (owner?.setup) heading = "Set up local conversations";
  else if (reconnect) heading = owner.name + " is offline";
  else if (owner?.denied) heading = "Pair with " + owner.name + " again";
  else if (view.sealedDraft) heading = "Saved draft";
  if (old?.querySelector("h2").textContent === heading) return;
  const panel = element("section");
  panel.className = "nostreka-offline";
  panel.setAttribute("role", "status");
  const title = element("h2");
  title.textContent = heading;
  const text = element("p");
  if (owner?.setup) {
    text.textContent = owner.setup + (view.sealedDraft ? "\nYour draft stays here." : "");
  } else if (view.sealedDraft) {
    text.textContent = owner?.ready
      ? "This project is no longer available. Copy the text into a new conversation."
      : "Your draft is saved on this computer. You can edit it when the host reconnects.";
  } else if (reconnect) {
    text.textContent = file
      ? "This file will reopen when the computer reconnects."
      : "This tab will reconnect automatically. Your draft stays on this computer.";
  } else if (owner?.ready) {
    text.textContent = file
      ? "This version is unavailable on the connected computer."
      : "The host hasn’t made this conversation available to your account.";
  } else {
    text.textContent = file
      ? "Connect to the computer that holds this file to open it here."
      : "Connect to the computer that owns this conversation to open it here.";
  }
  const button = element("button");
  button.textContent = owner?.setup
    ? "Check again"
    : reconnect
      ? "Reconnect now"
      : "Connected computers";
  button.addEventListener("click", () => {
    if (reconnect) connect(owner);
    else openConnect(win, true);
  });
  panel.append(title, text);
  if (view.sealedDraft) {
    const preview = element("textarea");
    preview.readOnly = true;
    preview.setAttribute("aria-label", "Saved draft");
    preview.dir = "auto";
    try {
      preview.value = readLocal(view.sealedDraft).text;
      if (preview.value) panel.append(preview);
    } catch {
      text.textContent = "The browser couldn’t unlock this draft.";
    }
  }
  panel.append(button);
  browser.setAttribute("inert", "true");
  if (old) old.replaceWith(panel);
  else stack.append(panel);
}

function threadFor(view) {
  return ownerOf(view)?.threads.get(view.threadId);
}

function busy(thread) {
  return (
    thread.activeRunId || thread.pendingRuntimeRequest || thread.pendingBackgroundTasks?.length
  );
}

function status(thread) {
  if (!thread) {
    return "offline";
  }
  if (thread.pendingRuntimeRequest) {
    return "waiting";
  }
  return busy(thread) ? "running" : "";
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
  if (view.attachmentId) {
    const file = owner?.files.find((item) => item.versions.includes(view.attachmentId));
    const offline = !file || (owner !== host && !owner.ready);
    notice(tab, owner, offline);
    if (offline) tab.setAttribute("nostreka-status", "offline");
    else tab.removeAttribute("nostreka-status");
    let title = file?.title || "File";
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
  if (view.resuming && thread && !thread.settledAt && !thread.archivedAt) view.resuming = false;
  const state =
    !owner?.ready || missingDraftProject(view, owner)
      ? "offline"
      : view.sending
        ? "running"
        : view.threadId
          ? status(thread)
          : "";
  notice(tab, owner, state === "offline");
  const descriptions = {
    running: "Working. Stop the agent before closing this tab.",
    waiting: "Waiting for your answer",
    offline:
      owner?.setup ||
      (missingDraftProject(view, owner)
        ? "Project unavailable"
        : owner
          ? owner.name + (owner.denied ? " · Pair again to reconnect" : " · Offline. Reconnecting…")
          : "Host unavailable. Open Connected computers to pair."),
  };
  if (state) {
    tab.setAttribute("nostreka-status", state);
    tab.setAttribute("aria-description", descriptions[state]);
  } else {
    tab.removeAttribute("nostreka-status");
    tab.removeAttribute("aria-description");
  }
  if (thread?.title || state === "offline") {
    const hostName = owner?.name || view.hostName || "Host";
    let title = thread?.title;
    if (view.sealedDraft) title = "Draft · " + hostName;
    else if (state === "offline") title = hostName + " offline" + (title ? " · " + title : "");
    if (tab.label !== title && !tab.zenStaticLabel) {
      tab.ownerDocument.defaultView.gBrowser._setTabLabel(tab, title, {
        isContentTitle: true,
        _zenChangeLabelFlag: true,
      });
    }
  }
}

function authorized(context, principal, owner) {
  if (
    !owner?.ready ||
    !context ||
    context !== context.top ||
    principal?.originNoSuffix !== owner.origin ||
    principal.originAttributes.privateBrowsingId
  ) {
    return false;
  }
  const current = context.currentWindowGlobal;
  const browser = context.embedderElement;
  const win = browser?.ownerDocument.defaultView;
  if (
    !windows.has(win) ||
    previousDocuments.has(current) ||
    !current?.documentPrincipal.equals(principal)
  ) {
    return false;
  }
  const tab = win.gBrowser.getTabForBrowser(browser);
  const view = tab && viewFor(tab);
  if (
    !view?.environmentId ||
    view.attachmentId ||
    missingDraftProject(view, owner) ||
    ownerOf(view) !== owner ||
    tab.closing
  ) {
    return false;
  }
  const url = new URL(current.documentURI.spec);
  if (url.origin !== owner.origin || url.searchParams.get("nostreka") !== "1") {
    return false;
  }
  if (view.threadId) {
    return (
      url.pathname === route(owner, view.threadId) ||
      (view.sending === view.threadId && url.pathname.startsWith("/draft/"))
    );
  }
  // The new tab is promoted in place after its first successful Send.
  return (
    url.pathname === "/" ||
    url.pathname.startsWith("/draft/") ||
    url.pathname.startsWith("/" + encodeURIComponent(owner.environmentId) + "/")
  );
}

// Leave the actual location alone. Only an authenticated conversation gets a
// host label while the address field is idle. Focusing it exposes the full URL.
export function hostLabel(browser, uri) {
  const context = browser.browsingContext;
  const page = context?.currentWindowGlobal;
  const tab = browser.ownerDocument.defaultView.gBrowser?.getTabForBrowser(browser);
  const view = tab && viewFor(tab);
  const owner = ownerOf(view);
  if (view && uri?.spec === placeholder) return view.attachmentId ? "File" : "Conversation";
  if (view?.attachmentId) {
    return uri?.specIgnoringRef === fileURL(owner, view.attachmentId)
      ? "Files · " + owner.name
      : null;
  }
  if (page && uri?.equals(page.documentURI) && authorized(context, page.documentPrincipal, owner)) {
    return owner.name;
  }
  return null;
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

function receive(owner, message, context) {
  if (!authorized(context.browsingContext, context.principal, owner)) {
    return;
  }
  const browser = context.browsingContext.embedderElement;
  const tab = browser.ownerDocument.defaultView.gBrowser.getTabForBrowser(browser);
  const view = viewFor(tab);
  switch (message?.type) {
    case "ready":
      delete view.retrying;
      updateAddress(browser.ownerDocument.defaultView);
      if (!view.threadId && view.projectId && !missingDraftProject(view, owner)) {
        const {
          text = "",
          quote,
          source,
        } = (view.sealedDraft ? readLocal(view.sealedDraft) : view.draft) || {};
        bridges
          .get(owner)
          .send({ type: "draft", projectId: view.projectId, text, quote, source }, context);
        delete view.draft;
      }
      break;
    case "composer":
      if (
        message.environmentId === owner.environmentId &&
        message.threadId === view.threadId &&
        view.threadId
      ) {
        composers.set(context.browsingContext.currentWindowGlobal, context);
        attachResult(tab, owner);
      }
      break;
    case "sending":
      if (
        message.environmentId === owner.environmentId &&
        typeof message.threadId === "string" &&
        (!view.threadId || message.threadId === view.threadId)
      ) {
        if (message.active === true) {
          view.sending = message.threadId;
        } else if (message.active === false && view.sending === message.threadId) {
          delete view.sending;
        }
        mark(tab);
      }
      break;
    case "thread":
      if (
        message.environmentId === owner.environmentId &&
        typeof message.threadId === "string" &&
        (view.sending === message.threadId ||
          browser.currentURI.filePath === route(owner, message.threadId)) &&
        (!view.threadId || view.threadId === message.threadId)
      ) {
        delete view.retrying;
        view.threadId = message.threadId;
        remember(tab, view);
      }
      break;
    case "choose-project":
      chooseProject(owner, context, tab, view).catch(unavailable);
      break;
    case "open-result":
      if (view.threadId && typeof message.attachmentId === "string") {
        openResult(browser.ownerDocument.defaultView, message.attachmentId, owner, { view }).catch(
          unavailable
        );
      }
      break;
  }
}

function connected(owner) {
  bridges.get(owner)?.stopListening();
  const bridge = new WebChannel("nostreka", Services.io.newURI(owner.origin));
  bridges.set(owner, bridge);
  bridge.listen((_, message, context) => receive(owner, message, context));
  refreshFiles(owner, true);
  for (const win of windows) {
    if (
      win.gURLBar.hasAttribute("zen-newtab") &&
      win.gURLBar.focused &&
      !win.gURLBar.value &&
      win.gURLBar.view.selectedRowIndex < 0
    ) {
      win.gURLBar.search("");
    }
    for (const tab of tabs(win)) {
      if (!viewFor(tab)?.attachmentId) restore(tab, owner);
    }
  }
  for (const thread of owner.threads.values()) {
    if (busy(thread)) {
      showWork(owner, thread);
    }
  }
}

// The archive arrives after the active shell. A saved tab can refer to either.
function archiveReady(owner) {
  for (const win of windows) {
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (ownerOf(view) === owner && threadFor(view)?.archivedAt) restore(tab);
    }
  }
}

function disconnected(owner) {
  bridges.get(owner)?.stopListening();
  bridges.delete(owner);
  for (const win of windows) {
    tabs(win).forEach(mark);
    updateAddress(win);
    win.dispatchEvent(new win.CustomEvent("NostrekaFilesChanged"));
  }
}

function changed(owner, thread) {
  if (owner === host && !busy(thread)) endBrowserAccess(thread.id);
  if (busy(thread)) {
    showWork(owner, thread);
  } else if (thread.settledAt || thread.archivedAt) {
    closeSettled(owner, thread);
  } else if (thread.latestRunId) {
    refreshFiles(owner);
  }
  for (const win of windows) {
    for (const tab of tabs(win)) {
      if (ownerOf(viewFor(tab)) === owner && viewFor(tab)?.threadId === thread.id) {
        mark(tab);
      }
    }
  }
}

// A host can keep working through a browser restart or navigation away from the thread.
function showWork(owner, thread) {
  if (
    !owner?.ready ||
    thread.createdBy === "system" ||
    thread.lineage?.relationshipToParent === "subagent"
  ) {
    return;
  }
  for (const win of windows) {
    if (
      tabs(win).some((tab) => {
        const view = viewFor(tab);
        return (
          view?.environmentId === owner.environmentId &&
          (view.threadId === thread.id || view.sending === thread.id)
        );
      })
    ) {
      return;
    }
  }
  const win = Array.from(windows).find((w) => !w.closed);
  if (win) {
    const url = owner.origin + route(owner, thread.id) + "?nostreka=1";
    const tab = win.gBrowser.addTrustedTab(url, {
      createLazyBrowser: true,
      inBackground: true,
      skipAnimation: true,
    });
    // Zen assigns a Space on TabBrowserInserted. A lazy job can sync before its first visit.
    tab.setAttribute("zen-workspace-id", win.gZenWorkspaces.activeWorkspace);
    remember(tab, { environmentId: owner.environmentId, threadId: thread.id });
  }
}

function unavailable() {
  console.warn("Nostreka: could not open the requested item");
}

async function focusTab(win, tab) {
  const space = tab.getAttribute("zen-workspace-id");
  if (space && space !== win.gZenWorkspaces.activeWorkspace) {
    await win.gZenWorkspaces.changeWorkspaceWithID(space);
  }
  win.gBrowser.selectedTab = tab;
  tab.linkedBrowser.focus();
}

async function resume(owner, thread) {
  if (thread.archivedAt) {
    await dispatch(owner, { type: "thread.unarchive", threadId: thread.id });
  }
  if (thread.settledAt || thread.archivedAt) {
    await dispatch(owner, { type: "thread.unsettle", reason: "user", threadId: thread.id });
  }
}

function openTabFor(win, owner, threadId, except) {
  return tabs(win).find(
    (tab) => tab !== except && ownerOf(viewFor(tab)) === owner && viewFor(tab).threadId === threadId
  );
}

async function openThread(win, owner, threadId) {
  const thread = owner.threads.get(threadId);
  if (!owner.ready || !windows.has(win) || !thread) {
    return;
  }
  await resume(owner, thread);
  const existing = openTabFor(win, owner, threadId);
  if (existing) {
    return focusTab(win, existing);
  }
  const tab = win.gZenUIManager.openAndChangeToTab(
    owner.origin + route(owner, threadId) + "?nostreka=1"
  );
  remember(tab, { environmentId: owner.environmentId, threadId });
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
    view = JSON.parse(saved);
    remember(tab, view);
  }
  const owner = ownerOf(view);
  if (owner?.ready && view.sealedDraft && !view.projectId) {
    const project = initialProject(view, owner);
    if (project) {
      view.environmentId = owner.environmentId;
      view.projectId = project.id;
      remember(tab, view);
    }
  }
  mark(tab);
  if (!owner?.ready || (reconnect && owner !== reconnect) || missingDraftProject(view, owner)) {
    return;
  }
  if (view.attachmentId) {
    const url = fileURL(owner, view.attachmentId);
    if (!url || !tab.linkedPanel || tab.hasAttribute("pending")) return;
    const browser = tab.linkedBrowser;
    if (browser.currentURI.specIgnoringRef !== url || (reconnect && owner !== host)) {
      browser.loadURI(Services.io.newURI(url), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
    }
    return;
  }
  // A browser quit can interrupt the first send between navigation and the acknowledgement.
  if (!view.threadId && view.projectId) {
    const uri = tab.linkedBrowser?.currentURI;
    const thread = uri?.prePath === owner.origin && owner.threads.get(uri.filePath.split("/")[2]);
    if (thread?.projectId === view.projectId && uri.filePath === route(owner, thread.id)) {
      view.threadId = thread.id;
      remember(tab, view);
    }
  }
  const thread = threadFor(view);
  if (thread && reopening.delete(tab)) {
    const existing = openTabFor(win, owner, thread.id, tab);
    if (existing) {
      allowClose.add(tab);
      win.gBrowser.removeTab(tab, { animate: false, skipSessionStore: true });
      focusTab(win, existing).catch(unavailable);
      return;
    }
    if (thread.settledAt || thread.archivedAt) {
      view.resuming = true;
      resume(owner, thread).catch(() => {
        view.resuming = false;
        if (!owner.ready) reopening.add(tab);
        else restore(tab);
      });
    }
  }
  if (!view.resuming && (thread?.settledAt || thread?.archivedAt)) {
    closeSettled(owner, thread);
    return;
  }
  const pending = tab.linkedBrowser?.currentURI?.spec === placeholder;
  if (
    (reconnect || (pending && (thread || view.sealedDraft))) &&
    tab.linkedPanel &&
    !tab.hasAttribute("pending")
  ) {
    const browser = tab.linkedBrowser;
    const url = browser.currentURI;
    const pairing = url.prePath === owner.origin && url.filePath === "/pair";
    if (pairing || ((thread || view.sealedDraft) && url.prePath !== owner.origin)) {
      if (view.threadId && !thread) return;
      const path = thread ? route(owner, view.threadId) : "/";
      browser.loadURI(Services.io.newURI(owner.origin + path + "?nostreka=1"), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
    } else if (url.prePath === owner.origin) {
      // A replacement listener could have served this document while the host was away.
      const previous = browser.browsingContext?.currentWindowGlobal;
      if (previous) {
        previousDocuments.add(previous);
      }
      browser.reload();
    }
  }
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

async function chooseProject(owner, context, tab, view) {
  const win = tab.ownerDocument.defaultView;
  const page = context.browsingContext.currentWindowGlobal;
  const thread = threadFor(view);
  const projectId = thread?.projectId ?? view.projectId;
  const space = win.gZenWorkspaces.activeWorkspace;
  const current = () => {
    const now = threadFor(view);
    return (
      win.gBrowser?.selectedTab === tab &&
      viewFor(tab) === view &&
      context.browsingContext.currentWindowGlobal === page &&
      authorized(context.browsingContext, context.principal, owner) &&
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
  if (!projectId || !current() || win.gDialogBox.isOpen) return;

  // Only browser chrome can pick a path. A remote host can offer its own projects.
  await win.gDialogBox.open("chrome://browser/content/nostreka/project.xhtml", {
    name: owner.name,
    local: owner === host,
    projectId,
    worktree: thread?.worktreePath,
    projects: Array.from(owner.projects.values()).filter((p) => !p.archivedAt),
    async choose({ id, workspaceRoot }) {
      if (!current()) throw new Error("Conversation changed");
      if (id) {
        const target = owner.projects.get(id);
        if (!target || target.archivedAt || target.workspaceRoot !== workspaceRoot)
          throw new Error("Project changed");
      } else {
        id = await projectForFolder(owner, workspaceRoot);
        if (!current()) throw new Error("Conversation changed");
      }
      if (id !== projectId) {
        if (thread) {
          await moveThread(owner, thread.id, id);
        } else {
          bridges
            .get(owner)
            .send({ type: "project", previousProjectId: projectId, projectId: id }, context);
          view.projectId = id;
          remember(tab, view);
        }
      }
      rememberProject(owner, space, id);
    },
  });
}

async function openDraft(win, text = "", selection = {}) {
  if (!windows.has(win)) return;
  const owner = defaultHost();
  if (!owner || owner.denied) return openConnect(win, true);
  const source = win.gBrowser.selectedTab;
  const space = win.gZenWorkspaces.activeWorkspace;
  let projectId = projectFor(owner, space)?.id;
  if (!owner.ready) {
    const target = projectId
      ? undefined
      : { space, location: owner.home || owner.origin, folder: owner.project };
    const sealedDraft = protectLocal({ text, ...selection, target });
    const tab = win.gZenUIManager.openAndChangeToTab(placeholder);
    remember(tab, { environmentId: owner.environmentId, projectId, sealedDraft });
    return;
  }
  if (!projectId && owner !== host) return openConnect(win, true);
  projectId ??= await projectForFolder(owner, host.project);
  const tab = win.gZenUIManager.openAndChangeToTab(owner.origin + "/?nostreka=1");
  remember(tab, {
    environmentId: owner.environmentId,
    projectId,
    sourceId: selection.quote ? source.id : undefined,
    draft: { text, ...selection },
  });
}

function authorizedFile(context, url, owner) {
  const browser = context.embedderElement;
  const win = browser?.ownerDocument.defaultView;
  if (!windows.has(win)) return false;
  const tab = win.gBrowser.getTabForBrowser(browser);
  const view = tab && viewFor(tab);
  return (
    !!view?.attachmentId &&
    !tab.closing &&
    ownerOf(view) === owner &&
    fileURL(owner, view.attachmentId) === url
  );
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
  sync.changed();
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
        offline: !owner.ready,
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
  return result.reverse();
}

async function refreshFiles(owner, reconnect = false) {
  const files = await readFiles(owner);
  for (const win of windows) {
    const byThread = new Map();
    for (const tab of tabs(win)) {
      const view = viewFor(tab);
      if (ownerOf(view) !== owner) continue;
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
  const files = await readFiles(owner);
  const file = files.find(
    (item) => item.versions.includes(id) && (!view || view.threadId === item.threadId)
  );
  if (!file || !windows.has(win)) return unavailable();
  if (latest) id = file.versions.at(-1);
  if (!fileURL(owner, id)) return unavailable();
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
  remember(result, { environmentId: owner.environmentId, attachmentId: id });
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
  return Boolean((view?.sending || view?.threadId) && !allowClose.has(tab));
}

function closeSettled(owner, thread) {
  if (!owner.ready || busy(thread)) return;
  if (owner === host) endBrowserAccess(thread.id, true);
  for (const win of windows) {
    for (const other of tabs(win)) {
      const view = viewFor(other);
      if (
        ownerOf(view) === owner &&
        view.threadId === thread.id &&
        !view.sending &&
        !view.resuming
      ) {
        allowClose.add(other);
        const request = closing.get(view);
        win.gBrowser.removeTab(
          other,
          other === request?.tab ? request.options : { animate: false }
        );
      }
    }
  }
}

export function holdClose(tab, options) {
  if (!keepVisible(tab)) return false;
  const view = viewFor(tab);
  const owner = ownerOf(view);
  const thread = threadFor(view);
  if (
    !owner?.ready ||
    !thread ||
    view.sending ||
    view.resuming ||
    busy(thread) ||
    closing.has(view)
  )
    return true;
  // The command can be acknowledged before the shell reports the settlement.
  // Wait for that event so even an immediate Undo sees the correct state.
  closing.set(view, { tab, options });
  dispatch(owner, {
    type: "thread.settle",
    threadId: thread.id,
    ...(thread.latestRunId && { expectedLatestRunId: thread.latestRunId }),
  }).catch(() => {
    // Host rechecks pending work inside the serialized settlement command.
    closing.delete(view);
    mark(tab);
  });
  return true;
}

// A result can outlive its conversation tab. Wait for the matching composer in that
// tab, and keep the quote out of URLs, session restore and the shared sidebar.
const composers = new WeakMap();
const pendingResults = new WeakMap();

function attachResult(tab, owner) {
  const message = pendingResults.get(tab);
  if (!message) return;
  const context = composers.get(tab.linkedBrowser.browsingContext?.currentWindowGlobal);
  if (
    !context ||
    !authorized(context.browsingContext, context.principal, owner) ||
    owner.environmentId !== message.environmentId ||
    viewFor(tab)?.threadId !== message.threadId
  )
    return;
  pendingResults.delete(tab);
  bridges.get(owner).send(message, context);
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
    browser.currentURI.specIgnoringRef !== fileURL(owner, attachmentId)
  )
    return null;
  const file = owner.files.find((file) => file.versions.includes(attachmentId));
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
  pendingResults.set(tab, { type: "discuss", environmentId: owner.environmentId, ...file, quote });
  attachResult(tab, owner);
}

function addSelectionAction(win) {
  const { document } = win;
  const menu = document.getElementById("contentAreaContextMenu");
  const item = document.createXULElement("menuitem");
  item.id = "context-nostreka";
  item.setAttribute("label", "Ask about selection");
  menu.insertBefore(item, document.getElementById("context-searchselect"));
  menu.addEventListener("popupshowing", (event) => {
    if (event.target === menu) {
      const view = contextView(win);
      const result = selectedResult(win, view);
      const selected = win.gContextMenu?.isTextSelected;
      item.hidden = view?.attachmentId
        ? !result
        : !defaultHost()?.ready || !selected || win.gContextMenu.onPassword;
      item.setAttribute(
        "label",
        result
          ? (selected ? "Discuss selection in version " : "Discuss version ") + result.version
          : "Ask about selection"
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
    const url = new URL(context.browser.currentURI.spec);
    const source = ["http:", "https:"].includes(url.protocol)
      ? url.origin + url.pathname
      : undefined;
    openDraft(win, "", { quote, source }).catch(unavailable);
  });
}

function openImport(win) {
  if (win.gURLBar.hasAttribute("zen-newtab")) {
    closeBar(win);
  }
  win.gDialogBox.open("chrome://browser/content/nostreka/import.xhtml");
}

function suggestImport() {
  return !sync.connected && !Services.prefs.getBoolPref("nostreka.import.completed", false);
}

const importAction = {
  label: "Import from Zen",
  icon: "chrome://browser/skin/import.svg",
  command: openImport,
  extraPayload: { prettyName: "Choose what to bring over" },
};

function openConnect(win, hosts = false) {
  if (win.gURLBar.hasAttribute("zen-newtab")) {
    closeBar(win);
  }
  win.gDialogBox.open("chrome://browser/content/nostreka/connect.xhtml", { browser: win, hosts });
}

const connectAction = {
  label: "Connect another computer",
  icon: "chrome://browser/skin/device-desktop.svg",
  command: openConnect,
  extraPayload: { prettyName: "Share tabs and Spaces" },
};

function addSetupMenu(win) {
  const item = win.document.createXULElement("menuitem");
  item.id = "nostreka-import-zen";
  item.setAttribute("label", "Import from Zen…");
  item.addEventListener("command", () => openImport(win));
  const computers = win.document.createXULElement("menuitem");
  computers.id = "nostreka-computers";
  computers.setAttribute("label", "Connected computers…");
  computers.addEventListener("command", () => openConnect(win));
  win.document.getElementById("menu_openDownloads")?.after(item, computers);
}

export function initWindow(win) {
  if (PrivateBrowsingUtils.isWindowPrivate(win)) {
    return;
  }
  win.gZenWorkspaces.promiseInitialized.then(() => {
    if (win.closed) {
      return;
    }
    addSetupMenu(win);
    sync.init(win);
    windows.add(win);
    const progress = {
      onLocationChange(browser, webProgress, request, uri) {
        if (!webProgress.isTopLevel) {
          return;
        }
        if (browser === win.gBrowser.selectedBrowser) {
          updateAddress(win);
        }
        sync.changed();
        if (uri.spec === "about:blank" || uri.spec === placeholder) {
          return;
        }
        const tab = win.gBrowser.getTabForBrowser(browser);
        const view = tab && viewFor(tab);
        if (!view) {
          return;
        }
        const owner = ownerOf(view);
        if (!owner?.origin) return;
        if (view.attachmentId) {
          const file = fileURL(owner, view.attachmentId);
          if (file && uri.specIgnoringRef !== file) forget(tab);
          return;
        }
        const url = new URL(uri.spec);
        // T3 may finish its session check just as the connection drops. Its
        // pairing screen is transient and must not replace the thread in sync.
        if (url.origin === owner.origin && url.pathname === "/pair") {
          if (owner.ready && !view.retrying) {
            view.retrying = true;
            win.setTimeout(() => {
              if (tab.isConnected && viewFor(tab) === view && browser.currentURI.equals(uri))
                restore(tab, owner);
            }, 0);
          }
          return;
        }
        if (
          url.origin !== owner.origin ||
          url.searchParams.get("nostreka") !== "1" ||
          (view.threadId && url.pathname !== route(owner, view.threadId))
        ) {
          const thread = threadFor(view) || owner.threads.get(view.sending);
          forget(tab);
          if (thread && busy(thread)) {
            showWork(owner, thread);
          }
        } else if (!view.threadId && !url.pathname.startsWith("/draft/")) {
          restore(tab);
        } else if (view.sealedDraft && url.pathname.startsWith("/draft/")) {
          // The web composer has accepted the draft for the selected project.
          delete view.sealedDraft;
          remember(tab, view);
        }
      },
    };
    win.gBrowser.addTabsProgressListener(progress);
    win.addEventListener(
      "unload",
      () => {
        windows.delete(win);
        win.gBrowser.removeTabsProgressListener(progress);
      },
      { once: true }
    );
    win.addEventListener("SSTabRestoring", (event) => restore(event.target));
    win.addEventListener("SSTabRestored", (event) => restore(event.target));
    win.addEventListener("TabClose", (event) => {
      mirrored.delete(event.target.id);
    });
    for (const tab of tabs(win)) {
      restore(tab);
    }
    startHost({
      connected,
      disconnected,
      archiveReady,
      changed,
      authorized,
      authorizedFile,
      browserRequest,
      browserStopped,
    });
    initBrowser(win);
    // The title of the sandboxed document alone cannot distinguish revisions.
    win.addEventListener("TabAttrModified", ({ target, detail }) => {
      if (detail.changed.includes("label") && viewFor(target)?.attachmentId) mark(target);
    });
    win.addEventListener("TabSelect", () => {
      updateAddress(win);
      const tab = win.gBrowser.selectedTab;
      if (viewFor(tab)) restore(tab);
    });
    addSelectionAction(win);
    addDraftShortcuts(win);
  });
}

const threadsFilter = "Threads ·";
const createdTime = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });

function closeBar(win) {
  win.gURLBar._zenHandleUrlbarClose?.(true, true);
  win.gURLBar.view.close();
  win.gBrowser.selectedBrowser.focus();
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
        !editing(event) ||
        (!allHosts().length && !bar.value.startsWith(threadsFilter)) ||
        event.isComposing ||
        event.key !== "Enter" ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        bar.view.selectedRowIndex > 0
      ) {
        return;
      }
      const text = bar.value.trim();
      if (!allHosts().length) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const action = text ? localMatches(text, win).find((match) => match.exact) : null;
      if (text && !action) {
        if (text.startsWith(threadsFilter)) {
          event.preventDefault();
          event.stopPropagation();
          const [first] = localMatches(text, win);
          if (first) {
            closeBar(win);
            first.command(win);
          }
        }
        return;
      }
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

function threadGroup(thread, cutoff) {
  if (thread.archivedAt) return "Archived";
  if (!thread.settledAt || busy(thread)) return "Conversation";
  return Date.parse(thread.settledAt) <= cutoff && Date.parse(thread.updatedAt) <= cutoff
    ? "Archived"
    : "Settled";
}

function localMatches(query, win) {
  const cutoff = Date.now() - archiveAfter;
  const filter = query.startsWith(threadsFilter);
  const text = (filter ? query.slice(threadsFilter.length) : query).trim().toLowerCase();
  const matches = [];
  if (!filter && text) {
    for (const tab of tabs(win)) {
      if (viewFor(tab) || tab.hasAttribute("zen-empty-tab")) {
        continue;
      }
      const uri = tab.linkedBrowser?.currentURI;
      const address = uri?.spec?.replace(/^https?:\/\//, "").replace(/\/$/, "");
      const sameAddress = uri?.spec === query.trim() || address === query.trim().replace(/\/$/, "");
      // File names resolve to the latest revision, even if an older one is still open.
      if (
        !sameAddress &&
        uri?.scheme === "file" &&
        uri.spec.startsWith(PathUtils.toFileURI(host.filesPath) + "/")
      ) {
        continue;
      }
      if (sameAddress || tab.label?.toLowerCase() === text) {
        matches.push({
          label: tab.label,
          icon: tab.image || icon,
          sameAddress,
          command: (window) => focusTab(window, tab),
          extraPayload: { prettyName: "Switch to tab" },
        });
      }
    }
  }
  for (const owner of allHosts())
    for (const thread of owner.threads.values()) {
      if (thread.title.toLowerCase().includes(text) && thread.createdBy !== "system") {
        const group = threadGroup(thread, cutoff);
        matches.push({
          label: thread.title,
          icon,
          current: group === "Conversation",
          archived: group === "Archived",
          recent: Date.parse(thread.updatedAt),
          thread,
          owner,
          command: (window) =>
            owner.ready
              ? openThread(window, owner, thread.id).catch(unavailable)
              : openConnect(window, true),
          extraPayload: {
            prettyName:
              (owner.ready ? group : "Offline") +
              (owner === host && !allHosts().some((h) => h !== host) ? "" : " · " + owner.name),
          },
        });
      }
    }
  if (!filter && text) {
    for (const owner of allHosts())
      for (const file of owner.files) {
        if (file.title.toLowerCase().includes(text)) {
          matches.push({
            label: file.title,
            icon,
            file,
            owner,
            command: (window) =>
              owner.ready
                ? openResult(window, file.versions[0], owner, { latest: true }).catch(unavailable)
                : openConnect(window, true),
            extraPayload: {
              prettyName:
                (owner.ready ? "Files" : "Offline") + (owner === host ? "" : " · " + owner.name),
            },
          });
        }
      }
  }
  const byName = Map.groupBy(matches, (match) => match.label.toLowerCase());
  for (const group of byName.values()) {
    if (group.length > 1) {
      for (const { thread, file, owner, extraPayload } of group) {
        if (thread) {
          const project = owner.projects.get(thread.projectId)?.title || "No project";
          extraPayload.prettyName +=
            " · " + project + " · " + createdTime.format(new Date(thread.createdAt));
        } else if (file) {
          const title = owner.threads.get(file.threadId)?.title || file.threadId.slice(0, 8);
          extraPayload.prettyName += " · " + title + " · v" + file.versions.length;
        }
      }
    }
  }
  const exact = byName.get(text);
  const address = /^(?:[a-z][\w+.-]*:|(?:[^\s./]+\.)+[^\s./]+(?:\/|$))/i.test(query.trim());
  const destination =
    matches.find((match) => match.sameAddress) || (!address && exact?.length === 1 && exact[0]);
  if (destination) {
    destination.exact = true;
  }
  return matches.sort(
    (a, b) =>
      Number(!!b.exact) - Number(!!a.exact) ||
      Number(!!b.current) - Number(!!a.current) ||
      Number(!!a.archived) - Number(!!b.archived) ||
      (a.thread && b.thread ? b.recent - a.recent : 0)
  );
}

export function isConversationQuery(context, win) {
  return (
    ((windows.has(win) && (allHosts().length || context.searchString.startsWith(threadsFilter))) ||
      (!context.searchString && suggestImport())) &&
    win &&
    !context.isPrivate &&
    !context.searchMode &&
    win.gURLBar.hasAttribute("zen-newtab")
  );
}

export function conversationPriority(context, win) {
  if (!isConversationQuery(context, win)) {
    return 0;
  }
  const query = context.searchString;
  if (!query) {
    return 1;
  }
  // An explicit thread search or exact local destination must not fall through to web search.
  return query.startsWith(threadsFilter) || localMatches(query, win).some((match) => match.exact)
    ? 2
    : 0;
}

function newThreadLabel(win) {
  const owner = defaultHost();
  if (!owner) return "Choose a host";
  if (owner.setup) return "Set up local conversations";
  if (!owner.ready) return owner.name + " · Offline";
  const project = projectFor(owner, win.gZenWorkspaces.activeWorkspace);
  if (owner === host) return project?.title || PathUtils.filename(host.project);
  return owner.name + " · " + (project?.title || "Choose project");
}

export function conversationActions(query, win) {
  if (!win?.gURLBar.hasAttribute("zen-newtab") || PrivateBrowsingUtils.isWindowPrivate(win)) {
    return [];
  }
  const setup = !query.trim() && suggestImport() ? [importAction, connectAction] : [];
  if (!allHosts().length || !windows.has(win)) {
    return setup;
  }
  const matches = localMatches(query, win);
  if (query.startsWith(threadsFilter)) {
    if (matches.length) {
      matches[0].exact = true;
    }
    return matches;
  }
  const actions = [
    {
      label: "New conversation",
      icon,
      command: (window) => openDraft(window, query).catch(unavailable),
      extraPayload: { prettyName: newThreadLabel(win) },
    },
  ];
  if (!query.trim()) {
    actions.push({
      label: "Threads",
      icon,
      command: (window) => {
        window.gZenUIManager.handleNewTab(false, false, "tab", true);
        window.gURLBar.search(threadsFilter + " ");
      },
      extraPayload: { prettyName: "Active, Settled & Archived" },
    });
    const library = win.document.querySelector("zen-library")?.constructor;
    if (library?.isAvailable && !win.gZenWorkspaces.privateWindowOrDisabled) {
      actions.push({
        label: "Files",
        icon: "chrome://browser/skin/zen-icons/folder.svg",
        command: () => library.toggle("files"),
        extraPayload: { prettyName: win.gZenWorkspaces.getActiveWorkspace()?.name || "This Space" },
      });
    }
  }
  return actions.concat(setup, matches).slice(0, 6);
}

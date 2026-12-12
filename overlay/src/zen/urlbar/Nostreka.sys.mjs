// SPDX-License-Identifier: MPL-2.0

import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { WebChannel } from "resource://gre/modules/WebChannel.sys.mjs";
import { SessionStore } from "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs";
import { dispatch, host, readFiles, startHost } from "./NostrekaHost.sys.mjs";

import { sync } from "./NostrekaSync.sys.mjs";

const icon = "chrome://branding/content/icon32.png";
const sessionKey = "nostreka-view";
const windows = new Set();
const views = new WeakMap();
const mirrored = new Map();
const closing = new Set();
const allowClose = new WeakSet();
const previousDocuments = new WeakSet();
let bridge;

function route(threadId) {
  return "/" + encodeURIComponent(host.environmentId) + "/" + encodeURIComponent(threadId);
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
  // Session restore needs an identity, never credentials, page text or the source URL.
  const { environmentId, threadId, projectId, sourceId } = view;
  SessionStore.setCustomTabValue(
    tab,
    sessionKey,
    JSON.stringify({ environmentId, threadId, projectId, sourceId })
  );
  mark(tab);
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
  views.delete(tab);
  mirrored.delete(tab.id);
  SessionStore.deleteCustomTabValue(tab, sessionKey);
  setBrowserHistory(tab, true);
  tab.removeAttribute("nostreka-view");
  tab.removeAttribute("nostreka-status");
  tab.removeAttribute("aria-description");
}

function threadFor(view) {
  return view?.environmentId === host.environmentId && host.threads.get(view.threadId);
}

function busy(thread) {
  return (
    thread.activeRunId || thread.pendingRuntimeRequest || thread.pendingBackgroundTasks?.length
  );
}

function status(thread) {
  if (!host.ready || !thread) {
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
  const state = !host.ready
    ? "offline"
    : view.sending
      ? "running"
      : view.threadId
        ? status(thread)
        : "";
  const descriptions = {
    running: "Working. Stop the agent before closing this tab.",
    waiting: "Waiting for your answer",
    offline: "Local host offline. Reconnecting…",
  };
  if (state) {
    tab.setAttribute("nostreka-status", state);
    tab.setAttribute("aria-description", descriptions[state]);
  } else {
    tab.removeAttribute("nostreka-status");
    tab.removeAttribute("aria-description");
  }
  if (thread?.title) {
    const title = state === "offline" ? "Offline · " + thread.title : thread.title;
    if (tab.label !== title && !tab.zenStaticLabel) {
      tab.ownerDocument.defaultView.gBrowser._setTabLabel(tab, title, {
        isContentTitle: true,
        _zenChangeLabelFlag: true,
      });
    }
  }
}

function authorized(context, principal) {
  if (
    !host.ready ||
    !context ||
    context !== context.top ||
    principal?.originNoSuffix !== host.origin ||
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
  if (!view || view.environmentId !== host.environmentId || tab.closing) {
    return false;
  }
  const url = new URL(current.documentURI.spec);
  if (url.origin !== host.origin || url.searchParams.get("nostreka") !== "1") {
    return false;
  }
  if (view.threadId) {
    return (
      url.pathname === route(view.threadId) ||
      (view.sending === view.threadId && url.pathname.startsWith("/draft/"))
    );
  }
  // The new tab is promoted in place after its first successful Send.
  return (
    url.pathname === "/" ||
    url.pathname.startsWith("/draft/") ||
    url.pathname.startsWith("/" + encodeURIComponent(host.environmentId) + "/")
  );
}

// Leave the actual location alone. Only an authenticated conversation gets a
// host label while the address field is idle. Focusing it exposes the full URL.
export function hostLabel(browser, uri) {
  const context = browser.browsingContext;
  const page = context?.currentWindowGlobal;
  if (page && uri?.equals(page.documentURI) && authorized(context, page.documentPrincipal)) {
    return "This computer";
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

function receive(_, message, context) {
  if (!authorized(context.browsingContext, context.principal)) {
    return;
  }
  const browser = context.browsingContext.embedderElement;
  const tab = browser.ownerDocument.defaultView.gBrowser.getTabForBrowser(browser);
  const view = viewFor(tab);
  switch (message?.type) {
    case "ready":
      updateAddress(browser.ownerDocument.defaultView);
      if (!view.threadId && view.projectId) {
        bridge.send({ type: "draft", projectId: view.projectId, text: "", ...view.draft }, context);
        delete view.draft;
      }
      break;
    case "sending":
      if (
        message.environmentId === host.environmentId &&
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
        message.environmentId === host.environmentId &&
        typeof message.threadId === "string" &&
        (view.sending === message.threadId ||
          browser.currentURI.filePath === route(message.threadId)) &&
        (!view.threadId || view.threadId === message.threadId)
      ) {
        view.threadId = message.threadId;
        remember(tab, view);
      }
      break;
    case "open-result":
      if (view.threadId && typeof message.attachmentId === "string") {
        openResult(browser.ownerDocument.defaultView, message.attachmentId, view).catch(
          unavailable
        );
      }
      break;
  }
}

function connected() {
  bridge?.stopListening();
  bridge = new WebChannel("nostreka", Services.io.newURI(host.origin));
  bridge.listen(receive);
  readFiles();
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
      restore(tab, true);
    }
  }
  for (const thread of host.threads.values()) {
    if (busy(thread)) {
      showWork(thread);
    }
  }
}

function disconnected() {
  bridge?.stopListening();
  bridge = null;
  for (const win of windows) {
    tabs(win).forEach(mark);
    updateAddress(win);
  }
}

function changed(thread) {
  if (busy(thread)) {
    showWork(thread);
  } else if (thread.latestRunId) {
    readFiles();
  }
  for (const win of windows) {
    for (const tab of tabs(win)) {
      if (viewFor(tab)?.threadId === thread.id) {
        mark(tab);
      }
    }
  }
}

// A host can keep working through a browser restart or navigation away from the thread.
function showWork(thread) {
  if (
    !host.ready ||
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
          view?.environmentId === host.environmentId &&
          (view.threadId === thread.id || view.sending === thread.id)
        );
      })
    ) {
      return;
    }
  }
  const win = Array.from(windows).find((w) => !w.closed);
  if (win) {
    const url = host.origin + route(thread.id) + "?nostreka=1";
    const tab = win.gBrowser.addTrustedTab(url, { createLazyBrowser: true, skipAnimation: true });
    remember(tab, { environmentId: host.environmentId, threadId: thread.id });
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

async function resume(thread) {
  if (thread.archivedAt) {
    await dispatch({ type: "thread.unarchive", threadId: thread.id });
  }
  if (thread.settledAt || thread.archivedAt) {
    await dispatch({ type: "thread.unsettle", reason: "user", threadId: thread.id });
  }
}

async function openThread(win, threadId) {
  const thread = host.threads.get(threadId);
  if (!host.ready || !windows.has(win) || !thread) {
    return;
  }
  await resume(thread);
  const existing = tabs(win).find((tab) => threadFor(viewFor(tab))?.id === threadId);
  if (existing) {
    return focusTab(win, existing);
  }
  const tab = win.gZenUIManager.openAndChangeToTab(host.origin + route(threadId) + "?nostreka=1");
  remember(tab, { environmentId: host.environmentId, threadId });
}

function restore(tab, reconnect = false) {
  if (!windows.has(tab.ownerDocument.defaultView)) {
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
  mark(tab);
  if (!host.ready || view.environmentId !== host.environmentId) {
    return;
  }
  // A browser quit can interrupt the first send between navigation and the acknowledgement.
  if (!view.threadId && view.projectId) {
    const uri = tab.linkedBrowser?.currentURI;
    const thread = uri?.prePath === host.origin && host.threads.get(uri.filePath.split("/")[2]);
    if (thread?.projectId === view.projectId && uri.filePath === route(thread.id)) {
      view.threadId = thread.id;
      remember(tab, view);
    }
  }
  const thread = threadFor(view);
  if (thread?.settledAt || thread?.archivedAt) {
    resume(thread).catch(unavailable);
  }
  if (reconnect && tab.linkedPanel && !tab.hasAttribute("pending")) {
    const browser = tab.linkedBrowser;
    const url = browser.currentURI;
    if (view.threadId && url.prePath !== host.origin) {
      browser.loadURI(Services.io.newURI(host.origin + route(view.threadId) + "?nostreka=1"), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
    } else if (url.prePath === host.origin) {
      // A replacement listener could have served this document while the host was away.
      const previous = browser.browsingContext?.currentWindowGlobal;
      if (previous) {
        previousDocuments.add(previous);
      }
      browser.reload();
    }
  }
}

async function openDraft(win, text = "", selection = {}) {
  if (!host.ready || !windows.has(win)) {
    return;
  }
  const source = win.gBrowser.selectedTab;
  const project = Array.from(host.projects.values()).find(
    (p) => p.workspaceRoot === host.project && !p.archivedAt
  );
  let projectId = project?.id;
  if (!projectId) {
    projectId = Services.uuid.generateUUID().toString().slice(1, -1);
    await dispatch({
      type: "project.create",
      projectId,
      title: PathUtils.filename(host.project),
      workspaceRoot: host.project,
    });
  }
  const tab = win.gZenUIManager.openAndChangeToTab(host.origin + "/?nostreka=1");
  remember(tab, {
    environmentId: host.environmentId,
    projectId,
    sourceId: selection.quote ? source.id : undefined,
    draft: { text, ...selection },
  });
}

async function openResult(win, id, view) {
  const files = await readFiles();
  const file = files.find(
    (item) => item.versions.includes(id) && (!view || view.threadId === item.threadId)
  );
  if (!file || !/^[a-z0-9_-]+-html$/i.test(id) || !windows.has(win)) {
    return;
  }
  const path = PathUtils.join(host.filesPath, id + ".html");
  const url = PathUtils.toFileURI(path);
  const existing = tabs(win).find((tab) => tab.linkedBrowser.currentURI?.spec === url);
  if (existing) {
    return focusTab(win, existing);
  }
  const source =
    view && (tabs(win).find((tab) => tab.id === view.sourceId) || win.gBrowser.selectedTab);
  const result = win.gZenUIManager.openAndChangeToTab(url);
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

export function holdClose(tab, options) {
  if (!keepVisible(tab)) {
    return false;
  }
  const thread = threadFor(viewFor(tab));
  if (!host.ready || !thread || viewFor(tab).sending || busy(thread) || closing.has(thread.id)) {
    return true;
  }
  closing.add(thread.id);
  dispatch({
    type: "thread.settle",
    threadId: thread.id,
    ...(thread.latestRunId && { expectedLatestRunId: thread.latestRunId }),
  })
    .then(() => {
      if (!host.ready || viewFor(tab)?.sending || busy(threadFor(viewFor(tab)) || thread)) {
        return;
      }
      for (const win of windows) {
        for (const other of tabs(win)) {
          if (threadFor(viewFor(other))?.id === thread.id) {
            allowClose.add(other);
            win.gBrowser.removeTab(other, other === tab ? options : { animate: false });
          }
        }
      }
    })
    .catch(() => {
      // Host rechecks pending work inside the serialized settlement command.
      mark(tab);
    })
    .finally(() => closing.delete(thread.id));
  return true;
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
      item.hidden = !host.ready || !win.gContextMenu?.isTextSelected || win.gContextMenu.onPassword;
    }
  });
  item.addEventListener("command", () => {
    const context = win.gContextMenu;
    const quote = context?.selectionInfo?.fullText;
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
  win.gDialogBox.open("chrome://browser/content/nostreka/import.xhtml", { browser: win });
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

function openConnect(win) {
  if (win.gURLBar.hasAttribute("zen-newtab")) {
    closeBar(win);
  }
  win.gDialogBox.open("chrome://browser/content/nostreka/connect.xhtml", { browser: win });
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
    if (!host.enabled) {
      return;
    }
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
        if (uri.spec === "about:blank" || !host.origin) {
          return;
        }
        const tab = win.gBrowser.getTabForBrowser(browser);
        const view = tab && viewFor(tab);
        if (!view) {
          return;
        }
        const url = new URL(uri.spec);
        if (
          url.origin !== host.origin ||
          url.searchParams.get("nostreka") !== "1" ||
          (view.threadId && url.pathname !== route(view.threadId))
        ) {
          const thread = threadFor(view) || host.threads.get(view.sending);
          forget(tab);
          if (thread && busy(thread)) {
            showWork(thread);
          }
        } else if (!view.threadId && !url.pathname.startsWith("/draft/")) {
          restore(tab);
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
      restore(tab, host.ready);
    }
    startHost({ connected, disconnected, changed, authorized });
    win.addEventListener("TabSelect", () => updateAddress(win));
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
    (host.ready || bar.value.startsWith(threadsFilter)) &&
    bar.hasAttribute("zen-newtab") &&
    event.composedPath().includes(bar.inputField) &&
    !bar.searchMode;
  win.addEventListener(
    "keydown",
    (event) => {
      if (
        !editing(event) ||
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
      if (!host.ready) {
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
      if (!host.ready || !editing(event)) {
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

function localMatches(query, win) {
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
  for (const thread of host.threads.values()) {
    if (thread.title.toLowerCase().includes(text) && thread.createdBy !== "system") {
      const current = !thread.settledAt && !thread.archivedAt;
      matches.push({
        label: thread.title,
        icon,
        current,
        thread,
        command: (window) => openThread(window, thread.id).catch(unavailable),
        extraPayload: {
          prettyName: thread.archivedAt
            ? "Archived"
            : thread.settledAt
              ? "Settled"
              : "Conversation",
        },
      });
    }
  }
  if (!filter && text) {
    for (const file of host.files) {
      if (file.title.toLowerCase().includes(text)) {
        matches.push({
          label: file.title,
          icon,
          file,
          command: (window) => openResult(window, file.versions.at(-1)).catch(unavailable),
          extraPayload: { prettyName: "Files" },
        });
      }
    }
  }
  const byName = Map.groupBy(matches, (match) => match.label.toLowerCase());
  for (const group of byName.values()) {
    if (group.length > 1) {
      for (const { thread, file, extraPayload } of group) {
        if (thread) {
          const project = host.projects.get(thread.projectId)?.title || "Local";
          extraPayload.prettyName +=
            " · " + project + " · " + createdTime.format(new Date(thread.createdAt));
        } else if (file) {
          const title = host.threads.get(file.threadId)?.title || file.threadId.slice(0, 8);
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
    (a, b) => Number(!!b.exact) - Number(!!a.exact) || Number(!!b.current) - Number(!!a.current)
  );
}

export function isConversationQuery(context, win) {
  return (
    ((windows.has(win) && (host.ready || context.searchString.startsWith(threadsFilter))) ||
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

export function conversationActions(query, win) {
  if (!win?.gURLBar.hasAttribute("zen-newtab") || PrivateBrowsingUtils.isWindowPrivate(win)) {
    return [];
  }
  const setup = !query.trim() && suggestImport() ? [importAction, connectAction] : [];
  if (!host.ready || !windows.has(win)) {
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
      extraPayload: { prettyName: PathUtils.filename(host.project) },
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
  }
  return actions.concat(setup, matches).slice(0, 6);
}

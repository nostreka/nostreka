// SPDX-License-Identifier: MPL-2.0

import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { TabStateFlusher } from "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs";
import { SessionSaver } from "moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs";
import { ZenSessionStore } from "resource:///modules/zen/ZenSessionManager.sys.mjs";
import { ZenWindowSync } from "resource:///modules/zen/ZenWindowSync.sys.mjs";
import {
  ZenSpacesSyncModel,
  canonicalJSON,
} from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";
import { destination, order } from "./NostrekaSharing.sys.mjs";
import { allHosts } from "./NostrekaHost.sys.mjs";
import { ZenSpacesSyncApplier } from "resource:///modules/zen/ZenSpacesSyncApplier.sys.mjs";

export const preferences = [
  "zen.tabs.vertical.right-side",
  "zen.view.show-newtab-button-top",
  "zen.view.use-single-toolbar",
];

const itemId = /^(?:\{[a-f\d-]{36}\}|\d{10,16}-(?:\d{1,3}|[a-f\d-]{36}))$/i;
const valid = (id) => typeof id === "string" && itemId.test(id);
const ids = (list) => (Array.isArray(list) ? [...new Set(list.filter(valid))] : []);
const text = (value) => (typeof value === "string" ? value.slice(0, 512) : "");
const same = (left, right) => left === right || canonicalJSON(left) === canonicalJSON(right);

function reference(value) {
  if (
    !value ||
    typeof value.environmentId !== "string" ||
    !/^[a-z0-9_-]{1,128}$/i.test(value.environmentId)
  )
    return null;
  const { environmentId, attachmentId, threadId } = value;
  if (typeof attachmentId === "string" && /^[a-z0-9_-]{1,256}-html$/i.test(attachmentId))
    return { environmentId, attachmentId };
  if (typeof threadId === "string" && /^[a-z0-9_:%-]{1,512}$/i.test(threadId))
    return { environmentId, threadId };
  return null;
}

// Space and folder icons can be emoji or Zen's built-in SVGs. No personal file paths.
function icon(value) {
  if (typeof value !== "string" || value.length > 200) return null;
  return !/[:/\\]/.test(value) ||
    /^chrome:\/\/browser\/(?:skin|content)\/[\w./-]+\.svg$/.test(value)
    ? value
    : null;
}

// Use the same small allowlist on both sides of the encrypted transport. Zen's
// native applier runs with browser privileges and must never receive arbitrary URLs.
function clean(id, record, allowLocal = false, excluded) {
  const d = record?.data;
  if (!d) return null;
  const { kind } = record;
  if (id === "layout" && kind === "layout") {
    const data = { spaces: ids(d.spaces), essentialTabs: ids(d.essentialTabs) };
    for (const pref of preferences) {
      if (typeof d[pref] === "boolean") data[pref] = d[pref];
    }
    return { kind, data };
  }
  if (!valid(id)) return null;
  const workspaceUuid = valid(d.workspaceUuid) ? d.workspaceUuid : null;
  const folderId = valid(d.folderId) ? d.folderId : null;
  if (kind === "space") {
    const theme =
      d.theme?.type === "gradient" &&
      Array.isArray(d.theme.gradientColors) &&
      !/url\(|[<>]|(?:file|resource|chrome|data|https?):/i.test(JSON.stringify(d.theme))
        ? d.theme
        : null;
    const files = Array.isArray(d.nostrekaFiles)
      ? d.nostrekaFiles.filter(
          (key) =>
            typeof key === "string" && /^[a-z0-9_-]{1,128}\/[a-z0-9_-]{1,256}-html$/i.test(key)
        )
      : [];
    return {
      kind,
      data: {
        uuid: id,
        name: text(d.name),
        icon: icon(d.icon),
        theme,
        children: ids(d.children),
        ...(files.length ? { nostrekaFiles: [...new Set(files)] } : {}),
      },
    };
  }
  if (kind === "folder" && workspaceUuid && !d.live) {
    return {
      kind,
      data: {
        folderId: id,
        workspaceUuid,
        name: text(d.name),
        icon: icon(d.icon),
        parentFolderId:
          valid(d.parentFolderId) && d.parentFolderId !== id ? d.parentFolderId : null,
        children: ids(d.children),
      },
    };
  }
  if (kind === "split" && workspaceUuid) {
    return {
      kind,
      data: {
        splitId: id,
        workspaceUuid,
        folderId,
        pinned: !!d.pinned,
        tabs: ids(d.tabs),
        gridType: text(d.gridType) || "grid",
      },
    };
  }
  if (kind === "tab" && (d.essential || workspaceUuid)) {
    const target = reference(d.thread || d.file);
    const url = target ? null : destination(d.url, allowLocal, excluded);
    if (!target && !url) return null;
    return {
      kind,
      data: {
        tabId: id,
        workspaceUuid,
        folderId,
        pinned: !!d.pinned,
        essential: !!d.essential,
        ...(target
          ? target.attachmentId
            ? { file: target }
            : { thread: target }
          : { url, title: text(d.title), staticLabel: text(d.staticLabel) || null }),
      },
    };
  }
  return null;
}

function reconcile(items) {
  const present = (id) => !!items[id];
  const threads = new Set();
  for (const [id, record] of Object.entries(items)) {
    const ref = record?.data.thread;
    if (!ref) continue;
    const key = ref.environmentId + "/" + ref.threadId;
    if (threads.has(key)) items[id] = null;
    threads.add(key);
  }
  for (const [id, record] of Object.entries(items)) {
    if (record?.kind !== "split") continue;
    record.data.tabs = record.data.tabs.filter((tab) => items[tab]?.kind === "tab");
    if (record.data.tabs.length < 2) items[id] = null;
  }
  for (const record of Object.values(items)) {
    if (!record) continue;
    const data = record.data;
    if (record.kind === "layout") {
      data.spaces = data.spaces.filter(present);
      data.essentialTabs = data.essentialTabs.filter((tab) => items[tab]?.data.essential);
    }
    if (data.children) data.children = data.children.filter(present);
  }
  return items;
}

const knownKinds = new Set(["layout", "space", "folder", "split", "tab"]);

function needsUpdate() {
  throw Object.assign(new Error("Update Nostreka to sync."), { status: 426 });
}

export function checkedItems(input) {
  const items = {};
  for (const [id, record] of Object.entries(input)) {
    if (id !== "layout" && !valid(id)) throw new Error("Invalid sidebar identifier");
    if (record && !knownKinds.has(record.kind)) needsUpdate();
    const value = clean(id, record);
    if (record !== null && !value) throw new Error("Invalid sidebar record");
    // Never let an older client silently erase a newer client's fields. Only
    // allowlisted data may reach the privileged browser applier.
    if (record && (Object.keys(record).some(key => !Object.hasOwn(value, key)) ||
        Object.keys(record.data).some(key =>
          !Object.hasOwn(value.data, key) &&
          !(record.kind === "space" && key === "nostrekaFiles") &&
          !(record.kind === "folder" && key === "live")) ||
        ["thread", "file"].some(key => value.data[key] &&
          Object.keys(record.data[key]).some(field => !Object.hasOwn(value.data[key], field))))) {
      needsUpdate();
    }
    items[id] = value;
  }
  if (!items.layout?.data.spaces.length) throw new Error("Incomplete sidebar");
  return reconcile(items);
}

// An OS lock is local, even during a temporary authenticated session. The
// shared model cannot represent it, and filtering would publish deletions.
export function hasProtectedSidebar() {
  const protectedSpace = space => space.locked;
  return !!(ZenSessionStore.getSidebarData()?.spaces?.some(protectedSpace) ||
    ZenWindowSync.firstSyncedWindow?.gZenWorkspaces?.getWorkspaces().some(protectedSpace));
}

export function checkSidebar() {
  if (hasProtectedSidebar()) throw Object.assign(new Error("Sync paused for a protected tab set."), { status: 423 });
}

export async function collect() {
  const win = ZenWindowSync.firstSyncedWindow;
  if (!win) throw new Error("No normal window");
  await win.gZenWorkspaces.promiseInitialized;
  await SessionSaver.run();
  checkSidebar();
  const source = ZenSessionStore.getSidebarData();
  if (!source?.spaces?.length) throw new Error("Sidebar not ready");
  const references = new Map();
  const tabs = source.tabs.filter((tab) => {
    if (tab.userContextId) return false;
    const live = win.document.getElementById(tab.zenSyncId);
    if (live?.hasAttribute("nostreka-child") || live?.hasAttribute("nostreka-sign-in")) return false;
    const ref = live && win.Nostreka.sharedReference(live);
    if (ref) references.set(tab.zenSyncId, ref);
    if (live && ref !== undefined) return Boolean(ref);
    if (tab.extData?.["nostreka-view"]) {
      const saved = reference(JSON.parse(tab.extData["nostreka-view"]));
      if (saved) references.set(tab.zenSyncId, saved);
      return Boolean(saved);
    }
    return true;
  });
  const folders = (source.folders || []).filter((folder) => !folder.isLiveFolder);
  return project({ ...source, tabs, folders }, { references });
}

// Zen import keeps local web addresses. Connect never publishes them or host origins.
export function project(source, { references, importing = false }) {
  const model = ZenSpacesSyncModel.projectSidebar(source);
  const excluded = importing ? null : new Set(allHosts().map(host => host.origin));
  const result = {};
  for (const [id, record] of model) {
    if (id === "layout") {
      const d = record.data;
      d.essentialTabs = d.essentials.default;
      if (!importing) {
        for (const pref of preferences) d[pref] = Services.prefs.getBoolPref(pref, false);
      }
    }
    if (record.kind === "space" && !importing) {
      record.data.nostrekaFiles = source.spaces.find((space) => space.uuid === id)?.nostrekaFiles;
    }
    const ref = references?.get(id);
    if (ref) record.data[ref.attachmentId ? "file" : "thread"] = ref;
    const value = clean(id, record, importing, excluded);
    if (value) result[id] = value;
  }
  if (!result.layout?.data.spaces.length) throw new Error("Missing Spaces");
  return reconcile(result);
}

export function merge(previous, local, received) {
  const items = structuredClone(received);
  for (const id of new Set([...Object.keys(previous), ...Object.keys(local)])) {
    const before = previous[id];
    const now = local[id];
    if (same(now, before)) continue;
    if (!now) {
      items[id] = null;
      continue;
    }
    // A close wins over an edit made while disconnected. A tab that was
    // absent locally and is explicitly reopened gets a new lifetime.
    const remote = items[id];
    if (remote === null && before) continue;
    if (!remote || remote.kind !== now.kind) {
      items[id] = structuredClone(now);
      continue;
    }
    for (const [field, value] of Object.entries(now.data)) {
      const old = before?.data[field];
      if (same(old, value)) continue;
      remote.data[field] = Array.isArray(value) ? order(old, value, remote.data[field]) : value;
    }
  }
  return reconcile(items);
}

export function isEmpty(items) {
  const spaces = items.layout.data.spaces;
  return (
    spaces.length === 1 &&
    Object.keys(items).length === 2 &&
    items[spaces[0]].data.name === "Space" &&
    !items[spaces[0]].data.icon &&
    !items[spaces[0]].data.theme?.gradientColors?.length &&
    !ZenWindowSync.firstSyncedWindow.gZenWorkspaces.getWorkspaceFromId(spaces[0])?.containerTabId &&
    !(ZenSessionStore.getSidebarData().tabs || []).length
  );
}

async function hasLocalEdit(id) {
  // The live page can reside in a different window from the strip we update.
  for (const window of BrowserWindowTracker.orderedWindows) {
    if (window.closed || window.gZenWorkspaces?.privateWindowOrDisabled) continue;
    const tab = window.document.getElementById(id);
    if (!window.gBrowser?.isTab(tab)) continue;
    if (tab.linkedPanel) await TabStateFlusher.flush(tab.linkedBrowser);
    if (tab.isConnected && JSON.parse(window.SessionStore.getTabState(tab)).formdata) return true;
  }
  return false;
}

export async function apply(items, local, firstJoin = false, deferred = []) {
  checkSidebar();
  const win = ZenWindowSync.firstSyncedWindow;
  if (!win) throw new Error("No normal window");
  const spaces = win.gZenWorkspaces;
  const oldSpace = firstJoin && isEmpty(local) ? spaces.activeWorkspace : null;
  const records = [];
  const bind = new Map();
  for (const [id, record] of Object.entries(items)) {
    if (!record) {
      // Only a settlement acknowledged by the owning host closes a thread.
      if (!local[id] || local[id].data.thread) continue;
      // A synced close must not discard an edit on this device. The page
      // remains local until closed here. Its old id stays closed in Connect.
      if (local[id].kind === "tab" && (await hasLocalEdit(id))) continue;
      records.push({ id, deleted: true });
    } else if (!same(local[id], record)) {
      // A shared record cannot repurpose a draft, a container tab or another
      // local-only document, even if it supplies that document's tab id.
      if (!local[id] && win.gBrowser.isTab(win.document.getElementById(id))) continue;
      const data = { ...record.data };
      const target = data.thread || data.file;
      const old = local[id]?.data;
      if (target) {
        if (old && !same(old.thread || old.file, target)) continue;
        // Defer only new tabs here. Keep the shared record and any existing local editor intact.
        if (data.thread && !old && !win.Nostreka.canAutoOpenThread(data.thread)) {
          deferred.push(data.thread);
          continue;
        }
        if (data.thread) win.Nostreka.adoptThread(id, data.thread);
        data.url = win.Nostreka.sharedDestination(target);
        data.title = data.thread ? "Conversation" : "File";
        bind.set(id, target);
      } else if (old?.thread || old?.file) continue;
      if (record.kind === "layout") {
        data.essentials = { default: data.essentialTabs };
        for (const pref of preferences) {
          if (
            typeof data[pref] === "boolean" &&
            Services.prefs.getBoolPref(pref, false) !== data[pref]
          ) {
            Services.prefs.setBoolPref(pref, data[pref]);
          }
        }
      }
      records.push({ id, cleartext: { kind: record.kind, data } });
    }
  }
  if (!records.length) return local;
  checkSidebar();
  const failed = await ZenSpacesSyncApplier.applyBatch(records, { connect: true });
  for (const [id, ref] of bind) win.Nostreka.bindReference(id, ref);
  if (failed.length) throw new Error("Could not restore the entire sidebar");
  if (oldSpace && !items[oldSpace] && items.layout.data.spaces.length) {
    await spaces.changeWorkspaceWithID(items.layout.data.spaces[0]);
    if (
      !spaces.allStoredTabs.some(
        (t) => !t.hasAttribute("zen-empty-tab") && t.getAttribute("zen-workspace-id") === oldSpace
      )
    ) {
      await spaces.removeWorkspace(oldSpace);
    }
  }
  return collect();
}

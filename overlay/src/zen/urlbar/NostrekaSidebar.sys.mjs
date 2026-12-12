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

function destination(value) {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      /^(?:127\.|localhost$|\[::1\]$)/i.test(url.hostname)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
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
function clean(id, record) {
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
    return {
      kind,
      data: { uuid: id, name: text(d.name), icon: icon(d.icon), theme, children: ids(d.children) },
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
    const url = destination(d.url);
    if (!url) return null;
    return {
      kind,
      data: {
        tabId: id,
        workspaceUuid,
        folderId,
        pinned: !!d.pinned,
        essential: !!d.essential,
        url,
        title: text(d.title),
        staticLabel: text(d.staticLabel) || null,
      },
    };
  }
  return null;
}

function reconcile(items) {
  const present = (id) => !!items[id];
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

export function checkedItems(input) {
  const items = {};
  for (const [id, record] of Object.entries(input)) {
    if (id !== "layout" && !valid(id)) throw new Error("Invalid sidebar identifier");
    const value = clean(id, record);
    if (record !== null && !value) throw new Error("Invalid sidebar record");
    items[id] = value;
  }
  if (!items.layout?.data.spaces.length) throw new Error("Incomplete sidebar");
  return reconcile(items);
}

export async function collect() {
  const win = ZenWindowSync.firstSyncedWindow;
  if (!win) throw new Error("No normal window");
  await win.gZenWorkspaces.promiseInitialized;
  await SessionSaver.run();
  const source = ZenSessionStore.getSidebarData();
  if (!source?.spaces?.length) throw new Error("Sidebar not ready");
  const tabs = source.tabs.filter((tab) => !tab.extData?.["nostreka-view"] && !tab.userContextId);
  const folders = (source.folders || []).filter((folder) => !folder.isLiveFolder);
  const model = ZenSpacesSyncModel.projectSidebar({ ...source, tabs, folders });
  const result = {};
  for (const [id, record] of model) {
    if (id === "layout") {
      const d = record.data;
      d.essentialTabs = d.essentials.default;
      for (const pref of preferences) d[pref] = Services.prefs.getBoolPref(pref, false);
    }
    const value = clean(id, record);
    if (value) result[id] = value;
  }
  if (!result.layout?.data.spaces.length) throw new Error("Missing Spaces");
  return reconcile(result);
}

// Keep records added elsewhere in the gap where they arrived. A deliberate
// move among known siblings wins over an older order of those same siblings.
function order(base, local, latest) {
  const result = [...local];
  const known = new Set(base || []);
  let after = 0;
  for (const id of latest || []) {
    const index = result.indexOf(id);
    if (index >= 0) after = index + 1;
    else if (!known.has(id)) result.splice(after++, 0, id);
  }
  return result;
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

export async function apply(items, local, firstJoin = false) {
  const win = ZenWindowSync.firstSyncedWindow;
  if (!win) throw new Error("No normal window");
  const spaces = win.gZenWorkspaces;
  const oldSpace = firstJoin && isEmpty(local) ? spaces.activeWorkspace : null;
  const records = [];
  for (const [id, record] of Object.entries(items)) {
    if (!record) {
      if (!local[id]) continue;
      // A synced close must not discard an edit on this device. The page
      // remains local until closed here. Its old id stays closed in Connect.
      if (local[id].kind === "tab" && (await hasLocalEdit(id))) continue;
      records.push({ id, deleted: true });
    } else if (!same(local[id], record)) {
      const data = { ...record.data };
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
  const failed = await ZenSpacesSyncApplier.applyBatch(records, { connect: true });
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

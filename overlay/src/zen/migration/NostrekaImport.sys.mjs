// SPDX-License-Identifier: MPL-2.0

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";
import { PlacesUtils } from "resource://gre/modules/PlacesUtils.sys.mjs";
import { Sqlite } from "resource://gre/modules/Sqlite.sys.mjs";
import { MigrationUtils } from "moz-src:///browser/components/migration/MigrationUtils.sys.mjs";
import { ContextualIdentityService } from "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs";
import { ZenSpacesSyncModel } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";
import { ZenWindowSync } from "resource:///modules/zen/ZenWindowSync.sys.mjs";
import { apply, collect, isEmpty, project } from "resource:///modules/NostrekaSidebar.sys.mjs";

const { bookmarks, history } = PlacesUtils;

// Zen and Firefox keep bookmarks and history in the same format.
const families = [
  {
    browser: "Zen",
    saved: "zen-sessions.jsonlz4",
    mac: "zen",
    linux: [[".config", "zen"], [".zen"], [".var", "app", "app.zen_browser.zen", ".zen"]],
  },
  {
    browser: "Firefox",
    saved: "places.sqlite",
    mac: "Firefox",
    linux: [
      [".mozilla", "firefox"],
      [".config", "mozilla", "firefox"],
      ["snap", "firefox", "common", ".mozilla", "firefox"],
      [".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"],
      [".var", "app", "org.mozilla.firefox", "config", "mozilla", "firefox"],
    ],
  },
];

Services.obs.addObserver(() => Services.prefs.setBoolPref("nostreka.import.completed", true), "Migration:Ended");

/** The other browsers that Firefox's own import finds on this computer, such as Chrome. */
export async function otherBrowsers() {
  const l10n = new Localization(["branding/brand.ftl", "browser/migrationWizard.ftl"]);
  const found = await Promise.all(MigrationUtils.availableMigratorKeys.map(async (key) => {
    // Firefox's migrators for its own profiles replace this profile instead of adding to it.
    if (key.startsWith(AppConstants.MOZ_APP_NAME)) return null;
    const migrator = await MigrationUtils.getMigrator(key);
    return migrator?.enabled && { key, name: await l10n.formatValue(migrator.constructor.displayNameL10nID) };
  }));
  return found.filter(Boolean);
}

/** Opens Firefox's import with this browser selected, or with its own list of sources. */
export function openBrowserImport(win, migratorKey) {
  return MigrationUtils.showMigrationWizard(win, { migratorKey, tabModal: true });
}

export async function savedProfiles() {
  // Read the profile registries only when the user asks to import.
  const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
  const roots = families.flatMap(({ browser, saved, mac, linux }) =>
    (Services.appinfo.OS === "Darwin" ? [["Library", "Application Support", mac]] : linux)
      .map((path) => ({ browser, saved, root: PathUtils.join(home, ...path) })));
  const profiles = [];
  for (const { browser, saved, root } of roots) {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(PathUtils.join(root, "profiles.ini"));
    if (!(await IOUtils.exists(file.path))) {
      continue;
    }
    try {
      const ini = Cc["@mozilla.org/xpcom/ini-parser-factory;1"]
        .getService(Ci.nsIINIParserFactory)
        .createINIParser(file);
      for (const section of ini.getSections()) {
        if (!/^Profile\d+$/.test(section)) {
          continue;
        }
        const relative = ini.getString(section, "IsRelative") === "1";
        const path = ini.getString(section, "Path");
        const dir = relative ? PathUtils.joinRelative(root, path) : path;
        const session = PathUtils.join(dir, saved);
        if (await IOUtils.exists(session)) {
          profiles.push({
            browser,
            dir,
            name: ini.getString(section, "Name"),
            time: (await IOUtils.stat(session)).lastModified,
          });
        }
      }
    } catch {
      // The folder picker remains available when the registry is unreadable.
    }
  }
  return profiles.sort((a, b) => b.time - a.time);
}

function webAddress(text) {
  try {
    const url = new URL(text);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // Omit malformed entries alongside non-web destinations.
  }
  return null;
}

function readSidebar(session) {
  // Retain relationships within this import only. A matching id in the destination
  // profile must never turn an import into an update of one of its existing tabs.
  const ids = new Map();
  const newId = () => `${Date.now()}-${Services.uuid.generateUUID().toString().slice(1, -1)}`;
  function fresh(id) {
    if (!id) return null;
    if (!ids.has(id)) ids.set(id, newId());
    return ids.get(id);
  }
  const containers = new Map();
  function rememberContainer(id, context = 0) {
    const key = Number(context);
    if (!Number.isSafeInteger(key) || key < 0) throw new Error("Invalid container");
    if (key) containers.set(id, key);
  }
  const spaces = session.spaces
    .filter((space) => space.uuid)
    .map(({ uuid, name, icon, theme, containerTabId }) => {
      ids.set(uuid, Services.uuid.generateUUID().toString());
      rememberContainer(ids.get(uuid), containerTabId);
      return { uuid: ids.get(uuid), name: name || "Space", icon, theme };
    });
  const workspaceIds = new Set(spaces.map((s) => s.uuid));
  const separateEssentials =
    ZenWindowSync.firstSyncedWindow?.gZenWorkspaces.containerSpecificEssentials;
  const workspaceContainers = new Set(spaces.map(({ uuid }) => containers.get(uuid) ?? 0));
  const folders = (session.folders || [])
    .filter((folder) => !folder.isLiveFolder && folder.id)
    .map((folder) => ({
      id: fresh(folder.id),
      parentId: fresh(folder.parentId),
      workspaceId: fresh(folder.workspaceId),
      name: folder.name,
      userIcon: folder.userIcon,
      splitViewGroup: !!folder.splitViewGroup,
    }));
  const splitViewData = (session.splitViewData || []).map((group) => ({
    groupId: fresh(group.groupId),
    gridType: group.gridType,
    tabs: group.tabs.map(fresh),
  }));
  // The shared layout already represents folders and splits. Rebuild ordinary
  // Firefox groups locally after their tabs have been placed in strip order.
  const groups = new Map();
  for (const { id, name, color, collapsed } of session.groups || []) {
    if (id && !ids.has(id)) groups.set(id, { name, color, collapsed, tabs: [] });
  }
  const tabs = [];
  for (const tab of session.tabs) {
    if (tab.zenIsGlance || tab.isPrivate || tab.zenLiveFolderItemId) continue;
    if (tab.zenIsEmpty) {
      // Empty folders use a placeholder tab to record their position.
      if (tab.groupId) tabs.push({ zenIsEmpty: true, groupId: fresh(tab.groupId) });
      continue;
    }
    const pin = tab.pinned && tab._zenPinnedInitialState?.entry;
    const entry =
      pin?.url && pin.url !== "about:blank"
        ? pin
        : tab.entries?.[(tab.index || tab.entries.length) - 1];
    const url = webAddress(entry?.url);
    if (!url) continue;
    const workspace = ids.get(tab.zenWorkspace);
    const zenSyncId = fresh(tab.zenSyncId || tab.zenPinnedId) || newId();
    rememberContainer(zenSyncId, tab.userContextId);
    // Keep an Essential as a regular pin if no imported set can show its container.
    const zenEssential =
      !!tab.zenEssential &&
      (!separateEssentials || workspaceContainers.has(containers.get(zenSyncId) ?? 0));
    const group = groups.get(tab.groupId);
    if (group && !tab.zenEssential) group.tabs.push(zenSyncId);
    tabs.push({
      zenSyncId,
      zenWorkspace: workspaceIds.has(workspace) ? workspace : spaces[0]?.uuid,
      zenEssential,
      pinned: !!(tab.pinned || tab.zenEssential),
      zenStaticLabel: tab.zenStaticLabel,
      groupId: group ? null : fresh(tab.groupId),
      entries: [{ url, title: entry.title || url }],
    });
  }
  const items = project({ tabs, spaces, folders, splitViewData }, { importing: true });
  const records = Object.values(items).filter(Boolean);
  const count = (kind) => records.filter((item) => item.kind === kind).length;
  const favorites = items.layout.data.essentialTabs.length;
  const pinned = records.filter(
    ({ kind, data }) => kind === "tab" && data.pinned && !data.essential
  ).length;
  return {
    items,
    containers,
    groups,
    spaces: spaces.length,
    favorites,
    pinned,
    ordinary: count("tab") - pinned - favorites,
    folders: count("folder"),
    splits: count("split"),
  };
}

async function readBookmarks(db) {
  const roots = [
    bookmarks.toolbarGuid,
    bookmarks.menuGuid,
    bookmarks.unfiledGuid,
    bookmarks.mobileGuid,
  ];
  const children = new Map();
  const parents = new Map();
  const rows = await db.execute(`SELECT b.id, b.parent, b.guid, b.type, b.title, p.url
    FROM moz_bookmarks b LEFT JOIN moz_places p ON b.fk = p.id ORDER BY b.parent, b.position`);
  for (const row of rows) {
    const id = row.getResultByName("id");
    const parent = row.getResultByName("parent");
    const guid = row.getResultByName("guid");
    const type = row.getResultByName("type");
    const title = row.getResultByName("title");
    const url = row.getResultByName("url");
    if (roots.includes(guid)) {
      parents.set(guid, id);
    }
    if (!children.has(parent)) {
      children.set(parent, []);
    }
    children.get(parent).push({ id, type, title: title || "", url });
  }
  let count = 0;
  const seen = new Set();
  function items(parent) {
    if (seen.has(parent)) {
      return [];
    }
    seen.add(parent);
    const result = [];
    for (const { id, type, title, url } of children.get(parent) ?? []) {
      if (type === bookmarks.TYPE_FOLDER) {
        result.push({ type, title, children: items(id) });
      } else if (type === bookmarks.TYPE_SEPARATOR) {
        result.push({ type });
      } else if (type === bookmarks.TYPE_BOOKMARK) {
        const address = webAddress(url);
        if (address) {
          result.push({ type, title, url: address });
          count++;
        }
      }
    }
    return result;
  }
  const trees = roots
    .filter((guid) => parents.has(guid))
    .map((guid) => ({ guid, children: items(parents.get(guid)) }))
    .filter((tree) => tree.children.length);
  return { trees, count };
}

async function readHistory(db) {
  const pages = [];
  const now = Date.now();
  let currentId, page;
  // Skip downloads, embedded content and error pages. Keep repeated visits and their dates.
  await db.execute(
    `SELECT p.id, p.url, p.title, v.visit_date, v.visit_type
    FROM moz_places p JOIN moz_historyvisits v ON p.id = v.place_id
    WHERE v.visit_type IN (1, 2, 3, 5, 6, 9) AND p.hidden = 0
    ORDER BY p.id, v.visit_date`,
    null,
    (row) => {
      const id = row.getResultByName("id");
      const date = row.getResultByName("visit_date");
      const transition = row.getResultByName("visit_type");
      if (id !== currentId) {
        currentId = id;
        const url = webAddress(row.getResultByName("url"));
        page = url ? { url, title: row.getResultByName("title") ?? "", visits: [] } : null;
      }
      if (!page || !(date > 0) || date > now * 1000) {
        return;
      }
      if (!page.visits.length) {
        pages.push(page);
      }
      page.visits.push({ date: new Date(date / 1000), transition });
    }
  );
  return pages;
}

async function readPlaces(dir) {
  // SQLite can create sidecars even on a read-only connection. Read a private
  // snapshot including the write-ahead log, then remove it before showing the preview.
  const temp = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "nostreka-import", 0o700);
  try {
    const path = PathUtils.join(temp, "places.sqlite");
    const source = PathUtils.join(dir, "places.sqlite");
    await IOUtils.copy(source, path);
    if (await IOUtils.exists(source + "-wal")) {
      await IOUtils.copy(source + "-wal", path + "-wal");
    }
    const db = await Sqlite.openConnection({ path, readOnly: true });
    try {
      return { bookmarks: await readBookmarks(db), history: await readHistory(db) };
    } finally {
      await db.close();
    }
  } finally {
    await IOUtils.remove(temp, { recursive: true });
  }
}

export async function inspectProfile(dir) {
  if (PathUtils.normalize(dir) === PathUtils.normalize(PathUtils.profileDir)) {
    throw new Error("Choose a different profile.");
  }
  const result = { warnings: [] };
  const path = PathUtils.join(dir, "zen-sessions.jsonlz4");
  if (await IOUtils.exists(path)) {
    try {
      const session = await IOUtils.readJSON(path, { decompress: true });
      // The import format cannot carry Zen's local OS authentication requirement.
      if (session.spaces.some((space) => space.locked)) {
        result.warnings.push("locked");
      } else {
        result.sidebar = readSidebar(session);
        if (result.sidebar.containers.size) {
          result.warnings.push("containers");
        }
      }
    } catch {
      result.warnings.push("sidebar");
    }
  }
  if (await IOUtils.exists(PathUtils.join(dir, "places.sqlite"))) {
    try {
      Object.assign(result, await readPlaces(dir));
    } catch {
      result.warnings.push("places");
    }
  }
  return result;
}

export async function importProfile(data, selected) {
  if (selected.sidebar && data.sidebar) {
    const local = await collect();
    const { items, containers, groups } = data.sidebar;
    if (!isEmpty(local)) {
      const layout = items.layout.data;
      layout.spaces = [...local.layout.data.spaces, ...layout.spaces];
      layout.essentialTabs = [...local.layout.data.essentialTabs, ...layout.essentialTabs];
    }
    // Container IDs belong to the source profile. Allocate only on confirmation,
    // and share a new identity only between items from the same source container.
    const guids = new Map();
    for (const [id, key] of containers) {
      if (!items[id]) continue;
      if (!guids.has(key)) {
        const { userContextId } = ContextualIdentityService.create(
          `Zen · ${key}`,
          "fingerprint",
          "blue"
        );
        const guid = ZenSpacesSyncModel.guidForContextId(userContextId, { create: true });
        if (!guid) throw new Error("Could not create an import container");
        guids.set(key, guid);
      }
      items[id].data.containerGuid = guids.get(key);
    }
    await apply(items, local, true);
    const win = ZenWindowSync.firstSyncedWindow;
    for (const { name, color, collapsed, tabs } of groups.values()) {
      const members = tabs
        .map((id) => win.document.getElementById(id))
        .filter((tab) => win.gBrowser.isTab(tab));
      if (!members.length || members.some((tab) => tab.parentNode !== members[0].parentNode)) {
        continue;
      }
      const group = win.gBrowser.addTabGroup(members, {
        label: typeof name === "string" ? name : "",
        color: typeof color === "string" && /^[a-z]+$/.test(color) ? color : undefined,
        insertBefore: members[0],
        showCreateUI: false,
      });
      group.collapsed = !!collapsed;
    }
  }
  if (selected.bookmarks && data.bookmarks) {
    for (const tree of data.bookmarks.trees) {
      await bookmarks.insertTree(tree);
    }
  }
  if (selected.history && data.history) {
    for (let i = 0; i < data.history.length; i += 500) {
      await history.insertMany(data.history.slice(i, i + 500));
    }
  }
  Services.prefs.setBoolPref("nostreka.import.completed", true);
}

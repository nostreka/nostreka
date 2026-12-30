// SPDX-License-Identifier: MPL-2.0
// Standalone storage-only host store: wraps createSpaceFiles on host-locally
// approved roots with private SQLite/undo/staging inside NOSTREKA_HOME and zero
// dependency on Seszat, AI providers, or Tet.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSpaceFiles } from "../tet/space-files.mjs";

export function storageConfigPath(home) {
  return join(resolve(home), "userdata/secrets/storage.json");
}

// One canonical environmentId per storage host installation, matching setup/pair.
export function ensureEnvironmentId(home, fsImpl = fs) {
  const envFile = join(resolve(home), "userdata/environment-id");
  const stat = fsImpl.lstatSync(envFile, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    const existing = fsImpl.readFileSync(envFile, "utf8").trim();
    if (existing) return existing;
  }
  fsImpl.mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
  const generated = randomUUID();
  fsImpl.writeFileSync(envFile, `${generated}\n`, { mode: 0o600, flush: true });
  return generated;
}

export function readStorageConfig(home, configPath = null) {
  const file = configPath ? resolve(configPath) : storageConfigPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { name: hostname(), storageRoots: [], backupRoots: [], libraryRoots: [] };
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw Object.assign(new Error("Unsafe storage configuration permissions."), { status: 403 });
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Object.assign(new Error("Invalid storage configuration."), { status: 400 });
  }
  return {
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : hostname(),
    storageRoots: Array.isArray(raw.storageRoots) ? raw.storageRoots : [],
    backupRoots: Array.isArray(raw.backupRoots) ? raw.backupRoots : [],
    libraryRoots: Array.isArray(raw.libraryRoots) ? raw.libraryRoots : [],
  };
}

export function createStorageStore({
  home,
  hostId = null,
  name = null,
  storageRoots = null,
  backupRoots = [],
  libraryRoots = [],
  configPath = null,
  onChange = () => {},
  fs: fsImpl = fs,
  isDataless,
  trashItem,
  now,
} = {}) {
  const resolvedHome = resolve(home);
  const cfg = storageRoots ? { name: name ?? hostname(), storageRoots, backupRoots, libraryRoots } : readStorageConfig(resolvedHome, configPath);
  const effectiveHostId = hostId || ensureEnvironmentId(resolvedHome, fsImpl);
  const effectiveName = name ?? cfg.name ?? hostname();
  const storageDir = join(resolvedHome, "userdata/secrets/storage");
  fsImpl.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  const dbPath = join(storageDir, "storage.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS lib_spaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folderName TEXT NOT NULL,
      storageHostId TEXT,
      storageRootId TEXT,
      folderCreated INTEGER NOT NULL DEFAULT 1,
      archived INTEGER NOT NULL DEFAULT 0
    );
  `);

  const listeners = new Set();
  if (typeof onChange === "function") listeners.add(onChange);
  const notifyChange = () => {
    for (const fn of listeners) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  const spaceFiles = createSpaceFiles(db, {
    tetDir: storageDir,
    localHostId: effectiveHostId,
    localHostName: effectiveName,
    nostrekaHome: resolvedHome,
    enableDefaultRoot: false,
    roots: cfg.storageRoots,
    backupRoots: cfg.backupRoots,
    libraryRoots: cfg.libraryRoots,
    onChange: notifyChange,
    fs: fsImpl,
    isDataless,
    trashItem,
    now,
  });

  const MAX_TRACKED_SPACES = 512;
  const selectSpace = db.prepare("SELECT folderName, storageRootId FROM lib_spaces WHERE id=?");
  const countSpaces = db.prepare("SELECT count(*) AS n FROM lib_spaces");
  const upsertSpace = db.prepare(`
    INSERT INTO lib_spaces(id, name, folderName, storageHostId, storageRootId, folderCreated, archived)
    VALUES (?, ?, ?, ?, ?, 1, 0)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,
      storageHostId=excluded.storageHostId,
      storageRootId=excluded.storageRootId
  `);
  const watchedIds = new Set();
  const trackedSpaces = new Map(); // id -> { folderName, storageRootId }

  function registerSpace(sp, { throwOnError = false } = {}) {
    const rootId = sp.storageRootId ?? null;
    const cached = trackedSpaces.get(sp.id);
    if (cached) {
      if (cached.folderName !== sp.folderName) {
        if (throwOnError) throw Object.assign(new Error("Space folder binding does not match this storage host."), { status: 409 });
        return false;
      }
      if (cached.storageRootId === rootId) return true;
    }
    const existing = selectSpace.get(sp.id);
    if (existing) {
      // Never silently remap an existing Space ID to a different folderName.
      if (existing.folderName !== sp.folderName) {
        if (throwOnError) throw Object.assign(new Error("Space folder binding does not match this storage host."), { status: 409 });
        return false;
      }
      if (existing.storageRootId !== rootId) {
        upsertSpace.run(sp.id, sp.name ?? sp.folderName, existing.folderName, effectiveHostId, rootId);
      }
      watchedIds.add(sp.id);
      trackedSpaces.set(sp.id, { folderName: existing.folderName, storageRootId: rootId });
      return true;
    }
    if ((countSpaces.get()?.n ?? 0) >= MAX_TRACKED_SPACES) {
      if (throwOnError) throw Object.assign(new Error("Storage host tracked Space limit reached."), { status: 409 });
      return false;
    }
    upsertSpace.run(sp.id, sp.name ?? sp.folderName, sp.folderName, effectiveHostId, rootId);
    watchedIds.add(sp.id);
    trackedSpaces.set(sp.id, { folderName: sp.folderName, storageRootId: rootId });
    return true;
  }

  // Reconcile persisted Spaces once at startup (catching offline disk changes), then start watchers & cleanup timers.
  const initialSpaces = db.prepare("SELECT * FROM lib_spaces WHERE archived=0").all();
  for (const row of initialSpaces) {
    watchedIds.add(row.id);
    trackedSpaces.set(row.id, { folderName: row.folderName, storageRootId: row.storageRootId ?? null });
    try { spaceFiles.reconcileSpace(row); } catch { /* unmounted/missing root stays out of sync */ }
  }
  spaceFiles.startWatching(initialSpaces);

  return {
    hostId: effectiveHostId,
    name: effectiveName,
    storageDir,
    db,
    spaceFiles,
    registerSpace,
    isWatched: spaceId => watchedIds.has(spaceId),
    notifyChange,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      spaceFiles.close();
      db.close();
    },
  };
}

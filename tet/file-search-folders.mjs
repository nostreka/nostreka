// SPDX-License-Identifier: MPL-2.0
import { setImmediate as yieldTurn } from "node:timers/promises";
import { parallel } from "../shared/parallel.mjs";
import { normalizeRelPath } from "./space-files.mjs";

const TIMEOUT_MS = 8000;
const targetOf = (space, storageRootId) => ({ id: space.id, name: space.name, folderName: space.folderName, storageRootId });

/** One file with its bytes in `base64`, on whichever computer keeps the Space. Leaves a cloud-only file there unless `allowHydrate`. */
export function readFolderFile(lib, storage, space, { path, itemId, revisionId, allowHydrate = false }, signal) {
  const { storageHostId, storageRootId } = lib.spaceFiles.effectiveBinding(space);
  const options = { ...(itemId && { itemId }), ...(revisionId && { revisionId }), allowHydrate, asBase64: true };
  if (lib.spaceFiles.isLocalHost(storageHostId)) return lib.spaceFiles.read(space, itemId ? undefined : path, options);
  return storage.call(storageHostId, client => client.read(targetOf(space, storageRootId), itemId ? undefined : path, options, signal));
}

/** What the Space's computer knows about one file, without reading it. An item ID finds it also after a rename. */
export async function statFolderFile(lib, storage, space, { path = "", itemId }, signal) {
  const { storageHostId, storageRootId } = lib.spaceFiles.effectiveBinding(space);
  const entry = lib.spaceFiles.isLocalHost(storageHostId) ? lib.spaceFiles.stat(space, path, { itemId }) :
    await storage.call(storageHostId, client => client.stat(targetOf(space, storageRootId), path, { itemId }, signal));
  return entry.kind === "file" && entry.itemId === itemId ? entry : null;
}

// Connecting to a computer takes no signal, so stop waiting for it here.
async function settle(promise, signal) {
  const stopped = Promise.withResolvers();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([promise, stopped.promise]);
  } finally { signal.removeEventListener("abort", stop); }
}

/**
 * Every file and folder below `path`, on whichever computer keeps the Space. Reads names only, never contents,
 * so cloud-only files stay in the cloud. `incomplete` says that a folder could not be read, or not in time.
 * Throws when `path` itself is wrong or the caller aborts. With `optional`, a Space without that folder has no entries.
 */
export async function searchFolders(lib, storage, space, path, signal, { optional = false } = {}) {
  const files = lib.spaceFiles;
  if (!files?.enabled) return { entries: [], incomplete: true };
  const root = normalizeRelPath(path, { allowEmpty: true });
  const { storageHostId, storageRootId } = files.effectiveBinding(space);
  const local = files.isLocalHost(storageHostId);
  const target = targetOf(space, storageRootId);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const scope = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const entries = [];
  let incomplete = false;

  async function list(folder) {
    if (!local) return settle(storage.call(storageHostId, client => client.list(target, { path: folder }, scope)), scope);
    await yieldTurn();
    scope.throwIfAborted();
    return files.list(space, folder);
  }

  // One level at a time, so that a slow connection reads several folders at once.
  for (let level = [root]; level.length && !scope.aborted;) {
    const next = [];
    await parallel(level, 4, async folder => {
      if (scope.aborted) return;
      let found;
      try { found = await list(folder); }
      catch (error) {
        signal?.throwIfAborted();
        if (folder === root) {
          // A new Space has no folder until something is saved there.
          if (!root && error.status === 404) return;
          if (root && [400, 404].includes(error.status)) {
            if (optional) {
              if (error.code === "storage_root_missing") incomplete = true;
              return;
            }
            throw error;
          }
        }
        incomplete = true;
        return;
      }
      if (!found.nameHistory) incomplete = true;
      for (const entry of found.entries ?? []) {
        entries.push(entry);
        if (entry.kind === "directory") next.push(entry.path);
      }
    });
    level = next;
  }
  signal?.throwIfAborted();
  return { entries, incomplete: incomplete || scope.aborted };
}

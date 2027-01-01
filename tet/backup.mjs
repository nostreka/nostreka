// SPDX-License-Identifier: MPL-2.0
import { createHash, hash } from "node:crypto";
import { on, once } from "node:events";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { liveRef } from "../shared/seszat.mjs";
import { CONTENT_KEYS } from "./backup-points.mjs";
import { readBackup } from "./backup-read.mjs";

const hour = 3_600_000, day = 24 * hour;
const digest = value => hash("sha256", value);
const key = (environmentId, threadId) => digest(JSON.stringify([environmentId, threadId]));
const pointAt = name => Date.parse(name.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-.*/, "$1-$2-$3T$4:$5:$6Z"));

async function fileDigest(path) {
  const sha = createHash("sha256");
  for await (const bytes of createReadStream(path)) sha.update(bytes);
  return sha.digest("hex");
}

// With `libraryRootId` the export writes recovery points that share the library's files, see backup-points.mjs.
// `cloud` lists what the synchronized folder holds in OneDrive itself.
export function createBackup(dir, { storageHostId, rootId, libraryRootId }, { cloud, hosts, work, lib, conversation, changed, patience = 10 * 60_000 }) {
  const ids = libraryRootId && { rootId, libraryRootId };
  const destination = JSON.stringify([storageHostId, rootId, ...(ids ? [libraryRootId] : [])]);
  const file = join(dir, "backup.json");
  let state;
  if (existsSync(file)) {
    try { state = JSON.parse(readFileSync(file, "utf8")); } catch { /* Rebuild a lost export cache. */ }
  }
  if (state?.destination !== destination) state = { destination, hosts: [], threads: {} };
  // Files the backup root holds, by content hash, with their size once the storage host has confirmed it.
  let sent = new Map([...state.files ?? [], ...Object.values(state.threads).flatMap(thread => thread.files)].map(sha => [sha, null]));
  const stop = new AbortController();
  // Each export has its own signal. It ends when the home closes, the storage host goes away or nothing moves.
  // Recheck local losses even between daily snapshots.
  let points = [], folders, refreshedAt;
  let timer, running, error, retryAt, attempt, signal, ended, watchdog;
  function interrupt(reason = new Error("Backup interrupted.")) { attempt?.abort(reason); }
  function touch() {
    clearTimeout(watchdog);
    watchdog = setTimeout(interrupt, patience).unref();
  }
  // A step fails with its export, even when the other side never answers.
  function live(promise) {
    touch();
    return Promise.race([promise, ended]);
  }
  async function write(store, path, source, size) {
    async function* moving() {
      for await (const bytes of source) { touch(); yield bytes; }
    }
    try {
      return await live(store.writeBackup(rootId, path, moving(), { size, signal, ...(ids && { libraryRootId }) }));
    } catch (e) {
      // Without its storage host the export has nowhere to write the remaining conversations.
      if (e.status === 401 || e.status === 503) interrupt(e);
      throw e;
    }
  }
  // Asynchronous, because a rename can wait for a disk busy with large files.
  async function save() {
    await writeFile(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await rename(file + ".tmp", file);
  }

  async function sendFile(store, sha256, bytes) {
    if ([null, bytes.length].includes(sent.get(sha256))) return;
    await write(store, "files/" + sha256, [bytes], bytes.length);
    sent.set(sha256, bytes.length);
    state.files = [...sent.keys()];
  }

  async function refreshFiles(store) {
    // Sync can delete files on the storage host. An older host has no list, so the record stands.
    const held = await live(store.backupFiles(rootId, signal));
    if (held) {
      sent = new Map(held);
      state.files = [...sent.keys()];
      // Export a conversation with a lost file again on the next run.
      for (const thread of Object.values(state.threads)) if (thread.files.some(sha => !sent.has(sha))) delete thread.stamp;
    }
  }

  // Reads the storage host's own record of what it holds, once it has read back everything new.
  async function refreshPoints(store) {
    for (let left = 1; left;) ({ left } = await live(store.points.settle(ids, undefined, signal)));
    const held = await live(store.points.read(ids, "state", undefined, signal));
    ({ points, folders } = held);
    refreshedAt = Date.now();
    sent = new Map(held.files);
    const conversations = new Set(held.conversations);
    // Export a conversation with a lost part again, if its computer still has it.
    for (const thread of Object.values(state.threads)) {
      if (!conversations.has(thread.name)) delete thread.sha;
      if (!thread.sha || thread.files.some(sha => !sent.has(sha))) delete thread.stamp;
    }
    return held;
  }

  // A lost record comes back from the newest point. Before the first one, conversations from the earlier format move
  // over, because their computers may be off or gone.
  async function takeOver(store, legacy) {
    if (state.tookOver) return;
    const latest = points.length ? await live(store.points.read(ids, "point", points.at(-1).name, signal)) : {};
    const known = latest.conversations ?? [];
    state.deletedThreads = latest.deletedThreads ?? [];
    const add = ({ name, ...row }) => { state.threads[name.slice(0, 64)] ??= { ...row, name, sha: name.slice(65, 129) }; };
    known.forEach(add);
    if (!points.length) for (const id of legacy) {
      if (state.threads[id]) continue;
      add(await live(store.points.adopt(ids, id, signal)));
      if (Object.keys(state.threads).length % 100 === 0) await save();
    }
    state.tookOver = true;
    await save();
    await refreshPoints(store);
  }

  // Retire every confirmed deletion now. prune batches the physical removals after the point is safe.
  function forget(id) {
    if (!state.threads[id]) return;
    (state.deletedThreads ??= []).push(id);
    delete state.threads[id];
  }

  // A version kept on another storage host joins the others, so that this folder alone is enough.
  async function fetchVersion(store, { sha256, size, stored }) {
    const send = stream => write(store, "files/" + sha256, stream, size);
    if (lib.spaceFiles.isLocalHost(stored.hostId)) await send((await lib.spaceFiles.library.openFile(stored.rootId, sha256)).stream);
    else await work.storage.call(stored.hostId, async source => {
      const { ticket } = await live(source.libraryTicket(stored.rootId, sha256, signal));
      await send((await live(source.libraryRead(ticket, { signal }))).stream);
    });
    sent.set(sha256, size);
  }

  // What a restore must bring back, read from the very copy it will start from.
  function catalogOf(path) {
    using db = new DatabaseSync(path, { readOnly: true });
    const rows = (table, query) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) ? db.prepare(query).all() : [];
    const documents = rows("lib_revisions", `SELECT id, revisionId, spaceId, data->>'version' version, data->>'sha256' sha256,
      data->>'size' size, data->>'$.stored.hostId' hostId, data->>'$.stored.rootId' rootId FROM lib_revisions WHERE data->'stored' IS NOT NULL ORDER BY seq`)
      .map(({ hostId, rootId, ...row }) => ({ ...row, stored: { hostId, rootId } }));
    const files = [...rows("lib_files", `SELECT DISTINCT file.value->>'sha256' sha256 FROM lib_files f JOIN lib_messages m USING(seq),
        json_each(m.body,'$.files') file WHERE f.bytes IS NULL AND file.value->>'id'=f.id`),
      ...Object.entries(CONTENT_KEYS).flatMap(([table, key]) => [
        ...rows(table, `SELECT DISTINCT bytes sha256 FROM ${table} WHERE typeof(bytes)='text'`),
        // An earlier restore did not find these.
        ...rows("lib_missing_content", `SELECT DISTINCT sha256 FROM lib_missing_content JOIN ${table} ON ${key}=key WHERE source='${table}' AND bytes IS NULL`)])]
      .map(row => row.sha256);
    const spaces = rows("lib_spaces", "SELECT id, seesOthers, visibleToOthers, archived FROM lib_spaces");
    const deleted = rows("lib_deleted_items", "SELECT id, spaceId, state, deletedAt FROM lib_deleted_items");
    // Delivery receipts keep the identity of every version even after a permanent deletion.
    if (deleted.length) {
      const revisions = db.prepare("SELECT DISTINCT revisionId, version FROM lib_deliveries WHERE itemId=? AND revisionId IS NOT NULL");
      for (const item of deleted) item.revisions = revisions.all(item.id);
    }
    const removed = rows("lib_removed", "SELECT key FROM lib_removed").map(row => row.key);
    return { documents, files, spaces, deleted, removed };
  }

  async function writePoint(store, stage) {
    const { documents, files, ...access } = catalogOf(join(stage, "tet.sqlite"));
    for (const document of documents) {
      const { stored: { hostId, rootId: from }, sha256 } = document;
      if (sent.has(sha256) || (hostId === storageHostId && from === libraryRootId)) continue;
      // Without its storage host the point says what it lacks. The next one tries again.
      try { await fetchVersion(store, document); } catch { signal.throwIfAborted(); }
    }
    // An interrupted attempt leaves databases that no point names.
    for (const sha of state.databases ?? []) await live(store.points.drop(ids, "databases/" + sha, signal));
    const databases = {};
    for (const name of ["tasks.db", "tet.sqlite"]) {
      const path = join(stage, name), sha = databases[name] = await fileDigest(path);
      state.databases = Object.values(databases);
      await save();
      const stream = createReadStream(path);
      try {
        await once(stream, "open");
        await write(store, "databases/" + sha, stream, statSync(path).size);
      } finally { stream.destroy(); }
    }
    const held = await refreshPoints(store);
    const conversations = Object.values(state.threads).filter(row => row.name).map(({ name, environmentId, threadId, spaceId, files }) =>
      ({ name, environmentId, threadId, spaceId, files }));
    const needed = [...new Set([...files, ...documents.map(row => row.sha256), ...conversations.flatMap(row => row.files)])].sort();
    const here = new Set(held.conversations);
    const missing = [...needed.filter(sha => !sent.has(sha)).map(sha => "files/" + sha),
      ...conversations.filter(row => !here.has(row.name)).map(row => "conversations/" + row.name)];
    const createdAt = new Date().toISOString().slice(0, 19) + "Z";
    const spaceFiles = await live(store.points.read(ids, "spaceIndex", undefined, signal));
    for (const file of spaceFiles) if (file.dataless || file.unavailable) missing.push("spaces/" + file.syncHash);
    const bytes = Buffer.from(JSON.stringify({ version: 1, createdAt, storageHostId, libraryRootId, library: folders.library, databases,
      backupRootId: rootId, spaceFiles, deletedThreads: state.deletedThreads,
      conversations, documents: documents.map(({ stored, ...row }) => row), files: needed, ...access, missing }) + "\n");
    const name = `${createdAt.replace(/[-:]/g, "")}-${digest(bytes).slice(0, 16)}.json`;
    const { missing: lost } = await write(store, "points/" + name, [bytes], bytes.length);
    if (lost) throw new Error("The backup changed while it was written.");
    await refreshPoints(store);
  }

  // The host's copy says nothing about OneDrive. Compare names, sizes and hashes there, for the newest point first.
  async function checkCloud(store) {
    const newest = points.at(-1);
    if (!cloud || !newest) return;
    const last = state.cloud ?? {};
    const confirmed = points.find(point => point.name === last.point);
    if (last.point && (!confirmed || confirmed.missing)) delete last.point;
    const unchanged = last.point === newest.name && last.spaceStamp === newest.spaceStamp;
    if (Date.now() - last.triedAt < hour || (unchanged && Date.now() - last.at < day)) return;
    const next = { triedAt: Date.now() };
    try {
      const there = new Map();
      const listed = new Set();
      for (const { name, missing, spaceStamp } of points.toReversed()) {
        const expected = await live(store.points.read(ids, "hashes", name, signal));
        let absent = 0;
        for (const [path, size, hash] of expected) {
          if (!path) { absent++; continue; }
          const folder = path.slice(0, path.lastIndexOf("/"));
          if (!listed.has(folder)) {
            for (const file of await cloud(folder, { signal, touch })) there.set(folder + "/" + file.name.normalize("NFC"), file);
            listed.add(folder);
          }
          const found = there.get(path);
          if (found?.size !== size || (size > 0 && found.hash !== hash)) absent++;
        }
        if (name === newest.name) next.missing = Math.max(absent, missing);
        if (absent || missing) continue;
        Object.assign(next, { point: name, spaceStamp, at: Date.now() });
        break;
      }
    } catch (error) {
      signal.throwIfAborted();
      // A temporary listing failure is no reason to drop the last confirmed point.
      Object.assign(next, { point: last.point, at: last.at, error: error.status === 404 ? "missing" : "unavailable" });
    }
    state.cloud = next;
    await save();
  }

  // Keeps the last point known to be whole in OneDrive, the one after it, which may be arriving, and the newest.
  async function prunePoints(store) {
    if (!points.length) return;
    const names = points.map(point => point.name);
    const confirmed = points.findIndex(point => point.name === state.cloud?.point && !point.missing);
    const from = Math.max(0, confirmed);
    // Without a look into OneDrive nobody knows what arrived, so three days stay.
    const keep = new Set(cloud ? [...names.slice(from, from + 2), names.at(-1)] : names.slice(-3));
    const local = points.findLast(point => !point.missing);
    if (confirmed < 0 && local) keep.add(local.name);
    // A placeholder can temporarily prevent checking every retained point, including the last good one.
    const whole = cloud ? points[confirmed] : local;
    if (!whole && names.includes(state.lastWhole)) keep.add(state.lastWhole);
    if (whole && whole.name !== state.lastWhole) {
      state.lastWhole = whole.name;
      await save();
    }
    if (keep.size === names.length && !state.needsPrune) return;
    state.pruning = true;
    await save();
    const { files, more } = await live(store.points.prune(ids, [...keep], signal));
    for (const sha of files) sent.delete(sha);
    points = points.filter(point => keep.has(point.name));
    delete state.pruning;
    state.needsPrune = more;
    await save();
  }

  async function snapshot(store) {
    if (state.snapshotAt && Date.now() - state.snapshotAt < day) return;
    // Include uncheckpointed commits. Sample before copying so concurrent edits
    // can trigger another export next day. Backup bookkeeping lives separately.
    const stamp = [join(dir, "tet.sqlite"), join(dir, "tasks/tasks.db")].flatMap(path =>
      [path, path + "-wal"].map(name => statSync(name, { bigint: true, throwIfNoEntry: false })?.mtimeNs?.toString()));
    if (!ids && JSON.stringify(stamp) === JSON.stringify(state.stamp)) return;
    if (ids) await refreshPoints(store);
    else await refreshFiles(store);
    const stage = mkdtempSync(join(dir, "snapshot-"));
    let worker;
    try {
      worker = new Worker(new URL("./backup-snapshot.mjs", import.meta.url), { workerData: { dir, stage, sent: [...sent], shared: Boolean(ids) } });
      // The databases follow only after every file they refer to. Save each file, so an interrupted run continues.
      for await (const [{ sha256, bytes }] of on(worker, "message", { signal, close: ["exit"] })) {
        await sendFile(store, sha256, bytes);
        await save();
        worker.postMessage(null);
      }
      if (ids) await writePoint(store, stage);
      else for (const name of ["tasks.db", "tet.sqlite"]) {
        signal.throwIfAborted();
        const path = join(stage, name);
        const stream = createReadStream(path);
        try {
          // Storage can refuse at once. Closing a stream that is still opening would fail outside this block.
          await once(stream, "open");
          await write(store, "home/" + name, stream, statSync(path).size);
        } finally { stream.destroy(); }
      }
      state.snapshotAt = Date.now();
      state.stamp = stamp;
      state.needsPrune = true;
      await save();
    } finally {
      await worker?.terminate();
      rmSync(stage, { recursive: true, force: true });
    }
  }

  // A restored home can lack the content of a result copy. A large result is only in the library, as its own version.
  function jobFile(threadId, { eventId, id }) {
    try { return conversation.jobFile(threadId, eventId, id); } catch (error) {
      if ([404, 413].includes(error.status)) return null;
      throw error;
    }
  }

  async function exportThread(store, environmentId, row, spaceId, read) {
    const { id: threadId, title, createdAt, archived } = row;
    const { name, seesOthers, visibleToOthers } = lib.space(spaceId);
    const space = { id: spaceId, name, seesOthers, visibleToOthers };
    const id = key(environmentId, threadId);
    // Re-export unchanged contacts once with per-message provenance.
    const stamp = digest(JSON.stringify(conversation?.isContact({ environmentId, threadId })
      ? [row, space, "signed-posts"] : [row, space]));
    const last = state.threads[id];
    if (row.updatedAt && last?.stamp === stamp) return;
    const messages = await read("backupMessages", { threadId });
    const files = new Set();
    for (const message of messages) {
      for (const file of message.files) {
        const source = lib.fileHidden(environmentId, file.id) ? null : file.eventId && hosts.has(environmentId)
          ? jobFile(threadId, file)
          : await read("backupFile", { threadId: file.threadId, messageId: message.id, fileId: file.id });
        delete file.eventId;
        delete file.threadId;
        if (source === null) {
          file.missing = true;
          continue;
        }
        const bytes = Buffer.from(source.base64, "base64");
        file.sha256 = digest(bytes);
        await sendFile(store, file.sha256, bytes);
        files.add(file.sha256);
      }
    }
    const record = { environmentId, threadId, title, createdAt, archived, space, messages };
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n");
    const sha = digest(bytes);
    if (sha !== last?.sha) await write(store, ids ? `conversations/${id}-${sha}.json` : `threads/${id}.json`, [bytes], bytes.length);
    if (ids && last?.name && sha !== last.name.slice(65, 129)) await live(store.points.drop(ids, "conversations/" + last.name, signal));
    if (last?.files?.some(sha256 => !files.has(sha256))) state.needsPrune = true;
    if (ids && !last && state.deletedThreads?.includes(id)) state.deletedThreads = state.deletedThreads.filter(key => key !== id);
    state.threads[id] = { stamp, sha, files: [...files], ...(ids && { name: `${id}-${sha}.json`, environmentId, threadId, spaceId, listed: true }) };
  }

  // Deleting a library file, or restoring it, changes no conversation, so export those that hold it again.
  function followDeletions() {
    const known = state.hidden ?? {}, now = {};
    for (const { fileId, sha256 } of lib.hiddenFiles()) {
      now[fileId] = known[fileId] ?? Object.keys(state.threads).filter(id => state.threads[id].files.includes(sha256));
      if (!known[fileId]) for (const id of now[fileId]) delete state.threads[id].stamp;
    }
    for (const [fileId, threads] of Object.entries(known)) {
      if (!now[fileId]) for (const id of threads) delete state.threads[id]?.stamp;
    }
    state.hidden = now;
  }

  async function prune(store) {
    if (!state.snapshotAt || (!state.needsPrune && state.prunedAt)) return;
    // Record before pruning so a lost reply or crash forces a file-list sync before the next export.
    state.pruning = true;
    await save();
    let removed;
    try {
      removed = await live(store.pruneBackup(rootId, signal));
    } catch (e) {
      // An older storage host has no prune action; keep going until it is updated.
      if (e.status === 400 && e.message === "Unsupported storage action.") {
        delete state.pruning;
        await save();
        return;
      }
      if (e.status === 401 || e.status === 503) interrupt(e);
      throw e;
    }
    if (!Array.isArray(removed)) return;
    for (const sha of removed) sent.delete(sha);
    state.files = [...sent.keys()];
    delete state.pruning;
    delete state.needsPrune;
    state.prunedAt = Date.now();
    await save();
  }

  // Remote errors can contain private text and signed URLs.
  function warn(environmentId, threadId, operation, error) {
    const status = Number.isInteger(error?.status) ? error.status : undefined;
    const kind = status === 504 ? "TimeoutError" :
      ["TimeoutError", "AbortError", "TypeError", "RangeError"].includes(error?.name) ? error.name : "Error";
    console.warn("Backup failed", { environmentId, threadId, operation, kind, status });
  }

  async function exportThreads(store) {
    const sources = new Map([...work.list(), ...hosts.values()].map(host => [host.environmentId, host]));
    const listings = new Map();
    const parents = new Map();
    for (const [environmentId, host] of sources) {
      signal.throwIfAborted();
      let status = state.hosts.find(row => row.environmentId === environmentId);
      if (!status) state.hosts.push(status = { environmentId });
      status.name = host.name || environmentId;
      const read = hosts.has(environmentId)
        ? (action, params) => live(readBackup(host, action, params, signal, conversation))
        : (action, params) => live(work.call(environmentId, action, params, signal));
      try {
        const rows = await read("backupThreads", {});
        for (const row of rows) parents.set(key(environmentId, row.id), row.parent);
        listings.set(environmentId, { rows, read, status });
        // A successful empty listing confirms deletion of the last conversation. Failed reads throw above.
        if (ids) for (const [id, thread] of Object.entries(state.threads)) {
          if (thread.environmentId !== environmentId) continue;
          // A computer set up again never listed what a restore brought back. Once it has, a missing one was deleted there.
          if (parents.has(id)) thread.listed = true;
          else if (thread.listed || !lib.restoredHere(environmentId, thread.threadId)) forget(id);
        }
      } catch (error) {
        status.failed = true;
        warn(environmentId, undefined, "backupThreads", error);
      }
    }
    // A subagent follows its parent, including across paired machines.
    let partial = false;
    for (const [environmentId, { rows, read, status }] of listings) {
      status.failed = false;
      threads: for (const row of rows) {
        signal.throwIfAborted();
        const sentBefore = sent.size;
        let operation = "parent";
        try {
          let ref = liveRef(environmentId, row.id);
          const seen = new Set();
          while (true) {
            const id = key(ref.environmentId, ref.threadId);
            const parent = parents.get(id);
            if (parent === false) break;
            // Only a successful listing can establish that a parent is gone.
            if (parent === null || (!parents.has(id) && listings.has(ref.environmentId))) {
              if (ids) forget(key(environmentId, row.id));
              continue threads;
            }
            if (seen.has(id) || !parent) throw new Error("Parent unavailable.");
            seen.add(id);
            ref = parent;
          }
          operation = "space";
          const spaceId = lib.spaceOf(ref) ?? "personal";
          operation = "export";
          await exportThread(store, environmentId, row, spaceId, async (action, params) => {
            operation = action;
            const result = await read(action, params);
            operation = "write";
            return result;
          });
        } catch (error) {
          warn(environmentId, row.id, operation, error);
          status.failed = true;
          if (sent.size > sentBefore) partial = true;
          // Every further read of an unreachable computer would wait for its own timeout.
          if (work.list().some(host => host.environmentId === environmentId && host.ready === false)) break;
        }
      }
      if (!status.failed) status.at = Date.now();
      await save();
    }
    return partial;
  }

  async function run() {
    attempt = new AbortController();
    signal = AbortSignal.any([stop.signal, attempt.signal]);
    ended = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    ended.catch(() => {});
    try {
      const local = lib.spaceFiles.isLocalHost(storageHostId);
      const exportTo = async store => {
        if (local) {
          if (!store.hasBackupRoot(rootId) || (ids && !store.points)) throw Object.assign(new Error(), { status: 404 });
        } else await live(store.backupRoot(rootId, signal));
        error = retryAt = null;
        if (ids && (refreshedAt === undefined || state.pruning || Date.now() - refreshedAt >= hour)) {
          await takeOver(store, (await refreshPoints(store)).legacy);
          delete state.pruning;
        } else if (state.pruning) {
          await refreshFiles(store);
          delete state.pruning;
          await save();
        }
        followDeletions();
        const partial = await exportThreads(store);
        signal.throwIfAborted();
        await snapshot(store);
        signal.throwIfAborted();
        if (ids) {
          await checkCloud(store);
          signal.throwIfAborted();
          await prunePoints(store);
        } else if (!partial) await prune(store);
      };
      if (local) await exportTo(lib.spaceFiles);
      else await work.storage.call(storageHostId, exportTo);
    } catch (e) {
      const route = work.storage.list().find(host => host.hostId === storageHostId)?.transport;
      retryAt = route?.relayLimited ? route.retryAt : null;
      error = e.message === "Unsupported storage action." ? "The storage host needs an update."
        : e.status === 409 && ids && e.message.startsWith("Keep the backup") ? e.message
        : e.status === 404 || e.status === 400 ? "Backup root not configured."
        : retryAt ? "Transfer limit reached." : "Backup unavailable.";
    } finally { clearTimeout(watchdog); }
    if (!stop.signal.aborted) changed();
  }

  function start() {
    if (running || stop.signal.aborted) return running;
    clearTimeout(timer);
    running = run().finally(() => {
      running = null;
      if (!stop.signal.aborted) timer = setTimeout(start, 15 * 60_000).unref();
    });
    return running;
  }
  return {
    start,
    interrupt,
    // Written on the storage host and whole in OneDrive are two different things.
    status: () => ({ hosts: state.hosts, snapshotAt: state.snapshotAt, error, retryAt, ...(ids && { points: {
      at: points.length ? pointAt(points.at(-1).name) : null, missing: points.at(-1)?.missing ?? 0,
      ...(cloud && { cloud: { at: state.cloud?.point ? pointAt(state.cloud.point) : null, missing: state.cloud?.missing, error: state.cloud?.error } }),
    } }) }),
    close() { stop.abort(); clearTimeout(timer); return running; },
  };
}

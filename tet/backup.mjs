// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { on, once } from "node:events";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { liveRef } from "../shared/seszat.mjs";
import { readBackup } from "./backup-read.mjs";

const day = 86_400_000;
const digest = value => hash("sha256", value);
const key = (environmentId, threadId) => digest(JSON.stringify([environmentId, threadId]));

export function createBackup(dir, { storageHostId, rootId }, { hosts, work, lib, conversation, changed, patience = 10 * 60_000 }) {
  const destination = JSON.stringify([storageHostId, rootId]);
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
      await live(store.writeBackup(rootId, path, moving(), { size, signal }));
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

  async function snapshot(store) {
    if (state.snapshotAt && Date.now() - state.snapshotAt < day) return;
    // Include uncheckpointed commits. Sample before copying so concurrent edits
    // can trigger another export next day. Backup bookkeeping lives separately.
    const stamp = [join(dir, "tet.sqlite"), join(dir, "tasks/tasks.db")].flatMap(path =>
      [path, path + "-wal"].map(name => statSync(name, { bigint: true, throwIfNoEntry: false })?.mtimeNs?.toString()));
    if (JSON.stringify(stamp) === JSON.stringify(state.stamp)) return;
    await refreshFiles(store);
    const stage = mkdtempSync(join(dir, "snapshot-"));
    let worker;
    try {
      worker = new Worker(new URL("./backup-snapshot.mjs", import.meta.url), { workerData: { dir, stage, sent: [...sent] } });
      // The databases follow only after every file they refer to. Save each file, so an interrupted run continues.
      for await (const [{ sha256, bytes }] of on(worker, "message", { signal, close: ["exit"] })) {
        await sendFile(store, sha256, bytes);
        await save();
        worker.postMessage(null);
      }
      for (const name of ["tasks.db", "tet.sqlite"]) {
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
          ? conversation.jobFile(threadId, file.eventId, file.id)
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
    if (sha !== last?.sha) await write(store, "threads/" + id + ".json", [bytes], bytes.length);
    if (last?.files?.some(sha256 => !files.has(sha256))) state.needsPrune = true;
    state.threads[id] = { stamp, sha, files: [...files] };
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
            if (parent === null || (!parents.has(id) && listings.has(ref.environmentId))) continue threads;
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
          if (!store.hasBackupRoot(rootId)) throw Object.assign(new Error(), { status: 404 });
        } else await live(store.backupRoot(rootId, signal));
        error = retryAt = null;
        if (state.pruning) {
          await refreshFiles(store);
          delete state.pruning;
          await save();
        }
        followDeletions();
        const partial = await exportThreads(store);
        signal.throwIfAborted();
        await snapshot(store);
        signal.throwIfAborted();
        if (!partial) await prune(store);
      };
      if (local) await exportTo(lib.spaceFiles);
      else await work.storage.call(storageHostId, exportTo);
    } catch (e) {
      const route = work.storage.list().find(host => host.hostId === storageHostId)?.transport;
      retryAt = route?.relayLimited ? route.retryAt : null;
      error = e.status === 404 || e.status === 400 ? "Backup root not configured."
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
    status: () => ({ hosts: state.hosts, snapshotAt: state.snapshotAt, error, retryAt }),
    close() { stop.abort(); clearTimeout(timer); return running; },
  };
}

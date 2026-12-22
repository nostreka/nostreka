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

export function createBackup(dir, { storageHostId, rootId }, { hosts, work, lib, conversation, changed }) {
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
  const { signal } = stop;
  let timer, running, error;
  // Asynchronous, because a rename can wait for a disk busy with large files.
  async function save() {
    await writeFile(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await rename(file + ".tmp", file);
  }

  async function sendFile(store, sha256, bytes) {
    if ([null, bytes.length].includes(sent.get(sha256))) return;
    await store.writeBackup(rootId, "files/" + sha256, [bytes], { size: bytes.length, signal });
    sent.set(sha256, bytes.length);
    state.files = [...sent.keys()];
  }

  async function snapshot(store) {
    if (state.snapshotAt && Date.now() - state.snapshotAt < day) return;
    // Include uncheckpointed commits. Sample before copying so concurrent edits
    // can trigger another export next day. Backup bookkeeping lives separately.
    const stamp = [join(dir, "tet.sqlite"), join(dir, "tasks/tasks.db")].flatMap(path =>
      [path, path + "-wal"].map(name => statSync(name, { bigint: true, throwIfNoEntry: false })?.mtimeNs?.toString()));
    if (JSON.stringify(stamp) === JSON.stringify(state.stamp)) return;
    // Sync can delete files on the storage host. An older host has no list, so the record stands.
    const held = await store.backupFiles(rootId, signal);
    if (held) {
      sent = new Map(held);
      state.files = [...sent.keys()];
      // Export a conversation with a lost file again on the next run.
      for (const thread of Object.values(state.threads)) if (thread.files.some(sha => !sent.has(sha))) delete thread.stamp;
    }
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
          await store.writeBackup(rootId, "home/" + name, stream, { size: statSync(path).size, signal });
        } finally { stream.destroy(); }
      }
      state.snapshotAt = Date.now();
      state.stamp = stamp;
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
        const source = file.eventId && hosts.has(environmentId)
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
    if (sha !== last?.sha) await store.writeBackup(rootId, "threads/" + id + ".json", [bytes], { size: bytes.length, signal });
    state.threads[id] = { stamp, sha, files: [...files] };
  }

  async function exportThreads(store) {
    const sources = new Map([...work.list(), ...hosts.values()].map(host => [host.environmentId, host]));
    const listings = [];
    const parents = new Map();
    for (const [environmentId, host] of sources) {
      signal.throwIfAborted();
      let status = state.hosts.find(row => row.environmentId === environmentId);
      if (!status) state.hosts.push(status = { environmentId });
      status.name = host.name || environmentId;
      const read = hosts.has(environmentId)
        ? (action, params) => readBackup(host, action, params, signal, conversation)
        : (action, params) => work.call(environmentId, action, params, signal);
      try {
        const rows = await read("backupThreads", {});
        for (const row of rows) parents.set(key(environmentId, row.id), row.parent);
        listings.push({ environmentId, rows, read, status });
      } catch { status.failed = true; }
    }
    // A subagent follows its parent, including across paired machines.
    for (const { environmentId, rows, read, status } of listings) {
      status.failed = false;
      for (const row of rows) {
        signal.throwIfAborted();
        try {
          let ref = liveRef(environmentId, row.id);
          const seen = new Set();
          while (true) {
            const id = key(ref.environmentId, ref.threadId);
            const parent = parents.get(id);
            if (parent === false) break;
            if (seen.has(id) || !parent) throw new Error("Parent unavailable.");
            seen.add(id);
            ref = parent;
          }
          const spaceId = lib.spaceOf(ref) ?? "personal";
          await exportThread(store, environmentId, row, spaceId, read);
        } catch { status.failed = true; }
      }
      if (!status.failed) status.at = Date.now();
      await save();
    }
  }

  async function run() {
    try {
      const local = lib.spaceFiles.isLocalHost(storageHostId);
      const write = async store => {
        if (local) {
          if (!store.hasBackupRoot(rootId)) throw Object.assign(new Error(), { status: 404 });
        } else await store.backupRoot(rootId, signal);
        error = null;
        await exportThreads(store);
        signal.throwIfAborted();
        await snapshot(store);
      };
      if (local) await write(lib.spaceFiles);
      else await work.storage.call(storageHostId, write);
    } catch (e) {
      error = e.status === 404 || e.status === 400 ? "Backup root not configured." : "Backup unavailable.";
    }
    if (!signal.aborted) changed();
  }

  function start() {
    if (running || signal.aborted) return running;
    clearTimeout(timer);
    running = run().finally(() => {
      running = null;
      if (!signal.aborted) timer = setTimeout(start, 15 * 60_000).unref();
    });
    return running;
  }
  return {
    start,
    status: () => ({ hosts: state.hosts, snapshotAt: state.snapshotAt, error }),
    close() { stop.abort(); clearTimeout(timer); return running; },
  };
}

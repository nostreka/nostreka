// SPDX-License-Identifier: MPL-2.0
// 1-hop E2EE binary chunked storage protocol over an authenticated Connect channel
// (route.service === "storage"). File bytes flow directly between storage host and
// caller (browser, ai.nos.re, mobile, Tet home, or paired coding host) — never proxied.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { loadSample } from "../client/inspection.mjs";
import { sendBytes } from "./remote.mjs";
import { fail } from "./seszat.mjs";

const execFileAsync = promisify(execFile);
let lastCpuSnapshot = null;

function readCpuTotals() {
  const list = os.cpus();
  if (!list?.length) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of list) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, at: Date.now() };
}

async function readAvailableMemoryBytes(totalMemoryBytes, signal) {
  if (process.platform === "linux") {
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (match) {
        const bytes = Number(match[1]) * 1024;
        if (Number.isSafeInteger(bytes) && bytes >= 0) return Math.min(bytes, totalMemoryBytes);
      }
    } catch { /* fall back to os.freemem() */ }
  } else if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("vm_stat", [], { encoding: "utf8", timeout: 2000, signal });
      const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
      const pages = label => {
        const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(stdout);
        return m ? Number(m[1]) : 0;
      };
      const free = pages("Pages free");
      const inactive = pages("Pages inactive");
      const speculative = pages("Pages speculative");
      const bytes = (free + inactive + speculative) * pageSize;
      if (Number.isSafeInteger(pageSize) && pageSize > 0 && Number.isSafeInteger(bytes) && bytes > 0) {
        return Math.min(bytes, totalMemoryBytes);
      }
    } catch { /* fall back to os.freemem() */ }
  }
  return Math.max(0, Math.min(os.freemem(), totalMemoryBytes));
}

export async function sampleLocalHostLoad(signal) {
  signal?.throwIfAborted();
  let previous = lastCpuSnapshot;
  let current = readCpuTotals();
  const elapsed = previous && current ? current.at - previous.at : -1;
  if (!previous || !current || elapsed < 100 || elapsed > 5000) {
    previous = current;
    if (previous) {
      await delay(150, undefined, { signal });
      current = readCpuTotals();
    }
  }
  let cpuUtilization = null;
  if (previous && current) {
    lastCpuSnapshot = current;
    const totalDelta = current.total - previous.total;
    const idleDelta = current.idle - previous.idle;
    if (totalDelta > 0) {
      cpuUtilization = Math.max(0, Math.min(1, 1 - idleDelta / totalDelta));
    }
  }
  const totalMemoryBytes = os.totalmem();
  const availableMemoryBytes = await readAvailableMemoryBytes(totalMemoryBytes, signal);
  signal?.throwIfAborted();
  return loadSample({
    sampledAt: Date.now(),
    cpuUtilization,
    availableMemoryBytes,
    totalMemoryBytes,
  });
}

const BINARY_PIECE = 48 * 1024;
const DEFAULT_ACTIVITY_TIMEOUT_MS = 30_000;
// Release lane-1 binary credit well before the channel's 10s direct drop / 15s stall timeout.
const STREAM_WRITE_TIMEOUT_MS = 8_000;
const MAX_CONCURRENT_REQUESTS = 16;
const MAX_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_CHANGES_TEXT_BYTES = 10 * 1024 * 1024;
const SAFE_STATUSES = new Set([400, 401, 403, 404, 409, 413, 416, 429, 502, 503]);

function safeError(err) {
  const status = SAFE_STATUSES.has(err?.status) ? err.status : 502;
  const message = SAFE_STATUSES.has(err?.status) && typeof err?.message === "string" && err.message
    ? err.message
    : "The computer with these files could not complete this request.";
  const payload = { status, error: message };
  if (err?.code && typeof err.code === "string") payload.code = err.code;
  if (Number.isSafeInteger(err?.offset)) payload.offset = err.offset;
  if (typeof err?.revisionId === "string") payload.revisionId = err.revisionId;
  return payload;
}

function toError(reply, fallback = "Storage request failed.") {
  const err = new Error(reply?.error || fallback);
  err.status = SAFE_STATUSES.has(reply?.status) ? reply.status : 502;
  if (reply?.code) err.code = reply.code;
  if (Number.isSafeInteger(reply?.offset)) err.offset = reply.offset;
  if (typeof reply?.revisionId === "string") err.revisionId = reply.revisionId;
  return err;
}

function validSpaceRef(raw, hostId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(400, "Invalid Space reference.");
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const folderName = typeof raw.folderName === "string" ? raw.folderName : "";
  const storageRootId = typeof raw.storageRootId === "string" ? raw.storageRootId.trim() : "";
  if (!id || id.length > 200 || id.includes("\0")) fail(400, "Invalid Space ID.");
  if (!folderName || folderName.length > 255 || folderName.includes("\0")) fail(400, "Invalid Space folder name.");
  if (!storageRootId || storageRootId.length > 128 || storageRootId.includes("\0")) fail(400, "Invalid storage root ID.");
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 200) : folderName;
  return { id, name, folderName, storageHostId: hostId, storageRootId };
}

// Per-write stall bounded stream (matching fileStream in shared/remote.mjs):
// if a consumer pauses longer than writeTimeoutMs (<10s), only this stream errors
// and releases lane-1 binary credit without stalling the shared Connect channel.
function createBoundedStream(signal, { writeTimeoutMs = STREAM_WRITE_TIMEOUT_MS, onStall } = {}) {
  let sink;
  let closed = false;
  const { readable, writable } = new TransformStream({
    start(controller) { sink = controller; },
  }, { highWaterMark: 4 });
  const writer = writable.getWriter();
  function abort(reason) {
    if (closed) return;
    closed = true;
    try { sink.error(reason ?? Object.assign(new Error("Storage transfer aborted."), { status: 503 })); } catch { /* ignore */ }
  }
  const onAbort = () => abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    readable,
    get closed() { return closed; },
    async write(bytes) {
      if (closed) return false;
      let stalled = false;
      const timer = setTimeout(() => {
        stalled = true;
        const err = Object.assign(new Error("Storage reader stalled."), { status: 503 });
        abort(err);
        onStall?.(err);
      }, writeTimeoutMs);
      try {
        await writer.write(bytes);
        return !stalled && !closed;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      try { await writer.close(); } catch { /* ignore */ }
    },
    abort(reason) {
      signal?.removeEventListener("abort", onAbort);
      abort(reason);
    },
  };
}

// Serve Space files directly over a Connect channel for route.service === "storage".
export function serveStorage(channel, store, {
  hostId,
  name = hostId,
  current = () => channel.active,
  backupWriter = false,
  // A guest of a link may use only these actions.
  actions = null,
  readHostLoad = sampleLocalHostLoad,
  activityTimeoutMs = DEFAULT_ACTIVITY_TIMEOUT_MS,
  writeTimeoutMs = STREAM_WRITE_TIMEOUT_MS,
} = {}) {
  const spaceFiles = store?.spaceFiles ?? store;
  if (!spaceFiles?.enabled) {
    channel.close();
    return;
  }
  const active = new Map(); // id -> { controller, stream?, received?, expected? }
  const channelAbort = new AbortController();

  const previousClose = channel.onclose;
  channel.onclose = code => {
    channelAbort.abort(Object.assign(new Error("Storage channel closed."), { status: code === 4003 ? 401 : 503 }));
    for (const entry of active.values()) {
      entry.controller.abort(channelAbort.signal.reason);
      entry.stream?.abort(channelAbort.signal.reason);
    }
    active.clear();
    previousClose?.(code);
  };

  function sendJson(msg) {
    if (!channel.active || !current()) return Promise.resolve();
    return channel.send(msg).catch(() => {});
  }

  function resolveRef(raw) {
    return validSpaceRef(raw, hostId);
  }

  function ensureTracked(sp) {
    if (!store?.registerSpace) return;
    // Confirm the Space folder exists inside an approved root before registering its FK row in storage.sqlite.
    spaceFiles.resolveSpaceDir(sp, { requireWritable: false });
    const wasWatched = store.isWatched?.(sp.id) === true;
    store.registerSpace(sp, { throwOnError: true });
    if (!wasWatched) spaceFiles.watchSpace(sp);
  }

  async function sendStream(id, stream, signal) {
    let bytesSent = 0;
    for await (const chunk of stream) {
      signal.throwIfAborted();
      if (!current() || !channel.active) throw Object.assign(new Error("Storage channel closed."), { status: 503 });
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length) {
        await sendBytes(channel, id, buf, signal);
        bytesSent += buf.length;
      }
    }
    await sendJson({ id, end: true, bytesSent });
  }

  channel.onbinary = async (id, bytes) => {
    const entry = active.get(id);
    if (!entry?.stream || entry.stream.closed) return;
    if (!bytes?.length || bytes.length > BINARY_PIECE) {
      const err = Object.assign(new Error("Invalid binary frame size."), { status: 400 });
      entry.controller.abort(err);
      entry.stream.abort(err);
      return;
    }
    entry.received += bytes.length;
    if (entry.received > entry.expected) {
      const err = Object.assign(new Error("Upload chunk exceeded declared size."), { status: 413 });
      entry.controller.abort(err);
      entry.stream.abort(err);
      return;
    }
    entry.touch?.();
    await entry.stream.write(Buffer.from(bytes));
  };

  async function handleRequest(msg) {
    const { id, action } = msg;
    if (!Number.isSafeInteger(id) || id <= 0) return;
    if (msg.abort === true) {
      const entry = active.get(id);
      if (entry) {
        const err = Object.assign(new Error("Request aborted."), { status: 499 });
        entry.controller.abort(err);
        entry.stream?.abort(err);
      }
      return;
    }
    if (msg.end === true) {
      const entry = active.get(id);
      if (entry?.stream) {
        if (entry.received !== entry.expected) {
          const err = Object.assign(new Error("Upload chunk ended before declared size."), { status: 400 });
          entry.controller.abort(err);
          entry.stream.abort(err);
        } else {
          void entry.stream.close().catch(() => {});
        }
      }
      return;
    }
    if (typeof action !== "string") return;
    if (!current() || !channel.active) return;
    if (actions && !actions.includes(action)) {
      await sendJson({ id, status: 403, error: "This link does not allow that." });
      return;
    }
    // Never allow a duplicate active request ID to overwrite or fail an in-flight entry.
    if (active.has(id)) return;
    if (active.size >= MAX_CONCURRENT_REQUESTS) {
      await sendJson({ id, ...safeError(fail(429, "Too many concurrent storage requests.")) });
      return;
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([channelAbort.signal, controller.signal]);
    const entry = { controller };
    active.set(id, entry);

    try {
      if (action === "hello") {
        const snap = spaceFiles.storageStatusSnapshot([]);
        await sendJson({
          id,
          ok: true,
          value: { storage: 1, hostId, name, roots: snap.roots, limits: snap.limits },
        });
        return;
      }
      if (action === "hostLoad") {
        if (Object.keys(msg).length !== 2) fail(403, "Invalid hostLoad request.");
        const sample = loadSample(await readHostLoad(signal));
        if (!current() || !channel.active || signal.aborted) return;
        await sendJson({ id, ok: true, value: sample });
        return;
      }
      if (action === "status") {
        const spaces = Array.isArray(msg.spaces) ? msg.spaces.map(resolveRef) : [];
        const value = spaceFiles.storageStatusSnapshot(spaces);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "ensureSpace") {
        if (msg.restore && !backupWriter) fail(403, "Only the Tet home can restore backups.");
        const sp = resolveRef(msg.space);
        const exclusive = msg.exclusive !== false;
        if (exclusive) {
          let exists = false;
          try {
            spaceFiles.resolveSpaceDir(sp, { requireWritable: false });
            exists = true;
          } catch (err) {
            if (err?.status !== 404) throw err;
          }
          if (exists) fail(409, "A folder with this name already exists in the target root.");
        }
        const dir = spaceFiles.ensureSpaceFolder(sp);
        if (!dir) fail(404, "Storage root not found.");
        let missing;
        if (store?.registerSpace ? store.registerSpace(sp) : true) {
          if (msg.restore) missing = spaceFiles.restoreSpace(sp, msg.restore);
          spaceFiles.watchSpace(sp);
        } else if (msg.restore) fail(409, "Cannot register this Space.");
        await sendJson({ id, ok: true, value: { ensured: true, spaceId: sp.id, folderName: sp.folderName, ...(msg.restore && { restored: !missing, missing }) } });
        return;
      }
      if (action === "list") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.list(sp, msg.path ?? "", { recursive: msg.recursive === true });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "stat") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.stat(sp, msg.path, { itemId: msg.itemId ?? null });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "read") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const wantsStream = msg.stream === true || msg.offset !== undefined || msg.length !== undefined;
        if (!wantsStream) {
          const value = spaceFiles.read(sp, msg.path, {
            itemId: msg.itemId ?? null,
            allowHydrate: msg.allowHydrate !== false,
            revisionId: msg.revisionId ?? null,
            asBase64: msg.asBase64 === true,
          });
          await sendJson({ id, ok: true, value });
          return;
        }
        let rangeHeader = null;
        if (msg.offset !== undefined || msg.length !== undefined) {
          const offset = msg.offset ?? 0;
          if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid read offset.");
          if (msg.length !== undefined) {
            if (!Number.isSafeInteger(msg.length) || msg.length < 0) fail(400, "Invalid read length.");
            if (msg.length === 0) {
              const info = spaceFiles.stat(sp, msg.path);
              if (info.kind !== "file") fail(404, "File not found.");
              await sendJson({
                id,
                start: {
                  status: 200, path: info.path, name: info.name, mime: info.mime,
                  revisionId: info.revisionId, start: offset, end: offset, length: 0, totalSize: info.size,
                },
              });
              await sendJson({ id, end: true, bytesSent: 0 });
              return;
            }
            rangeHeader = `bytes=${offset}-${offset + msg.length - 1}`;
          } else {
            rangeHeader = `bytes=${offset}-`;
          }
        }
        const opened = spaceFiles.openRange(sp, msg.path, {
          rangeHeader,
          allowHydrate: msg.allowHydrate !== false,
        });
        try {
          await sendJson({
            id,
            start: {
              status: opened.status,
              path: opened.path,
              name: opened.name,
              mime: opened.mime,
              revisionId: opened.revisionId,
              start: opened.start,
              end: opened.end,
              length: opened.length,
              totalSize: opened.totalSize,
              contentRange: opened.contentRange,
            },
          });
          await sendStream(id, opened.stream, signal);
        } finally {
          opened.stream?.destroy?.();
        }
        return;
      }
      if (action === "write") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = await spaceFiles.write(sp, msg.path, {
          text: msg.text,
          base64: msg.base64,
          baseRevisionId: msg.baseRevisionId ?? null,
        });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "uploadStart") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.startUpload(sp, {
          path: msg.path,
          baseRevisionId: msg.baseRevisionId ?? null,
          size: msg.size ?? null,
          sha256: msg.sha256 ?? null,
        });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "uploadStatus") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.uploadStatus(sp, msg.uploadId);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "backupRoot") {
        if (!backupWriter || !spaceFiles.hasBackupRoot(msg.rootId)) fail(404, "Backup root not configured.");
        await sendJson({ id, ok: true, value: msg.files ? await spaceFiles.backupFiles(msg.rootId) : undefined });
        return;
      }
      // `pruneBackupFiles` also keeps delivered versions. A host that doesn't know it removes nothing.
      if (action === "pruneBackup" || action === "pruneBackupFiles") {
        if (!backupWriter) fail(403, "Only the Tet home can prune backups.");
        const value = await spaceFiles.pruneBackup(msg.rootId, signal);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "backupPoints" || action === "backupPointsRead") {
        if (!backupWriter) fail(403, "Only the Tet home can export backups.");
        const { points } = spaceFiles, ids = { rootId: msg.rootId, libraryRootId: msg.libraryRootId };
        if (!points) fail(404, "Backup root not configured.");
        if (action === "backupPointsRead") {
          const value = await points.read(ids, msg.what, msg.name);
          await sendJson({ id, start: {} });
          await sendStream(id, [JSON.stringify(value)], signal);
          return;
        }
        if (!["settle", "drop", "prune", "adopt"].includes(msg.op)) fail(400, "Unsupported storage action.");
        await sendJson({ id, ok: true, value: await points[msg.op](ids, msg.value) });
        return;
      }
      // Only the Tet home opens, confirms or drops an upload to the library and lets somebody read from it.
      if (["libraryExpect", "libraryStore", "libraryForget", "libraryRemove", "libraryTicket"].includes(action)) {
        if (!backupWriter) fail(403, "Only the Tet home can manage the files library.");
        const { library } = spaceFiles;
        if (!library) fail(404, "The files library is not configured here.");
        const value = action === "libraryExpect" ? await library.expect(msg)
          : action === "libraryStore" ? await library.store(msg.uploadId)
          : action === "libraryForget" ? await library.forget(msg.uploadId)
          : action === "libraryRemove" ? await library.remove(msg.rootId, msg.sha256)
          : await library.ticket(msg.rootId, msg.sha256);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "libraryRead") {
        if (!spaceFiles.library) fail(404, "The files library is not configured here.");
        const { stream, ...start } = await spaceFiles.library.open(msg.ticket, { offset: msg.offset, length: msg.length });
        try {
          await sendJson({ id, start });
          await sendStream(id, stream, signal);
        } finally {
          stream.destroy?.();
        }
        return;
      }
      if (["uploadChunk", "backup", "libraryChunk"].includes(action)) {
        const backup = action === "backup", library = action === "libraryChunk";
        if (backup && !backupWriter) fail(403, "Only the Tet home can export backups.");
        const { uploadId, offset, size } = msg;
        let sp;
        if (!Number.isSafeInteger(size) || size < 0 || (!backup && size > MAX_UPLOAD_CHUNK_BYTES)) {
          fail(413, "Upload chunk size out of bounds.");
        }
        if (library && !spaceFiles.library) fail(404, "The files library is not configured here.");
        if (!backup && !library) {
          sp = resolveRef(msg.space);
          if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid upload offset.");
          const st = spaceFiles.uploadStatus(sp, uploadId);
          if (st.status !== "open") fail(409, "Upload is no longer open.");
          if (st.offset !== offset) {
            throw Object.assign(new Error("Upload offset mismatch."), { status: 409, offset: st.offset });
          }
          if (size === 0) {
            await sendJson({ id, ok: true, value: { uploadId, offset: st.offset, expectedSize: st.expectedSize } });
            return;
          }
        }
        let idleTimer;
        const touch = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            const err = Object.assign(new Error("Upload chunk timed out waiting for data."), { status: 503 });
            controller.abort(err);
            stream.abort(err);
          }, activityTimeoutMs);
        };
        const stream = createBoundedStream(signal, {
          writeTimeoutMs,
          onStall: err => controller.abort(err),
        });
        entry.stream = stream;
        entry.received = 0;
        entry.expected = size;
        entry.touch = touch;
        touch();
        try {
          const appendPromise = backup
            ? spaceFiles.writeBackup(msg.rootId, msg.path, stream.readable, { signal, size, libraryRootId: msg.libraryRootId })
            : library ? spaceFiles.library.append(uploadId, offset, stream.readable, { signal })
            : spaceFiles.appendUploadChunk(sp, uploadId, offset, stream.readable, { signal, maxChunkBytes: MAX_UPLOAD_CHUNK_BYTES });
          appendPromise.catch(() => {});
          await sendJson({ id, ready: true });
          const value = await appendPromise;
          await sendJson({ id, ok: true, value });
        } finally {
          clearTimeout(idleTimer);
        }
        return;
      }
      if (action === "uploadCommit") {
        const sp = resolveRef(msg.space);
        const value = await spaceFiles.commitUpload(sp, msg.uploadId, { sha256: msg.sha256 ?? null });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "uploadAbort") {
        const sp = resolveRef(msg.space);
        const value = await spaceFiles.abortUpload(sp, msg.uploadId);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "links") {
        await sendJson({ id, ok: true, value: spaceFiles.links.list(resolveRef(msg.space)) });
        return;
      }
      if (action === "createLink") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = await spaceFiles.links.create(sp, { path: msg.path, receive: msg.receive, expires: msg.expires });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "withdrawLink") {
        const value = await spaceFiles.links.withdraw(resolveRef(msg.space), msg.link);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "mkdir") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.mkdir(sp, msg.path);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "move") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.move(sp, msg.from, msg.to, { baseRevisionId: msg.baseRevisionId, expectedKind: msg.expectedKind });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "remove") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.remove(sp, msg.path, {
          baseRevisionId: msg.baseRevisionId,
          expectedKind: msg.expectedKind,
          recursive: msg.recursive === true,
        });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "trash") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = await spaceFiles.trash(sp, msg.path, {
          baseRevisionId: msg.baseRevisionId,
          expectedKind: msg.expectedKind,
          operationId: msg.operationId ?? null,
        });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "deletePreview") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = spaceFiles.deletePreview(sp, msg.path, {
          expectedKind: msg.expectedKind,
        });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "deletePermanently") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = await spaceFiles.deletePermanently(sp, msg.path, {
          confirmToken: msg.confirmToken,
          operationId: msg.operationId ?? null,
        });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "deletionStatus") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.deletionStatus(sp, {
          operationId: msg.operationId ?? null,
          path: msg.path,
        });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "deletedTexts") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.listDeletedTexts(sp, {
          cursor: msg.cursor ?? null,
          limit: msg.limit,
        });
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "spaceStats") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.spaceStats(sp);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "cleanupSpace") {
        const sp = resolveRef(msg.space);
        spaceFiles.cleanupSpaceBlobs(sp.id, { deleteRows: true });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value: true });
        return;
      }
      if (action === "undoList") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.listUndo(sp, msg.path);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "undoRead") {
        const sp = resolveRef(msg.space);
        const value = spaceFiles.readUndo(sp, msg.path, msg.revisionId);
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "undoRestore") {
        const sp = resolveRef(msg.space);
        ensureTracked(sp);
        const value = await spaceFiles.restoreUndo(sp, msg.path, msg.revisionId, {
          baseRevisionId: msg.baseRevisionId ?? null,
          ...(msg.toPath !== undefined ? { toPath: msg.toPath } : {}),
        });
        store?.notifyChange?.();
        await sendJson({ id, ok: true, value });
        return;
      }
      if (action === "changes") {
        const list = Array.isArray(msg.spaces) ? msg.spaces.map(resolveRef) : [];
        const since = msg.since ?? 0;
        const limit = msg.limit ?? 200;
        let maxTextBytes = MAX_CHANGES_TEXT_BYTES;
        if (msg.maxTextBytes !== undefined) {
          if (!Number.isSafeInteger(msg.maxTextBytes) || msg.maxTextBytes < 1 || msg.maxTextBytes > MAX_CHANGES_TEXT_BYTES) {
            fail(400, "Invalid maxTextBytes.");
          }
          maxTextBytes = msg.maxTextBytes;
        }
        const byId = new Map();
        for (const sp of list) {
          byId.set(sp.id, sp);
          const alreadyWatched = store?.isWatched?.(sp.id) === true;
          // Full reconcile only on initial sync, explicit reconcile request, or unwatched Spaces
          // (subsequent pages rely on live fs.watch updates rather than re-walking every page).
          if (msg.reconcile === true || since === 0 || !alreadyWatched) {
            try {
              // Confirm the folder exists and register its FK row in storage.sqlite before reconcileSpace inserts files.
              spaceFiles.resolveSpaceDir(sp, { requireWritable: false });
              if (store?.registerSpace ? store.registerSpace(sp) : true) {
                spaceFiles.reconcileSpace(sp);
                spaceFiles.watchSpace(sp);
              }
            } catch {
              // Missing or unmounted Space folder stays out of sync without breaking other Spaces.
            }
          }
        }
        const value = spaceFiles.changesFeed(byId, {
          since,
          limit,
          includeText: msg.includeText !== false,
          maxTextBytes,
        });
        await sendJson({ id, ok: true, value });
        return;
      }
      fail(400, "Unsupported storage action.");
    } catch (err) {
      const replyErr = controller.signal.aborted && controller.signal.reason ? controller.signal.reason : err;
      if (!channelAbort.signal.aborted && replyErr?.status !== 499 && current() && channel.active) {
        await sendJson({ id, ...safeError(replyErr) });
      }
    } finally {
      if (active.get(id) === entry) active.delete(id);
    }
  }

  channel.onmessage = msg => {
    if (!msg || typeof msg !== "object") return;
    void handleRequest(msg);
  };
}

// Client for a 1-hop E2EE Connect channel to a "storage" host.
export function storageClient(channel, {
  activityTimeoutMs = DEFAULT_ACTIVITY_TIMEOUT_MS,
  writeTimeoutMs = STREAM_WRITE_TIMEOUT_MS,
} = {}) {
  const waiting = new Map(); // id -> { fail, onMessage }
  const streams = new Map(); // id -> { fail, onBinary }
  let nextId = 0;
  let closeCode = null;

  function disconnectedError() {
    const revoked = closeCode === 4003;
    return Object.assign(
      new Error(revoked ? "Storage access ended." : "The computer with these files is offline."),
      { status: revoked ? 401 : 503, revoked },
    );
  }

  const prevClose = channel.onclose;
  channel.onclose = code => {
    closeCode = code;
    const err = disconnectedError();
    // Each request removes its own entries. `call` ignores a failure once its entry is gone.
    for (const entry of waiting.values()) entry.fail(err);
    for (const entry of streams.values()) entry.fail(err);
    prevClose?.(code);
  };

  channel.onmessage = msg => {
    if (!msg || typeof msg !== "object") return;
    const handler = waiting.get(msg.id);
    if (handler) handler.onMessage(msg);
  };

  channel.onbinary = async (id, bytes) => {
    const entry = streams.get(id);
    if (!entry) return;
    await entry.onBinary(bytes);
  };

  function call(action, params = {}, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (!channel.active) return reject(disconnectedError());
      const id = ++nextId;
      let timer;
      const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(null, Object.assign(new Error("The computer with these files did not answer in time."), { status: 503 })), activityTimeoutMs);
      };
      function cleanup() {
        clearTimeout(timer);
        waiting.delete(id);
        signal?.removeEventListener("abort", onAbort);
      }
      function finish(value, err) {
        if (!waiting.has(id)) return;
        cleanup();
        if (err) reject(err);
        else resolve(value);
      }
      function onAbort() {
        finish(null, signal.reason ?? Object.assign(new Error("Aborted."), { status: 499 }));
        void channel.send({ id, abort: true }).catch(() => {});
      }
      waiting.set(id, {
        fail: err => finish(null, err),
        onMessage(msg) {
          if (msg.ok) finish(msg.value, null);
          else finish(null, toError(msg));
        },
      });
      resetTimer();
      signal?.addEventListener("abort", onAbort, { once: true });
      channel.send({ id, action, ...params }).catch(() => finish(null, disconnectedError()));
    });
  }

  // Stream a binary file or byte range directly 1-hop without buffering or base64.
  // Slow/paused consumers fail only this stream at writeTimeoutMs (<10s) so the
  // shared Connect channel stays healthy for concurrent requests.
  function readStream(space, path, { offset, length, allowHydrate = true, signal } = {}) {
    return download({ action: "read", space, path, offset, length, stream: true, allowHydrate }, signal);
  }

  function download(request, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (!channel.active) return reject(disconnectedError());
      const id = ++nextId;
      let started = false;
      let queuedBytes = 0;
      let writtenBytes = 0;
      let expectedEndBytes = null;
      let timer;
      const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const err = Object.assign(new Error("Storage download timed out waiting for chunks."), { status: 503 });
          failRequest(err);
          void channel.send({ id, abort: true }).catch(() => {});
        }, activityTimeoutMs);
      };
      function cleanup() {
        clearTimeout(timer);
        waiting.delete(id);
        streams.delete(id);
        signal?.removeEventListener("abort", onAbort);
      }
      function finishStream() {
        cleanup();
        void stream.close().catch(() => {});
      }
      function failRequest(err) {
        cleanup();
        if (!started) {
          stream.abort(err);
          stream.readable.cancel().catch(() => {});
          reject(err);
        } else {
          stream.abort(err);
        }
      }
      function onAbort() {
        const err = signal.reason ?? Object.assign(new Error("Download aborted."), { status: 499 });
        failRequest(err);
        void channel.send({ id, abort: true }).catch(() => {});
      }
      // Register the binary receiver before sending the request so lane-1 frames can never race
      // ahead of lane-0 `start` (or trail behind lane-0 `end`) and drop bytes.
      const stream = createBoundedStream(signal, {
        writeTimeoutMs,
        onStall: () => {
          cleanup();
          void channel.send({ id, abort: true }).catch(() => {});
        },
      });
      streams.set(id, {
        fail: failRequest,
        async onBinary(bytes) {
          resetTimer();
          queuedBytes += bytes.length;
          if (expectedEndBytes !== null && queuedBytes > expectedEndBytes) {
            failRequest(Object.assign(new Error("Storage download exceeded declared size."), { status: 502 }));
            void channel.send({ id, abort: true }).catch(() => {});
            return;
          }
          const ok = await stream.write(Buffer.from(bytes));
          if (!ok) {
            cleanup();
            void channel.send({ id, abort: true }).catch(() => {});
            return;
          }
          writtenBytes += bytes.length;
          if (expectedEndBytes !== null && writtenBytes === expectedEndBytes && started) {
            finishStream();
          }
        },
      });
      waiting.set(id, {
        fail: failRequest,
        onMessage(msg) {
          resetTimer();
          if (msg.start) {
            started = true;
            resolve({ ...msg.start, stream: stream.readable });
            if (expectedEndBytes !== null && writtenBytes === expectedEndBytes) {
              finishStream();
            }
            return;
          }
          if (msg.end) {
            const total = Number.isSafeInteger(msg.bytesSent) && msg.bytesSent >= 0 ? msg.bytesSent : queuedBytes;
            expectedEndBytes = total;
            if (queuedBytes > total) {
              failRequest(Object.assign(new Error("Storage download exceeded declared size."), { status: 502 }));
              return;
            }
            if (writtenBytes === total && started) {
              finishStream();
            }
            return;
          }
          failRequest(toError(msg, "Storage download failed."));
        },
      });
      resetTimer();
      signal?.addEventListener("abort", onAbort, { once: true });
      channel.send({ id, ...request })
        .catch(() => failRequest(disconnectedError()));
    });
  }

  // Upload one chunk over lane-1 binary frames with per-chunk activity timeout and flow control.
  async function uploadChunk(space, uploadId, offset, data, { signal } = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!buf.length) return call("uploadChunk", { space, uploadId, offset, size: 0 }, signal);
    return upload({ action: "uploadChunk", space, uploadId, offset, size: buf.length }, [buf], signal);
  }

  async function upload(request, chunks, signal) {
    signal?.throwIfAborted();
    if (!channel.active) throw disconnectedError();
    const id = ++nextId;
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    // Attach handlers immediately so an early server error or mid-chunk close can never trigger unhandledRejection.
    ready.promise.catch(() => {});
    done.promise.catch(() => {});
    let settled = false;
    let settledError = null;
    let timer;
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const err = Object.assign(new Error("Storage upload timed out waiting for progress."), { status: 503 });
        abortAll(err);
        void channel.send({ id, abort: true }).catch(() => {});
      }, activityTimeoutMs);
    };
    function cleanup() {
      clearTimeout(timer);
      waiting.delete(id);
      signal?.removeEventListener("abort", onAbort);
    }
    function abortAll(err) {
      if (settled) return;
      settled = true;
      settledError = err;
      cleanup();
      ready.reject(err);
      done.reject(err);
    }
    function onAbort() {
      const err = signal.reason ?? Object.assign(new Error("Upload aborted."), { status: 499 });
      abortAll(err);
      void channel.send({ id, abort: true }).catch(() => {});
    }
    waiting.set(id, {
      fail: abortAll,
      onMessage(msg) {
        resetTimer();
        if (msg.ready) {
          ready.resolve();
          return;
        }
        cleanup();
        if (msg.ok) {
          settled = true;
          done.resolve(msg.value);
        } else {
          abortAll(toError(msg, "Upload chunk failed."));
        }
      },
    });
    resetTimer();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await channel.send({ id, ...request }).catch(() => { throw disconnectedError(); });
      await ready.promise;
      for await (const buf of chunks) {
        for (let i = 0; i < buf.length; i += BINARY_PIECE) {
          if (settledError) throw settledError;
          signal?.throwIfAborted();
          if (!channel.active) throw disconnectedError();
          resetTimer();
          await channel.sendBinary(id, buf.subarray(i, i + BINARY_PIECE))
            .catch(() => { throw settledError ?? disconnectedError(); });
          resetTimer();
        }
      }
      if (settled) {
        if (settledError) throw settledError;
        return await done.promise;
      }
      await channel.send({ id, end: true }).catch(() => { throw settledError ?? disconnectedError(); });
      return await done.promise;
    } catch (err) {
      abortAll(err);
      void channel.send({ id, abort: true }).catch(() => {});
      throw err;
    }
  }

  // High-level resumable chunked upload helper (supports resuming an existing uploadId after reconnect).
  async function uploadBuffer(space, { path, bytes, baseRevisionId = null, uploadId = null, chunkSize = 2 * 1024 * 1024, signal, onProgress } = {}) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    let id = uploadId;
    let offset = 0;
    if (id) {
      const st = await call("uploadStatus", { space, uploadId: id }, signal);
      offset = st.offset ?? 0;
    } else {
      const started = await call("uploadStart", { space, path, baseRevisionId, size: buf.length, sha256 }, signal);
      id = started.uploadId;
      offset = started.offset ?? 0;
    }
    while (offset < buf.length) {
      signal?.throwIfAborted();
      const slice = buf.subarray(offset, Math.min(buf.length, offset + chunkSize));
      const res = await uploadChunk(space, id, offset, slice, { signal });
      offset = res.offset;
      onProgress?.({ uploadId: id, offset, total: buf.length });
    }
    return call("uploadCommit", { space, uploadId: id, sha256 }, signal);
  }

  function transport() {
    const now = Date.now();
    const limited = (channel.limitedUntil ?? 0) > now;
    const mode = !channel.active ? "offline"
      : channel.path === "direct" ? "direct"
      : channel.path === "relay" ? "relay"
      : "connecting";
    return { mode, relayLimited: limited, retryAt: limited ? channel.limitedUntil : null };
  }

  return {
    call,
    readStream,
    uploadChunk,
    uploadBuffer,
    backupRoot: (rootId, signal) => call("backupRoot", { rootId }, signal),
    // An older host ignores `files` and answers without a list.
    backupFiles: (rootId, signal) => call("backupRoot", { rootId, files: true }, signal),
    pruneBackup: (rootId, signal) => call("pruneBackupFiles", { rootId }, signal),
    writeBackup: (rootId, path, chunks, { size, signal, libraryRootId }) =>
      upload({ action: "backup", rootId, path, size, ...(libraryRootId !== undefined && { libraryRootId }) }, chunks, signal),
    // The same calls as on the storage host itself.
    points: {
      ...Object.fromEntries(["settle", "drop", "prune", "adopt"].map(op =>
        [op, (ids, value, signal) => call("backupPoints", { ...ids, op, value }, signal)])),
      async read(ids, what, name, signal) {
        const { stream } = await download({ action: "backupPointsRead", ...ids, what, name }, signal);
        return JSON.parse(Buffer.concat(await Array.fromAsync(stream)));
      },
    },
    libraryExpect: (upload, signal) => call("libraryExpect", upload, signal),
    libraryChunk: (uploadId, offset, bytes, signal) => upload({ action: "libraryChunk", uploadId, offset, size: bytes.length }, [bytes], signal),
    libraryStore: (uploadId, signal) => call("libraryStore", { uploadId }, signal),
    libraryForget: (uploadId, signal) => call("libraryForget", { uploadId }, signal),
    libraryRemove: (rootId, sha256, signal) => call("libraryRemove", { rootId, sha256 }, signal),
    libraryTicket: (rootId, sha256, signal) => call("libraryTicket", { rootId, sha256 }, signal),
    libraryRead: (ticket, { offset, length, signal } = {}) => download({ action: "libraryRead", ticket, offset, length }, signal),
    transport,
    hello: signal => call("hello", {}, signal),
    hostLoad: async signal => {
      if (!channel.active) return null;
      const sample = await call("hostLoad", {}, signal);
      return channel.active && !signal?.aborted ? loadSample(sample) : null;
    },
    status: (spaces, signal) => call("status", { spaces }, signal),
    ensureSpace: (space, opts = {}, signal) => call("ensureSpace", { space, ...opts }, signal),
    list: (space, opts = {}, signal) => call("list", { space, ...opts }, signal),
    stat: (space, path, optsOrSignal, maybeSignal) => {
      const hasOpts = optsOrSignal && typeof optsOrSignal === "object" && !("aborted" in optsOrSignal);
      const opts = hasOpts ? optsOrSignal : {};
      const signal = hasOpts ? maybeSignal : optsOrSignal;
      return call("stat", { space, path, ...opts }, signal);
    },
    read: (space, path, opts = {}, signal) => call("read", { space, path, ...opts }, signal),
    write: (space, path, input = {}, signal) => call("write", { space, path, ...input }, signal),
    uploadStart: (space, input = {}, signal) => call("uploadStart", { space, ...input }, signal),
    uploadStatus: (space, uploadId, signal) => call("uploadStatus", { space, uploadId }, signal),
    uploadCommit: (space, uploadId, sha256 = null, signal) => call("uploadCommit", { space, uploadId, sha256 }, signal),
    uploadAbort: (space, uploadId, signal) => call("uploadAbort", { space, uploadId }, signal),
    links: (space, signal) => call("links", { space }, signal),
    createLink: (space, { path, receive, expires } = {}, signal) => call("createLink", { space, path, receive, expires }, signal),
    withdrawLink: (space, link, signal) => call("withdrawLink", { space, link }, signal),
    mkdir: (space, path, signal) => call("mkdir", { space, path }, signal),
    move: (space, from, to, opts = {}, signal) => call("move", { space, from, to, ...opts }, signal),
    remove: (space, path, opts = {}, signal) => call("remove", { space, path, ...opts }, signal),
    trash: (space, path, opts = {}, signal) => call("trash", { space, path, ...opts }, signal),
    deletePreview: (space, path, opts = {}, signal) => call("deletePreview", { space, path, ...opts }, signal),
    deletePermanently: (space, path, opts = {}, signal) => call("deletePermanently", { space, path, ...opts }, signal),
    deletionStatus: (space, opts = {}, signal) => call("deletionStatus", { space, ...opts }, signal),
    deletedTexts: (space, opts = {}, signal) => call("deletedTexts", { space, ...opts }, signal),
    spaceStats: (space, signal) => call("spaceStats", { space }, signal),
    cleanupSpace: (space, signal) => call("cleanupSpace", { space }, signal),
    undoList: (space, path, signal) => call("undoList", { space, path }, signal),
    undoRead: (space, path, revisionId, signal) => call("undoRead", { space, path, revisionId }, signal),
    undoRestore: (space, path, revisionId, opts = {}, signal) => call("undoRestore", { space, path, revisionId, ...opts }, signal),
    changes: (params = {}, signal) => call("changes", params, signal),
  };
}

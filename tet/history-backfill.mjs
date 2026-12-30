// SPDX-License-Identifier: MPL-2.0
// Resumable, permission-checked backfill of active Tet-side historical files into the library
// through `deliveries.call`. Excludes backup sources, reads bytes lazily one file at a time,
// and never scans ~/keep, fetches URLs, or rewrites historical messages.
import { createHash } from "node:crypto";
import { liveRef } from "../shared/seszat.mjs";
import { EMPTY_SHA256 } from "./library-files.mjs";

const CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_RETRY_MS = 30_000;
const STATES = ["imported", "pending", "unavailable", "denied", "deleted"];
const SOURCES = ["archive", "job", "notice"];

const sha256Hex = data => createHash("sha256").update(data).digest("hex");
const safeName = name => (typeof name === "string" ? name.replace(/[/\\\p{Cc}]+/gu, "_").trim().slice(0, 255) : "") || "file";
const safeMime = mime => (typeof mime === "string" && mime.trim() && mime.length <= 255 && !/\p{Cc}/u.test(mime) ? mime.trim() : "application/octet-stream");

export function createHistoryBackfill(db, {
  homeEnvironmentId, lib, deliveries, storage,
  batchSize = DEFAULT_BATCH_SIZE, retryMs = DEFAULT_RETRY_MS, now = Date.now,
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS lib_backfill_items (
    sourceKey TEXT PRIMARY KEY,
    sourceKind TEXT NOT NULL,
    spaceId TEXT,
    storageHostId TEXT,
    state TEXT NOT NULL,
    reason TEXT,
    itemId TEXT,
    revisionId TEXT,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lib_backfill_state ON lib_backfill_items(state)`);

  const sql = db.createTagStore();
  const iso = () => new Date(now()).toISOString();
  const hasTable = name => Boolean(sql.get`SELECT 1 FROM sqlite_master WHERE type='table' AND name=${name}`);
  const spaceRow = id => (id ? lib.spaces().find(row => row.id === id) ?? null : null);

  function recordItem({ sourceKey, sourceKind, spaceId = null, storageHostId = null, state, reason = null, itemId = null, revisionId = null }) {
    sql.run`INSERT INTO lib_backfill_items(sourceKey, sourceKind, spaceId, storageHostId, state, reason, itemId, revisionId, updatedAt)
      VALUES (${sourceKey}, ${sourceKind}, ${spaceId}, ${storageHostId}, ${state}, ${reason}, ${itemId}, ${revisionId}, ${iso()})
      ON CONFLICT(sourceKey) DO UPDATE SET
        sourceKind=excluded.sourceKind, spaceId=excluded.spaceId, storageHostId=excluded.storageHostId,
        state=excluded.state, reason=excluded.reason, itemId=excluded.itemId,
        revisionId=excluded.revisionId, updatedAt=excluded.updatedAt`;
  }

  // Metadata-only discovery (no blob bytes read here). Excludes ref.source='backup' in SQL.
  function scanMetadata() {
    const items = [];

    const archiveRows = sql.all`
      SELECT t.rowid AS tRow, t.key AS threadKey, m.seq, m.id AS messageId, m.position,
        m.body->>'$.post.spaceId' AS postSpaceId,
        file.value AS fileJson, (f.bytes IS NOT NULL) AS hasBytes
      FROM lib_threads t
      JOIN lib_messages m ON m.thread = t.key
      JOIN json_each(m.body, '$.files') AS file
      LEFT JOIN lib_files f ON f.seq = m.seq AND f.id = file.value->>'id'
      WHERE t.info IS NOT NULL AND t.key->>'source' <> 'backup'
      ORDER BY t.rowid ASC, m.position ASC, CAST(file.key AS INTEGER) ASC`;

    for (const row of archiveRows) {
      const ref = JSON.parse(row.threadKey);
      const file = JSON.parse(row.fileJson);
      if (!file?.id) continue;
      const sourceKey = sha256Hex(`archive:${row.threadKey}:${row.messageId}:${file.id}`);
      const environmentId = `${ref.source}:${ref.environmentId}`;
      const attachmentId = `${ref.threadId}:${row.messageId}:${file.id}`;
      const msgRef = { ...ref, messageId: row.messageId };
      const fileRef = { ...msgRef, fileId: file.id };
      const hasChain = typeof file.fileId === "string" && file.fileId.length > 0 && Number.isSafeInteger(file.version) && file.version >= 1;

      items.push({
        sourceKey,
        sourceKind: "archive",
        operationId: "backfill-" + sourceKey.slice(0, 40),
        environmentId,
        threadId: ref.threadId,
        root: null,
        attachmentId,
        name: safeName(file.name),
        mime: safeMime(file.mime),
        missing: file.missing === true || !row.hasBytes,
        chainKey: hasChain ? JSON.stringify(["archive", row.threadKey, file.fileId]) : null,
        chainVersion: hasChain ? file.version : 0,
        resolveAccess() {
          const threadSpace = lib.spaceOf(fileRef);
          if (!threadSpace || lib.fileHidden(environmentId, attachmentId)) return { deleted: true };
          if (row.postSpaceId) return spaceRow(row.postSpaceId) ? { spaceId: row.postSpaceId } : { denied: "access" };
          if (!lib.canReadRestored(threadSpace, msgRef)) return { denied: "access" };
          return spaceRow(threadSpace) ? { spaceId: threadSpace } : { denied: "access" };
        },
        readBytes(spaceId) {
          const readSpace = row.postSpaceId ? lib.spaceOf(fileRef) : spaceId;
          const entry = readSpace && lib.file(readSpace, fileRef);
          return entry && !entry.missing && typeof entry.base64 === "string" ? Buffer.from(entry.base64, "base64") : null;
        },
      });
    }

    if (hasTable("tet_job_files")) {
      const hasMatters = hasTable("tet_matters");
      const hasPosts = hasTable("tet_posts");
      const jobRows = sql.all`
        SELECT rowid, threadId, eventId, id, name, mime, (bytes IS NOT NULL) AS hasBytes
        FROM tet_job_files
        ORDER BY rowid ASC`;

      for (const row of jobRows) {
        const isNotice = typeof row.eventId === "string" && row.eventId.startsWith("integration/");
        const isMatter = typeof row.eventId === "string" && row.eventId.startsWith("matter/");
        const sourceKind = isNotice ? "notice" : "job";
        const sourceKey = sha256Hex(`tet-job:${row.threadId}:${row.eventId}:${row.id}`);
        const rawId = row.id.startsWith("job-") ? row.id.slice(4) : row.id;
        const contactRef = liveRef(homeEnvironmentId, row.threadId);
        const readRowBytes = () => {
          const found = sql.get`SELECT bytes FROM tet_job_files WHERE rowid=${row.rowid}`;
          return found?.bytes ? Buffer.from(found.bytes) : null;
        };

        if (isNotice) {
          const attachmentId = `${row.eventId}:${rawId}`;
          items.push({
            sourceKey,
            sourceKind: "notice",
            operationId: "backfill-" + sourceKey.slice(0, 40),
            environmentId: homeEnvironmentId,
            threadId: row.threadId,
            root: null,
            attachmentId,
            name: safeName(row.name),
            mime: safeMime(row.mime),
            missing: !row.hasBytes,
            chainKey: null,
            chainVersion: 0,
            resolveAccess() {
              if (!lib.spaceOf(contactRef) || lib.fileHidden(homeEnvironmentId, attachmentId) ||
                  (row.id.startsWith("job-") && lib.fileHidden(null, rawId))) return { deleted: true };
              if (!hasPosts) return { denied: "access" };
              const post = sql.get`SELECT spaceId FROM tet_posts WHERE kind='notice' AND threadId=${row.threadId} AND messageId=${row.eventId}`;
              return post && spaceRow(post.spaceId) ? { spaceId: post.spaceId } : { denied: "access" };
            },
            readBytes: readRowBytes,
          });
        } else if (isMatter && hasMatters) {
          const matterId = row.eventId.slice("matter/".length).split("/")[0];
          const matter = sql.get`SELECT data FROM tet_matters WHERE id=${matterId}`;
          let workRef = null;
          try { workRef = matter ? JSON.parse(matter.data)?.work?.ref ?? null : null; } catch { workRef = null; }
          const environmentId = workRef?.environmentId ?? homeEnvironmentId;
          const workerThreadId = workRef?.threadId ?? row.threadId;
          const root = workRef?.environmentId && workRef?.threadId ? JSON.stringify(liveRef(workRef.environmentId, workRef.threadId)) : null;

          items.push({
            sourceKey,
            sourceKind: "job",
            operationId: "backfill-" + sourceKey.slice(0, 40),
            environmentId,
            threadId: workerThreadId,
            root,
            attachmentId: rawId,
            name: safeName(row.name),
            mime: safeMime(row.mime),
            missing: !row.hasBytes,
            chainKey: null,
            chainVersion: 0,
            resolveAccess() {
              if (!lib.spaceOf(contactRef) || lib.fileHidden(environmentId, rawId) ||
                  (row.id.startsWith("job-") && lib.fileHidden(null, rawId))) return { deleted: true };
              const fresh = sql.get`SELECT spaceId, data FROM tet_matters WHERE id=${matterId}`;
              if (!fresh) return { deleted: true };
              let ref = null;
              try { ref = JSON.parse(fresh.data)?.work?.ref ?? null; } catch { ref = null; }
              if (!ref?.environmentId || !ref?.threadId) return { denied: "access" };
              const jobThread = liveRef(ref.environmentId, ref.threadId);
              if (!lib.spaceOf(jobThread)) return { deleted: true };
              if (!spaceRow(fresh.spaceId) || !lib.canRead(fresh.spaceId, jobThread)) return { denied: "access" };
              return { spaceId: fresh.spaceId };
            },
            readBytes: readRowBytes,
          });
        } else {
          items.push({
            sourceKey,
            sourceKind,
            operationId: "backfill-" + sourceKey.slice(0, 40),
            environmentId: homeEnvironmentId,
            threadId: row.threadId,
            root: null,
            attachmentId: null,
            name: safeName(row.name),
            mime: safeMime(row.mime),
            missing: !row.hasBytes,
            chainKey: null,
            chainVersion: 0,
            resolveAccess: () => ({ denied: "access" }),
            readBytes: () => null,
          });
        }
      }
    }

    // Order explicit HTML version chains by ascending version without guessing by name.
    const groups = new Map();
    for (const item of items) {
      if (!item.chainKey) continue;
      if (!groups.has(item.chainKey)) groups.set(item.chainKey, []);
      groups.get(item.chainKey).push(item);
    }
    for (const group of groups.values()) group.sort((a, b) => a.chainVersion - b.chainVersion);
    const ordered = [];
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item.sourceKey)) continue;
      for (const entry of item.chainKey ? groups.get(item.chainKey) : [item]) {
        if (!seen.has(entry.sourceKey)) {
          seen.add(entry.sourceKey);
          ordered.push(entry);
        }
      }
    }
    return ordered;
  }

  async function processItem(item, chainHeads, signal) {
    signal?.throwIfAborted();

    const access = item.resolveAccess();
    if (access.deleted) {
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, state: "deleted", reason: "deleted" });
      return "deleted";
    }
    if (access.denied) {
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, state: "denied", reason: access.denied });
      return "denied";
    }
    const { spaceId } = access;

    // Explicit HTML chain: link only to previous confirmed version in the same Space.
    const prev = item.chainKey ? chainHeads.get(item.chainKey) : null;
    if (prev && prev.spaceId !== spaceId) {
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, state: "denied", reason: "access" });
      return "denied";
    }

    // Lazy single-file byte read after access/deletion checks pass.
    const bytes = item.missing ? null : item.readBytes(spaceId);
    if (!bytes) {
      // If bytes are absent locally (e.g. already delivered by Seszat), check if a confirmed twin exists.
      const twin = item.attachmentId && sql.get`SELECT itemId, revisionId, spaceId FROM lib_deliveries
        WHERE attachmentId=${item.attachmentId} AND key->>0=${item.environmentId} AND state='confirmed' LIMIT 1`;
      if (twin && lib.versions("*", twin.itemId).some(v => v.revisionId === twin.revisionId)) {
        if (item.chainKey) chainHeads.set(item.chainKey, { itemId: twin.itemId, revisionId: twin.revisionId, spaceId: twin.spaceId });
        recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: twin.spaceId, state: "imported", itemId: twin.itemId, revisionId: twin.revisionId });
        return "imported";
      }
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, state: "unavailable", reason: "missing_source" });
      return "unavailable";
    }

    const size = bytes.length;
    const sha256 = size === 0 ? EMPTY_SHA256 : sha256Hex(bytes);
    const { storageHostId } = lib.spaceFiles.effectiveBinding(lib.space(spaceId));
    const overrides = {
      resolve: (_caller, requestedSpace) => {
        const current = item.resolveAccess();
        if (current.deleted || current.denied) return null;
        if (requestedSpace && requestedSpace !== current.spaceId) return null;
        return spaceRow(current.spaceId);
      },
      rootOf: () => item.root,
    };
    const base = { environmentId: item.environmentId, threadId: item.threadId, operationId: item.operationId };

    let answer;
    try {
      answer = await deliveries.call({
        op: "begin", ...base, space: spaceId, name: item.name, mime: item.mime, size, sha256,
        itemId: prev?.itemId ?? null, baseRevisionId: prev?.revisionId ?? null, attachmentId: item.attachmentId,
      }, overrides);

      for (let round = 0; answer.state === "pending" && answer.upload && round < 3; round++) {
        let { offset } = answer.upload;
        const { uploadId, hostId, home: viaHome } = answer.upload;
        while (offset < size) {
          signal?.throwIfAborted();
          const chunk = bytes.subarray(offset, Math.min(size, offset + CHUNK_BYTES));
          const step = viaHome
            ? await deliveries.call({ op: "chunk", ...base, offset, base64: chunk.toString("base64") }, overrides)
            : await storage.call(hostId, client => client.libraryChunk(uploadId, offset, chunk, signal));
          if (step?.state === "pending" && step.reason) { answer = step; break; }
          offset = step.offset;
        }
        if (answer.reason) break;
        signal?.throwIfAborted();
        answer = await deliveries.call({ op: "commit", ...base }, overrides);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error?.code === "storage_full" ? "storage_full" : "storage_offline";
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, storageHostId, state: "pending", reason });
      return "pending";
    }

    if (answer.state === "confirmed") {
      const { itemId, revisionId, spaceId: confirmedSpace } = answer.fileRef;
      if (item.chainKey) chainHeads.set(item.chainKey, { itemId, revisionId, spaceId: confirmedSpace });
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: confirmedSpace, state: "imported", itemId, revisionId });
      return "imported";
    }
    if (answer.state === "pending") {
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, storageHostId, state: "pending", reason: answer.reason ?? "storage_offline" });
      return "pending";
    }
    // Distinguish deletion from access denial cleanly.
    const recheck = item.resolveAccess();
    if (answer.reason === "deleted" || answer.reason === "cancelled" || recheck.deleted) {
      recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, state: "deleted", reason: "deleted" });
      return "deleted";
    }
    recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: null, state: "denied", reason: answer.reason ?? "access" });
    return "denied";
  }

  let running = false, paused = false, closed = false, active = null, stopController = null, retryTimer = null;

  function scheduleRetry() {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; if (!closed) wake(); }, retryMs);
    retryTimer.unref?.();
  }

  async function runOnce({ signal, maxItems = Infinity } = {}) {
    if (closed) return status("*");
    const candidates = scanMetadata();
    if (candidates.length) {
      const stamp = iso();
      lib.atomic(() => {
        for (const item of candidates) {
          sql.run`INSERT OR IGNORE INTO lib_backfill_items(sourceKey, sourceKind, spaceId, storageHostId, state, reason, itemId, revisionId, updatedAt)
            VALUES (${item.sourceKey}, ${item.sourceKind}, NULL, NULL, 'pending', 'queued', NULL, NULL, ${stamp})`;
        }
      });
    }

    const chainHeads = new Map();
    let processed = 0;
    let hasPending = false;

    for (const item of candidates) {
      signal?.throwIfAborted();
      if (processed >= maxItems) { hasPending = true; break; }
      const existing = sql.get`SELECT state, itemId, revisionId, spaceId FROM lib_backfill_items WHERE sourceKey=${item.sourceKey}`;
      if (existing?.state === "deleted") continue;
      if (existing?.state === "imported") {
        if (!lib.versions("*", existing.itemId).some(v => v.revisionId === existing.revisionId)) {
          recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: existing.spaceId, state: "deleted", reason: "deleted" });
          continue;
        }
        if (item.chainKey) chainHeads.set(item.chainKey, { itemId: existing.itemId, revisionId: existing.revisionId, spaceId: existing.spaceId });
        continue;
      }

      const result = await processItem(item, chainHeads, signal);
      processed++;
      if (result === "pending") hasPending = true;
      if (processed % batchSize === 0 && processed < maxItems) await new Promise(resolve => setImmediate(resolve));
    }

    paused = hasPending;
    return status("*");
  }

  function start() {
    if (closed || running) return active;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    running = true;
    paused = false;
    stopController = new AbortController();
    const { signal } = stopController;
    active = runOnce({ signal })
      .then(() => { if (paused && !closed) scheduleRetry(); })
      .catch(() => { if (!signal.aborted && !closed) { paused = true; scheduleRetry(); } })
      .finally(() => { running = false; stopController = null; });
    return active;
  }

  function wake() { if (!closed && !running) void start(); }
  function interrupt() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } stopController?.abort(); }
  async function close() { closed = true; interrupt(); await active?.catch(() => {}); }

  const emptyCounts = () => ({ total: 0, imported: 0, pending: 0, unavailable: 0, denied: 0, deleted: 0 });

  function status(reader = "*") {
    const rows = reader === "*"
      ? sql.all`SELECT sourceKind, state, storageHostId, count(*) AS n FROM lib_backfill_items GROUP BY sourceKind, state, storageHostId`
      : sql.all`SELECT sourceKind, state, storageHostId, count(*) AS n FROM lib_backfill_items
          WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${reader})
          GROUP BY sourceKind, state, storageHostId`;

    const counts = emptyCounts();
    const sources = Object.fromEntries(SOURCES.map(kind => [kind, emptyCounts()]));
    const waitingHosts = new Set();
    for (const row of rows) {
      const n = Number(row.n);
      if (!STATES.includes(row.state)) continue;
      counts[row.state] += n;
      counts.total += n;
      if (sources[row.sourceKind]) {
        sources[row.sourceKind][row.state] += n;
        sources[row.sourceKind].total += n;
      }
      if (row.state === "pending" && row.storageHostId) waitingHosts.add(row.storageHostId);
    }

    const deliveryRows = reader === "*"
      ? sql.all`SELECT state, count(*) AS n FROM lib_deliveries WHERE state IN ('confirmed','pending') GROUP BY state`
      : sql.all`SELECT state, count(*) AS n FROM lib_deliveries WHERE state IN ('confirmed','pending')
          AND spaceId IN (SELECT source FROM lib_access WHERE reader=${reader}) GROUP BY state`;
    const deliveriesCount = { confirmed: 0, pending: 0 };
    for (const row of deliveryRows) {
      if (row.state === "confirmed" || row.state === "pending") deliveriesCount[row.state] = Number(row.n);
    }

    const state = running ? "running" : (counts.pending > 0 || paused) ? "paused" : counts.total > 0 ? "complete" : "idle";
    return { enabled: true, state, counts, sources, deliveries: deliveriesCount, waitingHosts: [...waitingHosts].sort() };
  }

  return { start, wake, runOnce, interrupt, close, status };
}

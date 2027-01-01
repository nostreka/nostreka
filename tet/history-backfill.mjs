// SPDX-License-Identifier: MPL-2.0
// Resumable, permission-checked backfill of active Tet-side historical files into the library
// through `deliveries.call`. Excludes backup sources, reads bytes lazily one file at a time,
// and never scans ~/keep, fetches URLs, or rewrites historical messages.
import { createHash } from "node:crypto";
import { liveRef } from "../shared/seszat.mjs";
import { archiveAttachment, jobSourceKey } from "./history-ids.mjs";
import { EMPTY_SHA256 } from "./library-files.mjs";

const CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_RETRY_MS = 30_000;
const MAX_TIME_READS = 3;
const STATES = ["imported", "pending", "unavailable", "denied", "deleted"];
const SOURCES = ["archive", "job", "notice"];

const sha256Hex = data => createHash("sha256").update(data).digest("hex");
const safeName = name => (typeof name === "string" ? name.replace(/[/\\\p{Cc}]+/gu, "_").trim().slice(0, 255) : "") || "file";
const safeMime = mime => (typeof mime === "string" && mime.trim() && mime.length <= 255 && !/\p{Cc}/u.test(mime) ? mime.trim() : "application/octet-stream");

export function createHistoryBackfill(db, {
  homeEnvironmentId, lib, deliveries, storage,
  batchSize = DEFAULT_BATCH_SIZE, retryMs = DEFAULT_RETRY_MS, now = Date.now, changed, eventTimes,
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
      SELECT t.key AS threadKey, m.seq, m.id AS messageId,
        m.body->>'$.post.spaceId' AS postSpaceId, m.body->>'$.createdAt' AS createdAt,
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
      const msgRef = { ...ref, messageId: row.messageId };
      const fileRef = { ...msgRef, fileId: file.id };
      const { environmentId, attachmentId } = archiveAttachment(fileRef);
      const sourceKey = attachmentId;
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
        createdAt: row.createdAt,
        missing: file.missing === true || !row.hasBytes,
        chainKey: hasChain ? JSON.stringify(["archive", row.threadKey, file.fileId]) : null,
        chainVersion: hasChain ? file.version : 0,
        resolveAccess() {
          const threadSpace = lib.spaceOf(fileRef);
          if (!threadSpace || lib.fileHidden(environmentId, attachmentId)) return { deleted: true };
          const message = sql.get`SELECT body->>'$.post.spaceId' post FROM lib_messages WHERE seq=${row.seq} AND thread=${row.threadKey} AND id=${row.messageId}`;
          if (!message) return { deleted: true };
          if (message.post !== row.postSpaceId) return { denied: "access" };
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

    // A worker copy keeps its original attachment identity. An integration can reuse
    // an image ID on every notice, so only the notice plus ID identifies that copy.
    for (const row of sql.all`SELECT threadId,eventId,id,name,mime,version,bytes IS NOT NULL hasBytes,publication
      FROM tet_job_files LEFT JOIN tet_job_publications USING(threadId,eventId,id) ORDER BY tet_job_files.rowid`) {
      const { threadId, eventId, id } = row;
      const meta = JSON.parse(row.publication);
      if (meta?.delivery || meta?.fileRef?.delivery === "confirmed") continue;
      const notice = eventId.startsWith("integration/");
      const matterId = /^matter\/([^/]+)\//.exec(eventId)?.[1];
      const matter = () => matterId && sql.get`SELECT spaceId, data->>'$.work.ref.environmentId' environmentId,
        data->>'$.work.ref.threadId' threadId FROM tet_matters WHERE id=${matterId}`;
      const work = matter();
      // The conversation shows a result under the time its run was published. Runs from before that was kept have none.
      const published = matterId && sql.get`SELECT run.value->>'publishedAt' at FROM tet_matters m, json_each(m.data, '$.runs') run
        WHERE m.id=${matterId} AND run.value->>'runId'=${eventId.slice(`matter/${matterId}/`.length)}`?.at;
      const rawId = id.replace(/^job-/, "");
      const contact = liveRef(homeEnvironmentId, threadId);
      const environmentId = work?.environmentId ?? homeEnvironmentId;
      const sourceKey = jobSourceKey(threadId, eventId, id);
      const operationId = "backfill-" + sourceKey.slice(0, 40);
      const attachmentId = notice ? sourceKey : rawId;
      const root = work?.threadId && work.environmentId ? liveRef(work.environmentId, work.threadId) : null;
      const exists = () => sql.get`SELECT 1 FROM tet_job_files WHERE threadId=${threadId} AND eventId=${eventId} AND id=${id}`;
      items.push({
        sourceKey, sourceKind: notice ? "notice" : "job", environmentId, attachmentId,
        ...(notice && { event: { threadId, eventId } }), ...(published && { createdAt: new Date(published).toISOString() }),
        operationId,
        threadId: work?.threadId ?? threadId, root: root && JSON.stringify(root),
        name: safeName(row.name), mime: safeMime(row.mime), missing: !row.hasBytes,
        // Only a proven first version may start a document here. Legacy copies
        // without a number can be revisions of files never forwarded to Tet.
        needsWorker: !notice && (meta?.version ?? row.version) !== 1,
        resolveAccess() {
          if (!exists()) return { deleted: true };
          if (lib.fileHidden(environmentId, attachmentId) || lib.fileHidden(null, rawId)) {
            // Only the original worker upload may finish into the trash. Other copies stay hidden.
            if (!root || !sql.get`SELECT 1 FROM lib_deliveries WHERE key=${JSON.stringify([environmentId, operationId])}
              AND threadId=${root.threadId} AND attachmentId=${attachmentId} AND state='pending' AND input->>'trashOnArrival'=1`)
              return { deleted: true };
          }
          if (!lib.spaceOf(contact)) return { denied: "access" };
          if (notice) {
            const post = sql.get`SELECT spaceId FROM tet_posts WHERE kind='notice' AND threadId=${threadId} AND messageId=${eventId}`;
            return post && spaceRow(post.spaceId) ? { spaceId: post.spaceId } : { denied: "access" };
          }
          const fresh = matter();
          if (!root || fresh?.environmentId !== environmentId || fresh.threadId !== root.threadId ||
              !spaceRow(fresh.spaceId) || !lib.canRead(fresh.spaceId, root)) return { denied: "access" };
          return { spaceId: fresh.spaceId };
        },
        readBytes() {
          const found = sql.get`SELECT bytes FROM tet_job_files WHERE threadId=${threadId} AND eventId=${eventId} AND id=${id}`;
          return found?.bytes && Buffer.from(found.bytes);
        },
      });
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
    const bytes = item.missing || item.needsWorker ? null : item.readBytes(spaceId);
    if (!bytes) {
      // If bytes are absent locally (e.g. already delivered by Seszat), check if a confirmed twin exists.
      const twin = item.attachmentId && sql.get`SELECT itemId, revisionId, spaceId FROM lib_deliveries
        WHERE attachmentId=${item.attachmentId} AND key->>0=${item.environmentId} AND state='confirmed' LIMIT 1`;
      if (twin && twin.spaceId === spaceId && lib.versions("*", twin.itemId).some(v => v.revisionId === twin.revisionId)) {
        if (item.chainKey) chainHeads.set(item.chainKey, { itemId: twin.itemId, revisionId: twin.revisionId, spaceId: twin.spaceId });
        recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: twin.spaceId, state: "imported", itemId: twin.itemId, revisionId: twin.revisionId });
        return "imported";
      }
      if (item.needsWorker) {
        recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId, state: "pending", reason: "waiting_for_worker" });
        return "pending";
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

  let running = false, paused = false, datesMissing = false, closed = false, active = null, stopController = null, retryTimer = null;

  function scheduleRetry() {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; if (!closed) wake(); }, retryMs);
    retryTimer.unref?.();
  }

  // A notice's image carries no time, only the message that posted it does. A version as old as its delivery still
  // has the day of the import. `eventTimes` answers null while that conversation is out of reach.
  const timesRead = new Map(); // threadId -> failed reads, or the events that were looked up
  async function dateEvents(candidates, signal) {
    const undated = candidates.flatMap(({ event, sourceKey }) => {
      const read = event && timesRead.get(event.threadId);
      if (!event || read >= MAX_TIME_READS || read?.has?.(event.eventId)) return [];
      const row = sql.get`SELECT b.revisionId FROM lib_backfill_items b JOIN lib_revisions r USING(revisionId)
        WHERE b.sourceKey=${sourceKey} AND b.state='imported'
          AND r.data->>'createdAt' >= (SELECT min(createdAt) FROM lib_deliveries WHERE revisionId=b.revisionId)`;
      return row ? [{ ...event, revisionId: row.revisionId }] : [];
    });
    let again = false;
    for (const [threadId, files] of Map.groupBy(undated, file => file.threadId)) {
      let times;
      try { times = await eventTimes(threadId, signal); } catch {
        signal?.throwIfAborted();
        const read = timesRead.get(threadId), failures = typeof read === "number" ? read + 1 : 1;
        timesRead.set(threadId, failures);
        again ||= failures < MAX_TIME_READS;
        continue;
      }
      if (!times) { again = true; continue; }
      const read = timesRead.get(threadId);
      timesRead.set(threadId, new Set([...read instanceof Set ? read : [], ...files.map(file => file.eventId)]));
      const dated = lib.atomic(() => files.filter(({ eventId, revisionId }) => lib.describe(revisionId, { createdAt: times.get(eventId) })));
      if (dated.length) changed?.();
    }
    return again;
  }

  async function runOnce({ signal, maxItems = Infinity } = {}) {
    if (closed) return status("*");
    const candidates = scanMetadata();
    // A source removed between passes cannot leave a permanent pending count.
    if (candidates.length || sql.get`SELECT 1 FROM lib_backfill_items WHERE state='pending' LIMIT 1`) {
      const stamp = iso();
      lib.atomic(() => {
        sql.run`UPDATE lib_backfill_items SET state='deleted',reason='deleted',updatedAt=${stamp}
          WHERE state='pending' AND sourceKey NOT IN (SELECT value FROM json_each(${JSON.stringify(candidates.map(item => item.sourceKey))}))`;
        for (const item of candidates) {
          sql.run`INSERT OR IGNORE INTO lib_backfill_items(sourceKey, sourceKind, spaceId, storageHostId, state, reason, itemId, revisionId, updatedAt)
            VALUES (${item.sourceKey}, ${item.sourceKind}, NULL, NULL, 'pending', 'queued', NULL, NULL, ${stamp})`;
        }
      });
    }

    const chainHeads = new Map();
    const waiting = new Set();
    const dates = new Map(); // revisionId -> when its message was written
    let processed = 0;
    let hasPending = false;

    for (const item of candidates) {
      signal?.throwIfAborted();
      if (processed >= maxItems) { hasPending = true; break; }
      const existing = sql.get`SELECT state, itemId, revisionId, spaceId FROM lib_backfill_items WHERE sourceKey=${item.sourceKey}`;
      if (existing?.state === "deleted") continue;
      if (existing?.state === "imported") {
        // A correction may have moved this revision to a different document.
        const version = lib.version("*", existing.itemId, existing.revisionId);
        if (!version) {
          recordItem({ sourceKey: item.sourceKey, sourceKind: item.sourceKind, spaceId: existing.spaceId, state: "deleted", reason: "deleted" });
          continue;
        }
        if (item.chainKey) chainHeads.set(item.chainKey, { itemId: version.id, revisionId: version.revisionId, spaceId: version.spaceId });
        if (Date.parse(item.createdAt) < Date.parse(version.createdAt)) dates.set(version.revisionId, item.createdAt);
        continue;
      }

      if (item.chainKey && waiting.has(item.chainKey)) continue;
      const result = await processItem(item, chainHeads, signal);
      if (item.chainKey && result === "pending") waiting.add(item.chainKey);
      processed++;
      if (result === "imported" && item.createdAt) {
        const { revisionId } = sql.get`SELECT revisionId FROM lib_backfill_items WHERE sourceKey=${item.sourceKey}`;
        if (lib.describe(revisionId, { createdAt: item.createdAt })) changed?.();
      }
      if (result === "pending") hasPending = true;
      if (processed % batchSize === 0 && processed < maxItems) await new Promise(resolve => setImmediate(resolve));
    }

    // Files imported by an earlier version have the day of the import. One transaction corrects them all.
    if (dates.size) {
      lib.atomic(() => { for (const [revisionId, createdAt] of dates) lib.describe(revisionId, { createdAt }); });
      changed?.();
    }

    // A withdrawn copy must not hold the attachment against the worker's own
    // delivery. Keep its upload for the normal sweep under a separate key so
    // restored access can retry the original operation, even while storage is away.
    const retired = sql.run`UPDATE lib_deliveries SET state='cancelled', key=json_array(key->>0, 'retired-' || uploadId)
      WHERE state='pending' AND key->>1 IN (
        SELECT 'backfill-' || substr(sourceKey, 1, 40) FROM lib_backfill_items
        WHERE state IN ('deleted','denied','unavailable') OR reason='waiting_for_worker'
      )`;
    if (retired.changes) await deliveries.sweep();

    datesMissing = !!eventTimes && await dateEvents(candidates, signal);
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
      .then(() => { if ((paused || datesMissing) && !closed) scheduleRetry(); })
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

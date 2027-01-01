// SPDX-License-Identifier: MPL-2.0
// Turns bytes captured on a computer into a numbered version of a document. The computer keeps its copy until the
// answer here is `confirmed`. Everything before that is `pending`, whatever has already arrived in storage.
import { createHash, randomBytes } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { createFileCopies } from "./file-copies.mjs";
import { createFileHistory } from "./file-history.mjs";
import { EMPTY_SHA256 } from "./library-files.mjs";
import { createLibraryTrash } from "./library-trash.mjs";
import { MAX_INLINE_READ_BYTES, sanitizeFileName } from "./space-files.mjs";

const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
// The name an earlier Seszat gave every page whose title its version index did not have.
const UNTITLED_PAGE = "HTML.html";
const text = (value, max) => typeof value === "string" && value.trim() && value.length <= max && !/\p{Cc}/u.test(value);
const optional = value => value === undefined || value === null || text(value, 128);

// `resolve(caller, space)` finds the Space the calling conversation means, by ID or name, among those it may use. It
// also answers for a deleted conversation, whose files stay. `rootOf(caller)` names the main conversation, if known,
// and `gone(caller)` tells that the conversation was deleted.
export function createDeliveries(db, { rootId, lib, storage, resolve, rootOf = () => null, gone = () => false, changed }) {
  db.exec(`CREATE TABLE IF NOT EXISTS lib_deliveries (
    key TEXT PRIMARY KEY, threadId TEXT, uploadId TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, input TEXT NOT NULL,
    spaceId TEXT NOT NULL, hostId TEXT NOT NULL, rootId TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    itemId TEXT, revisionId TEXT, version INTEGER, createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lib_delivery_failures (
      key TEXT PRIMARY KEY, threadId TEXT NOT NULL, spaceId TEXT NOT NULL, reason TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS lib_delivery_items ON lib_deliveries(itemId) WHERE itemId IS NOT NULL`);
  const columns = new Set(db.prepare("PRAGMA table_info(lib_deliveries)").all().map(column => column.name));
  for (const name of ["root", "attachmentId"]) if (!columns.has(name)) db.exec(`ALTER TABLE lib_deliveries ADD COLUMN ${name} TEXT`);
  db.exec(`CREATE INDEX IF NOT EXISTS lib_delivery_roots ON lib_deliveries(root) WHERE root IS NOT NULL;
    CREATE INDEX IF NOT EXISTS lib_delivery_attachments ON lib_deliveries(attachmentId) WHERE attachmentId IS NOT NULL`);
  const sql = db.createTagStore();
  const local = hostId => lib.spaceFiles.isLocalHost(hostId);

  // The storage host answers alike whether it is this computer or another one.
  async function onStorage(hostId, run) {
    const { library } = lib.spaceFiles;
    if (!local(hostId)) return storage.call(hostId, run);
    if (!library) fail(503, "The files library is not configured on this computer.");
    return run({ libraryExpect: library.expect, libraryStore: library.store, libraryForget: library.forget, libraryRemove: library.remove, libraryTicket: library.ticket,
      libraryChunk: (uploadId, offset, bytes) => library.append(uploadId, offset, [bytes]),
      libraryRead: (ticket, range) => library.open(ticket, range) });
  }

  const trash = createLibraryTrash(db, { lib, onStorage });
  const history = createFileHistory(db, { lib });
  const copies = createFileCopies(db, { lib, storage, onStorage, history, rootId });

  // A storage host that needs an update or lost the upload is an outage. The computer keeps its copy and asks again.
  // A full disk is an answer, because the way back to the computer carries no error codes.
  const delivered = (hostId, run) => Promise.resolve(onStorage(hostId, run)).catch(error => {
    if (error.code === "storage_full") return { full: { state: "pending", reason: "storage_full", message: error.message } };
    if (![400, 403, 404].includes(error.status)) throw error;
    fail(503, "Storage cannot take this file yet.");
  });

  function keyOf({ environmentId, operationId }) {
    if (!text(environmentId, 256)) fail(403, "Conversation unavailable.");
    if (typeof operationId !== "string" || !/^[\w-]{8,128}$/.test(operationId)) fail(400, "Invalid operation ID.");
    return JSON.stringify([environmentId, operationId]);
  }

  const find = key => sql.get`SELECT * FROM lib_deliveries WHERE key=${key}`;
  const failed = (reason, message, extra) => ({ state: "failed", reason, message, ...extra });

  // Access is asked again at every step. A lost one is an answer the computer can show, not an outage.
  function choose(caller, space) {
    try { return (caller.resolve ?? resolve)(caller, space); } catch (error) {
      if ([403, 404].includes(error.status)) return null;
      throw error;
    }
  }
  // A visible Space can be named like the ID of a hidden one. A stored ID means only that very Space.
  const reach = (caller, id) => choose(caller, id)?.id === id;
  const noAccess = () => failed("access", "This conversation can no longer save files there.");

  // The document an update starts from, or why it cannot. Its Space comes from the document, which can have moved.
  function target(caller, { itemId, baseRevisionId }, spaceId) {
    if (!itemId) return reach(caller, spaceId) ? { spaceId } : { refused: noAccess() };
    // A change follows the version it started from, also when a correction filed that one elsewhere.
    const id = lib.itemOf(itemId, baseRevisionId), [current] = lib.versions("*", id);
    // Nobody is left to decide about a change that a deleted conversation made to a deleted document.
    if (!current && trash.find(id) && gone(caller)) return { refused: failed("deleted", "This document was deleted.") };
    if (!current || !reach(caller, current.spaceId)) return { refused: failed("missing", "This document is not available here.") };
    if (!current.stored) return { refused: failed("unsupported", "Save this as a new document.") };
    if (current.revisionId !== baseRevisionId) {
      return { refused: failed("conflict", "This document has a newer version.", { ...(id !== itemId && { itemId: id }), currentRevisionId: current.revisionId }) };
    }
    return { spaceId: current.spaceId, current };
  }

  // A repeated request answers with its own version, also after newer ones, and never brings a deleted one back.
  function confirmed(row, caller) {
    const entry = lib.versions("*", row.itemId).find(version => version.revisionId === row.revisionId);
    if (!entry) return failed("deleted", "This version was deleted.");
    if (!reach(caller, entry.spaceId)) return noAccess();
    const { name, mime, size, sha256, version, createdAt } = entry;
    const ref = lib.reference(entry);
    let projectId = null;
    if (row.root) {
      try {
        const rootRef = JSON.parse(row.root);
        const assigned = lib.projectOf?.(rootRef);
        if (assigned && lib.space(assigned).parentId === entry.spaceId) projectId = assigned;
      } catch { /* ignore */ }
    }
    return { state: "confirmed", ...ref, ...(projectId && { fileRef: { ...ref.fileRef, projectId } }), version, name, mime, size, sha256, createdAt };
  }

  function settled(row, caller) {
    if (row.state === "confirmed") return confirmed(row, caller);
    if (row.state !== "pending") return failed("cancelled", "This delivery was cancelled.");
  }

  // A deleted attachment is hidden immediately. Only its original upload can finish into the trash.
  const toTrash = row => row && JSON.parse(row.input).trashOnArrival;
  const hidden = (environmentId, attachmentId, row) => attachmentId && lib.fileHidden(environmentId, attachmentId) && !toTrash(row);

  const otherDelivery = (environmentId, attachmentId, key) =>
    sql.get`SELECT * FROM lib_deliveries WHERE attachmentId=${attachmentId} AND key->>0=${environmentId} AND key<>${key}
      AND state IN ('pending','confirmed') ORDER BY state LIMIT 1`;

  // A selected revision may no longer be the head. Bind the operation to it only after
  // checking both access and the bytes the conversation actually sent.
  function reuse(caller, p) {
    const key = keyOf(p);
    const { reuseItemId: id, reuseRevisionId: revisionId, sha256, size, attachmentId = null } = p;
    if (attachmentId !== null && !text(attachmentId, 255)) fail(400, "Invalid attachment.");
    if (!text(id, 128) || !text(revisionId, 128) || p.itemId || p.baseRevisionId) fail(400, "Invalid revision.");
    const digest = createHash("sha256").update(JSON.stringify(["reuse", id, revisionId, sha256, size])).digest("hex");
    const row = find(key);
    if (row) {
      if (row.threadId !== caller.threadId || (row.digest && row.digest !== digest))
        return failed("reused", "This operation ID was already used for something else.");
      return settled(row, caller);
    }
    if (attachmentId && lib.fileHidden(caller.environmentId, attachmentId)) return failed("deleted", "This file was deleted.");
    const twin = attachmentId && otherDelivery(caller.environmentId, attachmentId, key);
    if (twin && (twin.itemId !== lib.itemOf(id, revisionId) || twin.revisionId !== revisionId))
      return failed("reused", "This attachment is already bound to another delivery.");
    const space = choose(caller, p.space);
    if (!space) return noAccess();
    const entry = lib.version(space.id, id, revisionId);
    if (!entry?.stored || entry.spaceId !== space.id || entry.sha256 !== sha256 || entry.size !== size)
      return failed("missing", "This file does not match an available version here.");
    return recordVersion(caller, key, digest, attachmentId, entry);
  }

  // An existing version still needs a receipt for this operation. The attachment and
  // its source conversation count when the person later chooses what to delete.
  function recordVersion(caller, key, digest, attachmentId, entry) {
    const { hostId, rootId } = entry.stored;
    const input = JSON.stringify({ sha256: entry.sha256, size: entry.size });
    sql.run`INSERT INTO lib_deliveries(key, root, attachmentId, threadId, uploadId, digest, input, spaceId, hostId, rootId, state, createdAt, itemId, revisionId, version)
      VALUES (${key}, ${(caller.rootOf ?? rootOf)(caller)}, ${attachmentId}, ${caller.threadId}, ${randomBytes(32).toString("base64url")}, ${digest}, ${input},
        ${entry.spaceId}, ${hostId}, ${rootId}, 'confirmed', ${new Date().toISOString()}, ${entry.id}, ${entry.revisionId}, ${entry.version})`;
    return confirmed(find(key), caller);
  }

  async function begin(caller, p) {
    const key = keyOf(p);
    const { space, name, mime, size, sha256, itemId = null, baseRevisionId = null, attachmentId = null } = p;
    if (!text(name, 255) || /[/\\]/.test(name) || !text(mime, 255) || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || (size === 0 && sha256 !== EMPTY_SHA256) || ![itemId, baseRevisionId].every(optional) || !(attachmentId === null || text(attachmentId, 255)) ||
        (space !== undefined && space !== null && !text(space, 255))) fail(400, "Invalid delivery.");
    if (!itemId !== !baseRevisionId) fail(400, "Name both the document and the version you changed, or neither for a new document.");
    const input = { name, mime, size, sha256, itemId, baseRevisionId };
    const digest = createHash("sha256").update(JSON.stringify([space ?? null, input])).digest("hex");
    let row = find(key);
    if (row && (row.threadId !== caller.threadId || (["pending", "confirmed"].includes(row.state) && row.digest !== digest))) {
      return failed("reused", "This operation ID was already used for something else.");
    }
    const done = row && settled(row, caller);
    if (done) return done;
    if (attachmentId !== null) {
      if (hidden(p.environmentId, attachmentId, row)) return failed("deleted", "This file was deleted.");
      // One attachment is one document, whichever way it was handed over first.
      const twin = otherDelivery(caller.environmentId, attachmentId, key);
      if (twin?.state === "confirmed") {
        const receipt = confirmed(twin, caller);
        if (receipt.state !== "confirmed") return receipt;
        if (receipt.sha256 !== sha256 || receipt.size !== size) return failed("reused", "This attachment has different content.");
        return recordVersion(caller, key, digest, attachmentId, lib.item(receipt.fileRef.spaceId, twin.itemId, twin.revisionId));
      }
      if (twin) fail(503, "This file is already on its way.");
    }
    const chosen = row ? { id: row.spaceId } : choose(caller, space);
    if (!chosen) return noAccess();
    const { refused, spaceId } = target(caller, input, chosen.id);
    if (refused) return refused;
    if (!row) {
      const { storageHostId } = lib.spaceFiles.effectiveBinding(lib.space(spaceId));
      sql.run`INSERT INTO lib_deliveries(key, root, attachmentId, threadId, uploadId, digest, input, spaceId, hostId, rootId, createdAt)
        VALUES (${key}, ${(caller.rootOf ?? rootOf)(caller)}, ${attachmentId}, ${caller.threadId}, ${randomBytes(32).toString("base64url")}, ${digest}, ${JSON.stringify(input)}, ${spaceId}, ${storageHostId}, ${rootId}, ${new Date().toISOString()})`;
      row = find(key);
    }
    const { uploadId, hostId } = row;
    const { offset, full } = await delivered(hostId, client => client.libraryExpect({ rootId: row.rootId, uploadId, sha256, size }));
    if (full) return full;
    return { state: "pending", upload: { uploadId, offset, ...(local(hostId) ? { home: true } : { hostId }) } };
  }

  // An operation belongs to the conversation that began it. To any other one it does not exist.
  function mine(caller, p) {
    const row = find(keyOf(p));
    if (row?.threadId !== caller.threadId) fail(404, "Delivery not found.");
    return row;
  }

  // Only when the home itself stores the files. Any other storage host receives them directly.
  async function chunk(caller, p) {
    const row = mine(caller, p);
    if (row.state !== "pending" || !local(row.hostId)) fail(409, "This delivery takes no data here.");
    const bytes = Buffer.from(typeof p.base64 === "string" ? p.base64 : "", "base64");
    if (!bytes.length || bytes.length > MAX_CHUNK_BYTES) fail(413, "Upload chunk size out of bounds.");
    const { full, offset } = await delivered(row.hostId, () => lib.spaceFiles.library.append(row.uploadId, p.offset, [bytes]));
    return full ?? { offset };
  }

  async function commit(caller, p) {
    const row = mine(caller, p);
    const input = JSON.parse(row.input);
    const root = row.root ?? (caller.rootOf ?? rootOf)(caller);
    const early = settled(row, caller)
      ?? (hidden(caller.environmentId, row.attachmentId, row) ? failed("deleted", "This file was deleted.") : null)
      ?? target(caller, input, row.spaceId).refused;
    if (early) return early;
    const { stored, offset, damaged, full } = await delivered(row.hostId, client => client.libraryStore(row.uploadId));
    if (full) return full;
    if (!stored) return { state: "pending", ...(damaged && { damaged }), upload: { uploadId: row.uploadId, offset, ...(local(row.hostId) ? { home: true } : { hostId: row.hostId }) } };
    // Access, deletion, the current version and this very request can all have changed while the bytes were verified.
    // One transaction checks them again and allocates the version.
    const result = lib.atomic(() => {
      const fresh = find(row.key);
      const done = settled(fresh, caller);
      if (done) return done;
      if (hidden(caller.environmentId, fresh.attachmentId, fresh)) return failed("deleted", "This file was deleted.");
      const { refused, spaceId, current } = target(caller, input, row.spaceId);
      if (refused) return refused;
      let entry = current;
      if (current?.sha256 !== input.sha256) {
        entry = lib.deliver(spaceId, { ...(current && { id: current.id, baseRevisionId: current.revisionId }), saveKey: "delivery:" + row.key,
          name: input.name, mime: input.mime, sha256: input.sha256, size: input.size, version: current ? history.nextVersion(current.id) : 1, stored: { hostId: row.hostId, rootId: row.rootId } });
      }
      sql.run`UPDATE lib_deliveries SET state='confirmed', root=${root}, itemId=${entry.id}, revisionId=${entry.revisionId}, version=${entry.version} WHERE key=${row.key}`;
      // The person can delete the conversation while storage verifies the upload.
      if (toTrash(fresh)) trash.discard(entry);
      return confirmed(find(row.key), caller);
    });
    if (result.state === "confirmed" || result.reason === "deleted") changed?.();
    return result;
  }

  // A history import learns later when a file was sent and what its page is called. Any other name stays.
  function describe(caller, p) {
    const row = mine(caller, p), receipt = settled(row, caller);
    if (receipt?.state !== "confirmed") return receipt ?? { state: "pending" };
    const named = receipt.name === UNTITLED_PAGE && text(p.name, 255) && !/[/\\]/.test(p.name);
    if (!lib.describe(row.revisionId, { createdAt: p.createdAt, ...(named && { name: p.name }) })) return receipt;
    changed?.();
    return confirmed(row, caller);
  }

  async function cancel(caller, p) {
    const key = keyOf(p), row = find(key) && mine(caller, p);
    if (row?.state === "confirmed") return confirmed(row, caller);
    // A first request still on its way must find the cancellation too.
    if (!row) sql.run`INSERT INTO lib_deliveries(key, threadId, uploadId, digest, input, spaceId, hostId, rootId, state, createdAt)
      VALUES (${key}, ${caller.threadId}, ${randomBytes(32).toString("base64url")}, '', '', '', '', '', 'forgotten', ${new Date().toISOString()})`;
    if (row?.state === "pending") sql.run`UPDATE lib_deliveries SET state='cancelled' WHERE key=${key}`;
    void sweep();
    return failed("cancelled", "This delivery was cancelled.");
  }

  // What a cancelled delivery left behind goes once the catalog says so. Age alone never counts.
  async function sweep() {
    for (const { key, uploadId, hostId } of sql.all`SELECT key, uploadId, hostId FROM lib_deliveries WHERE state='cancelled'`) {
      try {
        await onStorage(hostId, client => client.libraryForget(uploadId));
        sql.run`UPDATE lib_deliveries SET state='forgotten' WHERE key=${key}`;
      } catch { /* The storage host is away. The next cancellation or start tries again. */ }
    }
  }

  // `space` is the ID of the Space the reader expects the document in, if it names one.
  function version(caller, { itemId, revisionId, space }) {
    if (!text(itemId, 128) || !text(revisionId, 128)) fail(400, "Name the document and its version.");
    const entry = lib.version("*", itemId, revisionId);
    if (!entry?.stored || (space ?? entry.spaceId) !== entry.spaceId || !reach(caller, entry.spaceId)) fail(404, "This version is unavailable here.");
    return entry;
  }

  // The reader fetches the bytes from storage itself, with a ticket for this one version.
  async function read(caller, p) {
    const entry = version(caller, p), { name, mime, size, sha256, stored: { hostId, rootId } } = entry;
    const about = { name, mime, size, sha256, ...lib.reference(entry) };
    // Another conversation that opened this version may rely on it.
    trash.used(entry.id, rootOf(caller) ?? JSON.stringify([caller.environmentId, caller.threadId]));
    if (local(hostId)) return { ...about, home: true };
    const { ticket } = await onStorage(hostId, client => client.libraryTicket(rootId, sha256));
    version(caller, p);
    return { ...about, hostId, ticket };
  }

  async function readChunk(caller, p) {
    const { sha256, stored } = version(caller, p);
    if (!local(stored.hostId) || !(p.length > 0 && p.length <= MAX_CHUNK_BYTES)) fail(400, "Invalid range.");
    const { stream } = await lib.spaceFiles.library.openFile(stored.rootId, sha256, { offset: p.offset, length: p.length });
    const bytes = Buffer.concat(await Array.fromAsync(stream));
    version(caller, p);
    return { base64: bytes.toString("base64") };
  }

  // Each range requires the same readable, immutable version, including after a reconnect.
  async function savedChunk(space, { id, versionId, offset }) {
    if (!text(id, 128) || !text(versionId, 128) || !Number.isSafeInteger(offset) || offset < 0)
      fail(400, "Invalid download.");
    const entry = lib.version(space, id, versionId);
    if (!entry?.stored) fail(404, "This version is unavailable.");
    const { size, sha256, stored: { hostId, rootId } } = entry;
    if (offset > size) fail(400, "Invalid range.");
    const length = Math.min(512 * 1024, size - offset);
    const bytes = await onStorage(hostId, async client => {
      const { ticket } = await client.libraryTicket(rootId, sha256);
      const { stream } = await client.libraryRead(ticket, { offset, length });
      return Buffer.concat(await Array.fromAsync(stream));
    });
    if (lib.version(space, id, versionId)?.sha256 !== sha256) fail(404, "This version is unavailable.");
    if (bytes.length !== length) fail(502, "Incomplete download.");
    return { offset, size, sha256, base64: bytes.toString("base64") };
  }

  // For the person's own reading in the app, up to what the app opens at once.
  async function bytes({ sha256, size, stored: { hostId, rootId } }) {
    if (size > MAX_INLINE_READ_BYTES) fail(413, "This file is too large to open here.");
    const content = await onStorage(hostId, async client => {
      const { ticket } = await client.libraryTicket(rootId, sha256);
      const { stream } = await client.libraryRead(ticket, {});
      return Buffer.concat(await Array.fromAsync(stream));
    });
    if (createHash("sha256").update(content).digest("hex") !== sha256) fail(502, "This version is damaged in storage.");
    return content;
  }

  // A report may already be on the person's screen when the home refuses a
  // revision, even before an upload exists. Keep the error apart from the
  // resumable upload so a retry can still use the same operation and bytes.
  function rememberFailure(caller, p, answer) {
    if (!caller.threadId || answer.reason === "reused") return;
    // Status reads use commit too. Only a new attempt or cancellation clears a refusal.
    if (p.op === "commit" && answer.state !== "failed") return;
    const key = keyOf(p);
    const row = find(key);
    if (row && row.threadId !== caller.threadId) return;
    if (answer.state === "failed" && (!row || row.state === "pending")) {
      const spaceId = row?.spaceId ?? choose(caller, null)?.id;
      if (!spaceId) return;
      const saved = sql.run`INSERT INTO lib_delivery_failures VALUES (${key}, ${caller.threadId}, ${spaceId}, ${answer.reason})
        ON CONFLICT(key) DO UPDATE SET reason=excluded.reason, spaceId=excluded.spaceId
        WHERE threadId=excluded.threadId AND (reason<>excluded.reason OR spaceId<>excluded.spaceId)`;
      if (saved.changes) changed?.();
    } else if (sql.run`DELETE FROM lib_delivery_failures WHERE key=${key} AND threadId=${caller.threadId}`.changes) {
      changed?.();
    }
  }

  function project(spaceId, projectId) {
    const row = lib.space(projectId);
    if (row.archived || row.parentId !== spaceId) fail(403, "Choose an active project in this Space.");
    return row;
  }

  // A saved copy has its own rights. Keep an opaque match to the authorized source,
  // never a mailbox address, subject, message body or a reusable download link.
  async function saveMail({ spaceId, projectId, source, check, name, type, bytes }) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const operationId = "mail-" + createHash("sha256").update(JSON.stringify([spaceId, source, sha256])).digest("hex");
    const key = JSON.stringify(["", operationId]);
    const { storageHostId: hostId } = lib.spaceFiles.effectiveBinding(lib.space(spaceId));
    const uploadId = randomBytes(32).toString("base64url");
    const size = bytes.length;
    const clean = sanitizeFileName(name);
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream";
    function link(row) {
      check();
      project(spaceId, projectId);
      const entry = lib.item(spaceId, row.itemId, row.revisionId);
      if (entry.spaceId !== spaceId) fail(403, "The saved file moved.");
      lib.addProjectItem(projectId, entry.id, operationId);
      return { name: entry.name, ...lib.reference(entry), projectId };
    }
    const previous = find(key);
    if (previous) {
      const result = lib.atomic(() => link(previous));
      changed?.();
      return result;
    }
    let keep = false;
    try {
      check();
      await onStorage(hostId, client => client.libraryExpect({ rootId, uploadId, sha256, size }));
      for (let offset = 0; offset < size; offset += MAX_CHUNK_BYTES) {
        check();
        await onStorage(hostId, client => client.libraryChunk(uploadId, offset, bytes.subarray(offset, offset + MAX_CHUNK_BYTES)));
      }
      check();
      if (!(await onStorage(hostId, client => client.libraryStore(uploadId))).stored) fail(503, "Incomplete upload.");
      const result = lib.atomic(() => {
        if (!find(key)) {
          history.add(spaceId, { name: clean, mime, size, sha256,
            stored: { hostId, rootId }, saveKey: "mail:" + source }, operationId, uploadId);
        }
        return link(find(key));
      });
      keep = find(key).uploadId === uploadId;
      changed?.();
      return result;
    } finally {
      if (!keep) {
        await onStorage(hostId, client => client.libraryForget(uploadId)).catch(() => {});
        await trash.removeUnused(hostId, rootId, sha256).catch(() => {});
      }
    }
  }

  const operations = { reuse, begin, chunk, commit, describe, cancel, read, readChunk };
  return {
    bytes, savedChunk, trash, history, copies, mailFiles: { project, save: saveMail,
      saved(spaceId, source) {
        const row = sql.get`SELECT id, revisionId FROM lib_revisions WHERE spaceId=${spaceId} AND saveKey=${"mail:" + source}`;
        if (row) return lib.reference(lib.item(spaceId, row.id, row.revisionId)).fileRef;
      } },
    sweep: () => Promise.all([sweep(), trash.sweep()]),
    // Refresh a worker receipt after Tet cached its report while the upload was still pending.
    receipt(worker, spaceId, file) {
      const operationId = file.delivery?.operationId;
      if (!worker?.environmentId || !worker.threadId || !operationId) return file;
      const key = JSON.stringify([worker.environmentId, operationId]);
      const row = find(key);
      if (row && (row.threadId !== worker.threadId || row.spaceId !== spaceId)) return file;
      const result = (row && settled(row, worker)) ??
        sql.get`SELECT reason FROM lib_delivery_failures WHERE key=${key} AND threadId=${worker.threadId} AND spaceId=${spaceId}`;
      if (!result) return file;
      if (result.fileRef?.spaceId === spaceId)
        return { ...file, fileRef: result.fileRef, delivery: { operationId, state: "confirmed" } };
      const { fileRef, ...rest } = file;
      return { ...rest, delivery: { operationId, state: "failed", reason: result.reason ?? "access" } };
    },
    async call(p, overrides) {
      if (typeof p.op !== "string" || !Object.hasOwn(operations, p.op)) fail(400, "Unknown delivery operation.");
      const caller = { op: p.op, environmentId: p.environmentId, threadId: p.threadId ?? null,
        parentThreadId: p.parentThreadId ?? null, messageId: p.messageId ?? null, spaceId: p.spaceId ?? null,
        historyId: p.historyId, ...overrides };
      const answer = await operations[p.op](caller, p);
      if (["begin", "commit", "reuse", "cancel"].includes(p.op)) rememberFailure(caller, p, answer);
      return answer;
    },
  };
}

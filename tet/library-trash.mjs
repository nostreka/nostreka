// SPDX-License-Identifier: MPL-2.0
// Deleting delivered documents. A deleted one keeps its versions without a Space, so nothing that reads by Space finds
// them, in this or an earlier release, until it is restored. Only a permanent deletion removes content from storage.
import { fail, liveRef } from "../shared/seszat.mjs";

export function createLibraryTrash(db, { lib, onStorage }) {
  db.exec(`CREATE TABLE IF NOT EXISTS lib_deleted_items (
      id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'trash', deletedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lib_item_uses (itemId TEXT NOT NULL, root TEXT NOT NULL, PRIMARY KEY(itemId, root))`);
  const sql = db.createTagStore();
  const find = id => sql.get`SELECT * FROM lib_deleted_items WHERE id=${id}`;
  const current = id => lib.versions("*", id)[0];

  // Every message that shows this document under its old attachment ID loses it too.
  const attachments = id => sql.all`SELECT DISTINCT key->>0 environmentId, attachmentId, input->>'sha256' sha256 FROM lib_deliveries
    WHERE itemId=${id} AND attachmentId IS NOT NULL`;

  function discard(entry) {
    sql.run`INSERT INTO lib_deleted_items(id, spaceId, name, deletedAt) VALUES (${entry.id}, ${entry.spaceId}, ${entry.name}, ${new Date().toISOString()})`;
    sql.run`UPDATE lib_revisions SET spaceId=NULL WHERE id=${entry.id}`;
    for (const file of attachments(entry.id)) lib.hideFile(file);
  }

  function remove(reader, { id, revisionId }) {
    return lib.atomic(() => {
      const [entry] = lib.versions(reader, id);
      if (!entry?.stored) fail(404, "This file is unavailable here.");
      if (entry.revisionId !== revisionId) fail(409, "This file has a newer version. Review it before deleting.");
      discard(entry);
      return { deleted: true };
    });
  }

  const readable = (reader, spaceId) => sql.get`SELECT 1 FROM lib_access WHERE reader=${reader} AND source=${spaceId}`;
  function inTrash(reader, id) {
    const row = find(id);
    if (row?.state !== "trash" || (reader !== "*" && !readable(reader, row.spaceId))) fail(404, "This file is not in the trash.");
    return row;
  }

  const list = reader => sql.all`SELECT id, spaceId, name, deletedAt FROM lib_deleted_items WHERE state='trash' ORDER BY deletedAt DESC`
    .filter(row => reader === "*" || readable(reader, row.spaceId));

  // `spaceId` names another Space when the original one is gone.
  function restore(reader, { id, spaceId }) {
    return lib.atomic(() => {
      const row = inTrash(reader, id), to = lib.space(spaceId ?? row.spaceId).id;
      if (reader !== "*" && !readable(reader, to)) fail(404, "Space not found.");
      sql.run`UPDATE lib_revisions SET spaceId=${to} WHERE id=${id}`;
      sql.run`DELETE FROM lib_deleted_items WHERE id=${id}`;
      for (const file of attachments(id)) lib.showFile(file);
      return { restored: true, spaceId: to };
    });
  }

  // The entry stays, so that no repeated delivery or import brings the document back.
  function purge(reader, { id }) {
    lib.atomic(() => {
      inTrash(reader, id);
      sql.run`DELETE FROM lib_revisions WHERE id=${id} AND spaceId IS NULL`;
      sql.run`UPDATE lib_deleted_items SET state='purging' WHERE id=${id}`;
    });
    void sweep();
    return { deleted: true };
  }

  async function removeUnused(hostId, rootId, sha256) {
    const needed = sql.get`SELECT 1 FROM lib_revisions WHERE data->>'sha256'=${sha256} AND data->>'$.stored.hostId'=${hostId} AND data->>'$.stored.rootId'=${rootId}
      UNION ALL SELECT 1 FROM lib_deliveries WHERE state='pending' AND hostId=${hostId} AND rootId=${rootId}
        AND CASE WHEN state='pending' THEN input->>'sha256' END=${sha256} LIMIT 1`;
    if (!needed) await onStorage(hostId, client => client.libraryRemove(rootId, sha256));
  }

  // Content goes once no version, also one in the trash, and no waiting delivery needs it. The storage host checks its
  // own uploads as well, because a new one can arrive in between.
  async function sweep() {
    for (const { id } of sql.all`SELECT id FROM lib_deleted_items WHERE state='purging'`) {
      try {
        const rows = sql.all`SELECT uploadId, hostId, rootId, input->>'sha256' sha256 FROM lib_deliveries WHERE itemId=${id}`;
        for (const { uploadId, hostId } of rows) await onStorage(hostId, client => client.libraryForget(uploadId));
        for (const { hostId, rootId, sha256 } of rows) {
          await removeUnused(hostId, rootId, sha256);
        }
        sql.run`UPDATE lib_deleted_items SET state='purged' WHERE id=${id}`;
      } catch { /* The storage host is away or needs an update. The next deletion or start tries again. */ }
    }
  }

  const used = (itemId, root) => sql.run`INSERT OR IGNORE INTO lib_item_uses VALUES (${itemId}, ${root})`;

  // The document that a waiting delivery changes is the one with the version it started from.
  const changes = id => sql.all`SELECT * FROM lib_deliveries WHERE CASE WHEN state='pending' THEN
    coalesce((SELECT id FROM lib_revisions WHERE revisionId=input->>'baseRevisionId'), input->>'itemId') END=${id}`;

  // Whether nobody outside the conversation `root` delivered, changes or opened this document, or put it into a project.
  // An unknown origin counts as somebody else.
  const onlyIn = (id, root) => !lib.inProject(id) && changes(id).every(row => row.root === root) && !sql.get`SELECT 1 FROM lib_deliveries
      WHERE root IS NOT ${root} AND itemId=${id}
    UNION ALL SELECT 1 FROM lib_item_uses WHERE itemId=${id} AND root<>${root} LIMIT 1`;

  // A waiting delivery that goes with its conversation. Its attachment counts as deleted too, or a later import of it
  // under another operation would bring the file back.
  function hideAttachment({ key, attachmentId, input }) {
    if (attachmentId) lib.hideFile({ environmentId: JSON.parse(key)[0], attachmentId, sha256: JSON.parse(input).sha256 });
  }

  // What a deletion of the conversation could take along. A document filed in another Space or project is not listed.
  function threadFiles(ref, spaceId, shared) {
    const root = JSON.stringify(liveRef(ref.environmentId, ref.threadId));
    const items = sql.all`SELECT DISTINCT itemId FROM lib_deliveries WHERE root=${root} AND state='confirmed'`
      .map(row => current(row.itemId)).filter(Boolean);
    const files = shared ? [] : items.filter(entry => entry.spaceId === spaceId && onlyIn(entry.id, root));
    const waiting = sql.all`SELECT key, input, spaceId FROM lib_deliveries WHERE root=${root} AND state='pending'`
      .map(row => ({ ...JSON.parse(row.input), key: row.key, spaceId: row.spaceId })).filter(row => !row.itemId);
    const pending = shared ? [] : waiting.filter(row => row.spaceId === spaceId);
    return { files: files.map(({ id, revisionId, spaceId, name }) => ({ id, revisionId, spaceId, name })),
      pending: pending.map(({ key, name }) => ({ delivery: key, name })),
      kept: items.length - files.length + waiting.length - pending.length };
  }

  // Takes the reviewed list and deletes what is still true of it. Anything that changed since stays. `home` is the
  // Space the conversation had.
  function deleteThreadFiles(ref, home, { files = [], pending = [] }, shared) {
    const root = JSON.stringify(liveRef(ref.environmentId, ref.threadId));
    if (![files, pending].every(Array.isArray)) fail(400, "Choose the files to delete.");
    return lib.atomic(() => {
      let deleted = 0;
      const take = entry => {
        discard(entry);
        // Its own unfinished changes go with it, so their computers drop the copies.
        for (const row of changes(entry.id)) if (row.root === root) {
          hideAttachment(row);
          sql.run`UPDATE lib_deliveries SET state='cancelled' WHERE key=${row.key}`;
        }
        deleted++;
      };
      for (const { id, revisionId, spaceId } of files) {
        if (find(id)) { deleted++; continue; }
        const entry = current(id);
        const delivered = sql.get`SELECT 1 FROM lib_deliveries WHERE itemId=${id} AND root=${root}`;
        if (!shared && delivered && entry?.stored && entry.revisionId === revisionId && entry.spaceId === spaceId && spaceId === home && onlyIn(id, root)) take(entry);
      }
      for (const { delivery } of pending) {
        const row = sql.get`SELECT * FROM lib_deliveries WHERE key=${delivery} AND root=${root}`;
        if (!row || shared || row.spaceId !== home) continue;
        if (row.state === "pending") {
          if (JSON.parse(row.input).itemId) continue;
          hideAttachment(row);
          // The sender may still hold the only copy. Finish the upload straight into the trash.
          sql.run`UPDATE lib_deliveries SET input=json_set(input, '$.trashOnArrival', 1) WHERE key=${delivery}`;
          deleted++;
        } else if (row.state !== "confirmed" || find(row.itemId)) deleted++;
        else {
          // It arrived after the review.
          const entry = current(row.itemId);
          if (entry?.revisionId === row.revisionId && entry.spaceId === home && onlyIn(row.itemId, root)) take(entry);
        }
      }
      return { deleted, kept: files.length + pending.length - deleted };
    });
  }

  return { find, discard, remove, list, restore, purge, sweep, removeUnused, used, threadFiles, deleteThreadFiles };
}

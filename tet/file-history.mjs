// SPDX-License-Identifier: MPL-2.0
// Corrections to which versions belong together and which one is current. A correction moves catalog entries and never
// changes a version's own ID or content. The address it had under another document stays valid, see `lib.version`.
import { randomBytes, randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";

const conflict = message => fail(409, message);
const missing = () => fail(404, "This file is unavailable here.");

// The highest `seq` is the current version, in this and earlier releases. Writing the row again also drops what was
// indexed for it under its previous document.
export function putRevision(sql, revisionId, { id, version, seq, whole = false }) {
  const row = sql.get`SELECT * FROM lib_revisions WHERE revisionId=${revisionId}`, data = JSON.parse(row.data);
  if (id !== undefined) {
    sql.run`INSERT INTO lib_moved_revisions(revisionId, itemId, version, whole) VALUES (${revisionId}, ${row.id}, ${data.version}, ${Number(whole)})
      ON CONFLICT DO UPDATE SET version=excluded.version, whole=excluded.whole`;
    // Nobody recorded which version a conversation opened, so it counts for both documents.
    sql.run`INSERT OR IGNORE INTO lib_item_uses SELECT ${id}, root FROM lib_item_uses WHERE itemId=${row.id}`;
    sql.run`UPDATE lib_deliveries SET itemId=${id}, version=${version} WHERE revisionId=${revisionId}`;
    Object.assign(data, { id, version });
  }
  sql.run`DELETE FROM lib_revisions WHERE seq=${row.seq}`;
  sql.run`INSERT INTO lib_revisions(seq, id, revisionId, spaceId, data, words, bytes, saveKey)
    VALUES (${seq ?? row.seq}, ${data.id}, ${revisionId}, ${row.spaceId}, ${JSON.stringify(data)}, ${row.words}, ${row.bytes}, ${row.saveKey})`;
  return row.seq;
}

export function createFileHistory(db, { lib }) {
  db.exec(`CREATE TABLE IF NOT EXISTS lib_corrections (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, input TEXT NOT NULL, data TEXT NOT NULL,
    createdAt TEXT NOT NULL, undoneAt TEXT)`);
  const sql = db.createTagStore();
  const find = id => sql.get`SELECT * FROM lib_corrections WHERE id=${id}`;

  function versionsOf(reader, id) {
    const versions = lib.versions(reader, id);
    if (!versions[0]?.stored) missing();
    return versions;
  }

  // The person decides about what they saw. Anything newer needs another look.
  function reviewed(reader, id, revisionId) {
    const versions = versionsOf(reader, id);
    if (versions[0].revisionId !== revisionId) conflict("This file has a newer version. Review it first.");
    return versions;
  }

  function pick(versions, revisionId) {
    return versions.find(entry => entry.revisionId === revisionId) ?? conflict("This version is no longer part of this file.");
  }

  // A number once given out in a document stays taken, also after its version was removed or moved away.
  const nextVersion = id => sql.get`SELECT coalesce(max(version), 0) + 1 n FROM (
    SELECT version FROM lib_deliveries WHERE itemId=${id} UNION ALL SELECT version FROM lib_moved_revisions WHERE itemId=${id})`.n;
  // A version that returns to a document has the number it had there.
  const numberIn = (id, revisionId) => sql.get`SELECT version FROM lib_moved_revisions WHERE itemId=${id} AND revisionId=${revisionId}`?.version ?? nextVersion(id);

  const put = (revisionId, changes) => putRevision(sql, revisionId, changes);
  const raise = revisionId => ({ revisionId, seq: put(revisionId, { seq: sql.get`SELECT max(seq) + 1 n FROM lib_revisions`.n }) });
  const order = (reader, id) => lib.versions(reader, id).map(entry => entry.revisionId);

  function outcome(reader, { id, kind, createdAt, undoneAt, data }) {
    const files = JSON.parse(data).items.map(item => lib.versions(reader, item)[0]).filter(Boolean).map(summary);
    if (!files.length) missing();
    return { correction: { id, kind, createdAt, ...(undoneAt && { undone: true }) }, files };
  }
  const summary = entry => ({ itemId: entry.id, name: entry.name, version: entry.version, ...lib.reference(entry) });

  // `run` makes the correction and returns what is needed to take it back, or nothing when there was nothing to do.
  // `items` starts with the document that the correction leaves the version in.
  function correct(reader, kind, { operationId }, input, run) {
    if (typeof operationId !== "string" || !/^[\w-]{8,128}$/.test(operationId)) fail(400, "Invalid operation ID.");
    if (!input.every(value => value === null || (typeof value === "string" && value && value.length <= 128))) fail(400, "Name the file and its version.");
    const wanted = JSON.stringify(input);
    return lib.atomic(() => {
      const done = find(operationId);
      if (done) {
        if (done.kind !== kind || done.input !== wanted) conflict("This operation ID was already used for something else.");
        return outcome(reader, done);
      }
      const data = run();
      if (!data) return { files: [summary(versionsOf(reader, input[0])[0])] };
      data.after = order("*", data.items[0]);
      sql.run`INSERT INTO lib_corrections(id, kind, input, data, createdAt)
        VALUES (${operationId}, ${kind}, ${wanted}, ${JSON.stringify(data)}, ${new Date().toISOString()})`;
      return outcome(reader, find(operationId));
    });
  }

  function separate(reader, p) {
    const { id, revisionId } = p;
    return correct(reader, "separate", p, [id, revisionId], () => {
      const versions = versionsOf(reader, id), { version } = pick(versions, revisionId);
      if (versions.length < 2) conflict("This is already a separate file.");
      const own = randomUUID();
      put(revisionId, { id: own, version: 1 });
      return { items: [own, id], moved: [{ revisionId, id, version }] };
    });
  }

  // `currentRevisionId` is the current version of either document. Without it the one added later stays current.
  function merge(reader, p) {
    const { id, revisionId, intoId, intoRevisionId, currentRevisionId = null } = p;
    return correct(reader, "merge", p, [id, revisionId, intoId, intoRevisionId, currentRevisionId], () => {
      if (id === intoId) conflict("Choose another file.");
      const versions = reviewed(reader, id, revisionId), into = reviewed(reader, intoId, intoRevisionId);
      if (versions[0].spaceId !== into[0].spaceId) conflict("Move both files to the same Space first.");
      if (![null, revisionId, intoRevisionId].includes(currentRevisionId)) fail(400, "Choose the current version of one of these files.");
      // Deliveries of removed versions go along, so that a permanent deletion still finds their content.
      const removed = sql.all`SELECT key FROM lib_deliveries d WHERE itemId=${id}
        AND NOT EXISTS (SELECT 1 FROM lib_revisions r WHERE r.revisionId=d.revisionId)`.map(row => row.key);
      const moved = versions.map(entry => ({ revisionId: entry.revisionId, id, version: entry.version })).sort((a, b) => a.version - b.version);
      for (const entry of moved) put(entry.revisionId, { id: intoId, version: numberIn(intoId, entry.revisionId), whole: true });
      for (const key of removed) sql.run`UPDATE lib_deliveries SET itemId=${intoId} WHERE key=${key}`;
      lib.joinProjectItems(id, intoId);
      const raised = currentRevisionId && order("*", intoId)[0] !== currentRevisionId ? raise(currentRevisionId) : undefined;
      return { items: [intoId, id], moved, removed, raised };
    });
  }

  function choose(reader, p) {
    const { id, revisionId, baseRevisionId } = p;
    return correct(reader, "choose", p, [id, revisionId, baseRevisionId], () => {
      pick(reviewed(reader, id, baseRevisionId), revisionId);
      if (revisionId !== baseRevisionId) return { items: [id], raised: raise(revisionId) };
    });
  }

  // Bringing an earlier version back adds a new one. Its delivery comes from no conversation and names content that
  // storage already has.
  function restore(reader, p) {
    const { id, revisionId, baseRevisionId } = p;
    return correct(reader, "restore", p, [id, revisionId, baseRevisionId], () => {
      const versions = reviewed(reader, id, baseRevisionId), { name, mime, size, sha256, stored, spaceId } = pick(versions, revisionId);
      if (sha256 === versions[0].sha256) return;
      return add(spaceId, { id, baseRevisionId, saveKey: "restore:" + p.operationId, name, mime, sha256, size, stored }, p.operationId);
    });
  }

  function add(spaceId, { name, mime, size, sha256, stored, ...rest }, operationId, uploadId = randomBytes(32).toString("base64url")) {
    const { id, revisionId, version, createdAt } = lib.deliver(spaceId, { ...rest, name, mime, sha256, size, version: rest.id ? nextVersion(rest.id) : 1, stored });
    sql.run`INSERT INTO lib_deliveries(key, uploadId, digest, input, spaceId, hostId, rootId, state, itemId, revisionId, version, createdAt)
      VALUES (${JSON.stringify(["", operationId])}, ${uploadId}, '', ${JSON.stringify({ name, mime, size, sha256 })}, ${spaceId}, ${stored.hostId}, ${stored.rootId},
        'confirmed', ${id}, ${revisionId}, ${version}, ${createdAt})`;
    return { items: [id], added: revisionId };
  }

  // A changed copy from a folder becomes the newest version. `content` names what storage has by now, and has no
  // `stored` when it is what the document holds already.
  const copyInput = ({ id, itemId, revisionId, baseRevisionId }) => [id, itemId, revisionId, baseRevisionId];
  const addCopy = (reader, p, { uploadId, ...content }) => correct(reader, "copy", p, copyInput(p), () => {
    const [{ spaceId }] = reviewed(reader, p.id, p.baseRevisionId);
    if (content.stored) return add(spaceId, { id: p.id, baseRevisionId: p.baseRevisionId, saveKey: "copy:" + p.operationId, ...content }, p.operationId, uploadId);
  });
  // The answer to the same request made before.
  const copied = (reader, p) => find(p.operationId) && correct(reader, "copy", p, copyInput(p));

  // Only the last correction of these documents, and only while they are as it left them. Below that there can be versions
  // that an undone restoration added.
  function undoable(reader, row) {
    if (row.undoneAt) return false;
    const { items: [id, other], after } = JSON.parse(row.data), versions = lib.versions(reader, id);
    return after.every((revisionId, at) => versions[at]?.revisionId === revisionId) &&
      (row.kind !== "separate" || lib.versions(reader, other)[0]?.spaceId === versions[0].spaceId) &&
      !sql.get`SELECT 1 FROM lib_corrections WHERE seq>${row.seq} AND undoneAt IS NULL
        AND EXISTS (SELECT 1 FROM json_each(data, '$.items') WHERE value IN (${id}, ${other ?? id}))`;
  }

  function undo(reader, { id }) {
    if (typeof id !== "string") fail(400, "Choose a correction.");
    return lib.atomic(() => {
      const row = find(id) ?? missing();
      const before = outcome(reader, row);
      if (row.undoneAt) return before;
      if (!undoable(reader, row)) conflict("These files changed since. Correct them again instead.");
      const { items: [into], moved = [], removed = [], raised, added } = JSON.parse(row.data);
      for (const { revisionId, id, version } of moved) put(revisionId, { id, version });
      for (const key of removed) sql.run`UPDATE lib_deliveries SET itemId=${moved[0].id} WHERE key=${key}`;
      // Nothing takes the freed place while the version stands above it.
      if (raised) put(raised.revisionId, { seq: raised.seq });
      // Somebody may already refer to the version that was added, so it stays, below all others and below every place that
      // a raised version can still return to.
      if (added) put(added, { seq: sql.get`SELECT min(seq) - 1 n FROM (SELECT seq FROM lib_revisions
        UNION ALL SELECT data->>'$.raised.seq' FROM lib_corrections WHERE data->'$.raised' IS NOT NULL)`.n });
      // Only a document that was merged as a whole leads on to another one.
      if (moved.length) sql.run`UPDATE lib_moved_revisions SET whole=0 WHERE itemId IN (${moved[0].id}, ${into})`;
      sql.run`UPDATE lib_corrections SET undoneAt=${new Date().toISOString()} WHERE id=${id}`;
      return outcome(reader, find(id));
    });
  }

  // `id` can be one that a message still has from before a correction.
  function list(reader, { id, revisionId }) {
    const entry = (revisionId ? lib.version(reader, id, revisionId) : lib.item(reader, id)) ?? missing();
    const versions = versionsOf(reader, entry.id), current = versions[0].revisionId;
    return {
      itemId: entry.id, currentRevisionId: current,
      versions: versions.map(({ revisionId, version, name, mime, size, sha256, createdAt }) =>
        ({ revisionId, version, name, mime, size, sha256, createdAt, current: revisionId === current })).sort((a, b) => b.version - a.version),
      corrections: sql.all`SELECT * FROM lib_corrections WHERE undoneAt IS NULL
        AND EXISTS (SELECT 1 FROM json_each(data, '$.items') WHERE value=${entry.id}) ORDER BY seq DESC`
        .map(row => ({ id: row.id, kind: row.kind, createdAt: row.createdAt, canUndo: undoable(reader, row) })),
    };
  }

  return { list, separate, merge, choose, restore, undo, nextVersion, add, addCopy, copied };
}

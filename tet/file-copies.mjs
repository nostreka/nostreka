// SPDX-License-Identifier: MPL-2.0
// Independent copies of delivered versions in the folder of a Space. A copy is an ordinary file there. The home only
// remembers which version it came from, so that a changed copy can become a new version of the original on request.
import { createHash, randomBytes } from "node:crypto";
import { extname } from "node:path";
import { fail } from "../shared/seszat.mjs";
import { sanitizeFileName } from "./space-files.mjs";

const PART_BYTES = 2 * 1024 * 1024;
const text = value => typeof value === "string" && value.length > 0 && value.length <= 128;
const gone = () => fail(404, "This file is unavailable here.");
const changed = () => fail(409, "This file changed in the meantime.");
const collect = async ({ totalSize, stream }) => ({ totalSize, bytes: Buffer.concat(await Array.fromAsync(stream)) });

export function createFileCopies(db, { lib, storage, onStorage, history, rootId }) {
  db.exec(`CREATE TABLE IF NOT EXISTS lib_file_copies (
    operationId TEXT PRIMARY KEY, itemId TEXT NOT NULL, spaceId TEXT NOT NULL, revisionId TEXT NOT NULL, path TEXT NOT NULL,
    sourceId TEXT NOT NULL, sourceRevisionId TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS lib_file_copies_space ON lib_file_copies(spaceId)`);
  const sql = db.createTagStore();

  // The folder of a Space, on this computer or on another one.
  function folderOf(space) {
    const { spaceFiles } = lib;
    if (!spaceFiles?.enabled) fail(503, "Space folder storage is not configured.");
    const { storageHostId, storageRootId } = spaceFiles.effectiveBinding(space);
    if (spaceFiles.isLocalHost(storageHostId)) return {
      list: async path => spaceFiles.list(space, path),
      stat: async (path, itemId) => spaceFiles.stat(space, path, { itemId }),
      read: async (path, offset, length) => collect(spaceFiles.openRange(space, path, { rangeHeader: `bytes=${offset}-${offset + length - 1}` })),
      start: async input => spaceFiles.startUpload(space, input),
      append: (uploadId, offset, bytes) => spaceFiles.appendUploadChunk(space, uploadId, offset, bytes, { maxChunkBytes: null }),
      commit: (uploadId, sha256) => spaceFiles.commitUpload(space, uploadId, { sha256 }),
      abort: uploadId => spaceFiles.abortUpload(space, uploadId),
    };
    const target = { id: space.id, name: space.name, folderName: space.folderName, storageRootId };
    const ask = run => storage.call(storageHostId, run);
    return {
      list: path => ask(client => client.list(target, { path })),
      stat: (path, itemId) => ask(client => client.stat(target, path, { itemId })),
      read: (path, offset, length) => ask(async client => collect(await client.readStream(target, path, { offset, length }))),
      start: input => ask(client => client.uploadStart(target, input)),
      append: (uploadId, offset, bytes) => ask(client => client.uploadChunk(target, uploadId, offset, bytes)),
      commit: (uploadId, sha256) => ask(client => client.uploadCommit(target, uploadId, sha256)),
      abort: uploadId => ask(client => client.uploadAbort(target, uploadId)),
    };
  }

  // Projects share the readers of their Space. Any other Space can have different ones.
  const area = id => lib.space(id).parentId ?? id;
  function original(reader, id, revisionId) {
    const entry = lib.version(reader, id, revisionId);
    return entry?.stored && area(entry.spaceId) === area(reader) ? entry : undefined;
  }

  // The same request can arrive again while the first one still runs, after a lost connection.
  const running = new Map();
  function once(operationId, run) {
    if (typeof operationId !== "string" || !/^[\w-]{8,128}$/.test(operationId)) fail(400, "Invalid operation ID.");
    if (!running.has(operationId)) running.set(operationId, run().finally(() => running.delete(operationId)));
    return running.get(operationId);
  }

  async function* parts(size, read) {
    for (let offset = 0; offset < size; offset += PART_BYTES) {
      const length = Math.min(PART_BYTES, size - offset), { totalSize, bytes } = await read(offset, length);
      if (totalSize !== size || bytes.length !== length) changed();
      yield { offset, bytes };
    }
  }

  async function namesIn(files, folder) {
    const { entries, conflicts = [] } = await files.list(folder);
    return new Set([...entries, ...conflicts].map(({ name }) => name.normalize("NFC").toLowerCase()));
  }

  function freeName(taken, wanted) {
    const ext = extname(wanted), stem = wanted.slice(0, wanted.length - ext.length);
    let name = wanted;
    for (let number = 2; taken.has(name.toLowerCase()); number++) name = `${stem} (${number})${ext}`;
    return name;
  }

  async function write(files, path, { size, sha256, stored: { hostId, rootId } }) {
    const { uploadId } = await files.start({ path, size, sha256, baseRevisionId: null });
    try {
      const read = (offset, length) => onStorage(hostId, async client => {
        const { ticket } = await client.libraryTicket(rootId, sha256);
        return collect(await client.libraryRead(ticket, { offset, length }));
      });
      for await (const { offset, bytes } of parts(size, read)) await files.append(uploadId, offset, bytes);
      try { return await files.commit(uploadId, sha256); } catch (error) {
        // The answer can be lost after the file is in place. Asking again tells.
        if (error.status >= 400 && error.status < 500) throw error;
        return await files.commit(uploadId, sha256);
      }
    } catch (error) {
      await files.abort(uploadId).catch(() => {});
      throw error;
    }
  }

  const copied = ({ itemId, revisionId, path }) => ({ itemId, revisionId, path, name: path.split("/").at(-1) });
  const find = operationId => sql.get`SELECT * FROM lib_file_copies WHERE operationId=${operationId}`;

  // Never replaces anything. A taken name gets a number.
  function copy(reader, { operationId, id, revisionId, folder = "" }) {
    if (!text(id) || !text(revisionId) || typeof folder !== "string") fail(400, "Name the file, its version and a folder.");
    return once(operationId, async () => {
      const done = find(operationId);
      if (done) {
        if (done.spaceId !== reader || done.sourceRevisionId !== revisionId) fail(409, "This operation ID was already used for something else.");
        return copied(done);
      }
      const entry = original(reader, id, revisionId) ?? gone();
      const files = folderOf(lib.space(reader)), wanted = sanitizeFileName(entry.name);
      let taken = await namesIn(files, folder), file, path;
      for (let attempt = 0; !file; attempt++) {
        const name = freeName(taken, wanted);
        path = [folder, name].filter(Boolean).join("/");
        try { file = await write(files, path, entry); } catch (error) {
          if (error.status !== 409 || attempt >= 4) throw error;
          // Somebody can take the name while the file is on its way.
          taken = await namesIn(files, folder);
          if (!taken.has(name.toLowerCase())) throw error;
        }
      }
      const itemId = file.itemId ?? (await files.stat(path)).itemId;
      sql.run`INSERT INTO lib_file_copies VALUES (${operationId}, ${itemId}, ${reader}, ${file.revisionId}, ${path},
        ${entry.id}, ${revisionId}, ${new Date().toISOString()})`;
      return copied(find(operationId));
    });
  }

  // A copy that became a version is from then on a copy of that version, until somebody undoes it.
  const current = reader => new Map(sql.all`SELECT * FROM lib_file_copies c WHERE spaceId=${reader}
    AND NOT EXISTS (SELECT 1 FROM lib_corrections WHERE id=c.operationId AND undoneAt IS NOT NULL) ORDER BY rowid`.map(row => [row.itemId, row]));

  // `revisionId` is the content the copy had when it was the same as the original.
  const list = reader => [...current(reader).values()].map(row => {
    const entry = original(reader, row.sourceId, row.sourceRevisionId);
    return { itemId: row.itemId, revisionId: row.revisionId, ...(entry && { source: { id: entry.id, revisionId: entry.revisionId, version: entry.version,
      name: entry.name, currentRevisionId: lib.versions(reader, entry.id)[0].revisionId } }) };
  });

  // Adds what the copy holds now as the newest version of its original. The copy stays as it is.
  function use(reader, { operationId, itemId, revisionId, baseRevisionId }) {
    if (!text(itemId) || !text(revisionId) || !text(baseRevisionId)) fail(400, "Name the copy and both versions.");
    return once(operationId, async () => {
      const row = current(reader).get(itemId) ?? gone();
      const entry = original(reader, row.sourceId, row.sourceRevisionId) ?? gone();
      const input = { operationId, id: entry.id, itemId, revisionId, baseRevisionId };
      const done = history.copied(reader, input);
      if (done) return done;
      const files = folderOf(lib.space(reader)), { path, name, mime, size, revisionId: now } = await files.stat(undefined, itemId);
      const head = lib.versions(reader, entry.id)[0];
      if (now !== revisionId || head.revisionId !== baseRevisionId) changed();
      const read = (offset, length) => files.read(path, offset, length);
      const digest = createHash("sha256");
      for await (const { bytes } of parts(size, read)) digest.update(bytes);
      const sha256 = digest.digest("hex");
      // The stored name belongs to the original, unless the copy became another type of file.
      const same = extname(name).toLowerCase() === extname(head.name).toLowerCase();
      const content = { name: same ? head.name : name, mime: same ? head.mime : mime, size, sha256 };
      const remember = answer => {
        const [file] = answer.files;
        sql.run`INSERT INTO lib_file_copies VALUES (${operationId}, ${itemId}, ${reader}, ${revisionId}, ${path},
          ${file.itemId}, ${file.fileRef.revisionId}, ${new Date().toISOString()})`;
        return answer;
      };
      if (sha256 === head.sha256) return lib.atomic(() => remember(history.addCopy(reader, input, content)));
      const hostId = lib.spaceFiles.effectiveBinding(lib.space(entry.spaceId)).storageHostId;
      const uploadId = randomBytes(32).toString("base64url");
      try {
        await onStorage(hostId, client => client.libraryExpect({ rootId, uploadId, sha256, size }));
        for await (const { offset, bytes } of parts(size, read)) await onStorage(hostId, client => client.libraryChunk(uploadId, offset, bytes));
        // Storage checks the content, so a file that changed between both readings ends here.
        if (!(await onStorage(hostId, client => client.libraryStore(uploadId))).stored) changed();
        return lib.atomic(() => remember(history.addCopy(reader, input, { ...content, uploadId, stored: { hostId, rootId } })));
      } catch (error) {
        await onStorage(hostId, client => client.libraryForget(uploadId)).catch(() => {});
        throw error;
      }
    });
  }

  return { copy, list, use };
}

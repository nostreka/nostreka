// SPDX-License-Identifier: MPL-2.0
// Delivered file versions on a storage host, one immutable file per content under `files/`. A library root never
// belongs to a Space folder or to the backup. Tet's home alone opens an upload and confirms it. The computer that
// made the file sends the bytes here directly, and the home's random upload ID is all it may use.
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const RESERVE_BYTES = 100 * 1024 * 1024;
const TICKET_MS = 10 * 60_000;
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function check(ok, status, message, extra) {
  if (!ok) throw Object.assign(new Error(message), { status, ...extra });
}

export async function withSpace(action) {
  try { return await action(); } catch (error) {
    check(!["ENOSPC", "EDQUOT"].includes(error?.code), 503, "There is no space left for this file.", { code: "storage_full" });
    throw error;
  }
}

export async function requireSpace(fs, dir, bytes) {
  const { bavail, bsize } = await fs.promises.statfs(dir);
  check(bavail * bsize >= bytes + RESERVE_BYTES, 503, "There is no space left for this file.", { code: "storage_full" });
}

export async function syncPath(fs, path) {
  const handle = await fs.promises.open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export function createLibraryFiles(db, { roots, verify, lock, sha256File, fs, now, points }) {
  // Nothing is created before somebody configures a library root.
  if (!roots.size) return null;
  db.exec(`CREATE TABLE IF NOT EXISTS lib_library_uploads (
    uploadId TEXT PRIMARY KEY, rootId TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
    stored TEXT, createdAt TEXT NOT NULL)`);
  const sql = db.createTagStore();
  const tickets = new Map();

  const lstat = path => fs.promises.lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });

  async function folder(rootId, writable = false) {
    check(roots.has(rootId), 404, "The files library is not configured here.");
    const { realPath, stagingDir } = verify(roots.get(rootId), { requireWritable: writable });
    const files = join(realPath, "files");
    if (writable) await fs.promises.mkdir(files, { recursive: true, mode: 0o700 });
    const stat = await lstat(files);
    check(!stat || stat.isDirectory(), 403, "Invalid library folder.");
    return { files, stagingDir };
  }

  function upload(uploadId) {
    const row = typeof uploadId === "string" && sql.get`SELECT * FROM lib_library_uploads WHERE uploadId=${uploadId}`;
    check(row, 404, "Upload not found.");
    return row;
  }

  const held = async (path, { sha256, size }) => {
    const stat = await lstat(path);
    return Boolean(stat?.isFile() && stat.size === size && await sha256File(fs, path) === sha256);
  };

  // Any write changes this, also one that keeps the size.
  async function stamp(path) {
    const stat = await fs.promises.lstat(path, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }

  // Answers where to continue. Repeating it never starts a second upload.
  async function expect({ rootId, uploadId, sha256, size }) {
    check(typeof uploadId === "string" && uploadId.length >= 32 && /^[\w-]+$/.test(uploadId) &&
      typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(size) && size >= 0 &&
      (size > 0 || sha256 === EMPTY_SHA256), 400, "Invalid upload.");
    return lock(uploadId, async () => {
      const { files, stagingDir } = await folder(rootId, true);
      sql.run`INSERT OR IGNORE INTO lib_library_uploads(uploadId, rootId, sha256, size, createdAt)
        VALUES (${uploadId}, ${rootId}, ${sha256}, ${size}, ${new Date(now()).toISOString()})`;
      const row = upload(uploadId);
      check(row.rootId === rootId && row.sha256 === sha256 && row.size === size, 409, "This upload is for another file.");
      const kept = await lstat(join(files, sha256));
      if (row.stored && kept?.isFile() && kept.size === size) return { offset: size, stored: true };
      const offset = (await lstat(join(stagingDir, `library-${uploadId}.part`)))?.size ?? 0;
      await requireSpace(fs, stagingDir, size - offset);
      return { offset, stored: false };
    });
  }

  async function append(uploadId, offset, chunks, { signal } = {}) {
    return lock(uploadId, () => withSpace(async () => {
      const row = upload(uploadId);
      const { stagingDir } = await folder(row.rootId, true);
      const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0 } = fs.constants;
      const file = await fs.promises.open(join(stagingDir, `library-${uploadId}.part`), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
      try {
        let { size } = await file.stat();
        check(offset === size, 409, "Upload offset mismatch.", { offset: size });
        for await (const chunk of chunks) {
          signal?.throwIfAborted();
          check(size + chunk.length <= row.size, 413, "Upload exceeds declared size.");
          await file.appendFile(chunk);
          size += chunk.length;
        }
        return { offset: size };
      } finally { await file.close(); }
    }));
  }

  // Only verified content gets a name here, and only once it is on the disk.
  async function store(uploadId) {
    return lock(uploadId, () => withSpace(async () => {
      const row = upload(uploadId);
      const { files, stagingDir } = await folder(row.rootId, true);
      const staged = join(stagingDir, `library-${uploadId}.part`), target = join(files, row.sha256);
      let part = await lstat(staged);
      if (!part && row.size === 0) {
        await fs.promises.writeFile(staged, "", { mode: 0o600, flag: "wx" });
        part = await lstat(staged);
      }
      if (part) {
        if (part.size < row.size) return { stored: false, offset: part.size };
        await syncPath(fs, staged);
        if (!await held(staged, row)) {
          await fs.promises.rm(staged, { force: true });
          return { stored: false, offset: 0, damaged: true };
        }
        if (await held(target, row)) await fs.promises.rm(staged);
        else await fs.promises.rename(staged, target);
      } else {
        // The answer to an earlier call was lost. An untouched file needs no second reading, which for a large one
        // could outlast every retry. A touched one is verified again.
        const same = row.stored && await lstat(target) && await stamp(target) === row.stored;
        if (same) return { stored: true, offset: row.size };
        if (!row.stored || !await held(target, row)) {
          sql.run`UPDATE lib_library_uploads SET stored=NULL WHERE uploadId=${uploadId}`;
          return { stored: false, offset: 0 };
        }
      }
      await syncPath(fs, target);
      await syncPath(fs, files);
      sql.run`UPDATE lib_library_uploads SET stored=${await stamp(target)} WHERE uploadId=${uploadId}`;
      return { stored: true, offset: row.size };
    }));
  }

  // The home asks for this once its catalog says nobody needs the upload. A file under `files/` stays, because
  // another version can share its content.
  async function forget(uploadId) {
    return lock(uploadId, async () => {
      const row = sql.get`SELECT rootId FROM lib_library_uploads WHERE uploadId=${uploadId}`;
      if (!row) return true;
      const { stagingDir } = await folder(row.rootId, true);
      await fs.promises.rm(join(stagingDir, `library-${uploadId}.part`), { force: true });
      sql.run`DELETE FROM lib_library_uploads WHERE uploadId=${uploadId}`;
      return true;
    });
  }

  // The home asks for this after a permanent deletion. An upload that names the same content still needs it, and so
  // can a recovery point, which the export removes later together with the content. Nothing can come between the last
  // check and the removal.
  async function remove(rootId, sha256) {
    check(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), 400, "Invalid file version.");
    const { files } = await folder(rootId, true);
    return lock(points?.contentLock(rootId) ?? rootId, async () => {
      if (await points?.keeps(rootId, sha256)) return false;
      if (sql.get`SELECT 1 FROM lib_library_uploads WHERE rootId=${rootId} AND sha256=${sha256}`) return false;
      fs.rmSync(join(files, sha256), { force: true });
      return true;
    });
  }

  async function openFile(rootId, sha256, { offset = 0, length } = {}) {
    check(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), 400, "Invalid file version.");
    check(Number.isSafeInteger(offset) && offset >= 0 && (length === undefined || (Number.isSafeInteger(length) && length >= 0)), 400, "Invalid range.");
    const { files } = await folder(rootId);
    const { O_RDONLY, O_NOFOLLOW = 0 } = fs.constants;
    const file = await fs.promises.open(join(files, sha256), O_RDONLY | O_NOFOLLOW).catch(error => {
      check(error.code !== "ENOENT", 404, "This version is missing from storage.");
      throw error;
    });
    try {
      const { size } = await file.stat();
      const count = Math.max(0, Math.min(length ?? size, size - offset));
      if (count) return { totalSize: size, start: offset, length: count, stream: file.createReadStream({ start: offset, end: offset + count - 1 }) };
      await file.close();
      return { totalSize: size, start: offset, length: 0, stream: [] };
    } catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
  }

  // Lets another computer read one version directly, for a short time after the home checked its access.
  async function ticket(rootId, sha256) {
    const opened = await openFile(rootId, sha256, { length: 0 });
    for (const [key, { expires }] of tickets) if (expires <= now()) tickets.delete(key);
    const key = randomBytes(32).toString("base64url");
    tickets.set(key, { rootId, sha256, expires: now() + TICKET_MS });
    return { ticket: key, size: opened.totalSize };
  }

  function open(key, range) {
    const entry = tickets.get(key);
    check(entry && entry.expires > now(), 404, "Ask for this version again.");
    return openFile(entry.rootId, entry.sha256, range);
  }

  return { has: rootId => roots.has(rootId), expect, append, store, forget, remove, ticket, open, openFile };
}

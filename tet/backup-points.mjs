// SPDX-License-Identifier: MPL-2.0
// Recovery points on a storage host. The backup root and the library root sit side by side in one synchronized
// folder. Every object is named after its content and never changes. A point is a manifest of the objects it needs,
// so sync may deliver them in any order and an earlier point stays whole while the next one arrives.
import { createHash, hash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const SHA = "[a-f0-9]{64}";
const KINDS = {
  databases: new RegExp(`^(${SHA})$`),
  conversations: new RegExp(`^${SHA}-(${SHA})\\.json$`),
  points: /^\d{8}T\d{6}Z-([a-f0-9]{16})\.json$/,
  files: new RegExp(`^(${SHA})$`),
};
// Sync clients can take many deletions at once for an accident and stop. The rest waits for the next run.
const MAX_REMOVED = 200;
const WAIT_MS = 10_000;

function check(ok, status, message) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

// Microsoft's QuickXorHash, the only content hash OneDrive reports. Byte i lands at bit 11 * i of 160, which repeats
// every 160 bytes.
export function quickXor() {
  const folded = new Uint8Array(160);
  let length = 0;
  return {
    update(bytes) {
      let at = length % 160;
      for (let i = 0; i < bytes.length; i++) {
        folded[at] ^= bytes[i];
        if (++at === 160) at = 0;
      }
      length += bytes.length;
    },
    digest() {
      const out = Buffer.alloc(20), size = Buffer.alloc(8);
      folded.forEach((byte, i) => {
        const bit = i * 11 % 160, at = bit >> 3, shift = bit & 7;
        out[at] ^= byte << shift;
        out[(at + 1) % 20] ^= byte >> (8 - shift);
      });
      size.writeBigUInt64LE(BigInt(length));
      size.forEach((byte, i) => { out[12 + i] ^= byte; });
      return out.toString("base64");
    },
  };
}

// Rows outside imported history whose content a point keeps in the library, and what identifies them.
export const CONTENT_KEYS = { lib_revisions: "revisionId", tet_job_files: "json_array(threadId,eventId,id)" };

// What a manifest needs, as paths inside the two folders.
export const neededBy = ({ databases, conversations, files }) => [
  ...Object.values(databases).map(sha => "databases/" + sha),
  ...conversations.map(row => "conversations/" + row.name),
  ...files.map(sha => "files/" + sha),
];

export function createBackupPoints(db, { backupRoots, libraryRoots, verify, lock, fs, spaceIndex }) {
  if (!backupRoots.size || !libraryRoots.size) return null;
  db.exec(`CREATE TABLE IF NOT EXISTS lib_backup_checked (
      path TEXT PRIMARY KEY, stamp TEXT NOT NULL, sha256 TEXT NOT NULL, quickXor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lib_backup_content (rootId TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(rootId, sha256))`);
  const sql = db.createTagStore();
  const jobs = new Map(), manifests = new Map();
  const missing = error => { if (error.code !== "ENOENT") throw error; };
  const contentLock = rootId => "backup-content:" + rootId;

  function folders({ rootId, libraryRootId }, writable = false) {
    check(backupRoots.has(rootId) && libraryRoots.has(libraryRootId), 404, "Backup root not configured.");
    const backup = verify(backupRoots.get(rootId), { requireWritable: writable });
    const library = verify(libraryRoots.get(libraryRootId), { requireWritable: writable });
    check(dirname(backup.realPath) === dirname(library.realPath), 409, "Keep the backup and the library side by side.");
    return { backup, library };
  }
  const placeOf = ({ backup, library }, kind) => join((kind === "files" ? library : backup).realPath, kind);

  async function entries(at, kinds = Object.keys(KINDS)) {
    const found = [];
    for (const kind of kinds) {
      const folder = placeOf(at, kind);
      const stat = await fs.promises.lstat(folder).catch(missing);
      check(!stat || stat.isDirectory(), 403, "Invalid backup folder.");
      if (!stat) continue;
      for (const name of await fs.promises.readdir(folder)) {
        const sha = KINDS[kind].exec(name)?.[1];
        const path = join(folder, name);
        const file = sha && await fs.promises.lstat(path, { bigint: true }).catch(missing);
        if (!file?.isFile()) continue;
        found.push({ kind, name, sha, path, size: Number(file.size), writtenAt: Number(file.mtimeMs),
          stamp: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":") });
      }
    }
    return found;
  }

  async function measure({ path, stamp }) {
    const file = await fs.promises.open(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(missing);
    if (!file) return;
    try {
      const sha = createHash("sha256"), xor = quickXor();
      for await (const bytes of file.createReadStream({ autoClose: false })) {
        sha.update(bytes);
        xor.update(bytes);
      }
      await file.sync();
      sql.run`INSERT OR REPLACE INTO lib_backup_checked VALUES (${path}, ${stamp}, ${sha.digest("hex")}, ${xor.digest()})`;
    } finally { await file.close(); }
  }

  // Only content that was read back since its last change counts. A damaged file counts as absent. A sync client sets
  // a file's times again once it has sent it, so a file changed since its reading is read again at once.
  async function verified(found) {
    const held = [];
    for (const entry of found) {
      const read = () => sql.get`SELECT stamp, sha256, quickXor FROM lib_backup_checked WHERE path=${entry.path}`;
      if ((read()?.stamp ?? entry.stamp) !== entry.stamp) await measure(entry);
      const checked = read();
      if (checked?.stamp === entry.stamp && checked.sha256.startsWith(entry.sha)) held.push({ ...entry, checked });
    }
    return held;
  }

  async function readBack(at, job) {
    const all = await entries(at);
    const open = all.filter(({ path, stamp }) => sql.get`SELECT stamp FROM lib_backup_checked WHERE path=${path}`?.stamp !== stamp);
    job.left = open.length;
    for (const entry of open) {
      await measure(entry);
      job.left--;
    }
    const kept = new Set(all.map(entry => entry.path));
    for (const { path } of sql.all`SELECT path FROM lib_backup_checked`) {
      if ([at.backup, at.library].some(({ realPath }) => path.startsWith(realPath + "/")) && !kept.has(path)) {
        sql.run`DELETE FROM lib_backup_checked WHERE path=${path}`;
      }
    }
  }

  // Reads back what is new or changed. A large library takes longer than one answer may, so it goes on in between.
  async function settle(ids) {
    const at = folders(ids), key = JSON.stringify([ids.rootId, ids.libraryRootId]);
    let job = jobs.get(key);
    if (!job) {
      jobs.set(key, job = { left: 1 });
      job.done = readBack(at, job).finally(() => jobs.delete(key));
      job.done.catch(() => {});
    }
    const stop = new AbortController();
    try {
      await Promise.race([job.done, delay(WAIT_MS, undefined, { signal: stop.signal })]);
    } finally { stop.abort(); }
    return { left: jobs.get(key) === job ? Math.max(1, job.left) : 0 };
  }

  // A point's file never changes, so one reading is enough.
  async function manifest(at, name) {
    check(KINDS.points.test(name), 400, "Invalid backup point.");
    const path = join(placeOf(at, "points"), name);
    if (!manifests.has(path)) {
      const value = JSON.parse(await fs.promises.readFile(path, "utf8"));
      manifests.set(path, { value, needs: new Set(neededBy(value)) });
    }
    return manifests.get(path);
  }

  async function pointsOf(at) {
    const held = (await verified(await entries(at, ["points"]))).sort((a, b) => a.name < b.name ? -1 : 1);
    // A sync client moves a file's time to when it sent it. Only the time in the manifest says when the point was made.
    return Promise.all(held.map(async ({ name }) => {
      const point = await manifest(at, name);
      return { name, madeAt: Date.parse(point.value.createdAt), ...point };
    }));
  }

  // The next point does not exist yet, but conversations exported since the newest one already rely on their files.
  // The export doesn't send content again that is here, so its age says nothing.
  async function filesSince(at, newest) {
    const files = new Set();
    for (const { path, writtenAt } of await entries(at, ["conversations"])) {
      if (newest && (writtenAt < newest.madeAt || newest.needs.has("conversations/" + basename(path)))) continue;
      const { messages } = JSON.parse(await fs.promises.readFile(path, "utf8"));
      for (const file of messages.flatMap(message => message.files)) if (file.sha256) files.add(file.sha256);
    }
    return files;
  }

  async function read(ids, what, name) {
    const at = folders(ids);
    if (what === "spaceIndex") {
      const { files, unavailable } = await spaceIndex(dirname(at.backup.realPath));
      // A temporarily missing volume must not erase the only mapping from the next point.
      if (unavailable.size) {
        const previous = (await pointsOf(at)).at(-1)?.value;
        for (const row of previous?.spaceFiles ?? []) {
          if (unavailable.has(row.spaceId)) files.push({ ...row, unavailable: true });
        }
      }
      return files;
    }
    if (what === "point") return (await manifest(at, name)).value;
    const held = await verified(await entries(at));
    check(what === "state" || what === "hashes", 400, "Unknown backup reading.");
    const present = new Map(held.map(entry => [entry.kind + "/" + entry.name, entry]));
    const points = what === "hashes" ? [{ name, ...await manifest(at, name) }] : await pointsOf(at);
    const index = points.some(point => point.value.spaceFiles?.length)
      ? await spaceIndex(dirname(at.backup.realPath), what === "hashes") : null;
    const spaces = new Map(index?.files.map(row => [row.syncHash, row]));
    // Count from the manifest. Listing only what survived silently drops lost objects.
    function inventory({ name, needs, value }) {
      const rows = [...needs, "points/" + name].map(key => {
        const entry = present.get(key);
        return entry && [[basename(dirname(dirname(entry.path))), entry.kind, entry.name].join("/"), entry.size, entry.checked.quickXor];
      });
      for (const row of value.spaceFiles ?? []) {
        const local = spaces.get(row.syncHash);
        // Space folders are mutable. A completed scan distinguishes a move or deletion from a missing mount.
        if (!local && index.scanned.has(row.spaceId)) continue;
        rows.push(local && !local.dataless ? local.cloud ?? true : undefined);
      }
      return rows;
    }
    if (what === "hashes") return inventory(points[0]).map(row => row ?? []);
    const names = kind => held.filter(entry => entry.kind === kind).map(entry => entry.name);
    const legacy = await fs.promises.readdir(join(at.backup.realPath, "threads")).catch(missing) ?? [];
    return { folders: { backup: basename(at.backup.realPath), library: basename(at.library.realPath) },
      points: points.map(point => ({ name: point.name, missing: inventory(point).filter(row => !row).length,
        // In manifest order, so only a change to the files checked for this point expires the daily check.
        spaceStamp: hash("sha256", JSON.stringify(point.value.spaceFiles?.map(row => spaces.get(row.syncHash)?.sha256) ?? [])) })),
      databases: names("databases"), conversations: names("conversations"),
      files: held.filter(entry => entry.kind === "files").map(entry => [entry.name, entry.size]),
      legacy: legacy.map(file => /^([a-f0-9]{64})\.json$/.exec(file)?.[1]).filter(Boolean) };
  }

  // Takes a staged manifest only when everything it names is here and was read back.
  function commit(ids, staged, name, place) {
    return lock(contentLock(ids.libraryRootId), async () => {
      const at = folders(ids, true);
      const value = JSON.parse(await fs.promises.readFile(staged, "utf8"));
      check(value?.version === 1 && Array.isArray(value.missing) && value.library === basename(at.library.realPath), 400, "Invalid backup point.");
      const held = new Set((await verified(await entries(at, ["databases", "conversations", "files"]))).map(entry => entry.kind + "/" + entry.name));
      const known = new Set(value.missing);
      const absent = neededBy(value).filter(path => !held.has(path) && !known.has(path));
      if (absent.length) return { missing: absent.length };
      place(staged, join(placeOf(at, "points"), name));
      const folder = await fs.promises.open(placeOf(at, "points"), "r");
      try { await folder.sync(); } finally { await folder.close(); }
      return { missing: 0 };
    });
  }

  // A superseded conversation or database goes at once unless a point still needs it.
  function drop(ids, object) {
    return lock(contentLock(ids.libraryRootId), async () => {
      const [kind, name] = String(object).split("/");
      check(["conversations", "databases"].includes(kind) && KINDS[kind].test(name) && object === kind + "/" + name, 400, "Invalid backup path.");
      const at = folders(ids, true);
      if ((await pointsOf(at)).some(({ needs }) => needs.has(object))) return false;
      await fs.promises.rm(join(placeOf(at, kind), name), { force: true });
      return true;
    });
  }

  // Content the export brought here itself, or that a permanent deletion left for it to remove.
  const own = (rootId, sha256) => sql.run`INSERT OR IGNORE INTO lib_backup_content VALUES (${rootId}, ${sha256})`;

  // Whether a point or a conversation exported since still needs this content. If so, the export removes it later.
  async function keeps(libraryRootId, sha256) {
    const library = verify(libraryRoots.get(libraryRootId));
    for (const root of backupRoots.values()) {
      const backup = verify(root);
      if (dirname(backup.realPath) !== dirname(library.realPath)) continue;
      const at = { backup, library }, points = await pointsOf(at);
      if (points.some(({ needs }) => needs.has("files/" + sha256)) || (await filesSince(at, points.at(-1))).has(sha256)) {
        own(libraryRootId, sha256);
        return true;
      }
    }
    return false;
  }

  function prune(ids, keep) {
    return lock(contentLock(ids.libraryRootId), async () => {
      const at = folders(ids, true);
      const points = await pointsOf(at), newest = points.at(-1);
      check(newest && Array.isArray(keep) && keep.includes(newest.name), 409, "Keep the newest backup point.");
      const removed = [];
      const remove = async (kind, name) => {
        await fs.promises.rm(join(placeOf(at, kind), name), { force: true });
        removed.push(kind + "/" + name);
      };
      for (const { name } of points) if (!keep.includes(name)) await remove("points", name);
      const needed = new Set(points.filter(({ name }) => keep.includes(name)).flatMap(({ needs }) => [...needs]));
      for (const sha of await filesSince(at, newest)) needed.add("files/" + sha);
      // Anything newer can belong to the next point.
      for (const { kind, name, writtenAt } of await entries(at, ["databases", "conversations", "files"])) {
        if (removed.length >= MAX_REMOVED) break;
        if (needed.has(kind + "/" + name) || writtenAt >= newest.madeAt) continue;
        if (kind === "files") {
          const { libraryRootId } = ids;
          if (!sql.get`SELECT 1 FROM lib_backup_content WHERE rootId=${libraryRootId} AND sha256=${name}`) continue;
          // A delivery brought the same content since. It belongs to the library now.
          const delivered = sql.get`SELECT 1 FROM lib_library_uploads WHERE rootId=${libraryRootId} AND sha256=${name}`;
          sql.run`DELETE FROM lib_backup_content WHERE rootId=${libraryRootId} AND sha256=${name}`;
          if (delivered) continue;
        }
        await remove(kind, name);
      }
      return { files: removed.filter(path => path.startsWith("files/")).map(path => path.slice(6)), more: removed.length >= MAX_REMOVED };
    });
  }

  // Takes one conversation over from the earlier format, whose files stay as they are. Its computer may be gone.
  async function adopt(ids, key) {
    check(new RegExp(`^${SHA}$`).test(key), 400, "Invalid backup path.");
    const at = folders(ids, true);
    const bytes = await fs.promises.readFile(join(at.backup.realPath, "threads", key + ".json"));
    const { environmentId, threadId, space, messages } = JSON.parse(bytes);
    check(createHash("sha256").update(JSON.stringify([environmentId, threadId])).digest("hex") === key, 409, "Thread identity mismatch.");
    const files = new Set(messages.flatMap(message => message.files).map(file => file.sha256).filter(Boolean));
    const put = async (stage, target, write) => {
      const temp = join(stage, `adopt-${process.pid}-${basename(target)}.part`);
      try {
        await write(temp);
        await fs.promises.mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await fs.promises.rename(temp, target);
      } finally { await fs.promises.rm(temp, { force: true }); }
    };
    for (const sha of files) {
      check(KINDS.files.test(sha), 409, "Invalid backup file reference.");
      const source = join(at.backup.realPath, "files", sha), target = join(placeOf(at, "files"), sha);
      if (await fs.promises.lstat(target).catch(missing) || !(await fs.promises.lstat(source).catch(missing))?.isFile()) continue;
      await put(at.library.stagingDir, target, temp => fs.promises.copyFile(source, temp, fs.constants.COPYFILE_FICLONE));
      own(ids.libraryRootId, sha);
    }
    const name = `${key}-${createHash("sha256").update(bytes).digest("hex")}.json`;
    await put(at.backup.stagingDir, join(placeOf(at, "conversations"), name), temp => fs.promises.writeFile(temp, bytes, { mode: 0o600 }));
    return { name, environmentId, threadId, spaceId: space.id, files: [...files] };
  }

  return { settle, read, commit, drop, prune, adopt, own, keeps, contentLock };
}

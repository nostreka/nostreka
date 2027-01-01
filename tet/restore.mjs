// SPDX-License-Identifier: MPL-2.0
import { createHash, hash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CONTENT_KEYS, neededBy } from "./backup-points.mjs";
import { createLibrary } from "./library.mjs";
import { putRevision } from "./file-history.mjs";
import { writePrivateJsonAtomic } from "./private-json.mjs";

function readFile(files, sha256) {
  if (!/^[a-f0-9]{64}$/.test(sha256) || !lstatSync(files).isDirectory())
    throw new Error("Invalid attachment reference.");
  const path = join(files, sha256);
  if (!lstatSync(path).isFile()) throw new Error("Invalid attachment.");
  const bytes = readFileSync(path);
  if (hash("sha256", bytes) !== sha256) throw new Error("Attachment checksum mismatch.");
  return bytes;
}

// The snapshot keeps imported files as rows without bytes. Older snapshots carry the bytes and need nothing.
function restoreFiles(db, files) {
  const rows = db.prepare(`SELECT f.rowid id, f.seq, file.fullkey path, file.value->>'name' name, file.value->>'sha256' sha256,
      t.info->>'title' title
    FROM lib_files f JOIN lib_messages m USING(seq) JOIN lib_threads t ON t.key=m.thread, json_each(m.body,'$.files') file
    WHERE f.bytes IS NULL AND file.value->>'id'=f.id ORDER BY sha256`).all();
  const write = db.prepare("UPDATE lib_files SET bytes=? WHERE rowid=?");
  // A file marked missing shows as unavailable in History. Its row stays, so a later run can still restore it.
  const mark = db.prepare("UPDATE lib_messages SET body=json_set(body,?||'.missing',json(?)) WHERE seq=?");
  const failed = [];
  let last;
  db.exec("BEGIN");
  for (const { id, seq, path, name, sha256, title } of rows) {
    if (last?.sha256 !== sha256) {
      last = { sha256 };
      try { last.bytes = readFile(files, sha256); } catch (e) {
        last.error = e.code === "ENOENT" ? "File missing from the backup." : e.message;
      }
    }
    if (last.bytes) write.run(last.bytes, id);
    else failed.push(`${title} / ${name} (${sha256}): ${last.error}`);
    mark.run(path, String(!last.bytes), seq);
  }
  db.exec("COMMIT");
  console.log(`Restored ${rows.length - failed.length} files of imported history.`);
  if (failed.length) {
    console.error(`Could not restore ${failed.length} files:\n${failed.join("\n")}`);
    process.exitCode = 1;
  }
}

function* conversationFiles(messages) {
  for (const message of messages) for (const file of message.files) if (file.missing !== true || file.sha256 !== undefined) yield file;
}

function importRecord(db, lib, record) {
  const { space } = record;
  // A Space may be newer than the daily snapshot. Preserve its identity and privacy.
  db.prepare("INSERT OR IGNORE INTO lib_spaces(id,name,seesOthers,visibleToOthers) VALUES (?,?,?,?)")
    .run(space.id, space.name, Number(space.seesOthers), Number(space.visibleToOthers));
  lib.importConversation({ ...record, source: "backup" }, { spaceId: space.id });
}

// A home merged with a work engine opens only with both IDs in its configuration, and the backup holds no configuration.
function restoreIdentity(db, dir) {
  const table = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const identity = table("tet_owner") && db.prepare("SELECT owner, home FROM tet_owner").get();
  if (!identity) return;
  const engine = table("tet_merged_engine") && db.prepare("SELECT environmentId FROM tet_merged_engine").get()?.environmentId;
  const config = join(dir, "config.json");
  if (engine && !existsSync(config)) {
    writePrivateJsonAtomic(config, { owner: identity.owner, homeEnvironmentId: identity.home, mergedEngineId: engine, tetOnly: false,
      devices: [randomBytes(32).toString("base64url")] });
  }
  console.log(`Environment ID for this home: ${engine || identity.home}`);
}

function restoreExport(root, dir) {
  const database = join(dir, "tet.sqlite");
  if (!lstatSync(database).isFile()) throw new Error("Place the home snapshot first.");
  using lock = new DatabaseSync(database + ".lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  using db = new DatabaseSync(database);
  db.exec("PRAGMA foreign_keys=ON");
  const lib = createLibrary(db);
  restoreIdentity(db, dir);
  const threads = join(root, "threads");
  const files = join(root, "files");
  // A home without exported conversations has no thread folder.
  if (!existsSync(threads) && !existsSync(join(root, "home"))) throw new Error("Not a backup folder.");
  restoreFiles(db, files);
  if (!existsSync(threads)) return 0;
  if (!lstatSync(threads).isDirectory()) throw new Error("Invalid thread directory.");
  let count = 0;
  for (const entry of readdirSync(threads, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const record = JSON.parse(readFileSync(join(threads, entry.name), "utf8"));
    if (hash("sha256", JSON.stringify([record.environmentId, record.threadId])) + ".json" !== entry.name)
      throw new Error("Thread identity mismatch.");
    for (const file of conversationFiles(record.messages)) file.base64 = readFile(files, file.sha256).toString("base64");
    importRecord(db, lib, record);
    count++;
  }
  return count;
}

const POINT = /^\d{8}T\d{6}Z-([a-f0-9]{16})\.json$/;

// In pieces, because a version can be larger than one buffer may be.
function fileDigest(path) {
  const sha = createHash("sha256"), piece = Buffer.alloc(4 << 20), fd = openSync(path, "r");
  try {
    for (let read; (read = readSync(fd, piece));) sha.update(piece.subarray(0, read));
  } finally { closeSync(fd); }
  return sha.digest("hex");
}

// Objects are checked against the hash in their name, whatever order the sync brought them in.
function createObjects(root) {
  const seen = new Map();
  const digest = path => {
    if (!seen.has(path)) {
      let sha = null;
      try { if (lstatSync(path).isFile()) sha = fileDigest(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
      seen.set(path, sha);
    }
    return seen.get(path);
  };
  const place = (library, name) => name.startsWith("files/") ? join(dirname(root), library, name) : join(root, name);
  return { place, intact: (library, name) => digest(place(library, name)) === name.match(/[a-f0-9]{64}(?=(?:\.json)?$)/)[0] };
}

function readPoints(root) {
  const folder = join(root, "points");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter(name => POINT.test(name)).sort().reverse().flatMap(name => {
    const bytes = readFileSync(join(folder, name));
    if (!hash("sha256", bytes).startsWith(POINT.exec(name)[1])) return [];
    const point = JSON.parse(bytes);
    if (point.version !== 1 || !/^[^/\\]+$/.test(point.library) || /^\.+$/.test(point.library)) return [];
    return [{ name, ...point }];
  });
}

// What the person deleted or hid after the restored point stays deleted and hidden.
function applyLater(db, lib, { deleted, removed, spaces, documents }) {
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_deleted_items'").get();
  // A split can leave either half in the trash. Regroup only the versions affected
  // by a deletion before applying it. Older manifests have only the document ID.
  if (has && deleted.some(item => item.revisions)) {
    const sql = db.createTagStore();
    const targets = new Map(documents.map(doc => [doc.revisionId, doc]));
    const deletedIds = new Set(deleted.map(item => item.id));
    for (const { id, revisions } of deleted) {
      for (const { revisionId, version } of revisions ?? []) targets.set(revisionId, { id, version });
    }
    for (const { id, revisionId, spaceId } of sql.all`SELECT id, revisionId, spaceId FROM lib_revisions WHERE data->'stored' IS NOT NULL`) {
      const target = targets.get(revisionId);
      if (target && id !== target.id && (deletedIds.has(id) || deletedIds.has(target.id))) {
        putRevision(sql, revisionId, { id: target.id, version: target.version });
        if (spaceId === null && target.spaceId) {
          // The original was in the trash at this point. Its surviving half may
          // have been restored to a Space that did not exist yet.
          const to = sql.get`SELECT id FROM lib_spaces WHERE id=${target.spaceId}`?.id ??
            sql.get`SELECT spaceId FROM lib_deleted_items WHERE id=${id} AND spaceId IN (SELECT id FROM lib_spaces)`?.spaceId;
          if (!to) {
            // A Space can be removed while its files are in the trash. Keep the
            // split part recoverable there until the owner picks another Space.
            sql.run`INSERT OR IGNORE INTO lib_deleted_items(id,spaceId,name,deletedAt)
              SELECT ${target.id}, d.spaceId, r.data->>'name', d.deletedAt FROM lib_deleted_items d
              JOIN lib_revisions r ON r.revisionId=${revisionId} WHERE d.id=${id}`;
            continue;
          }
          sql.run`UPDATE lib_revisions SET spaceId=${to} WHERE revisionId=${revisionId}`;
          // Lift only this version's trash markers. The newest point's removals
          // are applied below, including any later removal of the attachment.
          for (const file of sql.all`SELECT key->>0 environmentId, attachmentId, input->>'sha256' sha256
            FROM lib_deliveries WHERE itemId=${target.id} AND revisionId=${revisionId} AND attachmentId IS NOT NULL`) lib.showFile(file);
        }
      }
    }
    sql.run`DELETE FROM lib_deleted_items WHERE state='trash' AND NOT EXISTS
      (SELECT 1 FROM lib_revisions WHERE id=lib_deleted_items.id)`;
  }
  for (const { id, spaceId, state, deletedAt } of has ? deleted : []) {
    const name = db.prepare("SELECT data->>'name' name FROM lib_revisions WHERE id=? ORDER BY seq DESC").get(id)?.name;
    if (!name && state === "trash") continue;
    db.prepare("INSERT OR REPLACE INTO lib_deleted_items(id,spaceId,name,state,deletedAt) VALUES (?,?,?,?,?)").run(id, spaceId, name ?? "", state, deletedAt);
    if (state === "trash") db.prepare("UPDATE lib_revisions SET spaceId=NULL WHERE id=?").run(id);
    else db.prepare("DELETE FROM lib_revisions WHERE id=?").run(id);
  }
  for (const key of removed) db.prepare("INSERT OR IGNORE INTO lib_removed VALUES (?)").run(key);
  for (const { id, seesOthers, visibleToOthers } of spaces)
    db.prepare("UPDATE lib_spaces SET seesOthers=?, visibleToOthers=? WHERE id=?").run(seesOthers, visibleToOthers, id);
}

// The library's versions stay where they are. The storage host takes the synchronized folder as it is.
function restorePoint(root, dir, points, storageHost, chosen) {
  const objects = createObjects(root);
  const absent = point => neededBy(point).filter(name => !objects.intact(point.library, name));
  const newest = points[0];
  const marker = join(dir, "restore-point.json");
  if (existsSync(marker)) {
    const resume = JSON.parse(readFileSync(marker, "utf8"));
    if ((chosen && chosen !== resume.point) || !points.some(row => row.name === resume.point))
      throw new Error("Resume the original recovery point or use an empty directory.");
    chosen = resume.point;
  }
  let point = chosen ? points.find(row => row.name === chosen) : points.find(row => !absent(row).length);
  if (!point) {
    point = newest;
    console.error("No point is complete. Restoring what is left of the newest one.");
  } else if (!chosen && point !== newest) {
    console.error(`The point from ${newest.createdAt} lacks ${absent(newest).length} files. To restore it anyway, name ${join(root, "points", newest.name)}.`);
  }
  const lost = absent(point);
  // A move and a download that hasn't arrived yet both leave the old path absent.
  // Keep the registration pending so a second attempt can still bind the original ID.
  const pending = new Set(point.spaceFiles?.map(row => row.syncHash).filter(Boolean));
  const trees = new Set(point.spaceFiles?.map(row => row.treeHash));
  function findPaths(path, prefix) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!pending.size) return;
      if (!prefix && !trees.has(hash("sha256", entry.name.normalize("NFC")))) continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) findPaths(join(path, entry.name), name + "/");
      else if (entry.isFile()) pending.delete(hash("sha256", name.normalize("NFC")));
    }
  }
  if (pending.size) findPaths(dirname(root), "");
  if (pending.size) {
    console.error(`Missing or moved Space files: ${pending.size}. Finish downloading and retry the same point to recover their links.`);
    process.exitCode = 1;
  }
  const { library } = point;
  if (lost.some(name => name.startsWith("databases/"))) throw new Error("The databases of this point are missing or damaged.");
  const targets = [["tasks.db", join(dir, "tasks/tasks.db")], ["tet.sqlite", join(dir, "tet.sqlite")]];
  const identity = JSON.stringify({ point: point.name, host: storageHost ?? point.storageHostId, databases: point.databases });
  mkdirSync(join(dir, "tasks"), { recursive: true, mode: 0o700 });
  if (existsSync(marker)) {
    if (readFileSync(marker, "utf8") !== identity)
      throw new Error("This destination belongs to another recovery point or storage host. Resume the original point or use an empty directory.");
  } else {
    if (targets.some(([, target]) => existsSync(target))) throw new Error("Existing databases without a recovery marker. Use an empty directory.");
    writeFileSync(marker, identity, { flag: "wx", mode: 0o600 });
  }
  for (const [name, target] of targets) {
    if (existsSync(target)) continue;
    copyFileSync(objects.place(library, "databases/" + point.databases[name]), target + ".part");
    chmodSync(target + ".part", 0o600);
    renameSync(target + ".part", target);
  }
  const database = join(dir, "tet.sqlite");
  using lock = new DatabaseSync(database + ".lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  using db = new DatabaseSync(database);
  db.exec("PRAGMA foreign_keys=ON");
  const lib = createLibrary(db);
  restoreIdentity(db, dir);
  const files = join(dirname(root), library, "files");
  const host = storageHost ?? point.storageHostId;
  db.exec("BEGIN");
  if (point !== newest) applyLater(db, lib, newest);
  // A prior attempt may already have imported a conversation retired by a later point.
  const deleted = new Set(newest.deletedThreads);
  if (deleted.size) {
    for (const { key } of db.prepare("SELECT key FROM lib_threads WHERE key->>'source'='backup'").all()) {
      const ref = JSON.parse(key);
      if (deleted.has(hash("sha256", JSON.stringify([ref.environmentId, ref.threadId])))) lib.remove(ref);
    }
  }
  db.prepare("UPDATE lib_revisions SET data=json_set(data,'$.stored.hostId',?,'$.stored.rootId',?) WHERE data->'stored' IS NOT NULL")
    .run(host, point.libraryRootId);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_deliveries'").get())
    db.prepare("UPDATE lib_deliveries SET hostId=?, rootId=? WHERE hostId<>''").run(host, point.libraryRootId);
  // The Space folders are in the same synchronized folder, so they come back on the same host.
  db.prepare("UPDATE lib_spaces SET storageHostId=? WHERE storageHostId=?").run(host, point.storageHostId);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='lib_storage_defaults'").get())
    db.prepare("UPDATE lib_storage_defaults SET hostId=? WHERE hostId=?").run(host, point.storageHostId);
  // Only the storage host can match the paths. Let it read this exact point on first registration.
  if (point.spaceFiles?.length) {
    const pending = db.prepare("INSERT OR REPLACE INTO lib_space_restore VALUES (?,?,?)");
    for (const spaceId of new Set(point.spaceFiles.map(row => row.spaceId))) {
      if (db.prepare("UPDATE lib_spaces SET storageHostId=?, folderCreated=0 WHERE id=? AND (storageHostId IS NULL OR storageHostId=?)")
        .run(host, spaceId, host).changes) pending.run(spaceId, point.backupRootId, point.name);
    }
  }
  // The point holds a hash in place of each content. One that stays missing moves to its own table, so that nothing
  // takes the hash for the content. The next export names it, and a later run can still fill it.
  db.exec("CREATE TABLE IF NOT EXISTS lib_missing_content(source TEXT, key TEXT, sha256 TEXT NOT NULL, PRIMARY KEY(source,key))");
  for (const [table, key] of Object.entries(CONTENT_KEYS)) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
    db.exec(`INSERT OR REPLACE INTO lib_missing_content SELECT '${table}', ${key}, bytes FROM ${table} WHERE typeof(bytes)='text';
      UPDATE ${table} SET bytes=NULL WHERE typeof(bytes)='text'`);
    const put = db.prepare(`UPDATE ${table} SET bytes=? WHERE ${key}=?`);
    for (const { key: row, sha256 } of db.prepare("SELECT key, sha256 FROM lib_missing_content WHERE source=?").all(table)) {
      if (!objects.intact(library, "files/" + sha256)) continue;
      put.run(readFile(files, sha256), row);
      db.prepare("DELETE FROM lib_missing_content WHERE source=? AND key=?").run(table, row);
    }
  }
  db.exec("COMMIT");
  restoreFiles(db, files);

  const folder = join(root, "conversations"), keyOf = name => name.slice(0, 64);
  const load = name => objects.intact(library, "conversations/" + name) ? JSON.parse(readFileSync(join(folder, name), "utf8")) : null;
  const lastAt = ({ messages }) => messages.reduce((last, { createdAt }) => createdAt > last ? createdAt : last, "");
  const listed = Map.groupBy(new Set(points.flatMap(row => row.conversations.map(({ name }) => name))), keyOf);
  const names = new Set([...listed.values()].flat());
  const since = Map.groupBy((existsSync(folder) ? readdirSync(folder) : [])
    .filter(name => /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name) && !names.has(name)), keyOf);
  // A conversation that the newest point no longer has was deleted. One that no point has yet is new.
  const keys = [...newest.conversations.map(({ name }) => keyOf(name)), ...[...since.keys()].filter(key => !listed.has(key) && !deleted.has(key))];
  let count = 0, later = 0;
  for (const key of keys) {
    let record = null;
    for (const name of listed.get(key) ?? []) if (record = load(name)) break;
    // Records saved after the points win. An interrupted export can also have left an older one.
    for (const row of (since.get(key) ?? []).map(load)) if (row && (!record || lastAt(row) >= lastAt(record))) {
      record = row;
      later++;
    }
    if (!record) {
      lost.push("conversations/" + key);
      continue;
    }
    if (hash("sha256", JSON.stringify([record.environmentId, record.threadId])) !== key) throw new Error("Thread identity mismatch.");
    for (const file of conversationFiles(record.messages)) {
      // What the person deleted is no loss.
      const hidden = lib.fileHidden(record.environmentId, file.id);
      if (!hidden && objects.intact(library, "files/" + file.sha256)) {
        file.base64 = readFile(files, file.sha256).toString("base64");
        continue;
      }
      file.missing = true;
      if (!hidden) lost.push("files/" + file.sha256);
    }
    importRecord(db, lib, record);
    count++;
  }
  console.log(`Restored the point from ${point.createdAt}${later ? `, with ${later} conversation records saved after it` : ""}.`);
  console.log(`${point.documents.length} file versions are in ${files}. Storage host: ${host}, library root: ${point.libraryRootId}.`);
  if (lost.length) {
    console.error(`Missing or damaged in the backup:\n${[...new Set(lost)].join("\n")}`);
    process.exitCode = 1;
  }
  return count;
}

function restore(path, dir, storageHost) {
  // A single point can be named instead of the whole folder.
  const chosen = statSync(path).isFile() ? basename(path) : undefined;
  const root = chosen ? dirname(dirname(path)) : path;
  const points = readPoints(root);
  if (!points.length && existsSync(join(dir, "restore-point.json"))) throw new Error("The recovery point is missing.");
  if (chosen && !points.some(point => point.name === chosen)) throw new Error("Not a backup point.");
  return points.length ? restorePoint(root, dir, points, storageHost, chosen) : restoreExport(root, dir);
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [, , root, dir = join(process.env.NOSTREKA_HOME, "userdata/secrets/tet"), storageHost] = process.argv;
    console.log(`Imported ${restore(resolve(root), resolve(dir), storageHost)} conversations.`);
  } catch (error) {
    console.error(`Could not import conversations. Check the backup, stop the home and verify the destination.\n${error.message}`);
    process.exitCode = 1;
  }
}

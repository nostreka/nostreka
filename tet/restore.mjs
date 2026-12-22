// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLibrary } from "./library.mjs";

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

function restore(root, dir) {
  const database = join(dir, "tet.sqlite");
  if (!lstatSync(database).isFile()) throw new Error("Place the home snapshot first.");
  using lock = new DatabaseSync(database + ".lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  using db = new DatabaseSync(database);
  db.exec("PRAGMA foreign_keys=ON");
  const lib = createLibrary(db);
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
    const { environmentId, threadId, space, messages } = record;
    if (hash("sha256", JSON.stringify([environmentId, threadId])) + ".json" !== entry.name)
      throw new Error("Thread identity mismatch.");
    for (const message of messages) {
      for (const file of message.files) {
        if (file.missing === true && file.sha256 === undefined) continue;
        file.base64 = readFile(files, file.sha256).toString("base64");
      }
    }
    // A Space may be newer than the daily snapshot. Preserve its identity and privacy.
    db.prepare("INSERT OR IGNORE INTO lib_spaces(id,name,seesOthers,visibleToOthers) VALUES (?,?,?,?)")
      .run(space.id, space.name, Number(space.seesOthers), Number(space.visibleToOthers));
    lib.importConversation({ ...record, source: "backup" }, { spaceId: space.id });
    count++;
  }
  return count;
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [, , root, dir = join(process.env.NOSTREKA_HOME, "userdata/secrets/tet")] = process.argv;
    console.log(`Imported ${restore(resolve(root), resolve(dir))} conversations.`);
  } catch {
    console.error("Could not import conversations. Check the backup, stop the home and verify the destination.");
    process.exitCode = 1;
  }
}

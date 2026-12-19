// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLibrary } from "./library.mjs";

function restoreThreads(root, dir) {
  const database = join(dir, "tet.sqlite");
  if (!lstatSync(database).isFile()) throw new Error("Place the home snapshot first.");
  using lock = new DatabaseSync(database + ".lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  using db = new DatabaseSync(database);
  db.exec("PRAGMA foreign_keys=ON");
  const lib = createLibrary(db);
  const threads = join(root, "threads");
  const files = join(root, "files");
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
        if (!/^[a-f0-9]{64}$/.test(file.sha256) || !lstatSync(files).isDirectory())
          throw new Error("Invalid attachment reference.");
        const path = join(files, file.sha256);
        if (!lstatSync(path).isFile()) throw new Error("Invalid attachment.");
        const bytes = readFileSync(path);
        if (hash("sha256", bytes) !== file.sha256) throw new Error("Attachment checksum mismatch.");
        file.base64 = bytes.toString("base64");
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
    console.log(`Imported ${restoreThreads(resolve(root), resolve(dir))} conversations.`);
  } catch {
    console.error("Could not import conversations. Check the backup, stop the home and verify the destination.");
    process.exitCode = 1;
  }
}

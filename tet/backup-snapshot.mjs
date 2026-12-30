// SPDX-License-Identifier: MPL-2.0
// Keep compaction of large private copies off the home service's event loop.
import { hash } from "node:crypto";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { dir, stage, sent } = workerData;

// Imported files never change and can outweigh everything else, so the copy leaves their bytes out from the
// start. Like VACUUM, fill plain tables first and register views, triggers and the search table afterwards.
async function copyWithoutFiles(source, target) {
  using db = new DatabaseSync(target, { timeout: 5000, enableForeignKeyConstraints: false, defensive: false });
  db.prepare("ATTACH ? AS live").run(pathToFileURL(source).href + "?mode=ro");
  // One transaction keeps every file the copy refers to readable, even if the home deletes it meanwhile.
  db.exec("PRAGMA main.journal_mode=OFF; BEGIN");
  const plain = type => db.prepare(`SELECT name, sql FROM live.sqlite_schema WHERE type=?
    AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL%'`).all(type);
  for (const { name, sql } of plain("table")) {
    db.exec(sql);
    db.exec(name === "lib_files" ? "INSERT INTO main.lib_files(seq,id) SELECT seq,id FROM live.lib_files"
      : `INSERT INTO main."${name}" SELECT * FROM live."${name}"`);
  }
  for (const { sql } of plain("index")) db.exec(sql);
  db.exec(`PRAGMA writable_schema=ON;
    INSERT INTO main.sqlite_schema SELECT type, name, tbl_name, 0, sql FROM live.sqlite_schema
      WHERE type IN ('view','trigger') OR sql LIKE 'CREATE VIRTUAL%'`);

  const files = db.prepare(`SELECT f.seq, f.id, length(f.bytes) size, file.value->>'sha256' sha256
    FROM live.lib_files f JOIN live.lib_messages m USING(seq), json_each(m.body,'$.files') file
    WHERE file.value->>'id'=f.id AND NOT file.value->>'missing'`).all();
  const read = db.prepare("SELECT bytes FROM live.lib_files WHERE seq=? AND id=?");
  const keep = db.prepare("UPDATE main.lib_files SET bytes=? WHERE seq=? AND id=?");
  const known = new Map(sent);
  for (const { seq, id, size, sha256 } of files) {
    if ([null, size].includes(known.get(sha256))) continue;
    // Hand over one file at a time, so memory holds a single file.
    const { bytes } = read.get(seq, id);
    if (hash("sha256", bytes) !== sha256) {
      // Damaged in the home itself. Keep what is left in the copy, never under the name of the intact content.
      if (!known.has(sha256)) keep.run(bytes, seq, id);
      continue;
    }
    known.set(sha256, size);
    parentPort.postMessage({ sha256, bytes }, [bytes.buffer]);
    await once(parentPort, "message");
  }
  db.exec("COMMIT");
}

for (const name of ["tet.sqlite", "tasks.db"]) {
  const source = name === "tet.sqlite" ? join(dir, name) : join(dir, "tasks", name);
  const target = join(stage, name);
  if (name === "tet.sqlite") await copyWithoutFiles(source, target);
  else {
    using live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    await backup(live, target);
  }
  using copy = new DatabaseSync(target);
  copy.exec("PRAGMA journal_mode=DELETE");
  // Discard grants, installation secrets, provider configuration, engine state
  // and rebuildable caches. Never edit the original or publish its free pages.
  const tables = name === "tet.sqlite" ? [
    "tet_memory", "tet_memory_seen", "tet_memory_visits", "tet_memory_corrections",
    "tet_devices", "tet_installation", "tet_search", "tet_vectors", "tet_indexed", "tet_delegations", "tet_integration_state",
    "tet_session", "tet_runs", "tet_events", "tet_receipts", "tet_requests", "tet_posts", "tet_contact",
    "tet_integrations", "tet_integration_secrets", "tet_integration_clients", "tet_integration_signins",
    // A restored copy must not bring back a link that was withdrawn since.
    "lib_file_link_uploads", "lib_file_links", "lib_space_uploads", "lib_space_undo", "lib_storage_roots", "lib_storage_cursors", "lib_space_files", "lib_space_previous_names",
  ] : ["api_tokens", "federation_enrollments"];
  const exists = copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  for (const table of tables) if (exists.get(table)) copy.exec(`DELETE FROM ${table}`);
  if (name === "tet.sqlite") {
    copy.exec("UPDATE lib_threads SET continuation=NULL");
    // A restored home can verify the original request in the imported history.
    // The old engine and the release notification destination no longer exist.
    if (exists.get("tet_ideas")) copy.exec(`
      UPDATE tet_ideas SET status='open', data=json_remove(data,'$.pending') WHERE status='ready'`);
    if (exists.get("tet_matters")) copy.exec(`
      UPDATE tet_matters SET origin=json_set(origin,'$.source','backup')
      WHERE origin->>'source'='seszat' AND origin->>'messageId' IS NOT NULL`);
    if (exists.get("tet_watches")) copy.exec(`
      UPDATE tet_watches SET ref=json_set(ref,'$.source','backup') WHERE ref->>'source'='seszat';
      UPDATE tet_watches SET delivery=json_remove(delivery,'$.destination') WHERE status IN ('active','paused')`);
    // Paired computers refuse Rules & Skills older than the last ones they saw from this home. A restored home
    // continues far above any number the original reached after this copy.
    if (exists.get("tet_guide_meta")) copy.exec(`
      DELETE FROM tet_guide_meta WHERE key IN ('managed_snapshot', 'managed_status');
      INSERT INTO tet_guide_meta SELECT 'rev:' || spaceId, max(revision) + 1000000 FROM (
        SELECT spaceId, revision FROM tet_guides
        UNION ALL SELECT spaceId, revision FROM tet_guide_disabled_sources
        UNION ALL SELECT spaceId, revision FROM tet_guide_repo_entries
        UNION ALL SELECT substr(key, 5), CAST(value AS INTEGER) FROM tet_guide_meta WHERE key LIKE 'rev:%')
      GROUP BY spaceId ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      UPDATE tet_guide_undo SET revision=revision + 1000000`);
    // An integration's continuation state binds an approval to the live server. It never belongs in an export.
    if (exists.get("tet_integration_actions")) copy.exec(`
      UPDATE tet_integration_actions SET input=json_remove(input,'$.requestState','$.card') WHERE input IS NOT NULL`);
  } else if (exists.get("external_root_bindings")) {
    copy.exec("UPDATE external_root_bindings SET claim_token='', claim_started_at=NULL");
  }
  // A plain VACUUM builds its copy in the system's temporary folder, which a container may keep far smaller
  // than the database. Compact into a file beside it instead.
  copy.prepare("VACUUM INTO ?").run(target + ".compact");
  renameSync(target + ".compact", target);
}

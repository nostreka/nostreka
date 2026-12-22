// SPDX-License-Identifier: MPL-2.0
// Keep compaction of large private copies off the home service's event loop.
import { renameSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { workerData } from "node:worker_threads";

const { dir, stage } = workerData;
for (const name of ["tet.sqlite", "tasks.db"]) {
  const source = name === "tet.sqlite" ? join(dir, name) : join(dir, "tasks", name);
  const target = join(stage, name);
  using live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  await backup(live, target);
  using copy = new DatabaseSync(target);
  copy.exec("PRAGMA journal_mode=DELETE");
  // Discard grants, installation secrets, provider configuration, engine state
  // and rebuildable caches. Never edit the original or publish its free pages.
  const tables = name === "tet.sqlite" ? [
    "tet_memory", "tet_memory_seen", "tet_memory_visits", "tet_memory_corrections",
    "tet_devices", "tet_installation", "tet_search", "tet_vectors", "tet_delegations", "tet_integration_state",
    "tet_session", "tet_runs", "tet_events", "tet_receipts", "tet_requests", "tet_posts", "tet_contact",
    "tet_integrations", "tet_integration_secrets", "tet_integration_clients", "tet_integration_signins",
    "lib_space_uploads", "lib_space_undo", "lib_storage_roots", "lib_storage_cursors", "lib_space_files",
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
    // An integration's continuation state binds an approval to the live server. It never belongs in an export.
    if (exists.get("tet_integration_actions")) copy.exec(`
      UPDATE tet_integration_actions SET input=json_remove(input,'$.requestState') WHERE input IS NOT NULL`);
  } else if (exists.get("external_root_bindings")) {
    copy.exec("UPDATE external_root_bindings SET claim_token='', claim_started_at=NULL");
  }
  // A plain VACUUM builds its copy in the system's temporary folder, which a container may keep far smaller
  // than the database. Compact into a file beside it instead.
  copy.prepare("VACUUM INTO ?").run(target + ".compact");
  renameSync(target + ".compact", target);
}

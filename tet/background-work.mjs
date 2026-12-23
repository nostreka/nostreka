// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

// Whether models may run while nobody is waiting: for memory, ideas and agreed checks. Every reader keeps this
// object, so a change applies at once. The person's own choice replaces the operator's configuration.
export function createBackgroundWork(db, configured = true) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_background_work (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL)");
  const sql = db.createTagStore();
  let enabled = Boolean(sql.get`SELECT enabled FROM tet_background_work`?.enabled ?? configured);
  return {
    get enabled() { return enabled; },
    set(next) {
      if (typeof next !== "boolean") fail(400, "Turn background work on or off.");
      enabled = next;
      sql.run`INSERT OR REPLACE INTO tet_background_work VALUES (1,${Number(next)})`;
    },
  };
}

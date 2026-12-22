// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

const clock = /^([01]\d|2[0-3]):[0-5]\d$/;

// One pair of local times for the whole home. Every reader keeps this object, so a change applies at once.
// Equal times mean no quiet hours. The person's own choice replaces the operator's configuration.
export function createQuietHours(db, configured, timeZone) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_quiet_hours (
    id INTEGER PRIMARY KEY CHECK(id=1), start TEXT NOT NULL, end TEXT NOT NULL)`);
  const sql = db.createTagStore();
  let { start, end } = sql.get`SELECT start,end FROM tet_quiet_hours` ?? configured ?? { start: "00:00", end: "00:00" };
  return {
    get start() { return start; },
    get end() { return end; },
    timeZone: configured?.timeZone ?? timeZone,
    set(next) {
      if (![next?.start, next?.end].every(value => typeof value === "string" && clock.test(value))) fail(400, "Choose local times in HH:MM.");
      ({ start, end } = next);
      sql.run`INSERT OR REPLACE INTO tet_quiet_hours VALUES (1,${start},${end})`;
    },
  };
}

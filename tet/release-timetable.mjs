// SPDX-License-Identifier: MPL-2.0
// Starts the release jobs of a computer's own delivery tool at the hours its operator named, or at once when somebody asks.
// One job at a time runs on a computer. Every request is written down with its ID before it leaves, and the same ID goes on
// after a restart or a lost answer, so nothing is released twice.
import { randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";

const minute = 60_000, hour = 60 * minute;

// The day and hour on the clock of a time zone.
function clock(at, timeZone) {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(at).map(({ type, value }) => [type, value]));
  return { day: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour) };
}
// The latest hour that has come today. A home that was off then still starts that one, and only that one.
function slotOf({ zone, hours }, at) {
  const now = clock(at, zone), due = hours.filter(value => value <= now.hour);
  return due.length ? { day: now.day, slot: `${now.day}:${Math.max(...due)}` } : { day: now.day };
}
export function nextStart(row, at, doneDay) {
  for (let i = 1; i <= 49; i++) {
    const then = Math.floor(at / hour) * hour + i * hour, { day, hour: at24 } = clock(then, row.zone);
    if (row.hours.includes(at24) && !(row.daily && day === doneDay)) return then;
  }
}

// `computers` lists those whose timetable the person allowed, `run` starts or continues one job there, and `trouble` tells that
// a release needs a repair.
export function createReleaseTimetable(db, { computers, run, trouble, now = Date.now, every = minute }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_timetable (environmentId TEXT NOT NULL, job TEXT NOT NULL, slot TEXT, doneDay TEXT, asked TEXT, PRIMARY KEY (environmentId,job));
    CREATE TABLE IF NOT EXISTS tet_releases (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, environmentId TEXT NOT NULL, job TEXT NOT NULL, state TEXT NOT NULL, inputs TEXT NOT NULL,
      reason TEXT, day TEXT, started INTEGER NOT NULL, ended INTEGER, told INTEGER NOT NULL DEFAULT 0)`);
  const sql = db.createTagStore(), controller = new AbortController(), { signal } = controller;
  const known = (id, job) => sql.get`SELECT * FROM tet_timetable WHERE environmentId=${id} AND job=${job}`;

  // What comes next on this computer: what somebody asked for, then what the clock says.
  function due({ environmentId, timetable }) {
    const at = now();
    for (const row of timetable) {
      const { day, slot } = slotOf(row, at), before = known(environmentId, row.job);
      // Allowed only now, so an hour that has passed already is not caught up on.
      if (!before) sql.run`INSERT INTO tet_timetable (environmentId,job,slot) VALUES (${environmentId},${row.job},${slot ?? null})`;
      else if (before.asked) return { row, day, slot, reason: before.asked };
    }
    for (const row of timetable) {
      const { day, slot } = slotOf(row, at), before = known(environmentId, row.job);
      if (slot && slot !== before.slot && !(row.daily && before.doneDay === day)) return { row, day, slot };
    }
  }

  async function step(computer) {
    const { environmentId, spaceId } = computer;
    let open = sql.get`SELECT * FROM tet_releases WHERE environmentId=${environmentId} AND ended IS NULL`;
    if (!open) {
      const next = due(computer);
      if (!next) return;
      const { row: { job }, day, slot, reason } = next;
      const id = randomUUID(), inputs = JSON.stringify(reason ? { reason } : {});
      db.exec("BEGIN IMMEDIATE");
      try {
        sql.run`INSERT INTO tet_releases (id,spaceId,environmentId,job,state,inputs,day,started) VALUES (${id},${spaceId},${environmentId},${job},'asked',${inputs},${day},${now()})`;
        // One release takes everything that is merged, so it also answers the clock.
        sql.run`UPDATE tet_timetable SET asked=NULL,slot=COALESCE(${slot ?? null},slot) WHERE environmentId=${environmentId} AND job=${job}`;
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      open = sql.get`SELECT * FROM tet_releases WHERE id=${id}`;
    }
    // The same request again only reads a job that is at work, and continues one that was interrupted.
    const answer = await run(spaceId, { commandId: open.id, environmentId, job: open.job, inputs: JSON.parse(open.inputs) }, signal);
    // Without a consent nothing starts. What runs already is followed once it is back.
    if (!answer.allowed) return;
    const { state, reason } = answer;
    if (["running", "unconfirmed"].includes(state)) return void sql.run`UPDATE tet_releases SET state=${state} WHERE id=${open.id}`;
    sql.run`UPDATE tet_releases SET state=${state},reason=${reason ?? null},ended=${now()} WHERE id=${open.id}`;
    if (state === "done") sql.run`UPDATE tet_timetable SET doneDay=${open.day} WHERE environmentId=${environmentId} AND job=${open.job}`;
  }

  // A task about a stopped release waits for the ledger like everything else.
  async function tell(computer) {
    for (const row of sql.all`SELECT * FROM tet_releases WHERE environmentId=${computer.environmentId} AND state='held' AND told=0 ORDER BY started`) {
      await trouble(computer, { job: row.job, reason: row.reason ?? "" }, signal);
      sql.run`UPDATE tet_releases SET told=1 WHERE id=${row.id}`;
    }
  }

  let timer, round;
  function check() {
    clearTimeout(timer);
    if (signal.aborted) return Promise.resolve();
    return round ??= (async () => {
      sql.run`DELETE FROM tet_releases WHERE ended<${now() - 90 * 24 * hour}`;
      for (const computer of computers()) {
        for (const part of [step, tell]) await part(computer).catch(error => { if (!signal.aborted) console.warn("A release has to wait:", error.status ?? error.name); });
      }
    })().finally(() => {
      round = null;
      if (!signal.aborted) timer = setTimeout(check, every).unref();
    });
  }
  // Asks for a release soon. One that already runs is followed by another, because it may have started before the change.
  function ask(environmentId, job, why) {
    const computer = computers().find(row => row.environmentId === environmentId && row.timetable.some(item => item.job === job));
    if (!computer) return false;
    sql.run`INSERT INTO tet_timetable (environmentId,job,slot,asked) VALUES (${environmentId},${job},${slotOf(computer.timetable.find(item => item.job === job), now()).slot ?? null},${why})
      ON CONFLICT(environmentId,job) DO UPDATE SET asked=COALESCE(asked,excluded.asked)`;
    void check();
    return true;
  }

  return {
    check, ask,
    // `sees` says which Spaces the caller may know about.
    release(job, why, sees) {
      if (typeof why !== "string" || !why.trim()) fail(400, "Say why it is released now.");
      const found = computers().filter(row => sees(row.spaceId) && row.timetable.some(item => item.job === job));
      if (found.length !== 1) fail(404, "No computer releases this by the clock.");
      ask(found[0].environmentId, job, why.trim().slice(0, 500));
    },
    read: sees => ({
      // A release belongs to the Space that allowed it then, also when another one allows it by now.
      releases: sql.all`SELECT spaceId,job,state,reason,started,ended FROM tet_releases ORDER BY started DESC`.filter(row => sees(row.spaceId)).slice(0, 10)
        .map(({ spaceId, ...row }) => row).map(row => ({ ...row, started: new Date(row.started).toISOString(), ended: row.ended && new Date(row.ended).toISOString() })),
      next: computers().filter(row => sees(row.spaceId)).flatMap(({ environmentId, timetable }) => timetable.map(row => ({ job: row.job, at: nextStart(row, now(), known(environmentId, row.job)?.doneDay) })))
        .filter(row => row.at).map(row => ({ ...row, at: new Date(row.at).toISOString() })),
    }),
    close() {
      controller.abort();
      clearTimeout(timer);
    },
  };
}

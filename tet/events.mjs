// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { fail, granted } from "../shared/seszat.mjs";
import { isQuietTime } from "./watch-guidance.mjs";

const minute = 60_000;
const poll = 3000;

// One conversation, one outstanding event turn. Queue writes are synchronous with the
// subject's ledger write. Only dispatch and speech cross the SDK boundary, both by event ID.
export function createEvents(db, { home, now, quietHours, recent, startEvent, eventResult, ideas, atomic,
  initiative, blocked, valid, allowed, fresh }) {
  const sql = db.createTagStore();
  db.exec(`CREATE TABLE IF NOT EXISTS tet_events (
    eventId TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, subject TEXT, data TEXT, status TEXT,
    due INTEGER, threadId TEXT, started INTEGER, reason TEXT, speech TEXT
  );
  CREATE INDEX IF NOT EXISTS tet_events_due ON tet_events(status,due)`);
  const get = id => sql.get`SELECT * FROM tet_events WHERE eventId=${id}`;
  function drop(row, reason) {
    atomic(() => {
      if (sql.run`UPDATE tet_events SET status='dropped',reason=${reason} WHERE eventId=${row.eventId} AND status='ready'`.changes &&
          row.kind === "idea") ideas.requeue(row.spaceId, row.subject, row.eventId);
    });
  }
  function queue(space, kind, subject, eventId, data, due = now()) {
    if (get(eventId)) return;
    for (const prior of sql.all`SELECT * FROM tet_events WHERE status='ready' AND spaceId=${space}
        AND (subject=${subject} OR (kind='idea' AND json_extract(data,'$.source')=${data.source ?? null}))`) {
      drop(prior, "Superseded by newer evidence");
    }
    sql.run`INSERT INTO tet_events(eventId,spaceId,kind,subject,data,status,due)
      VALUES (${eventId},${space},${kind},${subject},${JSON.stringify(data)},'ready',${due})`;
  }

  function finish(row, status, reason, due) {
    const { eventId, subject, spaceId, kind } = row;
    const data = JSON.parse(row.data);
    atomic(() => {
      if (!sql.run`UPDATE tet_events SET status=${status},reason=${reason},due=${due ?? null}
          WHERE eventId=${eventId} AND status IN ('running','saying')`.changes) return;
      if (status === "said") {
        if (kind === "idea") ideas.told(subject, eventId, row.speech);
        return;
      }
      // Never replace a newer check with an old turn's retry.
      const superseded = sql.get`SELECT 1 FROM tet_events WHERE status='ready' AND spaceId=${spaceId}
        AND (subject=${subject} OR (kind='idea' AND json_extract(data,'$.source')=${data.source ?? null}))`;
      const next = due != null && !superseded ? kind + "/" + randomUUID() : undefined;
      if (kind === "idea" && !ideas.requeue(spaceId, subject, eventId, next, data.seen && status === "seen")) return;
      if (next) queue(spaceId, kind, subject, next, { ...data, seen: status === "seen", reason }, due);
    });
  }

  const quiet = () => isQuietTime(quietHours, now());
  function available(row) {
    return home.ready && granted(home) && !quiet() && (row.kind !== "idea" || initiative(row.spaceId));
  }

  function active(event, threadId) {
    const row = get(event.eventId);
    if (!row || row.kind !== event.kind || row.threadId !== threadId || row.status !== "running" ||
        !valid(row, JSON.parse(row.data))) fail(409, "This event is no longer active.");
    return row;
  }

  async function respond(event, threadId, name, args, send) {
    const row = active(event, threadId);
    const { eventId } = row;
    if (name === "defer") {
      const due = Date.parse(args.nextCheck);
      if (!(due > now())) fail(400, "Choose a future next check.");
      finish(row, "deferred", args.reason, due);
      return { deferred: true, nextCheck: args.nextCheck };
    }
    if (!available(row)) fail(409, "Delivery is paused. Use defer.");
    if (row.kind === "matter" && [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(args.text)].length > 2)
      fail(400, "Use at most two sentences about the matter.");
    const { link } = JSON.parse(row.data);
    const text = link ? args.text + "\n\n[↩](" + link + ")" : args.text;
    // Reserve the one disposition before awaiting the network. A lost acknowledgement
    // is reconciled against the actual assistant message when the run settles.
    sql.run`UPDATE tet_events SET status='saying',speech=${text} WHERE eventId=${eventId}`;
    await send({ eventId, text });
    finish(get(eventId), "said", null);
    return { eventId, said: true };
  }

  const first = () => sql.get`SELECT * FROM tet_events WHERE status='ready' AND due<=${now()}
    AND (kind!='idea' OR spaceId NOT IN (SELECT spaceId FROM tet_paused))
    ORDER BY kind='idea',due,rowid LIMIT 1`;
  async function dispatch(signal) {
    const running = sql.get`SELECT * FROM tet_events WHERE status IN ('running','saying')`;
    if (running) {
      const result = await eventResult(running);
      const row = get(running.eventId);
      if (result === "busy" || row.status !== running.status) return;
      if (result === "said") finish(row, "said", null);
      else if (result === "missing") {
        // Dispatch failed before acceptance. Reuse exactly the same event, including its input.
        sql.run`UPDATE tet_events SET status='ready' WHERE eventId=${row.eventId} AND status='running'`;
      } else finish(row, "seen", "Turn ended silently", JSON.parse(row.data).seen ? null : now());
    }
    if (quiet() || blocked()) return;
    const row = first();
    if (!row) return;
    try { await offer(row, signal); }
    catch (error) {
      // An inaccessible source must not starve other Spaces. Once the SDK may have accepted
      // the turn it stays running until its actual disposition can be reconciled.
      if (get(row.eventId)?.status !== "ready" || signal.aborted) return;
      if ([403, 404].includes(error.status)) drop(row, "Source unavailable");
      else sql.run`UPDATE tet_events SET due=${now() + 5 * minute} WHERE eventId=${row.eventId}`;
    }
  }

  async function offer(row, signal) {
    const { eventId, spaceId: s, kind } = row;
    const data = JSON.parse(row.data);
    if (!valid(row, data)) return drop(row, "No longer current");
    if (!available(row)) return;
    if (!await allowed(s, data.origin)) return drop(row, "Source unavailable");
    const history = await recent(s, kind === "idea");
    if (history.busy) return;
    if (kind === "idea" && !data.seen && !row.started) {
      const last = sql.get`SELECT max(started) AS at FROM tet_events WHERE kind='idea'`.at;
      if (now() - Math.max(history.lastAt, last ?? 0) < 10 * minute) return;
    }
    if (!await fresh(row, data, history, signal)) return drop(row, "Evidence changed");
    const text = (kind === "idea" ? `Private idea. Use read_matter with id "${eventId}". ` : "") +
      data.text + (data.reason ? "\nPrevious check: " + data.reason : "") +
      "\nThis is a private event turn. End with say to speak to the person or defer with a reason and a future nextCheck. Plain text stays private.";
    const started = await startEvent(s, { eventId, kind, text }, signal, (threadId, latest) => {
      // This runs inside the same submission queue as person messages. An event
      // that changed priority, was stopped or went stale during a read loses.
      if (signal.aborted || blocked() || !available(row) || first()?.eventId !== eventId || !valid(row, data)) return false;
      if (kind === "idea" && (now() - latest.lastAt < 10 * minute || history.version !== latest.version)) return false;
      sql.run`UPDATE tet_events SET status='running',threadId=${threadId},started=${now()} WHERE eventId=${eventId}`;
      if (kind === "idea") {
        for (const other of sql.all`SELECT * FROM tet_events WHERE kind='idea' AND status='ready' AND due<=${now()}
            AND spaceId NOT IN (SELECT spaceId FROM tet_paused)`)
          drop(other, "One suggestion per quiet spell");
      }
      return true;
    });
    if (started === false) drop(row, "Evidence unavailable");
  }

  let checking = false;
  async function check(signal) {
    if (checking || signal.aborted || !home.ready || !granted(home)) return;
    checking = true;
    try { await dispatch(signal); }
    finally { checking = false; }
  }
  function nextDue() {
    if (sql.get`SELECT 1 FROM tet_events WHERE status IN ('running','saying')`) return now() + poll;
    const due = sql.get`SELECT min(due) AS due FROM tet_events WHERE status='ready'
      AND (kind!='idea' OR spaceId NOT IN (SELECT spaceId FROM tet_paused))`.due;
    return due == null ? null : Math.max(due, now() + (quiet() ? minute : poll));
  }
  return { queue, active, respond, check, nextDue };
}

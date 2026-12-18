// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import * as DateTime from "effect/DateTime";
import { fail, granted } from "../shared/seszat.mjs";
import { requestKey } from "./jobs.mjs";
import { investigate, review, reviewWork } from "./observer.mjs";
import { isQuietTime, sourceVersions } from "./watch-guidance.mjs";

const minute = 60_000;
const jobInterval = 3000;
const iso = when => new Date(when).toISOString();
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const unknown = "Tet could not verify this check. Delivery may be delayed.";
const checkable = row => !["conversation", "source", "heartbeat"].includes(row.kind);
const period = 120 * minute;

// Rebuild each wall time from the agreed clock, including after a DST gap.
function occurrence({ days, time, timeZone }, now) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, "Choose a local time in HH:MM.");
  const [hour, minute] = time.split(":").map(Number);
  let today;
  try { today = DateTime.toParts(DateTime.makeZonedUnsafe(now, { timeZone })); }
  catch { fail(400, "Choose a valid time zone."); }
  const { year, month, day, weekDay } = today;
  for (let offset = 0; offset <= 7; offset++) {
    if (!days.includes((weekDay + offset) % 7 || 7)) continue;
    const at = DateTime.makeZonedUnsafe({ year, month, day: day + offset, hour, minute },
      { timeZone, adjustForTimeZone: true }).epochMilliseconds;
    if (at > now) return at;
  }
  fail(400, "Choose at least one weekday.");
}

function scheduleReminder(data, now, quietHours) {
  if (!data || !!data.at === !!data.repeat) fail(400, "Choose a single time or a repeating schedule.");
  const due = data.repeat ? occurrence(data.repeat, now) : Date.parse(data.at);
  if (!(due > now)) fail(400, "Choose a future time.");
  if (isQuietTime(quietHours, due) && !data.duringQuietHours) {
    fail(400, "That time falls in quiet hours. Agree on an exception or another time before saving.");
  }
  return { ...data, at: iso(due), lastEventId: null };
}

function jobLink(data, target) {
  const { environmentId, threadId } = data.work.ref;
  return "[" + data.title.replace(/[\[\]\\\r\n]/g, "") + "](t3-thread://v2/" +
    environmentId + "/" + threadId + "#" + target + ")";
}

function statusMessage(data, result) {
  const pl = data.language === "pl";
  if (result.status === "cancelled") return pl ? "Zadanie zostało przerwane." : "The job was interrupted.";
  if (result.status === "failed") return pl ? "Zadanie zakończyło się błędem." : "The job failed.";
  if (data.changes?.some(change => change.stop)) return pl
    ? "Praca skończyła się, zanim zdołałem potwierdzić zatrzymanie."
    : "Work finished before I could confirm it stopped.";
  if (result.superseded) return pl
    ? "W tym wątku jest już nowsza praca. Sprawdź bieżący stan."
    : "This thread has newer work. Check its current state.";
  if (result.files?.length) return pl
    ? "Załączam pliki z zadania. Nie sprawdziłem jeszcze ich zawartości."
    : "The files are attached. I haven't checked their contents yet.";
  if (result.document) return pl
    ? "Możesz otworzyć tę wersję dokumentu. Nie sprawdziłem jej jeszcze."
    : "You can open this revision. I haven't checked it yet.";
  return pl ? "Praca się zakończyła. Nie sprawdziłem jeszcze wyniku."
    : "Work finished. I haven't checked the result yet.";
}

export function createMatters(db, {
  home, quietHours, allowBackgroundInference, integrations, updateWake, changed, initiativeSpaces = [], lookup, taskReviews,
  recent, settings, jobResult, respondJob, jobInSpace, recoverJob, control, ownerWords, deliver, allowed, hasEvent, now = Date.now,
}) {
  const sql = db.createTagStore();
  const startedAt = now();
  const sourceFor = (s, id) => integrations.list(s).find(source => source.id === id);
  const spaces = new Map(initiativeSpaces.map(entry => [entry.spaceId, entry]));
  function readRevision(s) {
    const entry = spaces.get(s);
    if (!entry?.integration) return;
    const source = sourceFor(s, entry.integration);
    if (source?.observer && source.readTools.includes(entry.tool)) return source.revision;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS tet_matters (
    id TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, origin TEXT, data TEXT, status TEXT,
    nextCheck INTEGER, revision INTEGER DEFAULT 0, checkpoint TEXT, risk TEXT
  );
  CREATE INDEX IF NOT EXISTS tet_space_due ON tet_matters(spaceId,status,nextCheck);
  CREATE INDEX IF NOT EXISTS tet_due ON tet_matters(status,nextCheck);
  CREATE TABLE IF NOT EXISTS tet_delivered (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS tet_paused (spaceId TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS tet_opportunities (started INTEGER PRIMARY KEY)`);
  const get = id => sql.get`SELECT * FROM tet_matters WHERE id=${id}`;
  function current(row) {
    return get(row.id)?.revision === row.revision;
  }
  function view(row) {
    const { id, kind, status, risk } = row;
    const { title, at, repeat, duringQuietHours, until, everyMinutes, work, integration } = JSON.parse(row.data);
    if (repeat) delete repeat.language;
    return { id, kind, status, title, risk, revision: row.revision, at, repeat, duringQuietHours, until, everyMinutes, work, integration,
      nextCheck: status === "active" ? iso(row.nextCheck) : null };
  }
  function list(s) {
    return sql.all`SELECT * FROM tet_matters WHERE spaceId=${s} AND status IN ('active','paused')
      ORDER BY nextCheck`.filter(checkable).map(view);
  }
  function put(id, kind, spaceId, origin, data, due, checkpoint = null) {
    sql.run`INSERT OR IGNORE INTO tet_matters(id,spaceId,kind,origin,data,status,nextCheck,checkpoint)
      VALUES (${id},${spaceId},${kind},${JSON.stringify(origin)},${JSON.stringify(data)},'active',${due},${JSON.stringify(checkpoint)})`;
    return get(id);
  }

  async function confirmWake() {
    const wake = await updateWake();
    if (!wake || !(Date.parse(wake) > now())) fail(503, "The next check is unconfirmed.");
    return wake;
  }

  function saveJob(row, data, risk = null) {
    const saved = sql.run`UPDATE tet_matters SET data=${JSON.stringify(data)},risk=${risk},revision=revision+1
      WHERE id=${row.id} AND revision=${row.revision} AND status='active'`;
    if (!saved.changes) fail(409, "Work changed.");
    return get(row.id);
  }

  function jobRow(s, ref) {
    if (ref?.source !== "seszat" || !jobInSpace(s, ref)) return;
    return sql.get`SELECT * FROM tet_matters WHERE kind='job' AND spaceId=${s} AND status='active'
      AND json_extract(data,'$.work.ref.environmentId')=${ref.environmentId}
      AND json_extract(data,'$.work.ref.threadId')=${ref.threadId}`;
  }

  function assignment(s, ref) {
    const row = jobRow(s, ref);
    if (!row) return;
    const { title, runId, changes = [] } = JSON.parse(row.data);
    return { ref, title, runId, running: !changes.some(change => change.stop) };
  }

  function contactJobs() {
    return sql.all`SELECT * FROM tet_matters WHERE kind='job' AND status='active' ORDER BY rowid DESC`
      .filter(row => {
        const data = JSON.parse(row.data);
        return data.work && jobInSpace(row.spaceId, data.work.ref) && !data.changes?.some(change => change.stop);
      });
  }
  function contactWork() {
    const requests = [];
    const jobThreads = [];
    let activeJob;
    for (const row of contactJobs()) {
      const { work, title } = JSON.parse(row.data);
      const { environmentId, threadId: jobId } = work.ref;
      jobThreads.push({ environmentId, threadId: jobId });
      const checkpoint = JSON.parse(row.checkpoint);
      if (checkpoint?.card) requests.push(checkpoint.card);
      else if (!checkpoint && !row.risk) activeJob ??= title;
    }
    return { requests, activeJob, jobThreads };
  }
  const answering = new Set();
  async function respond(params, signal) {
    const { requestId, decision, answers, feedback, dismiss } = params;
    const row = contactJobs().find(row => JSON.parse(row.checkpoint)?.card?.id === requestId);
    if (!requestId || !row || answering.has(requestId)) fail(409, "This job request changed.");
    answering.add(requestId);
    try {
      const s = row.spaceId;
      const { work } = JSON.parse(row.data);
      const { key } = JSON.parse(row.checkpoint);
      if (!await allowed(s, JSON.parse(row.origin)) || !current(row) || !jobInSpace(s, work.ref))
        fail(409, "This job request changed.");
      signal.throwIfAborted();
      const result = await respondJob(s, work, { key, decision, answers, feedback, dismiss }, signal);
      advance(row, "active", 0, null);
      return result;
    } finally { answering.delete(requestId); }
  }

  async function instructions(s, row, data) {
    const request = await ownerWords(s, JSON.parse(row.origin));
    const changes = [];
    for (const change of data.changes ?? []) {
      const words = change.origin ? await ownerWords(s, change.origin) : change.text;
      changes.push({ revision: change.revision, words, acknowledged: !!change.acknowledged });
    }
    return { request, brief: data.brief, changes };
  }

  async function assignments(s, jobs) {
    const result = [];
    for (const item of list(s)) {
      if (item.kind !== "job" || !item.work) continue;
      const { ref } = item.work;
      let row = jobRow(s, ref);
      if (!row) continue;
      const data = JSON.parse(row.data);
      const live = jobs.find(job => job.ref.threadId === ref.threadId && job.ref.environmentId === ref.environmentId);
      if (!data.runId && live?.runId) {
        data.runId = live.runId;
        row = saveJob(row, data, row.risk);
      }
      const detail = await instructions(s, row, data).catch(() => null);
      if (detail && current(row) && jobInSpace(s, ref)) result.push({ ...assignment(s, ref), ...detail,
        status: live?.status ?? "unconfirmed", risk: row.risk });
    }
    return result;
  }

  // Persist the owner's change before the RPC. A failed or ambiguous response
  // cannot authorize replay or let an older draft through as a current result.
  async function controlJob(s, params, stop, origin) {
    const { ref, text, commandId = randomUUID() } = params;
    const direction = origin && !stop ? "Direction from Tet. Keep the existing limits.\n" + text : text;
    const send = runId => control(s, { ref, runId, text: direction, commandId }, stop);
    let row = jobRow(s, ref);
    if (!row) return send(params.runId);
    if (!stop && (typeof text !== "string" || !text.trim() || text.length > 64000)) fail(400, "Write a direction.");
    if (typeof commandId !== "string" || !/^[\da-f-]{36}$/i.test(commandId)) fail(400, "Invalid command ID.");
    const data = JSON.parse(row.data);
    const changes = data.changes ??= [];
    const previous = changes.find(change => change.commandId === commandId);
    if (previous) return { accepted: !!previous.acknowledged, runId: data.runId, revision: previous.revision };
    if (changes.some(change => change.stop && change.acknowledged)) fail(409, "Stop already requested.");
    if (!data.runId) data.runId = (await jobResult(s, data.work)).runId;
    if (!data.runId || (params.runId && params.runId !== data.runId) || !jobInSpace(s, ref)) {
      fail(409, "Unable to confirm this run.");
    }
    const revision = changes.length + 2;
    changes.push({ revision, commandId, origin, text, stop, acknowledged: false });
    row = saveJob(row, data, stop ? "Stop unconfirmed." : "Correction unconfirmed.");
    changed();
    try {
      await send(data.runId);
    } catch (error) {
      if (!origin) throw error;
      return { accepted: false, pending: true, runId: data.runId, revision };
    }
    const latest = get(row.id);
    if (latest.status === "active") {
      const updated = JSON.parse(latest.data);
      updated.changes.find(change => change.commandId === commandId).acknowledged = true;
      saveJob(latest, updated, updated.changes.at(-1).acknowledged ? null : latest.risk);
      changed();
    }
    return { accepted: true, runId: data.runId, revision };
  }

  // Save the return route and confirm a wake before dispatch. Recovery only
  // looks up this command. A timer must never start work on the owner's behalf.
  async function launch(s, origin, data, signal, start) {
    const id = hash([origin, "job", data.commandId]);
    const existing = get(id);
    if (existing && existing.status !== "active") return view(existing);
    if (!await allowed(s, origin)) fail(403, "Source unavailable.");
    signal.throwIfAborted();
    const row = existing ?? put(id, "job", s, origin, data, now() + minute);
    if (existing) data = JSON.parse(row.data);
    let dispatched = !!existing;
    try {
      const nextWake = await confirmWake();
      signal.throwIfAborted();
      if (!current(row) || !await allowed(s, origin)) fail(409, "Work changed.");
      signal.throwIfAborted();
      if (!current(row)) fail(409, "Work changed.");
      dispatched = true;
      const work = existing ? JSON.parse(existing.data).work ?? await recoverJob(s, data) : await start();
      if (!data.work) {
        saveJob(row, { ...data, work });
        sql.run`UPDATE tet_matters SET nextCheck=${now() + jobInterval} WHERE id=${id}`;
      }
      return { ...view(get(id)), nextWake };
    } catch (error) {
      if (dispatched) sql.run`UPDATE tet_matters SET risk=${unknown} WHERE id=${id} AND revision=${row.revision}`;
      else sql.run`DELETE FROM tet_matters WHERE id=${id} AND revision=${row.revision}`;
      throw error;
    } finally { changed(); }
  }

  async function add(spaceId, origin, kind, data, signal) {
    const id = hash([origin, kind, data]);
    const previous = get(id);
    if (previous) {
      if (previous.status === "active") await confirmWake();
      return view(get(id));
    }
    let checkpoint = null;
    let due = now();
    if (kind === "reminder") {
      data = scheduleReminder(data, now(), quietHours);
      due = Date.parse(data.at);
    } else if (kind === "monitor") {
      if (!allowBackgroundInference) fail(403, "Background inference is disabled.");
      due += data.everyMinutes * minute;
      if (!(due < Date.parse(data.until))) fail(400, "The watch would expire before its first check.");
      const initial = await integrations.read(spaceId, data.integration, data.tool, data.args, signal);
      if (initial == null) fail(503, "The source could not be verified.");
      data = { ...data, revision: sourceFor(spaceId, data.integration).revision };
      checkpoint = hash(initial);
    }
    signal.throwIfAborted();
    if (!await allowed(spaceId, origin)) fail(403, "Source unavailable.");
    signal.throwIfAborted();
    const row = put(id, kind, spaceId, origin, data, due, checkpoint);
    try {
      const wake = await confirmWake();
      return { ...view(get(id)), nextWake: wake };
    } catch (error) {
      sql.run`DELETE FROM tet_matters WHERE id=${id} AND revision=${row.revision}`;
      throw error;
    } finally { changed(); }
  }

  async function postpone(s, { eventId, at, duringQuietHours }) {
    const [, id] = eventId.split("/");
    const row = id && get(id);
    if (row?.kind !== "reminder" || row.spaceId !== s || !["delivered", "active"].includes(row.status)) {
      fail(404, "Reminder unavailable.");
    }
    const { title, repeat, lastEventId, duringQuietHours: agreed } = JSON.parse(row.data);
    // The card may already be visible when the acknowledgement is lost.
    if ((JSON.parse(row.checkpoint)?.id ?? lastEventId) !== eventId) fail(409, "The reminder changed.");
    const replacement = scheduleReminder({ title, at, duringQuietHours }, now(), quietHours);
    if (!await allowed(s, JSON.parse(row.origin))) fail(403, "Source unavailable.");
    return reschedule(row, "active", { ...replacement, repeat, duringQuietHours: duringQuietHours || !!(repeat && agreed) });
  }

  async function manage(s, id, action, reminder, revision) {
    const row = get(id);
    if (!row || row.spaceId !== s || !checkable(row) || !["pause", "resume", "cancel", "edit"].includes(action)) {
      fail(404, "Matter unavailable.");
    }
    const editing = action === "edit";
    if (editing && revision !== row.revision) fail(409, "The reminder changed.");
    if (editing && row.kind !== "reminder") fail(400, "Choose a reminder to edit.");
    const status = editing ? row.status : { pause: "paused", resume: "active", cancel: "cancelled" }[action];
    if ((!editing && row.status === status) || !["active", "paused"].includes(row.status)) return view(row);
    if ((editing || action === "resume") && !await allowed(s, JSON.parse(row.origin))) fail(403, "Source unavailable.");
    if (action === "resume" && row.kind === "monitor") {
      const { integration, revision, until } = JSON.parse(row.data);
      if (!allowBackgroundInference || sourceFor(s, integration)?.revision !== revision || Date.parse(until) <= now()) {
        fail(409, "Check the source and agree on a new watch.");
      }
    }
    const saved = JSON.parse(row.data);
    const replacement = editing ? scheduleReminder(reminder, now(), quietHours) :
      action === "resume" && saved.repeat ? { ...saved, at: iso(occurrence(saved.repeat, now())) } : null;
    return reschedule(row, status, replacement);
  }

  async function reschedule(row, status, replacement) {
    const { id } = row;
    const update = sql.run`UPDATE tet_matters SET status=${status},risk=NULL,revision=revision+1,
      data=${replacement ? JSON.stringify(replacement) : row.data}, checkpoint=${replacement ? "null" : row.checkpoint},
      nextCheck=${replacement ? Date.parse(replacement.at) : row.nextCheck}
      WHERE id=${id} AND revision=${row.revision}`;
    if (!update.changes) fail(409, "The matter changed.");
    changed();
    try { await (status === "active" ? confirmWake() : updateWake()); }
    catch (error) {
      if (status === "active") {
        sql.run`UPDATE tet_matters SET status='paused',revision=revision+1
          WHERE id=${id} AND revision=${row.revision + 1}`;
        changed();
        throw error;
      }
    }
    return view(get(id));
  }

  // An owner message replaces the previous quiet-period check. Imported
  // messages and merely opening a conversation never reach this entry point.
  const enabled = s => allowBackgroundInference === true && spaces.has(s);
  const initiative = s => enabled(s) &&
    !sql.get`SELECT 1 FROM tet_paused WHERE spaceId=${s}`;

  // Charge before inference, even if a provider fails or the home restarts.
  function reserve() {
    const at = now();
    sql.run`DELETE FROM tet_opportunities WHERE started<=${at - 24 * 60 * minute}`;
    return sql.run`INSERT INTO tet_opportunities SELECT ${at}
      WHERE (SELECT count(*) FROM tet_opportunities) < 8
        AND NOT EXISTS (SELECT 1 FROM tet_opportunities WHERE started > ${at - 10 * minute})`.changes > 0;
  }
  function atomic(action) {
    db.exec("SAVEPOINT matter_write");
    try {
      action();
      db.exec("RELEASE matter_write");
    } catch (error) {
      db.exec("ROLLBACK TO matter_write; RELEASE matter_write");
      throw error;
    }
  }

  function observe(s, origin) {
    // A private check belongs to the contact. No old message acts as a command.
    origin = { source: origin.source, environmentId: origin.environmentId, threadId: origin.threadId };
    const scope = hash(spaces.get(s));
    const id = hash(["conversation", s, scope]);
    put(id, "conversation", s, origin, { scope }, now());
    sql.run`UPDATE tet_matters SET origin=${JSON.stringify(origin)},nextCheck=${now() + 10 * minute},
      status='active',risk=NULL,revision=revision+1 WHERE id=${id}`;
    for (const source of integrations.list(s).filter(entry => entry.observer)) {
      const sourceId = hash(["source", s, source.id, source.revision, scope]);
      put(sourceId, "source", s, origin, { integration: source.id, revision: source.revision, scope }, now());
      sql.run`UPDATE tet_matters SET origin=${JSON.stringify(origin)},status='active',revision=revision+1
        WHERE id=${sourceId}`;
    }
    if (spaces.get(s).heartbeat === true && quietHours && quietHours.start !== quietHours.end) {
      const beat = hash(["heartbeat", s, scope]);
      put(beat, "heartbeat", s, origin, { scope }, now() + period);
      sql.run`UPDATE tet_matters SET origin=${JSON.stringify(origin)},status='active',revision=revision+1
        WHERE id=${beat}`;
    }
  }

  function afterMessage(s, origin) {
    if (!initiative(s)) return;
    atomic(() => observe(s, origin));
    void updateWake().catch(unavailable);
  }

  async function setInitiative(s, origin, action) {
    atomic(() => {
      if (action === "pause") {
        sql.run`INSERT OR IGNORE INTO tet_paused VALUES (${s})`;
        sql.run`UPDATE tet_matters SET status='paused',revision=revision+1
          WHERE spaceId=${s} AND kind IN ('source','conversation','heartbeat')`;
      } else {
        if (!enabled(s)) fail(403, "Background inference is disabled here.");
        sql.run`DELETE FROM tet_paused WHERE spaceId=${s}`;
        sql.run`UPDATE tet_matters SET checkpoint='null',nextCheck=${now()},revision=revision+1
          WHERE spaceId=${s} AND kind='source'`;
        observe(s, origin);
      }
    });
    await updateWake();
    return { enabled: initiative(s) };
  }

  function unavailable() {
    sql.run`UPDATE tet_matters SET risk=${unknown} WHERE status='active'`;
    changed();
  }

  function advance(row, status, delay = 0, checkpoint = JSON.parse(row.checkpoint), risk = null) {
    return sql.run`UPDATE tet_matters SET status=${status},nextCheck=${now() + delay},checkpoint=${JSON.stringify(checkpoint)},
      risk=${risk},revision=revision+1 WHERE id=${row.id} AND revision=${row.revision}`.changes > 0;
  }

  async function checkOne(row, signal) {
    const { spaceId: s, kind } = row;
    const data = JSON.parse(row.data);
    const origin = JSON.parse(row.origin);
    const optional = !checkable(row);
    if (optional && (!initiative(s) || data.scope !== hash(spaces.get(s)))) return advance(row, "closed");
    const heartbeat = kind === "heartbeat";
    const missed = now() - row.nextCheck > 10 * minute;
    if (kind === "conversation" && missed) return advance(row, "closed");
    // Retry a missed observer from a fresh baseline even if the first read after sleep fails.
    if (kind === "source" && missed) row.checkpoint = "null";
    const previous = JSON.parse(row.checkpoint);
    if (heartbeat) {
      if (!spaces.get(s).heartbeat || !quietHours || quietHours.start === quietHours.end) return advance(row, "closed");
      // One clock per person. The least recently selected Space gets this tick.
      sql.run`UPDATE tet_matters SET nextCheck=${now() + period},revision=revision+1
        WHERE kind='heartbeat' AND status='active' AND id!=${row.id}`;
      if (missed || isQuietTime(quietHours, now())) return advance(row, "active", period);
    }
    const observedSource = () => {
      const source = sourceFor(s, data.integration);
      return source?.observer && source.revision === data.revision;
    };
    if (kind === "source" && !observedSource()) return advance(row, "closed");
    const expired = () => data.until && Date.parse(data.until) <= now();
    if (expired()) return advance(row, "expired");
    const active = () => !signal.aborted && current(row) && home.ready && granted(home) && !expired() &&
      (kind !== "source" || observedSource()) && (!data.work || jobInSpace(s, data.work.ref));
    const valid = async () => {
      signal.throwIfAborted();
      return active() && await allowed(s, origin) && active();
    };
    const quiet = () => isQuietTime(quietHours, now()) &&
      !(kind === "reminder" && data.duringQuietHours && isQuietTime(quietHours, Date.parse(data.at)));
    if (quiet()) {
      // A missed reminder waits for the next minute, not a tight overdue timer.
      if (kind === "reminder") return advance(row, "active", minute - now() % minute, previous, row.risk);
      return;
    }
    if (!await valid()) return advance(row, "active", heartbeat ? period : 5 * minute, heartbeat ? now() : previous, unknown);
    const post = async (id, message, verify, delivery) => {
      if (sql.get`SELECT 1 FROM tet_delivered WHERE id=${id}`) return;
      if (!await valid() || quiet()) throw new Error("Delivery deferred.");
      await deliver(s, id, message, signal, async () =>
        (!verify || await verify()) && active() && !quiet(), delivery);
      sql.run`INSERT OR IGNORE INTO tet_delivered VALUES (${id})`;
    };
    if (kind === "reminder") {
      const at = Date.parse(data.at);
      const eventId = `reminder/${row.id}/${data.at}`;
      // Older one-time sends used the reminder ID without a checkpoint. Reconcile
      // any in-flight delivery before switching to an attributed occurrence.
      const legacy = previous?.id ?? (!data.repeat && data.lastEventId === undefined && at <= startedAt && row.id);
      if (legacy && legacy !== eventId && await hasEvent(legacy)) {
        data.lastEventId = legacy;
      } else {
        // Save the exact event before notifying. Seszat deduplicates identical retries.
        const event = previous?.id === eventId ? previous : { id: eventId, message: data.title };
        if (event !== previous) {
          if (!advance(row, "active", 0, event)) return false;
          Object.assign(row, get(row.id));
        }
        await post(event.id, event.message);
        data.lastEventId = event.id;
      }
      const next = data.repeat ? occurrence(data.repeat, Math.max(at, now())) : null;
      if (next) data.at = iso(next);
      return sql.run`UPDATE tet_matters SET data=${JSON.stringify(data)},nextCheck=${next},checkpoint='null',
        status=${next ? "active" : "delivered"},risk=NULL,revision=revision+1
        WHERE id=${row.id} AND revision=${row.revision}`.changes > 0;
    }
    if (kind === "job") {
      if (!data.work) {
        const work = await recoverJob(s, data);
        if (!active()) return;
        data.work = work;
        Object.assign(row, saveJob(row, data));
      }
      if (!active()) return advance(row, "paused", 0, previous, unknown);
      const result = await jobResult(s, data.work, signal);
      if (!result.runId || !["working", "waiting", "completed", "failed", "cancelled"].includes(result.status) ||
          (data.runId && data.runId !== result.runId && (data.rootRunId ?? data.runId) !== result.rootRunId))
        throw new Error("Missing work result.");
      if (data.runId !== result.runId) {
        data.rootRunId = result.rootRunId;
        data.runId = result.runId;
        Object.assign(row, saveJob(row, data, row.risk));
      }
      const stopping = data.changes?.some(change => change.stop);
      const waiting = result.status === "waiting";
      const key = waiting && result.request && requestKey(result);
      const requestId = key && hash([row.id, key]);
      if (result.status === "working" || (waiting && (!requestId || stopping || previous?.card?.id === requestId))) {
        const checkpoint = !stopping && requestId ? previous : null;
        const risk = data.changes?.at(-1)?.acknowledged === false ? row.risk : null;
        if (previous !== checkpoint || row.risk !== risk) return advance(row, "active", jobInterval, checkpoint, risk);
        // A heartbeat must not invalidate an in-flight answer or steering request.
        sql.run`UPDATE tet_matters SET nextCheck=${now() + jobInterval} WHERE id=${row.id} AND revision=${row.revision}`;
        return;
      }
      const history = await recent(s);
      if (history.busy) return advance(row, "active", jobInterval, previous, row.risk);
      const assignment = await instructions(s, row, data);
      const signature = hash([data.runId, assignment, result, stopping]);
      const verify = async () => {
        if (!await valid()) return false;
        const updated = await instructions(s, row, data);
        const fresh = await jobResult(s, data.work, signal);
        const latest = await recent(s);
        return !latest.busy && latest.version === history.version &&
          hash([data.runId, updated, fresh, stopping]) === signature;
      };
      if (waiting) {
        await post(requestId, jobLink(data, data.work.messageId) + " · " + data.waiting, verify);
        const card = { ...result.request, id: requestId, job: data.title };
        return advance(row, "active", jobInterval, { key, card });
      }
      const completed = result.status === "completed" && !result.superseded && !stopping;
      const link = jobLink(data, completed
        ? result.document?.messageId ?? result.messageId ?? data.work.messageId : data.work.messageId);
      // Reuse a prepared event after an uncertain acknowledgement. The SDK
      // deduplicates by ID and requires the same text on every retry.
      let event = previous?.signature === signature ? previous : null;
      if (!event) {
        let report;
        const reviewDue = completed && allowBackgroundInference && !!(result.answer || result.document?.text);
        if (reviewDue && await valid()) {
          try {
            report = await reviewWork(home, { ...assignment, result, recent: history.messages }, signal);
          } catch { signal.throwIfAborted(); }
        }
        const retry = !!reviewDue && !report;
        const id = hash([row.id, signature, report ? "review" : "status"]);
        const warning = report?.meetsRequirements === false
          ? (data.language === "pl" ? "Do sprawdzenia. " : "Needs review. ") : "";
        const message = link + "\n\n" + warning + (report?.message ?? statusMessage(data, result));
        event = { id, signature, message, retry };
        if (!await verify() || !advance(row, "active", 5 * minute, event)) return false;
        Object.assign(row, get(row.id));
      }
      await post(event.id, event.message, verify, completed && result.files?.length ?
        { work: data.work, runId: result.runId, files: result.files } : undefined);
      if (event.retry) return advance(row, "active", 5 * minute, null, "Result review pending.");
      return advance(row, "delivered", 0, null);
    }
    if (!allowBackgroundInference) return advance(row, "paused");
    if (kind === "monitor" && sourceFor(s, data.integration)?.revision !== data.revision) {
      return advance(row, "paused", 0, previous, unknown);
    }
    const history = await recent(s, optional);
    if (history.busy) return heartbeat ? advance(row, "active", period, now()) : undefined;
    let records, checkpoint, delay;
    if (kind === "source") {
      const result = await integrations.changes(s, data.integration, previous, signal);
      records = result.records.map(record => ({ ...record, sourceId: data.integration }));
      checkpoint = result.checkpoint;
      delay = checkpoint.cursor ? minute : period;
    } else if (kind === "monitor") {
      const value = await integrations.read(s, data.integration, data.tool, data.args, signal);
      if (value == null) throw new Error("Missing observation.");
      checkpoint = hash(value);
      delay = data.everyMinutes * minute;
      records = previous === checkpoint ? [] :
        [{ sourceId: data.integration, id: row.id, version: checkpoint, data: value }];
    } else {
      if (heartbeat) {
        delay = period;
        checkpoint = now();
      }
      if (now() - history.lastAt < 10 * minute) {
        return advance(row, "active", heartbeat ? period : 10 * minute - (now() - history.lastAt), checkpoint);
      }
      records = history.messages.map(item => ({ sourceId: origin.threadId, id: item.id, version: hash(item.text), data: item }));
    }
    const observed = now();
    // An individually unavailable item cannot veto every subsequent change.
    // A failed request above still leaves the entire previous cursor intact.
    const available = record => record.available !== false && record.data != null;
    const usable = records.filter(available);
    const risk = usable.length < records.length ? unknown : null;
    records = usable;
    if (optional) {
      const revision = readRevision(s);
      const configured = revision && spaces.get(s);
      const finish = () => advance(row, delay ? "active" : "closed", delay, checkpoint ?? null, risk);
      if ((!records.length && !heartbeat) || !await valid() || !reserve()) return finish();
      const unchanged = async () => {
        if (!await valid() || isQuietTime(quietHours, now()) || now() - observed > 2 * minute) return false;
        const latest = await recent(s, true);
        return !latest.busy && hash(latest.messages) === hash(history.messages) && active() && revision === readRevision(s);
      };
      if (heartbeat && taskReviews && await taskReviews.review(s, observed, unchanged, signal)) return finish();
      const read = async ({ historyQuery, checkSource }) => {
        if (!await unchanged()) throw new Error("Conversation changed.");
        const extra = historyQuery.trim() ? await lookup(s, historyQuery.trim(), signal) : [];
        if (checkSource && configured) {
          if (!active() || revision !== readRevision(s)) throw new Error("Read access changed.");
          const { integration, tool, args } = configured;
          const value = await integrations.read(s, integration, tool, args, signal);
          if (value == null) throw new Error("Missing observation.");
          extra.push({ sourceId: integration, id: tool, version: hash(value), data: value });
        }
        if (!await unchanged()) throw new Error("Evidence changed.");
        return extra;
      };
      const update = await investigate(home, { ...settings(s), now: iso(now()), reason: kind,
        conversation: history.messages, availableRead: configured?.tool ?? null }, records, read, signal);
      if (update) {
        const verify = async () => {
          if (hash(await read(update.plan)) !== hash(update.extra)) return false;
          if (kind === "source") {
            const fresh = await integrations.changes(s, data.integration, previous, signal);
            const latest = fresh.records.filter(available).map(record => ({ ...record, sourceId: data.integration }));
            if (hash(latest) !== hash(records)) return false;
          }
          return unchanged();
        };
        const id = hash([s, sourceVersions(update.sources)]);
        const link = update.sources.find(record => record.sourceId === origin.threadId);
        const message = link ? update.message + "\n\n[↩](t3-thread://v2/" + origin.environmentId + "/" +
          origin.threadId + "#" + link.id + ")" : update.message;
        await post(id, message, verify);
      }
      return finish();
    }
    if (records.length && await valid()) {
      const updates = await review(home, { ...settings(s), now: iso(now()), matter: data.title,
        open: list(s).slice(0, 25).map(({ title, kind, status, at, until }) => ({ title: title.slice(0, 300), kind, status, at, until })),
        conversation: history.messages }, records, signal);
      for (const { message, sources } of updates) {
        const latest = await recent(s);
        if (latest.busy || latest.version !== history.version || now() - observed > 2 * minute) {
          throw new Error("Recheck changed evidence.");
        }
        const id = hash([s, sourceVersions(sources)]);
        const source = sources.find(item => item.url && URL.canParse(item.url) &&
          new URL(item.url).protocol === "https:" && !new URL(item.url).username && !new URL(item.url).password);
        await post(id, source ? message + "\n\n<" + new URL(source.url).href + ">" : message);
      }
    }
    return advance(row, delay ? "active" : "closed", delay, checkpoint ?? null, risk);
  }

  const checking = new Set();
  async function check(signal, timedOnly = false) {
    const rows = sql.all`SELECT * FROM tet_matters WHERE status='active' AND nextCheck<=${now()}
      ORDER BY kind='reminder' DESC,kind IN ('source','conversation','heartbeat'),kind='heartbeat',
        CASE WHEN kind='heartbeat' THEN CAST(checkpoint AS INTEGER) END,nextCheck`;
    let mutated = false;
    for (const row of rows) {
      if (signal.aborted) break;
      if ((timedOnly && row.kind !== "job" && row.kind !== "reminder") || checking.has(row.id) || !current(row)) continue;
      checking.add(row.id);
      try {
        const checkSignal = !checkable(row) ? AbortSignal.any([signal, AbortSignal.timeout(minute)]) : signal;
        if (await checkOne(row, checkSignal)) mutated = true;
      } catch {
        if (signal.aborted) break;
        if (row.kind === "heartbeat") {
          if (advance(row, "active", period, now())) mutated = true;
          continue;
        }
        // Never consume an unverified change. Retry with the last good cursor.
        if (advance(row, "active", row.kind === "job" ? 15_000 : 5 * minute, JSON.parse(row.checkpoint), unknown)) mutated = true;
      } finally { checking.delete(row.id); }
    }
    return mutated;
  }

  return { list, add, launch, assignment, assignments, controlJob, manage, postpone, check, afterMessage, unavailable, initiative, setInitiative,
    respond, contactWork,
    waitingJobs: () => contactJobs().filter(row => JSON.parse(row.checkpoint)?.card).map(row => {
      const { work, title } = JSON.parse(row.data);
      const { environmentId, threadId } = work.ref;
      return { environmentId, threadId, spaceId: row.spaceId, title };
    }),
    nextTimer: () => sql.get`SELECT MIN(CASE WHEN kind='job' THEN MIN(nextCheck,${now() + jobInterval}) ELSE nextCheck END) AS due
      FROM tet_matters WHERE kind IN ('job','reminder') AND status='active'`.due,
    nextDue: () => sql.get`SELECT MIN(nextCheck) AS due FROM tet_matters WHERE status='active'`.due };
}

// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { fail, granted } from "../shared/seszat.mjs";
import { review } from "./observer.mjs";
import { isQuietTime, sourceVersions } from "./watch-guidance.mjs";

const minute = 60_000;
const iso = when => new Date(when).toISOString();
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const unknown = "Tet could not verify this check. Delivery may be delayed.";
const checkable = row => row.kind !== "conversation" && row.kind !== "source";

export function createMatters(db, {
  home, quietHours, allowBackgroundInference, integrations, updateWake, changed,
  recent, settings, jobResult, jobInSpace, recoverJob, deliver, allowed, now = Date.now,
}) {
  const sql = db.createTagStore();
  const sourceFor = (s, id) => integrations.list(s).find(source => source.id === id);
  db.exec(`CREATE TABLE IF NOT EXISTS tet_matters (
    id TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, origin TEXT, data TEXT, status TEXT,
    nextCheck INTEGER, revision INTEGER DEFAULT 0, checkpoint TEXT, risk TEXT
  );
  CREATE INDEX IF NOT EXISTS tet_space_due ON tet_matters(spaceId,status,nextCheck);
  CREATE INDEX IF NOT EXISTS tet_due ON tet_matters(status,nextCheck);
  CREATE TABLE IF NOT EXISTS tet_delivered (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS tet_paused (spaceId TEXT PRIMARY KEY)`);
  const get = id => sql.get`SELECT * FROM tet_matters WHERE id=${id}`;
  function current(row) {
    return get(row.id)?.revision === row.revision;
  }
  function view(row) {
    const { id, kind, status, risk } = row;
    const { title, at, until, everyMinutes, work, integration } = JSON.parse(row.data);
    return { id, kind, status, title, risk, at, until, everyMinutes, work, integration,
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

  function rememberJob(id, data, work) {
    data.work = work;
    sql.run`UPDATE tet_matters SET data=${JSON.stringify(data)},risk=NULL WHERE id=${id}`;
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
    let dispatched = !!existing;
    try {
      const nextWake = await confirmWake();
      signal.throwIfAborted();
      if (!current(row) || !await allowed(s, origin)) fail(409, "Work changed.");
      signal.throwIfAborted();
      if (!current(row)) fail(409, "Work changed.");
      dispatched = true;
      const work = existing ? JSON.parse(existing.data).work ?? await recoverJob(s, data) : await start();
      rememberJob(id, data, work);
      return { ...view(get(id)), nextWake };
    } catch (error) {
      if (dispatched) sql.run`UPDATE tet_matters SET risk=${unknown} WHERE id=${id}`;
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
      due = Date.parse(data.at);
      if (!(due > now())) fail(400, "Choose a future time.");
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

  async function manage(s, id, action) {
    const row = get(id);
    if (!row || row.spaceId !== s || !checkable(row) || !["pause", "resume", "cancel"].includes(action)) {
      fail(404, "Matter unavailable.");
    }
    const status = { pause: "paused", resume: "active", cancel: "cancelled" }[action];
    if (row.status === status || !["active", "paused"].includes(row.status)) return view(row);
    if (action === "resume" && !await allowed(s, JSON.parse(row.origin))) fail(403, "Source unavailable.");
    if (action === "resume" && row.kind === "monitor") {
      const { integration, revision, until } = JSON.parse(row.data);
      if (!allowBackgroundInference || sourceFor(s, integration)?.revision !== revision || Date.parse(until) <= now()) {
        fail(409, "Check the source and agree on a new watch.");
      }
    }
    const update = sql.run`UPDATE tet_matters SET status=${status},risk=NULL,revision=revision+1
      WHERE id=${id} AND revision=${row.revision}`;
    if (!update.changes) fail(409, "The matter changed.");
    changed();
    try { await updateWake(); }
    catch (error) {
      if (action === "resume") {
        sql.run`UPDATE tet_matters SET status='paused',revision=revision+1
          WHERE id=${id} AND revision=${row.revision + 1}`;
        throw error;
      }
    }
    return view(get(id));
  }

  // An owner message replaces the previous quiet-period check. Imported
  // messages and merely opening a conversation never reach this entry point.
  const initiative = s => allowBackgroundInference === true &&
    !sql.get`SELECT 1 FROM tet_paused WHERE spaceId=${s}`;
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
    const id = hash(["conversation", s]);
    put(id, "conversation", s, origin, {}, now());
    sql.run`UPDATE tet_matters SET origin=${JSON.stringify(origin)},nextCheck=${now() + 10 * minute},
      status='active',risk=NULL,revision=revision+1 WHERE id=${id}`;
    for (const source of integrations.list(s).filter(entry => entry.observer)) {
      const sourceId = hash(["source", s, source.id]);
      put(sourceId, "source", s, origin, { integration: source.id }, now());
      sql.run`UPDATE tet_matters SET origin=${JSON.stringify(origin)},status='active',revision=revision+1
        WHERE id=${sourceId}`;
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
          WHERE spaceId=${s} AND kind IN ('source','conversation')`;
      } else {
        if (!allowBackgroundInference) fail(403, "Background inference is disabled.");
        sql.run`DELETE FROM tet_paused WHERE spaceId=${s}`;
        sql.run`UPDATE tet_matters SET status='active',checkpoint='null',nextCheck=${now()},revision=revision+1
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
    const previous = JSON.parse(row.checkpoint);
    const expired = () => data.until && Date.parse(data.until) <= now();
    if (expired()) return advance(row, "expired");
    const active = () => !signal.aborted && current(row) && home.ready && granted(home) && !expired() &&
      (!data.work || jobInSpace(s, data.work.ref));
    const valid = async () => {
      signal.throwIfAborted();
      return active() && await allowed(s, origin) && active();
    };
    if (isQuietTime(quietHours, now())) return;
    if (!await valid()) return advance(row, "active", 5 * minute, previous, unknown);
    const post = async (id, message) => {
      if (sql.get`SELECT 1 FROM tet_delivered WHERE id=${id}`) return;
      if (!await valid() || isQuietTime(quietHours, now())) throw new Error("Delivery deferred.");
      await deliver(s, id, message, signal, () => active() && !isQuietTime(quietHours, now()));
      sql.run`INSERT OR IGNORE INTO tet_delivered VALUES (${id})`;
    };
    if (kind === "reminder") {
      await post(row.id, data.title);
      return advance(row, "delivered");
    }
    if (kind === "job") {
      if (!data.work) {
        const work = await recoverJob(s, data);
        if (!active()) return;
        rememberJob(row.id, data, work);
      }
      if (!active()) return advance(row, "paused", 0, previous, unknown);
      const result = await jobResult(s, data.work, signal);
      const ref = data.work.ref;
      const link = "[" + data.title.replace(/[\[\]\\]/g, "") + "](t3-thread://v2/" +
        ref.environmentId + "/" + ref.threadId + "#" + data.work.messageId + ")";
      if (result.status === "working") return advance(row, "active", minute);
      if (result.status === "waiting") {
        await post(hash([row.id, result.runId, "waiting"]), link + " · " + data.waiting);
        return advance(row, "active", minute);
      }
      if (!["completed", "failed", "cancelled"].includes(result.status)) throw new Error("Missing work result.");
      const answer = result.status === "completed" ? result.answer : data.stopped;
      await post(row.id, answer?.trim() ? link + "\n\n" + answer : link);
      return advance(row, "delivered");
    }
    if (!allowBackgroundInference) return advance(row, "paused");
    const source = sourceFor(s, data.integration);
    if (kind === "monitor" && (!source || data.revision !== source.revision)) return advance(row, "paused", 0, previous, unknown);
    if (kind === "source" && !source?.observer) return advance(row, "closed");
    const history = await recent(s);
    if (history.busy) return;
    let records, checkpoint, delay;
    if (kind === "source") {
      const result = await integrations.changes(s, data.integration, previous, signal);
      records = result.records.map(record => ({ ...record, sourceId: data.integration }));
      checkpoint = result.checkpoint;
      delay = checkpoint.cursor ? minute : 120 * minute;
    } else if (kind === "monitor") {
      const value = await integrations.read(s, data.integration, data.tool, data.args, signal);
      if (value == null) throw new Error("Missing observation.");
      checkpoint = hash(value);
      delay = data.everyMinutes * minute;
      records = previous === checkpoint ? [] :
        [{ sourceId: data.integration, id: row.id, version: checkpoint, data: value }];
    } else {
      const last = history.messages.findLast(entry => entry.role === "user");
      if (last?.id !== origin.messageId) return advance(row, "closed");
      if (now() - history.lastAt < 10 * minute) return advance(row, "active", 10 * minute - (now() - history.lastAt));
      records = history.messages.map(item => ({ sourceId: origin.threadId, id: item.id, version: hash(item.text), data: item }));
    }
    const observed = now();
    // An individually unavailable item cannot veto every subsequent change.
    // A failed request above still leaves the entire previous cursor intact.
    const usable = records.filter(record => record.available !== false && record.data != null);
    const risk = usable.length < records.length ? unknown : null;
    records = usable;
    if (records.length && await valid()) {
      const updates = await review(home, { ...settings(s), now: iso(now()), matter: data.title,
        open: list(s).slice(0, 25).map(({ title, kind, status, at, until }) => ({ title: title.slice(0, 300), kind, status, at, until })),
        conversation: kind === "conversation" ? undefined : history.messages }, records, signal);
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

  async function check(signal) {
    const rows = sql.all`SELECT * FROM tet_matters WHERE status='active' AND nextCheck<=${now()}
      ORDER BY kind='reminder' DESC,nextCheck`;
    let mutated = false;
    for (const row of rows) {
      if (signal.aborted) break;
      try {
        if (await checkOne(row, signal)) mutated = true;
      } catch {
        if (signal.aborted) break;
        // Never consume an unverified change. Retry with the last good cursor.
        if (advance(row, "active", 5 * minute, JSON.parse(row.checkpoint), unknown)) mutated = true;
      }
    }
    return mutated;
  }

  return { list, add, launch, manage, check, afterMessage, unavailable, initiative, setInitiative,
    nextDue: () => sql.get`SELECT MIN(nextCheck) AS due FROM tet_matters WHERE status='active'`.due };
}

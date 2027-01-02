// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { fail, granted } from "../shared/seszat.mjs";
import { isQuietTime } from "./watch-guidance.mjs";

const minute = 60_000;
// Why the home itself queued a check again. Any other reason is Tet's own.
const silent = "Turn ended silently", overtaken = "A person message took priority", broken = "Turn failed";
export const requeued = new Set([silent, overtaken, broken]);

// A link counts as one word, whatever punctuation its title or address has.
const links = /\[[^\]]*\]\([^)\s]*\)|[a-z][a-z0-9+.-]*:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?]/gi;
export const sentences = text => [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text.replace(links, "x"))].length;

// One conversation, one outstanding event turn. Queue writes are synchronous with the
// subject's ledger write. Only dispatch and speech cross the SDK boundary, both by event ID.
export function createEvents(db, { home, now, quietHours, recent, startEvent, eventResult, ideas, atomic,
  initiative, updateWake, quietEnd, valid, allowed, fresh, changed, news, features }) {
  const sql = db.createTagStore();
  let report;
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
    if (row.kind === "matter" && JSON.parse(row.data).consultation) changed();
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

  // One event tells all the news that waits. What arrives while one runs gets the next. The rows in the ledger of news decide
  // what is told, so a newer event may replace this one.
  const restartKey = ({ computer, pendingSince }) => `${computer}:${pendingSince}`;
  const urgentKeysOf = list => list.flatMap(item =>
    (item.targets ?? []).map(t => `${item.id ?? item.entry?.id}:${t.computer}:${t.pendingSince}`));
  const urgentRestartKeys = list => [...new Set(list.flatMap(item => (item.targets ?? []).map(restartKey)))];
  function plannedNews() {
    const row = sql.get`SELECT data FROM tet_events WHERE kind='news' AND status='ready' ORDER BY due LIMIT 1`;
    if (!row) return { urgent: new Set(), restarts: new Set() };
    const d = JSON.parse(row.data);
    return {
      urgent: new Set(d.plannedUrgent ?? urgentKeysOf(d.urgent ?? [])),
      restarts: new Set([...(d.plannedRestarts ?? (d.restarts ?? []).map(restartKey)), ...urgentRestartKeys(d.urgent ?? [])]),
    };
  }
  function queueNews(due = now(), data = {}) {
    if (!news.waiting().length && !features.waiting().length && !features.waitingRestarts().length && !features.urgentRestarts().length ||
        sql.get`SELECT 1 FROM tet_events WHERE kind='news' AND status IN ('running','saying')`) return;
    queue("personal", "news", "news", "news/" + randomUUID(), data, due);
  }
  // The morning brings what is new in Nostreka and any waiting-update reminder in the same event, also when nothing else waits.
  const morningQueued = date => sql.get`SELECT 1 FROM tet_events WHERE kind='news' AND status='ready' AND (due<=${now()} OR data->>'morning'=${date})`;
  function urgentDue() {
    const { urgent: planned } = plannedNews();
    return features.urgentRestarts().some(({ entry, targets }) =>
      targets.some(t => !planned.has(`${entry.id}:${t.computer}:${t.pendingSince}`)));
  }
  function morningDue() {
    const date = features.morning();
    if (date && !morningQueued(date) && features.waiting().length > 0) return { morning: date };
    const { restarts: planned } = plannedNews();
    const waiting = features.waitingRestarts();
    if (waiting.some(row => !planned.has(restartKey(row)))) return { plannedRestarts: waiting.map(restartKey) };
    return null;
  }
  function newsArrived() {
    queueNews();
    void Promise.resolve().then(updateWake).catch(() => {});
  }

  function finish(row, status, reason, due, changes) {
    const { eventId, subject, spaceId, kind } = row;
    const data = JSON.parse(row.data);
    atomic(() => {
      if (!sql.run`UPDATE tet_events SET status=${status},reason=${reason},due=${due ?? null}
          WHERE eventId=${eventId} AND status=${row.status}`.changes) return;
      if (kind === "news") {
        const { ids = [], morning, features: offered = [], told = [], restarts = [], urgent = [], featureRestarts = {}, restartSpells = [] } = data;
        const staleRestarts = status !== "said" && restartSpells.length > 0 && !features.spellsValid(restartSpells);
        report?.settle(eventId, status === "said");
        if (status === "said") {
          news.told(ids, eventId);
          features.settle(morning ? offered : [], morning ? told : [], eventId, { restarts, urgent, featureRestarts });
        } else if (morning && status === "seen" && reason !== silent && !staleRestarts) {
          features.settle(offered, told, eventId);
        }
        if (morning) {
          // One finished turn settles the list, whatever it chose. Without other news Tet gets a second try after silence and a few
          // after a failure, and then the list waits for the next morning.
          const over = status === "said" || (!staleRestarts && ((status === "seen" && (reason !== silent || data.seen)) || (status === "failed" && changes.delay >= 15 * minute)));
          if (over) features.close(morning);
          else changes = { ...changes, morning };
        }
        // Silence or stale restarts settle nothing. Only genuinely new news or unplanned urgent fixes preempt defer/backoff.
        const prevUrgent = new Set(urgentKeysOf(urgent));
        const freshUrgent = features.urgentRestarts().some(({ entry, targets }) =>
          targets.some(t => !prevUrgent.has(`${entry.id}:${t.computer}:${t.pendingSince}`)));
        const fresh = staleRestarts || news.waiting().some(row => !ids.includes(row.id)) || freshUrgent;
        const nextData = {
          ...changes,
          ...(status === "seen" && !staleRestarts && { seen: true }),
          ...(status !== "said" && !staleRestarts && { reason }),
          ...(!fresh && {
            plannedUrgent: [...prevUrgent],
            plannedRestarts: [...new Set([...restarts.map(restartKey), ...urgentRestartKeys(urgent)])],
          }),
        };
        queueNews(fresh ? now() : due ?? now() + 60 * minute, nextData);
        return;
      }
      if (status === "said") {
        if (kind === "idea") ideas.told(subject, eventId, row.speech);
        return;
      }
      // Never replace a newer check with an old turn's retry.
      const superseded = sql.get`SELECT 1 FROM tet_events WHERE status='ready' AND spaceId=${spaceId}
        AND (subject=${subject} OR (kind='idea' AND json_extract(data,'$.source')=${data.source ?? null}))`;
      const next = due != null && !superseded ? kind + "/" + randomUUID() : undefined;
      if (kind === "idea" && !ideas.requeue(spaceId, subject, eventId, next, data.seen && status === "seen")) return;
      if (next) queue(spaceId, kind, subject, next, { ...data, first: data.first ?? eventId, seen: data.seen || status === "seen", reason, ...changes }, due);
    });
    if (data.consultation) changed();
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
    const { link, consultation } = JSON.parse(row.data);
    if (name === "defer") {
      if (row.kind === "matter" && !args.nextCheck) {
        finish(row, "seen", args.reason);
        return { closed: true };
      }
      if (row.kind === "news" && !args.nextCheck) {
        const d = JSON.parse(row.data);
        if (news.left(d.ids ?? [])?.length || (d.restarts ?? []).length || (d.urgent ?? []).length)
          fail(400, "This news still waits. Tell it with say, record with know_news what the person already knows, or name a time in nextCheck.");
        finish(row, "seen", args.reason);
        return { closed: true };
      }
      const due = Date.parse(args.nextCheck);
      if (!(due > now())) fail(400, "Choose a future next check.");
      // Tet chose the time to look again, so the idea waits for it however old its first observation gets.
      finish(row, "deferred", args.reason, due, row.kind === "idea" && !JSON.parse(row.data).until ? { later: true } : {});
      return { deferred: true, nextCheck: args.nextCheck };
    }
    if (!available(row)) fail(409, "Delivery is paused. Use defer.");
    if (row.kind === "matter" && !consultation && sentences(args.text) > 2)
      fail(400, "Use at most two sentences about the matter.");
    const { ids = [], features: offered = [], restarts = [], urgent = [] } = JSON.parse(row.data);
    const pieces = row.kind === "news" ? news.left(ids) ?? [] : [];
    const told = args.featureNews ?? [];
    if (told.some(id => !offered.includes(id))) fail(400, "Name in featureNews only ids from this turn.");
    if (offered.length && !args.featureNews) fail(400, "Give in featureNews the ids of the changes in Nostreka that your message tells, or [] when it tells none.");
    if (row.kind === "news" && !pieces.length && !told.length && !restarts.length && !urgent.length) fail(409, "Nothing is left to tell. Use defer.");
    let text = pieces.length ? args.text + "\n\n" + news.links(pieces) : link ? args.text + "\n\n[↩](" + link + ")" : args.text;
    // Reserve the one disposition before awaiting the network. A lost acknowledgement
    // is reconciled against the actual assistant message when the run settles.
    atomic(() => {
      const prefix = row.kind === "news" && report?.reserve(eventId);
      if (prefix) text = prefix + "\n\n" + text;
      sql.run`UPDATE tet_events SET status='saying',speech=${text},data=json_set(data,'$.told',json(${JSON.stringify(told)})) WHERE eventId=${eventId}`;
    });
    await send({ eventId, text });
    finish(get(eventId), "said", null);
    return { eventId, said: true };
  }

  const first = () => sql.get`SELECT * FROM tet_events WHERE status='ready' AND due<=${now()}
    AND (kind!='idea' OR spaceId NOT IN (SELECT spaceId FROM tet_paused))
    ORDER BY kind='idea',due,rowid LIMIT 1`;

  // A turn has no known end time. The SDK subscribes to it, including a snapshot
  // in case it ended between our read and the subscription. Reconnect starts a new check.
  let waiting, retryAt = 0;
  function waitForTurn(threadId, runId, signal) {
    if (!runId) {
      retryAt = now() + minute;
      return;
    }
    const settled = home.client.threads.wait(threadId, { runId, signal });
    waiting = signal;
    void settled.catch(() => {
      if (!signal.aborted) retryAt = now() + minute;
    }).then(() => {
      if (waiting === signal) waiting = undefined;
      if (!signal.aborted) return updateWake();
    }).catch(() => {});
  }

  async function dispatch(signal) {
    const running = sql.get`SELECT * FROM tet_events WHERE status IN ('running','saying')`;
    if (running) {
      const result = await eventResult(running);
      const row = get(running.eventId);
      if (signal.aborted || row.status !== running.status) return;
      if (result.runId) return waitForTurn(row.threadId, result.runId, signal);
      const data = JSON.parse(row.data);
      if (result === "said") finish(row, "said", null);
      else if (result === "completed") finish(row, "seen", silent, data.seen ? null : now());
      else if (result === "interrupted") finish(row, "interrupted", overtaken, now());
      else {
        const delay = Math.min(15 * minute, (data.delay ?? 30_000) * 2);
        // News can change meanwhile, so it never goes out again under the same ID.
        if (result === "missing" && row.status === "running" && row.kind !== "news") {
          // No accepted run. Keep its exact private input and idempotency key.
          sql.run`UPDATE tet_events SET status='ready',due=${now() + delay},data=json_set(data,'$.delay',${delay})
            WHERE eventId=${row.eventId}`;
        } else finish(row, "failed", broken, now() + delay, { delay });
      }
    }
    if (quiet()) return;
    await news.settle(signal);
    if (signal.aborted) return;
    if (urgentDue()) {
      const urgentNow = features.urgentRestarts();
      queueNews(now(), { plannedUrgent: urgentKeysOf(urgentNow), plannedRestarts: urgentRestartKeys(urgentNow) });
    } else {
      const dueMorning = morningDue();
      if (dueMorning) queueNews(now(), dueMorning);
    }
    const row = first();
    if (!row) return;
    try { await offer(row, signal); }
    catch (error) {
      // An inaccessible source must not starve other Spaces. Once the SDK may have accepted
      // the turn it stays running until its actual disposition can be reconciled.
      if (get(row.eventId)?.status !== "ready" || signal.aborted) return;
      if ([403, 404].includes(error.status) && row.kind !== "news") drop(row, "Source unavailable");
      else sql.run`UPDATE tet_events SET due=${now() + 5 * minute} WHERE eventId=${row.eventId}`;
    }
  }

  async function offer(row, signal) {
    const { eventId, spaceId: s, kind } = row;
    const data = JSON.parse(row.data);
    if (kind === "news" && report) {
      if (isQuietTime({ timeZone: quietHours.timeZone, start: "00:00", end: "08:00" }, now()) &&
          news.waiting().some(piece => isQuietTime(quietHours, piece.created)) &&
          !features.urgentRestarts().length) {
        sql.run`UPDATE tet_events SET due=${quietEnd(now(), "08:00")} WHERE eventId=${eventId}`;
        return;
      }
      // The wake after quiet hours may beat the report timer. A failed report
      // must not prevent Tet from telling the news on its own.
      await report.check().catch(() => {});
      if (signal.aborted || get(eventId)?.status !== "ready") return;
    }
    const pieces = kind === "news" ? news.waiting() : [];
    if (kind === "news") {
      const added = features.waiting();
      const urgent = features.urgentRestarts();
      const urgentComputers = new Set(urgent.flatMap(({ targets }) => targets.map(row => row.computer)));
      const restarts = features.waitingRestarts().filter(row => !urgentComputers.has(row.computer));
      const hasOther = pieces.length > 0 || restarts.length > 0 || urgent.length > 0;
      const spellMap = new Map();
      const featureRestarts = {};
      for (const entry of added) {
        const targets = features.restartTargets(entry);
        if (targets.length) {
          featureRestarts[entry.id] = targets.map(row => ({ computer: row.computer, pendingSince: row.pendingSince }));
          for (const row of targets) spellMap.set(row.computer, { computer: row.computer, pendingSince: row.pendingSince });
        }
      }
      for (const row of restarts) spellMap.set(row.computer, { computer: row.computer, pendingSince: row.pendingSince });
      for (const { targets } of urgent) for (const row of targets) spellMap.set(row.computer, { computer: row.computer, pendingSince: row.pendingSince });
      Object.assign(data, {
        ids: pieces.map(piece => piece.id),
        features: added.map(entry => entry.id),
        restarts: restarts.map(row => ({ computer: row.computer, pendingSince: row.pendingSince })),
        urgent: urgent.map(({ entry, targets }) => ({ id: entry.id, day: entry.day, targets: targets.map(row => ({ computer: row.computer, pendingSince: row.pendingSince })) })),
        featureRestarts,
        restartSpells: [...spellMap.values()],
        morning: added.length ? features.morning() : undefined,
        text: [
          pieces.length && news.prompt(pieces),
          added.length && features.prompt(added, hasOther),
          urgent.length && features.urgentPrompt(urgent, pieces.length > 0 || added.length > 0 || restarts.length > 0),
          restarts.length && features.restartPrompt(restarts, pieces.length > 0 || added.length > 0 || urgent.length > 0),
        ].filter(Boolean).join("\n\n"),
      });
    }
    if (data.legacy && data.origin && await eventResult({ threadId: data.origin.threadId, eventId, legacy: true }) === "said")
      return finish(row, "said", null);
    if (!valid(row, data)) return drop(row, "No longer current");
    if (!available(row)) return;
    if (kind !== "news" && (!data.origin || !await allowed(s, data.origin))) return drop(row, "Source unavailable");
    const history = await recent(s, kind === "idea");
    function held(history) {
      if (history.busy) {
        waitForTurn(history.threadId, history.busyRun, signal);
        return true;
      }
      if (kind !== "idea") return false;
      const last = data.seen || data.delay || row.started ? 0 :
        sql.get`SELECT max(started) AS at FROM tet_events WHERE kind='idea'`.at;
      const due = Math.max(history.lastAt, last ?? 0) + 10 * minute;
      if (due > now()) {
        sql.run`UPDATE tet_events SET due=${due} WHERE status='ready' AND eventId=${eventId}`;
        return true;
      }
      return false;
    }
    if (held(history)) return;
    if (!await fresh(row, data, signal)) return drop(row, "Evidence changed");
    const text = (kind === "idea" ? `Private idea. Use read_matter with id "${eventId}". ` : "") +
      data.text + (data.reason ? "\nPrevious check: " + data.reason : "") +
      "\nThis is a private event turn. End with say or defer. Plain text stays private.";
    const started = await startEvent(s, { eventId, kind, text }, signal, (threadId, latest) => {
      // This runs inside the same submission queue as person messages. An event
      // that changed priority, was stopped or went stale during a read loses.
      if (signal.aborted || !available(row) || first()?.eventId !== eventId || !valid(row, data)) return false;
      if (latest && held(latest)) return false;
      if (kind === "idea" && history.version !== latest.version) return false;
      sql.run`UPDATE tet_events SET status='running',threadId=${threadId},started=${now()} WHERE eventId=${eventId}`;
      if (kind === "news") sql.run`UPDATE tet_events SET data=${JSON.stringify({ ...data, text: undefined })} WHERE eventId=${eventId}`;
      if (kind === "idea") {
        for (const other of sql.all`SELECT * FROM tet_events WHERE kind='idea' AND status='ready' AND due<=${now()}
            AND spaceId NOT IN (SELECT spaceId FROM tet_paused)`) {
          const { later, alert } = JSON.parse(other.data);
          if (!later && !alert) drop(other, "One suggestion per quiet spell");
          // A warning or an idea kept for this time waits for its own turn.
          else sql.run`UPDATE tet_events SET due=${now() + (alert ? 10 : 240) * minute} WHERE eventId=${other.eventId}`;
        }
      }
      return true;
    });
    if (started === false) drop(row, "Evidence unavailable");
    else if (!waiting && !signal.aborted) {
      // The final check inside the contact queue may decline a stale claim.
      // Retry from a new snapshot without spinning on the same overdue entry.
      sql.run`UPDATE tet_events SET due=${now() + minute} WHERE eventId=${eventId} AND status='ready' AND due<=${now()}`;
    }
  }

  let checking = false;
  async function check(signal) {
    if (checking || (waiting && !waiting.aborted) || signal.aborted || !home.ready || !granted(home)) return;
    retryAt = 0;
    checking = true;
    try { await dispatch(signal); }
    catch {
      // An unreadable event stays outstanding. No other matter or watch loses its schedule.
      if (!signal.aborted) retryAt = now() + minute;
    }
    finally { checking = false; }
  }
  function nextDue() {
    if (waiting && !waiting.aborted) return null;
    if (sql.get`SELECT 1 FROM tet_events WHERE status IN ('running','saying')`) return Math.max(now(), retryAt);
    const due = sql.get`SELECT min(due) AS due FROM tet_events WHERE status='ready'
      AND (kind!='idea' OR spaceId NOT IN (SELECT spaceId FROM tet_paused))`.due;
    const planned = plannedNews();
    const times = [due, news.nextDue(), (urgentDue() || morningDue()) ? now() : features.nextDue({ plannedUrgent: planned.urgent, plannedRestarts: planned.restarts })].filter(at => at != null);
    if (!times.length) return null;
    const at = Math.max(now(), Math.min(...times), retryAt);
    return isQuietTime(quietHours, at) ? quietEnd(at) : at;
  }
  return { attachReport(value) { report = value; }, queue, newsArrived, active, respond, check, nextDue };
}

// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { fail } from "../shared/seszat.mjs";

const iso = when => new Date(when).toISOString();
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const statuses = { stop: "stopped", snooze: "snoozed", resolve: "resolved" };

// Tet's suggestions as ideas in the ledger, one row per idea forever: references to every source it
// was ever told on, Tet's guess at why it might help, the messages that told it and what came of it.
// Each evidence set it was told with is a key of that row, and any key or event finds it. An idea
// keeps no source text, and the ledger itself refuses to tell a stopped, resolved or snoozed idea, so
// a refusal holds whatever later checks or rebuilt pages contain.
export function createIdeas(db, now) {
  const sql = db.createTagStore();
  db.exec(`CREATE TABLE IF NOT EXISTS tet_ideas (
    id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, status TEXT NOT NULL, eventId TEXT, data TEXT NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tet_ideas_space ON tet_ideas(spaceId,updatedAt)`);
  const view = row => row && { id: row.id, kind: "idea", spaceId: row.spaceId, status: row.status, eventId: row.eventId,
    ...JSON.parse(row.data), updatedAt: iso(row.updatedAt) };
  // An idea by its ID, any of its evidence keys or any event that told it.
  const read = (s, id) => view(sql.get`SELECT * FROM tet_ideas WHERE spaceId=${s} AND (id=${id}
    OR EXISTS (SELECT 1 FROM json_each(data,'$.keys') WHERE value=${id})
    OR EXISTS (SELECT 1 FROM json_each(data,'$.events') WHERE value=${id}))`);
  // The suggestion a delivered message told, in whichever Space it was made.
  const byEvent = eventId => view(sql.get`SELECT * FROM tet_ideas
    WHERE EXISTS (SELECT 1 FROM json_each(data,'$.events') WHERE value=${eventId})`);
  // Every idea with a recorded outcome, oldest first, for the memory maintainer.
  const outcomes = s => sql.all`SELECT * FROM tet_ideas WHERE spaceId=${s}
    AND json_array_length(data,'$.outcomes')>0 ORDER BY updatedAt`.map(view);

  // A bounded selection for the background check: ideas resting on the sources it looks at first, then the most recent.
  function list(s, sourceIds = []) {
    return sql.all`SELECT * FROM tet_ideas WHERE spaceId=${s} ORDER BY EXISTS (
        SELECT 1 FROM json_each(data,'$.evidence') e WHERE json_extract(e.value,'$.id') IN (SELECT value FROM json_each(${JSON.stringify(sourceIds)}))
      ) DESC, updatedAt DESC LIMIT 12`.map(view).reverse();
  }

  // No idea yet, one never told, or a snoozed one whose time has come may be told.
  const allows = idea => !idea || idea.status === "open" || (idea.status === "snoozed" && Date.parse(idea.until) <= now());

  // Recorded before delivery, so an interrupted delivery leaves an open idea, never an unrecorded message.
  // A retelling adds its evidence set as a key and its sources to the idea's evidence, never replacing them.
  // Returns the delivery ID of this telling: the same on every retry, new for each permitted retelling.
  function open(s, idea, key, { message, hypothesis, sources, conversation, reason }) {
    const id = idea?.id ?? key;
    const evidence = new Map((idea?.evidence ?? []).map(item => [JSON.stringify([item.source, item.id, item.version]), item]));
    for (const { sourceId, id: source, version } of sources) {
      const item = { source: sourceId === conversation ? "conversation" : sourceId, id: source, version };
      evidence.set(JSON.stringify([item.source, item.id, item.version]), item);
    }
    const events = idea?.events ?? [];
    const data = { createdAt: idea?.createdAt ?? iso(now()), reason, message, hypothesis, evidence: [...evidence.values()],
      keys: [...new Set([...idea?.keys ?? [], key])], outcomes: idea?.outcomes ?? [], events,
      ...(idea?.toldAt && { toldAt: idea.toldAt }) };
    sql.run`INSERT INTO tet_ideas VALUES (${id},${s},'open',${idea?.eventId ?? null},${JSON.stringify(data)},${now()})
      ON CONFLICT(id) DO UPDATE SET status='open',data=excluded.data,updatedAt=excluded.updatedAt`;
    return { id, delivery: hash([s, id, events.length]) };
  }

  function told(id, eventId) {
    const data = JSON.parse(sql.get`SELECT data FROM tet_ideas WHERE id=${id}`.data);
    data.events = [...data.events, eventId];
    data.toldAt = iso(now());
    delete data.until;
    sql.run`UPDATE tet_ideas SET status='told',eventId=${eventId},data=${JSON.stringify(data)},updatedAt=${now()} WHERE id=${id}`;
  }

  function save(idea, status, data) {
    const { id, kind, spaceId, status: _, eventId, updatedAt, ...rest } = { ...idea, ...data };
    sql.run`UPDATE tet_ideas SET status=${status},data=${JSON.stringify(rest)},updatedAt=${now()} WHERE id=${id}`;
  }

  // The person's refusal, delay, resolution or correction takes effect at once, before any later check.
  function change(s, id, { action, note, until }) {
    const idea = read(s, id);
    if (!idea) fail(404, "Idea unavailable.");
    if (!["stop", "snooze", "resolve", "correct"].includes(action)) fail(400, "Stop, snooze, resolve or correct an idea.");
    if (action === "snooze" && !(Date.parse(until) > now())) fail(400, "Choose a future time to come back to this idea.");
    if (action === "correct" && !note) fail(400, "Say what to correct in note.");
    const status = statuses[action] ?? idea.status;
    const kept = action === "snooze" ? iso(Date.parse(until)) : action === "correct" ? idea.until : undefined;
    save(idea, status, { until: kept, outcomes: [...idea.outcomes, { at: iso(now()), action, ...(note && { note }) }].slice(-8) });
    return { id: idea.id, kind: "idea", status, ...(kept && { until: kept }) };
  }

  // A matter started from a suggestion reports back. The home records its result itself, once per
  // run, because the turn that handles a matter wake may only write to that matter. A completed
  // matter resolves the idea; a refusal the person gave stands.
  function report(s, id, { matter, runId, status, summary }) {
    const idea = read(s, id);
    if (!idea || idea.outcomes.some(outcome => outcome.runId === runId)) return;
    const next = status === "completed" && idea.status !== "stopped" ? "resolved" : idea.status;
    save(idea, next, { ...(next === "resolved" && { until: undefined }), outcomes: [...idea.outcomes, { at: iso(now()), action: "report",
      matter, runId, status, ...(summary && { note: summary.slice(0, 300) }) }].slice(-8) });
  }

  return { read, byEvent, outcomes, list, allows, open, told, change, report };
}

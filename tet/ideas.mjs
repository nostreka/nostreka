// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { fail } from "../shared/seszat.mjs";

const iso = when => new Date(when).toISOString();
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const statuses = { stop: "stopped", snooze: "snoozed", resolve: "resolved" };

// Tet's suggestions as ideas in the ledger: references to the sources they rest on, Tet's guess at
// why they might help, the messages that told them and what came of them. An idea keeps no source
// text: passages are read when needed, with the Space switches that apply then. Ideas are never
// deleted, and the ledger itself refuses to tell a stopped, resolved or snoozed idea, so a refusal
// holds whatever later checks or rebuilt pages contain.
export function createIdeas(db, now) {
  const sql = db.createTagStore();
  db.exec(`CREATE TABLE IF NOT EXISTS tet_ideas (
    id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, status TEXT NOT NULL, eventId TEXT, data TEXT NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tet_ideas_space ON tet_ideas(spaceId,updatedAt)`);
  const view = row => row && { id: row.id, kind: "idea", spaceId: row.spaceId, status: row.status, eventId: row.eventId,
    ...JSON.parse(row.data), updatedAt: iso(row.updatedAt) };
  // A suggestion is found by its idea ID, by the ID of any evidence set it was told with, or by the
  // event ID of any message that told it.
  const read = (s, id) => view(sql.get`SELECT * FROM tet_ideas WHERE spaceId=${s} AND (id=${id} OR eventId=${id}
    OR EXISTS (SELECT 1 FROM json_each(data,'$.events') WHERE value=${id})
    OR EXISTS (SELECT 1 FROM json_each(data,'$.aliases') WHERE value=${id}))`);
  // The suggestion a delivered message told, in whichever Space it was made.
  const byEvent = eventId => view(sql.get`SELECT * FROM tet_ideas WHERE eventId=${eventId}
    OR EXISTS (SELECT 1 FROM json_each(data,'$.events') WHERE value=${eventId})`);
  // Every idea with a recorded outcome, oldest first, for the memory maintainer.
  const outcomes = s => sql.all`SELECT * FROM tet_ideas WHERE spaceId=${s}
    AND json_array_length(data,'$.outcomes')>0 ORDER BY updatedAt`.map(view);

  // A bounded selection for the background check: ideas resting on the sources it looks at first, then the most recent.
  function list(s, sourceIds = []) {
    return sql.all`SELECT * FROM tet_ideas WHERE spaceId=${s} ORDER BY EXISTS (
        SELECT 1 FROM json_each(data,'$.evidence') e WHERE json_extract(e.value,'$.id') IN (SELECT value FROM json_each(${JSON.stringify(sourceIds)}))
      ) DESC, updatedAt DESC LIMIT 12`.map(view).reverse();
  }

  // A new idea, one never told, or a snoozed one whose time has come may be told.
  function allows(s, id) {
    const idea = read(s, id);
    return !idea || idea.status === "open" || (idea.status === "snoozed" && Date.parse(idea.until) <= now());
  }

  // Recorded before delivery, so an interrupted delivery leaves an open idea, never an unrecorded message.
  // Returns the delivery ID of this telling: the same on every retry, new for each permitted retelling.
  // A retelling on other evidence records that evidence set as an alias, so a refusal covers it too.
  function open(s, id, { message, hypothesis, sources, conversation, reason, alias }) {
    const before = read(s, id);
    const events = before?.events ?? [];
    const aliases = [...new Set([...before?.aliases ?? [], ...(alias && alias !== id ? [alias] : [])])];
    const data = { createdAt: before?.createdAt ?? iso(now()), reason, message, hypothesis,
      evidence: sources.map(({ sourceId, id, version }) =>
        ({ source: sourceId === conversation ? "conversation" : sourceId, id, version })),
      outcomes: before?.outcomes ?? [], events, aliases, ...(before?.toldAt && { toldAt: before.toldAt }) };
    sql.run`INSERT INTO tet_ideas VALUES (${id},${s},'open',${before?.eventId ?? null},${JSON.stringify(data)},${now()})
      ON CONFLICT(id) DO UPDATE SET status='open',data=excluded.data,updatedAt=excluded.updatedAt`;
    return hash([s, id, events.length]);
  }

  function told(id, eventId) {
    const row = sql.get`SELECT data FROM tet_ideas WHERE id=${id}`;
    const data = JSON.parse(row.data);
    data.events = [...data.events, eventId];
    data.toldAt = iso(now());
    delete data.until;
    sql.run`UPDATE tet_ideas SET status='told',eventId=${eventId},data=${JSON.stringify(data)},updatedAt=${now()} WHERE id=${id}`;
  }

  // The person's refusal, delay, resolution or correction takes effect at once, before any later check.
  function change(s, id, { action, note, until }) {
    const idea = read(s, id);
    if (!idea) fail(404, "Idea unavailable.");
    if (!["stop", "snooze", "resolve", "correct"].includes(action)) fail(400, "Stop, snooze, resolve or correct an idea.");
    if (action === "snooze" && !(Date.parse(until) > now())) fail(400, "Choose a future time to come back to this idea.");
    if (action === "correct" && !note) fail(400, "Say what to correct in note.");
    const { id: _, kind, spaceId, status: previous, eventId, updatedAt, ...data } = idea;
    const status = statuses[action] ?? previous;
    if (action === "snooze") data.until = iso(Date.parse(until));
    else if (action !== "correct") delete data.until;
    data.outcomes = [...data.outcomes, { at: iso(now()), action, ...(note && { note }) }].slice(-8);
    sql.run`UPDATE tet_ideas SET status=${status},data=${JSON.stringify(data)},updatedAt=${now()} WHERE id=${idea.id}`;
    return { id: idea.id, kind, status, ...(data.until && { until: data.until }) };
  }

  // A matter started from a suggestion reports back. The home records its result itself, once per
  // run, because the turn that handles a matter wake may only write to that matter. A completed
  // matter resolves the idea; a refusal the person gave stands.
  function report(s, id, { matter, runId, status, summary }) {
    const idea = read(s, id);
    if (!idea || idea.outcomes.some(outcome => outcome.runId === runId)) return;
    const { id: _, kind, spaceId, status: previous, eventId, updatedAt, ...data } = idea;
    data.outcomes = [...data.outcomes, { at: iso(now()), action: "report", matter, runId, status,
      ...(summary && { note: summary.slice(0, 300) }) }].slice(-8);
    const next = status === "completed" && previous !== "stopped" ? "resolved" : previous;
    if (next === "resolved") delete data.until;
    sql.run`UPDATE tet_ideas SET status=${next},data=${JSON.stringify(data)},updatedAt=${now()} WHERE id=${idea.id}`;
  }

  return { read, byEvent, outcomes, list, allows, open, told, change, report };
}

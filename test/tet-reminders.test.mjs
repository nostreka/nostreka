// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";

const signal = new AbortController().signal;
const repeat = { days: [7], time: "02:30", timeZone: "Europe/Warsaw" };

function clock(t, start, options = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse(start);
  const notices = [];
  const restart = () => createMatters(db, {
    now: () => now, home: { ready: true }, changed() {}, allowed: s => s === "personal",
    updateWake: async () => new Date(now + 60000).toISOString(),
    async deliver(s, id, message, signal, current) {
      if (await current()) notices.push({ s, id, message });
      if (options.loseAck && notices.length === 1) throw new Error("Missing acknowledgement");
    },
    quietHours: options.quietHours,
  });
  return { notices, restart, set: value => { now = Date.parse(value); } };
}

// A spring gap must not shift later Sundays, and the repeated autumn hour must fire only once.
test("a recurring reminder follows the agreed wall clock", async t => {
  const { set, restart, notices } = clock(t, "2026-03-28T12:00Z");
  const matters = restart();
  const { id, at } = await matters.add("personal", {}, "reminder", { title: "Gaz", repeat }, signal);
  assert.equal(at, "2026-03-29T01:30:00.000Z");
  set(at);
  await matters.check(signal);
  assert.equal(matters.list("personal")[0].at, "2026-04-05T00:30:00.000Z");
  await matters.manage("personal", id, "pause");
  set("2026-10-24T12:00Z");
  await matters.check(signal);
  await assert.rejects(matters.manage("other", id, "resume"));
  await matters.manage("personal", id, "resume");
  set("2026-10-25T00:30Z");
  await matters.check(signal);
  set("2026-10-25T01:30Z");
  await matters.check(signal);
  assert.deepEqual(notices.map(row => row.message), ["Gaz", "Gaz"]);
  assert.notEqual(notices[0].id, notices[1].id);
  assert.equal(matters.list("personal")[0].at, "2026-11-01T01:30:00.000Z");
});

// Sleep and a restart after a lost acknowledgement must not replay a backlog or change the event.
test("missed reminders coalesce into one late event outside quiet hours", async t => {
  const { set, restart, notices } = clock(t, "2026-05-01T12:00Z",
    { loseAck: true, quietHours: { start: "22:00", end: "06:00", timeZone: repeat.timeZone } });
  let matters = restart();
  const { id, revision } = await matters.add("personal", {}, "reminder", { title: "Gaz", repeat, duringQuietHours: true }, signal);
  await matters.manage("personal", id, "edit", { title: "Woda", repeat: { ...repeat, days: [1], time: "08:00" } }, revision);
  // A text-only save from another device must not restore the old Sunday schedule.
  await assert.rejects(matters.manage("personal", id, "edit", { title: "Gaz", repeat }, revision), { status: 409 });
  set("2026-05-19T02:00Z");
  await matters.check(signal);
  assert.equal(notices.length, 0);
  set("2026-05-19T04:00Z");
  await matters.check(signal);
  matters = restart();
  set("2026-05-26T04:00Z");
  await matters.check(signal);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[1], notices[0]);
  assert.equal(notices[0].message, "Woda");
  assert.equal(matters.list("personal")[0].at, "2026-06-01T06:00:00.000Z");
  await matters.manage("personal", id, "cancel");
  assert.equal(matters.nextDue(), null);
});

// Losing the first acknowledgement must leave one attributable card that can still be postponed.
test("a quiet-hours exception survives a lost acknowledgement and restart", async t => {
  const { set, restart, notices } = clock(t, "2026-05-01T12:00Z",
    { loseAck: true, quietHours: { start: "22:00", end: "06:00", timeZone: repeat.timeZone } });
  let matters = restart();
  const reminder = { title: "Wyłącz piekarnik", at: "2026-05-01T21:00:00.000Z" };
  await assert.rejects(matters.add("personal", {}, "reminder", reminder, signal), /quiet hours/);
  const { id } = await matters.add("personal", {}, "reminder", { ...reminder, duringQuietHours: true }, signal);
  set(reminder.at);
  await matters.check(signal);
  matters = restart();
  set("2026-05-01T21:05Z");
  await matters.check(signal);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[0], notices[1]);
  const { id: eventId, message } = notices[0];
  const projection = { thread: { id: "tet", modelSelection: {} }, runs: [], runtimeRequests: [], turnItems: [],
    visibleTurnItems: [], messages: [{ id: "card", threadId: "tet", role: "system", createdBy: "system",
      creationSource: "sdk", applicationEvent: { agentId: "tet", eventId }, createdAt: reminder.at, text: message }] };
  const [card] = transcript(projection, "home").messages;
  assert.equal(card.role, "system");
  assert.equal(card.reminder.late, false);
  assert.equal(card.text, reminder.title);
  const tomorrow = { eventId: card.eventId, at: "2026-05-02T21:00:00.000Z", duringQuietHours: true };
  await assert.rejects(matters.postpone("other", tomorrow));
  assert.equal((await matters.postpone("personal", tomorrow)).id, id);
  await assert.rejects(matters.postpone("personal", tomorrow));
  set(tomorrow.at);
  await matters.check(signal);
  assert.equal(notices.length, 3);
  assert.notEqual(notices[2].id, eventId);
  assert.equal(notices[2].message, message);
});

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

// A task that starts twice, vanishes when the work computer is away, or forgets what it already told is worse than none.
test("a recurring task runs once per occurrence, waits for its computer and passes on what earlier runs told", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-05-04T05:00Z"), online = true, loseAck = true;
  const started = new Map(), done = new Map(), briefs = [], notices = [];
  const restart = () => createMatters(db, {
    now: () => now, home: { ready: true }, changed() {}, allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    updateWake: async () => new Date(now + 60000).toISOString(), startEvent() {},
    quietHours: { start: "22:00", end: "08:30", timeZone: "Europe/Warsaw" },
    async deliver(s, id, message) { notices.push(message); },
    taskHost: () => online ? "laptop" : assert.fail("offline"),
    async taskBrief(s, data, earlier) { briefs.push(structuredClone(earlier)); return data.brief + briefs.length; },
    async startTask(s, { commandId, text }, signal, onReserved) {
      if (!online) throw new Error("offline");
      assert.equal(started.get(commandId) ?? text, text, "another attempt repeats the same command");
      started.set(commandId, text);
      const ref = { source: "seszat", environmentId: "laptop", threadId: commandId };
      onReserved(ref);
      if (loseAck) { loseAck = false; throw new Error("Missing acknowledgement"); }
      return { ref, messageId: "m" };
    },
    jobResult: async (s, { ref }) => ({ runId: ref.threadId, userMessageId: "m", asked: true, status: "working", ...done.get(ref.threadId) }),
  });
  let matters = restart();
  const daily = { days: [1, 2, 3, 4, 5, 6, 7], time: "08:00", timeZone: "Europe/Warsaw" };
  // The start of a task makes no noise, so quiet hours need no agreement.
  const { id, revision } = await matters.add("personal", {}, "reminder", { title: "Przegląd", task: "Sprawdź nabory.", onlyNews: true, repeat: daily }, signal);
  const tick = async (at, times = 3) => { now = Date.parse(at); for (let i = 0; i < times; i++, now += 20_000) await matters.check(signal); };
  const cards = () => matters.contactWork(() => true).matters;
  const finish = report => done.set([...started.keys()].at(-1), { status: "completed", report: { verified: [], notVerified: [], files: [], revision: 1, ...report } });
  await tick("2026-05-04T06:00:00Z", 1);
  matters = restart();
  await tick("2026-05-04T06:00:30Z", 1);
  matters = restart();
  // A lost acknowledgement and a restart must not expose the running task as a personal chat.
  const entry = { spaceId: "personal", ref: { environmentId: "laptop", threadId: [...started.keys()][0] } };
  matters.labelHelpers([entry], () => true);
  assert.equal(entry.hiddenHelper, true);
  assert.equal(cards().length, 0);
  await tick("2026-05-04T06:00:50Z", 2);
  assert.equal(started.size, 1);
  matters.labelHelpers([entry], () => true);
  assert.equal(entry.helper.added, false);
  finish({ summary: "Nabór A do 5 maja." });
  await tick("2026-05-04T06:05:00Z");
  assert.deepEqual(cards().map(card => card.replies.map(reply => reply.text)), [["Nabór A do 5 maja."]]);

  // Nothing new: the run stays inspectable, and the person sees no message.
  await tick("2026-05-05T06:00:00Z");
  finish({ summary: "Bez zmian.", quiet: true });
  await tick("2026-05-05T06:05:00Z");
  assert.deepEqual(cards().map(card => card.replies.length), [1, 0]);
  assert.equal(matters.cardStates().length, 1);
  assert.deepEqual(briefs.map(earlier => earlier.map(run => run.reports[0].summary)), [[], ["Nabór A do 5 maja."]]);

  // The work computer is away for a day. The person hears it once, and only the newest run starts.
  online = false;
  await tick("2026-05-06T06:00:00Z");
  assert.deepEqual(notices, []);
  await tick("2026-05-06T07:00:00Z");
  await tick("2026-05-07T06:00:00Z", 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Przegląd/);
  online = true;
  await tick("2026-05-07T06:01:00Z");
  assert.equal(started.size, 3);

  // An edit of the time alone keeps the instructions.
  assert.equal(matters.reminders("personal")[0].revision > revision, true);
  const edited = await matters.manage("personal", id, "edit", { title: "Przegląd", repeat: { ...daily, time: "09:00" } }, matters.reminders("personal")[0].revision);
  assert.equal(edited.task, true);
  assert.equal(matters.reminders("personal")[0].task, "Sprawdź nabory.");
  await matters.manage("personal", id, "run");
  await tick("2026-05-07T06:30:00Z", 2);
  assert.equal(started.size, 4);

  // A question reaches the person even from a run that calls itself quiet.
  finish({ summary: "Są dwa nabory.", question: "Który wybrać?", quiet: true });
  await tick("2026-05-07T06:35:00Z");
  assert.equal(cards().at(-1).replies[0].question, "Który wybrać?");
  // Settle the waiting question before testing an unstarted occurrence on the next day.
  done.set([...started.keys()].at(-1), { runId: "r4-done", status: "completed", report: { verified: [], notVerified: [], files: [], revision: 1, summary: "Wybrano nabór A." } });
  await tick("2026-05-07T06:40:00Z");

  // Work that waits for its computer follows an edit and goes with a deleted task.
  online = false;
  await tick("2026-05-08T07:00:00Z", 1);
  await matters.manage("personal", id, "edit", { title: "Przegląd", task: "Sprawdź wystawy.", repeat: daily }, matters.reminders("personal")[0].revision);
  online = true;
  await tick("2026-05-08T07:05:00Z", 2);
  assert.match([...started.values()].at(-1), /wystawy/);
  online = false;
  await tick("2026-05-09T06:00:00Z", 1);
  await matters.manage("personal", id, "cancel");
  online = true;
  await tick("2026-05-09T07:00:00Z");
  assert.equal(started.size, 5);
  assert.equal(notices.length, 1);
});

// A recurring task waiting on a sign-in takeover must not pile up duplicate helpers across due days, fail while waiting, repeat its card timestamp, or swallow a failed read.
test("a waiting sign-in request holds later occurrences until answered, and a failed read is never silent", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-05-07T05:00Z");
  const started = new Map(), stateByThread = new Map(), answered = [];
  const matters = createMatters(db, {
    now: () => now, home: { ready: true }, changed() {}, allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    updateWake: async () => new Date(now + 60000).toISOString(), startEvent() {},
    async deliver() {},
    taskHost: () => "laptop",
    async taskBrief(s, data) { return data.brief; },
    async startTask(s, { commandId, text }, signal, onReserved) {
      started.set(commandId, text);
      const ref = { source: "seszat", environmentId: "laptop", threadId: commandId };
      onReserved(ref);
      return { ref, messageId: "m" };
    },
    async respondJob(s, work, response) {
      answered.push({ threadId: work.ref.threadId, response });
      stateByThread.set(work.ref.threadId, { status: "working" });
      return { answered: true };
    },
    jobResult: async (s, { ref }) => ({ runId: ref.threadId, userMessageId: "m", asked: true, status: "working", ...stateByThread.get(ref.threadId) }),
  });
  const daily = { days: [1, 2, 3, 4, 5, 6, 7], time: "08:00", timeZone: "Europe/Warsaw" };
  const { id } = await matters.add("personal", {}, "reminder",
    { title: "Extranet", task: "Check the extranet.", onlyNews: true, repeat: daily }, signal);
  const tick = async (at, times = 3) => { now = Date.parse(at); for (let i = 0; i < times; i++, now += 20_000) await matters.check(signal); };
  const latestThread = () => [...started.keys()].at(-1);
  const report = fields => ({ verified: [], notVerified: [], files: [], revision: 1, ...fields });
  const cards = () => matters.contactWork(() => true).matters;

  // Day 1: first run reports initial state; Day 2: unchanged site stays silent.
  await tick("2026-05-07T06:00:00Z");
  stateByThread.set(latestThread(), { status: "completed", report: report({ summary: "Two notices on the board." }) });
  await tick("2026-05-07T06:05:00Z");
  assert.equal(cards().at(-1).replies.length, 1);

  await tick("2026-05-08T06:00:00Z");
  stateByThread.set(latestThread(), { status: "completed", report: report({ summary: "Nothing new.", quiet: true }) });
  await tick("2026-05-08T06:05:00Z");
  assert.equal(cards().at(-1).replies.length, 0);
  assert.equal(matters.cardStates().length, 1);

  // Day 3: expired login asks for a takeover.
  await tick("2026-05-09T06:00:00Z");
  const waitingThread = latestThread();
  const takeover = { id: "req-login", kind: "question", questions: [{ id: "q1", header: "Takeover", question: "Sign in to the extranet." }] };
  stateByThread.set(waitingThread, { status: "waiting", requestId: takeover.id, request: takeover });
  await tick("2026-05-09T06:05:00Z");
  const waitingCard = cards().at(-1);
  assert.equal(waitingCard.state, "takeover");
  assert.equal(matters.waitingJobs().length, 1);
  const firstCardAt = waitingCard.cardAt;
  assert.equal(started.size, 3);

  // Days 4 and 5: two more due times pass while waiting — no new helper, still one request, not failed, cardAt unchanged.
  await tick("2026-05-10T06:00:00Z");
  await tick("2026-05-11T06:00:00Z");
  assert.equal(started.size, 3);
  assert.equal(matters.waitingJobs().length, 1);
  assert.equal(cards().at(-1).state, "takeover");
  assert.equal(cards().at(-1).cardAt, firstCardAt);
  // "Do it now" returns the task with waiting: true instead of starting a second helper.
  const waitingRun = await matters.manage("personal", id, "run");
  assert.equal(waitingRun.waiting, true);
  assert.equal(started.size, 3);

  // Person signs in and hands the page back; the waiting run finishes with the current state.
  await matters.onCard({
    id: waitingCard.id, spaceId: "personal", commandId: "00000000-0000-4000-8000-000000000001",
    requestId: waitingCard.request.id, runId: waitingCard.runId, text: "Signed in", answers: { q1: "Signed in" },
  }, () => true, signal);
  assert.equal(answered.length, 1);
  stateByThread.set(waitingThread, { status: "completed", report: report({ summary: "One new announcement posted today." }) });
  await tick("2026-05-11T07:00:00Z");
  assert.equal(matters.waitingJobs().length, 0);
  assert.equal(cards().at(-1).state, "done");
  assert.equal(cards().at(-1).replies.at(-1).text, "One new announcement posted today.");

  // Day 6: next scheduled occurrence runs normally, and a failed read is never silent.
  await tick("2026-05-12T06:00:00Z");
  assert.equal(started.size, 4);
  stateByThread.set(latestThread(), { status: "completed", report: report({ summary: "The extranet returned 503 and could not be checked.", quiet: false }) });
  await tick("2026-05-12T06:05:00Z");
  assert.equal(cards().at(-1).replies[0].text, "The extranet returned 503 and could not be checked.");
  assert.equal(matters.cardStates().some(card => card.id === cards().at(-1).id), true);

  // Day 7: a finished run whose report ends with a question must not hold back the next due time.
  await tick("2026-05-13T06:00:00Z");
  assert.equal(started.size, 5);
  stateByThread.set(latestThread(), { status: "completed", report: report({ summary: "One new notice.", question: "Shall I also check the archive?" }) });
  await tick("2026-05-13T06:05:00Z");
  assert.equal(cards().at(-1).state, "question");
  assert.equal(matters.waitingJobs().length, 0);

  // Day 8: next due time starts normally even though the report's question was ignored, and a crashed run is never silent.
  await tick("2026-05-14T06:00:00Z");
  assert.equal(started.size, 6);
  stateByThread.set(latestThread(), { status: "failed" });
  await tick("2026-05-14T06:05:00Z");
  assert.equal(cards().at(-1).state, "failed");
  assert.equal(matters.cardStates().some(card => card.id === cards().at(-1).id && card.state === "failed"), true);
});

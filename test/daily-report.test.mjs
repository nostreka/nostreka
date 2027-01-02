// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDailyReport } from "../tet/daily-report.mjs";

// The records of a prompt, and an answer that lets those through for which `say` has a sentence.
const recordsIn = prompt => prompt.split("\n").filter(line => line.startsWith('{"record":')).map(line => JSON.parse(line));
const answer = (prompt, say) => ({ output: { items: recordsIn(prompt).flatMap(row => {
  const text = say(row);
  return text ? [{ record: row.record, could: "Change it", text }] : [];
}) } });

const at = time => Date.parse("2026-03-" + time + ":00Z");
const closed = { issue_uid: "done", type: "issue.closed", actor: "seszat", created_at: "2026-03-28T15:00:00Z",
  payload: { reason: "done", message: "Rollback after changing access. Phone not checked." } };
function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const spaces = [{ id: "personal", seesOthers: true }];
  for (const id of ["one", "two", "hidden", "off", "archived"]) {
    spaces.push({ id, name: id, visibleToOthers: id !== "hidden", archived: id === "archived" },
      { id: id + "-project", parentId: id, kataProject: id, visibleToOthers: true });
  }
  const state = { time: at("29T06:00"), spaces, reads: [], prompts: [], sent: [], events: [closed], reports: [],
    settings: { items: { report: "daily" }, spaces: {}, levels: { balanced: { report: "off" }, high: { report: "daily" } } },
    quietHours: { timeZone: "Europe/Warsaw", start: "22:00", end: "08:00" } };
  state.open = () => createDailyReport(db, {
    now: () => state.time, enabled: () => !state.disabled, spaces: () => spaces, settings: () => state.settings,
    care: row => ({ mode: row.id === "off" ? "off" : "work" }), quietHours: state.quietHours,
    async events(rows) {
      state.reads.push(rows.map(row => row.kataProject));
      return { events: new Map(rows.map(row => [row.id, state.eventsByProject?.get(row.id) ?? state.events])), partial: state.partial };
    },
    async reports(holders, options) {
      if (state.readReports) return state.readReports(holders, options);
      return { reports: state.reports, partial: state.reportsPartial };
    },
    async write(prompt) {
      state.prompts.push(prompt);
      state.duringWrite?.();
      return answer(prompt, state.say ?? (() => "The change was rolled back."));
    },
    async deliver(id, text, signal, current) {
      assert.ok(current());
      state.sent.push({ id, text });
      if (state.lost) throw Error("acknowledgement lost");
    },
  });
  return state;
}

test("one message across visible projects at local eight on the DST boundary, also after restart", async t => {
  const s = setup(t), report = s.open();
  s.time = at("29T05:59");
  await report.check();
  assert.deepEqual(s.reads, []);
  s.time = at("29T06:00");
  await Promise.all([report.check(), report.check()]);
  await report.close();
  await s.open().check();
  assert.deepEqual(s.reads, [["one", "two"]]);
  assert.match(s.prompts[0], /Rollback after changing access/);
  assert.equal(s.sent.length, 1);
  s.time = at("30T06:00");
  await s.open().check();
  assert.equal(s.reads.length, 2);
  assert.equal(s.prompts.length, 1);
});

// The caretaker asks no question where the report tells of stopped work, so a wrong answer hides it from the person.
test("it covers only projects whose work the person reads about", t => {
  const s = setup(t), report = s.open(), covered = () => ["one", "two", "hidden", "off", "archived"].filter(id => report.covers(id + "-project"));
  assert.deepEqual(covered(), ["one", "two"]);
  s.settings.items.report = "off";
  s.settings.spaces.one = "high";
  assert.deepEqual(covered(), ["one"]);
});

test("global choice, Space exceptions, background work and a late quiet end", async t => {
  const s = setup(t), report = s.open();
  s.settings.items.report = "off";
  await report.check();
  s.settings.spaces.one = "high";
  s.disabled = true;
  await report.check();
  s.disabled = false;
  s.quietHours.end = "12:30";
  s.time = at("29T10:29");
  await report.check();
  assert.deepEqual(s.reads, []);
  s.time = at("29T10:30");
  await report.check();
  assert.deepEqual(s.reads, [["one"]]);
});

test("no partial report or stale disclosure when access changes during writing", async t => {
  const s = setup(t), report = s.open();
  s.partial = true;
  await report.check();
  assert.equal(s.prompts.length, 0);
  s.partial = false;
  s.duringWrite = () => { s.spaces.find(row => row.id === "two").visibleToOthers = false; };
  await report.check();
  assert.equal(s.sent.length, 0);
  await report.check();
  assert.deepEqual(s.reads.at(-1), ["one"]);
  assert.doesNotMatch(s.prompts.at(-1), /"two"/);
  assert.equal(s.sent.length, 1);
});

test("model outage keeps the interval and a lost acknowledgement retries the same event without writing again", async t => {
  const s = setup(t);
  s.duringWrite = () => { throw Error("offline"); };
  await assert.rejects(s.open().check(), /offline/);
  s.duringWrite = undefined;
  s.time = at("30T06:00");
  s.lost = true;
  await assert.rejects(s.open().check(), /lost/);
  s.lost = false;
  await s.open().check();
  assert.equal(s.prompts.length, 2);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[0], s.sent[1]);
});

test("a standing question alone stays quiet, new decisions arrive without thread data or deleted tasks", async t => {
  const s = setup(t), report = s.open();
  const question = { ...closed, issue_uid: "question", type: "issue.metadata_updated",
    payload: { diff: { "nostreka.now": { to: { state: "decide", text: "Choose an option", next: "A or B?" } },
      "seszat.threads": { to: ["private-thread"] } } } };
  s.events = [{ ...question, created_at: "2026-03-25T05:00:00Z" }, closed, { ...closed, type: "issue.soft_deleted" }];
  await report.check();
  assert.deepEqual(s.prompts, []);
  s.time = at("30T06:00");
  s.events.push({ ...question, issue_uid: "second", created_at: "2026-03-29T08:30:00Z" });
  await report.check();
  assert.match(s.prompts.at(-1), /A or B/);
  assert.doesNotMatch(s.prompts.at(-1), /Rollback after|private-thread|"uid":"question"/);
  assert.equal(s.sent.length, 1);
});

test("0 items passing the test sends no message and marks the day done", async t => {
  const s = setup(t), report = s.open();
  s.events = [{ issue_uid: "routine", type: "issue.metadata_updated", actor: "seszat", created_at: "2026-03-28T15:00:00Z",
    payload: { title: "Routine build", diff: { "nostreka.now": { to: { state: "working", text: "Running tests." } } } } }];
  s.say = () => "   ";
  await report.check();
  assert.equal(s.prompts.length, 1);
  assert.equal(s.sent.length, 0);
  // Same morning: does not call the model again.
  await report.check();
  assert.equal(s.prompts.length, 1);
  assert.equal(s.sent.length, 0);
});

test("3 items: recorded decision survives same-day state changes, stuck work and serious friction report", async t => {
  const s = setup(t), report = s.open();
  const uid1 = "01MB3NZ02F25KFP7M9Q22X0001";
  const uid2 = "01MB3NZ02F25KFP7M9Q22X0002";
  s.eventsByProject = new Map([
    ["one-project", [
      // Earlier decision from yesterday must not be re-reported when a second decision is added today.
      { issue_uid: uid1, type: "issue.created", actor: "seszat", created_at: "2026-03-27T10:00:00Z",
        payload: { title: "Zmiana harmonogramu kopii", metadata: {
          "nostreka.decisions": [{ choice: "Stara decyzja z wczoraj", reason: "Wczorajszy powód", at: "2026-03-27T10:00:00Z" }],
        } } },
      { issue_uid: uid1, type: "issue.metadata_updated", actor: "seszat", created_at: "2026-03-28T10:00:00Z",
        payload: { diff: {
          "nostreka.decisions": { to: [
            { choice: "Stara decyzja z wczoraj", reason: "Wczorajszy powód", at: "2026-03-27T10:00:00Z" },
            { choice: "Kopie nocne startują o 03:00 zamiast 02:00", reason: "Omija okno restartu hosta", at: "2026-03-28T10:00:00Z" },
          ] },
          "nostreka.now": { to: { state: "working", text: "Wdrażam nowy harmonogram." } },
        } } },
      // Later state updates and close the same day must not erase the recorded decision.
      { issue_uid: uid1, type: "issue.metadata_updated", actor: "seszat", created_at: "2026-03-28T14:00:00Z",
        payload: { diff: { "nostreka.now": { to: { state: "live", text: "Wdrożone." } } } } },
      { issue_uid: uid1, type: "issue.closed", actor: "seszat", created_at: "2026-03-28T16:00:00Z",
        payload: { reason: "done", message: "Sprawdzone po wdrożeniu." } },
      { issue_uid: uid2, type: "issue.metadata_updated", actor: "seszat", created_at: "2026-03-28T18:00:00Z",
        payload: { title: "Odnowienie certyfikatu bramy", diff: {
          "nostreka.now": { to: { state: "waiting", text: "Stoi od 2 dni, dostawca DNS odrzuca token." } },
        } } },
    ]],
    ["two-project", []],
  ]);
  s.reports = [{
    id: "rep-serious-1",
    space: "one",
    symptom: "Brak kopii bazy z 2 nocy",
    impact: "Ryzyko utraty danych przy awarii dysku",
    verdict: "confirmed",
    conclusion: "Zadanie kopii kończyło się błędem uprawnień.",
    serious: true,
    link: "t3-thread://v1/thread-backup-risk",
    at: "2026-03-28T19:00:00Z",
  }];
  const said = { [`nostreka://task/${uid1}`]: "Kopie nocne startują o 03:00.", [`nostreka://task/${uid2}`]: "Odnowienie certyfikatu stoi.",
    "t3-thread://v1/thread-backup-risk": "Nie ma kopii bazy z 2 nocy." };
  s.say = row => said[row.link];

  await report.check();
  assert.equal(s.prompts.length, 1);
  assert.match(s.prompts[0], /Kopie nocne startują o 03:00/);
  assert.match(s.prompts[0], /Omija okno restartu hosta/);
  assert.doesNotMatch(s.prompts[0], /Stara decyzja z wczoraj/);
  assert.match(s.prompts[0], new RegExp(`nostreka://task/${uid1}`));
  assert.match(s.prompts[0], new RegExp(`nostreka://task/${uid2}`));
  assert.match(s.prompts[0], /t3-thread:\/\/v1\/thread-backup-risk/);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].text, [
    "- Nie ma kopii bazy z 2 nocy. [Brak kopii bazy z 2 nocy](t3-thread://v1/thread-backup-risk)",
    `- Kopie nocne startują o 03:00. [Zmiana harmonogramu kopii](nostreka://task/${uid1})`,
    `- Odnowienie certyfikatu stoi. [Odnowienie certyfikatu bramy](nostreka://task/${uid2})`,
  ].join("\n"));
});

test("30 items grouped by matter are delivered without length or line limits", async t => {
  const s = setup(t), report = s.open();
  const parents = [1, 2, 3].map(n => ({
    uid: `01MB3NZ02F25KFP7M9Q22P000${n}`,
    shortId: `p00${n}`,
    title: `Sprawa numer ${n}`,
  }));
  const events = parents.map(parent => ({
    issue_uid: parent.uid, type: "issue.created", actor: "seszat", created_at: "2026-03-20T09:00:00Z",
    payload: { title: parent.title },
  }));
  for (let i = 0; i < 30; i++) {
    const parent = parents[i % 3];
    const uid = `01MB3NZ02F25KFP7M9Q22C${String(i + 1).padStart(4, "0")}`;
    events.push(
      { issue_uid: uid, type: "issue.created", actor: "seszat", created_at: "2026-03-28T09:00:00Z",
        payload: { title: `Zadanie ${i + 1}`,
          links: [{ type: "parent", to_short_id: parent.shortId, to_issue_uid: parent.uid }],
          metadata: {
            "nostreka.decisions": [{ choice: `Wybrano wariant B dla zadania ${i + 1}`, reason: `Najprostsza ścieżka #${i + 1}`, at: "2026-03-28T09:00:00Z" }],
          } } },
      { issue_uid: uid, type: "issue.closed", actor: "seszat", created_at: "2026-03-28T12:00:00Z",
        payload: { reason: "done", message: "Gotowe." } },
    );
  }
  s.eventsByProject = new Map([["one-project", events], ["two-project", []]]);
  s.say = row => `Wybrano wariant B: ${row.title}.`;

  await report.check();
  assert.equal(s.prompts.length, 1);
  // Every one of the 30 tasks and its parent matter is present in the prompt.
  for (const parent of parents) assert.match(s.prompts[0], new RegExp(parent.title));
  for (let i = 0; i < 30; i++) {
    assert.match(s.prompts[0], new RegExp(`Wybrano wariant B dla zadania ${i + 1}`));
  }
  assert.equal(s.sent.length, 1);
  const groups = s.sent[0].text.split("\n\n").map(group => group.split("\n"));
  assert.deepEqual(groups.map(([heading, ...rows]) => [heading, rows.length]), parents.map(parent => [`**${parent.title}**`, 10]));
  assert.equal(new Set(s.sent[0].text.match(/nostreka:\/\/task\/\w+/g)).size, 30);
});

test("serious friction reports trigger a report even without projects and respect partial reads", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const spaces = [
    { id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true },
    { id: "solo", name: "Solo", seesOthers: true, visibleToOthers: true },
  ];
  const prompts = [], sent = [];
  let partial = true;
  const daily = createDailyReport(db, {
    now: () => at("29T06:00"),
    enabled: () => true,
    spaces: () => spaces,
    care: space => ({ mode: space.id === "solo" ? "work" : "off" }),
    settings: () => ({ items: { report: "daily" }, spaces: {}, levels: { high: { report: "daily" } } }),
    quietHours: { timeZone: "Europe/Warsaw", start: "22:00", end: "08:00" },
    events: async () => { throw Error("should not read events when Space has no projects"); },
    reports: async (holders, options) => {
      assert.deepEqual(holders.map(space => space.id), ["solo"]);
      assert.equal(options.viewer.id, "personal");
      return {
        partial,
        reports: [{
          id: "rep-1", space: "Solo", symptom: "Brak kopii", impact: "Utrata danych",
          verdict: "confirmed", conclusion: "Brak uprawnień do kopii.", serious: true,
          link: "t3-thread://v1/th-visible-2", at: "2026-03-28T13:00:00Z",
        }],
      };
    },
    write: async prompt => {
      prompts.push(prompt);
      return answer(prompt, () => "Poważne ryzyko z kopią.");
    },
    deliver: async (id, text) => { sent.push({ id, text }); },
  });

  await daily.check();
  assert.equal(prompts.length, 0);
  assert.equal(sent.length, 0);
  partial = false;
  await daily.check();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Brak uprawnień do kopii/);
  assert.match(prompts[0], /"kind":"report"/);
  assert.equal(sent.length, 1);
});

test("moved task replays events in chronological order and keeps its latest project and state", async t => {
  const s = setup(t), report = s.open();
  const uid = "01MB3NZ02F25KFP7M9Q22MOVED";
  // "one-project" is listed before "two-project" in rows, yet holds the newer close event.
  s.eventsByProject = new Map([
    ["one-project", [
      { id: 20, issue_uid: uid, type: "issue.closed", actor: "seszat", created_at: "2026-03-28T18:00:00Z",
        payload: { title: "Przeniesione zadanie", reason: "done", message: "Zamknięte w nowym projekcie." } },
    ]],
    ["two-project", [
      { id: 10, issue_uid: uid, type: "issue.created", actor: "seszat", created_at: "2026-03-28T09:00:00Z",
        payload: { title: "Stary tytuł", metadata: { "nostreka.now": { state: "working", text: "Praca w starym projekcie." } } } },
    ]],
  ]);
  await report.check();
  assert.equal(s.prompts.length, 1);
  const recordLine = s.prompts[0].split("\n").find(line => line.includes(uid));
  const record = JSON.parse(recordLine);
  assert.equal(record.state, "closed");
  assert.equal(record.project, "one");
  assert.equal(record.space, "one");
  assert.equal(record.title, "Przeniesione zadanie");
  assert.equal(record.result, "Zamknięte w nowym projekcie.");
});

test("a busy day splits into multiple prompts without dropping any changed record and joins non-empty results", async t => {
  const s = setup(t);
  const parentUid = "01MB3NZ02F25KFP7M9Q22MAT01";
  const events = [
    { issue_uid: parentUid, type: "issue.created", actor: "seszat", created_at: "2026-03-20T09:00:00Z",
      payload: { title: "Wspólna sprawa" } },
    { issue_uid: "matter-a", type: "issue.created", actor: "seszat", created_at: "2026-03-28T09:00:00Z",
      payload: { title: "Część A", links: [{ type: "parent", to_short_id: "mt01", to_issue_uid: parentUid }],
        metadata: { "nostreka.decisions": [{ choice: "Decyzja A", reason: "Powód A" }] } } },
    ...Array.from({ length: 160 }, (_, i) => ({
      ...closed, issue_uid: `busy-${i}`, type: "issue.metadata_updated",
      payload: { diff: { "nostreka.now": { to: { state: "working", text: `item-${i}-` + "a".repeat(1400) } } } },
    })),
    { issue_uid: "matter-b", type: "issue.created", actor: "seszat", created_at: "2026-03-28T16:00:00Z",
      payload: { title: "Część B", links: [{ type: "parent", to_short_id: "mt01", to_issue_uid: parentUid }],
        metadata: { "nostreka.now": { state: "working", text: "W toku B" } } } },
    closed,
  ];
  s.eventsByProject = new Map([["one-project", events], ["two-project", []]]);
  // First try: second batch fails -> day must remain unsent.
  let call = 0;
  s.duringWrite = () => { if (++call === 2) throw Error("batch 2 offline"); };
  await assert.rejects(s.open().check(), /batch 2 offline/);
  assert.equal(s.sent.length, 0);

  // Retry succeeds and joins non-empty batch replies into one message.
  s.prompts.length = 0;
  s.duringWrite = undefined;
  let batchNo = 0;
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const daily = createDailyReport(db, {
    now: () => s.time, enabled: () => true, spaces: () => s.spaces, settings: () => s.settings,
    care: row => ({ mode: row.id === "off" ? "off" : "work" }), quietHours: s.quietHours,
    events: async rows => ({ events: new Map(rows.map(row => [row.id, s.eventsByProject.get(row.id) ?? []])), partial: false }),
    write: async prompt => {
      s.prompts.push(prompt);
      const n = ++batchNo;
      return answer(prompt, row => n !== 2 && row.record % 50 === 1 && `Part ${n}`);
    },
    deliver: async (id, text) => { s.sent.push({ id, text }); },
  });
  await daily.check();

  assert.ok(s.prompts.length >= 2);
  for (const p of s.prompts) {
    assert.ok(p.length <= 128000);
    assert.doesNotMatch(p, /omitted/);
  }
  const combined = s.prompts.join("\n");
  assert.match(combined, /Rollback after changing access/);
  for (let i = 0; i < 160; i++) assert.match(combined, new RegExp(`"uid":"busy-${i}"`));
  // Both tasks of the same matter stay together in the same batch.
  const matterBatch = s.prompts.find(p => p.includes('"uid":"matter-a"'));
  assert.ok(matterBatch && matterBatch.includes('"uid":"matter-b"'));
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /Part 1/);
  assert.doesNotMatch(s.sent[0].text, /Part 2/);
});

test("only what changed and is not paused reaches the model, with what the person may already know", async t => {
  const s = setup(t);
  const now = (uid, time, state, text, extra) => ({ issue_uid: uid, type: "issue.metadata_updated", actor: "seszat", created_at: time,
    payload: { title: uid, diff: { "nostreka.now": { to: { state, text } }, ...extra } } });
  const before = "2026-03-27T10:00:00Z", today = "2026-03-28T10:00:00Z", later = "2026-03-28T11:00:00Z";
  s.eventsByProject = new Map([["two-project", []], ["one-project", [
    now("unchanged", before, "waiting", "Heater stays broken."),
    now("returned", before, "waiting", "Waits for a part."), now("returned", today, "working", "Looks again."), now("returned", later, "waiting", "Waits for a part."),
    now("paused", today, "waiting", "On hold.", { "nostreka.paused": { to: true } }),
    now("plan", before, "waiting", "On hold.", { "nostreka.paused": { to: true } }),
    { issue_uid: "part", type: "issue.created", actor: "seszat", created_at: today,
      payload: { title: "part", links: [{ type: "parent", to_issue_uid: "plan" }], metadata: { "nostreka.now": { state: "waiting", text: "Part of it." } } } },
    now("resumed", before, "waiting", "On hold.", { "nostreka.paused": { to: true } }),
    now("resumed", today, "waiting", "Needs a password.", { "nostreka.paused": { to: null } }),
    now("missed", before, "waiting", "Waits for the laptop."), now("missed", today, "waiting", "Twelve releases missed the laptop."),
  ]]]);
  await s.open().check();
  const records = recordsIn(s.prompts[0]);
  assert.deepEqual(records.map(row => row.uid), ["resumed", "missed"]);
  assert.equal(records[1].before.text, "Waits for the laptop.");
});

test("a record says what the task asked for, and a new description alone is no news", async t => {
  const s = setup(t);
  const event = (uid, type, payload, created_at = "2026-03-28T10:00:00Z") => ({ issue_uid: uid, type, actor: "seszat", created_at, payload });
  const decision = { "nostreka.decisions": [{ choice: "The mark covers reminders too." }] };
  const long = "Background. ".repeat(200) + "Treat reminders the same way.";
  s.eventsByProject = new Map([["two-project", []], ["one-project", [
    event("mark", "issue.created", { title: "mark", body: "Old wording.", metadata: decision }),
    event("mark", "issue.updated", { body: long }, "2026-03-28T11:00:00Z"),
    event("reworded", "issue.created", { title: "reworded", body: "Old wording." }, "2026-03-27T05:00:00Z"),
    event("reworded", "issue.updated", { body: "New wording." }),
  ]]]);
  await s.open().check();
  assert.deepEqual(recordsIn(s.prompts[0]).map(row => [row.uid, row.asked]), [["mark", long]]);
});

test("the model sees what the last reports said, also after a restart and when another task brings it back", async t => {
  const s = setup(t);
  const hole = (uid, created_at) => ({ ...closed, issue_uid: uid, created_at, payload: { message: "The server still has 19 holes." } });
  s.events = [hole("first", "2026-03-28T10:00:00Z")];
  s.say = () => "The server has 19 holes.";
  await s.open().check();
  assert.doesNotMatch(s.prompts[0], /^{"told"/m);
  s.events.push(hole("second", "2026-03-29T10:00:00Z"));
  s.say = () => "";
  s.time = at("30T06:00");
  await s.open().check();
  const told = s.prompts.at(-1).split("\n").find(line => line.startsWith('{"told"'));
  assert.equal(JSON.parse(told).told, s.sent[0].text);
  s.events.push(hole("third", "2026-03-30T10:00:00Z"));
  s.time = at("31T06:00");
  await s.open().check();
  assert.ok(s.prompts.at(-1).includes(told));
});

test("an item without an answer to what the person could do is left out, and so is one that names no record", async t => {
  const s = setup(t), sent = [];
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const daily = createDailyReport(db, {
    now: () => s.time, enabled: () => true, spaces: () => s.spaces, settings: () => s.settings, care: () => ({ mode: "work" }), quietHours: s.quietHours,
    events: async rows => ({ events: new Map(rows.map(row => [row.id, row.id === "one-project" ? [closed] : []])), partial: false }),
    write: async () => ({ output: { items: [{ record: 1, could: " ", text: "Done." }, { record: 7, could: "Change it", text: "Made up." }] } }),
    deliver: async (id, text) => { sent.push(text); },
  });
  await daily.check();
  assert.deepEqual(sent, []);
});

test("a plan in a project outside the report holds its parts back, and nothing else of it is used", async t => {
  const s = setup(t), asked = [], db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const part = (uid, parent) => ({ issue_uid: uid, type: "issue.created", actor: "seszat", created_at: "2026-03-28T10:00:00Z",
    payload: { title: uid, links: [{ type: "parent", to_issue_uid: parent }], metadata: { "nostreka.now": { state: "waiting", text: "Needs a password." } } } });
  const daily = createDailyReport(db, {
    now: () => s.time, enabled: () => true, spaces: () => s.spaces, settings: () => s.settings, care: () => ({ mode: "work" }), quietHours: s.quietHours,
    events: async rows => ({ events: new Map(rows.map(row => [row.id, row.id === "one-project"
      ? [part("held", "paused-plan"), part("under-held", "held"), part("free", "other-plan")] : []])), partial: false }),
    pausedPlans: async uids => { asked.push(...uids); return new Set(["paused-plan"]); },
    write: async prompt => { s.prompts.push(prompt); return { output: { items: [] } }; },
    deliver: async () => assert.fail("nothing to send"),
  });
  await daily.check();
  assert.deepEqual(asked.sort(), ["other-plan", "paused-plan"]);
  const records = recordsIn(s.prompts[0]);
  assert.deepEqual(records.map(row => row.uid), ["free"]);
  assert.doesNotMatch(s.prompts[0], /other-plan|paused-plan/);
});

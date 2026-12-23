// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sentences } from "../build/seszat/tet/events.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";

// A heartbeat must not reuse a past command, disclose changed evidence or run after a pause and restart.
test("the private check stays in its opted-in contact and rechecks the read before delivery", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const origin = { ...ref, messageId: "original" };
  const period = 7200000;
  let now = Date.parse("2026-07-01T10:00:00Z");
  let reads = 0, checks = 0, delivered = 0, archived = false;
  const hooks = {
    now: () => now, backgroundWork: { enabled: true }, changed() {}, settings: () => ({}), dormant: () => archived,
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: [{ spaceId: "home", integration: "forecast", tool: "weather", args: { days: 2 }, heartbeat: true }],
    integrations: {
      list: () => [{ id: "forecast", revision: "a", observer: true, tools: { weather: "read" } }],
      changes: () => ({ records: [], checkpoint: { token: "same" } }),
      read(space, id, tool, args) {
        assert.deepEqual([space, id, tool, args], ["home", "forecast", "weather", { days: 2 }]);
        return ++reads === 1 ? "rain" : "sun";
      },
    },
    updateWake: async () => new Date(now + 60000).toISOString(),
    allowed: (s, thread) => { assert.deepEqual(thread, ref); return s === "home"; }, readable: () => true,
    recent: () => ({ messages: [{ id: "original", role: "user", text: "Birds" }], lastAt: 0 }),
    lookup(s, query) {
      assert.deepEqual([s, query], ["home", "boards"]);
      return [{ sourceId: "tet", id: "bench", version: "1", data: "Leftover boards" }];
    },
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        if (prompt.includes('"reason":"conversation"')) return { output: { question: "", historyQuery: "", checkSource: false } };
        assert.match(prompt, /"reason":"heartbeat"/);
        if (!prompt.includes("Leftover boards")) {
          checks++;
          return { output: { question: "Weekend?", historyQuery: "boards", checkSource: true } };
        }
        return { output: { message: "Build together?", evidence: [2, 3], hypothesis: "", repeats: 0 } };
      } } },
    async startEvent(s, event, signal, claim) {
      if (!claim("tet", hooks.recent(s))) return;
      await matters.events.respond(event, "tet", "say", { text: "Build together?" }, ({ text }) => {
        assert.match(text, /home\/tet#bench/);
        delivered++;
      });
    },
  };
  let matters = createMatters(db, hooks);
  matters.afterMessage("other", origin);
  assert.equal(matters.nextDue(), null);
  matters.afterMessage("home", origin);
  await matters.check(signal);
  now += 600000;
  await matters.check(signal);
  now += period - 600000;
  await matters.check(signal);
  assert.equal(checks, 1);
  assert.equal(reads, 2);
  assert.equal(delivered, 0);
  now += period;
  await matters.check(signal);
  assert.equal(delivered, 1);
  // Tet starts nothing of its own in an archived Space.
  archived = true;
  now += period;
  await matters.check(signal);
  assert.equal(checks, 2);
  archived = false;
  await matters.setInitiative("home", origin, "pause");
  matters = createMatters(db, hooks);
  now += period;
  await matters.check(signal);
  assert.equal(checks, 2);
});

// A second Space must neither double the heartbeat and daily allowance nor change which Space requests a lookup.
test("conversation and heartbeat checks rotate Spaces within one durable allowance", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const minute = 60000;
  let now = Date.parse("2026-07-01T08:00:00Z");
  const checks = [], lookups = [], deliveries = [];
  const hooks = {
    now: () => now, backgroundWork: { enabled: true }, settings: () => ({}), updateWake: async () => {},
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: ["a", "b"].map(spaceId => ({ spaceId, heartbeat: true })),
    integrations: { list: () => [] },
    allowed: (s, ref) => ref.threadId === "tet" && !ref.messageId, readable: () => true,
    recent: s => ({ messages: [{ id: s, role: "user", text: s }], lastAt: 0 }),
    lookup(s, query) {
      lookups.push([s, query]);
      return [{ sourceId: "tet", id: "old", version: "1", data: s }];
    },
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        const { reason, conversation, evidence } = JSON.parse(prompt.split("\n").at(-1));
        if (evidence) return { output: { message: "Idea " + evidence[1].data, evidence: [2], hypothesis: "", repeats: 0 } };
        const space = conversation[0].text;
        checks.push([reason, space]);
        return { output: { question: "Revisit?", historyQuery: space, checkSource: false } };
      } } },
    async startEvent(s, event, signal, claim) {
      if (!claim("tet", hooks.recent(s))) return;
      const { message } = matters.ideas.read(s, event.eventId);
      await matters.events.respond(event, "tet", "say", { text: message }, () => deliveries.push([s, message]));
    },
  };
  let matters = createMatters(db, hooks);
  function send(s) {
    matters.afterMessage(s, { source: "seszat", environmentId: "home", threadId: "tet", messageId: "latest" });
  }
  async function tick(minutes) {
    now += minutes * minute;
    await matters.check(signal);
  }
  send("a");
  await tick(10);
  send("b");
  await tick(10);
  await tick(100);
  await tick(120);
  assert.deepEqual(checks, [["conversation", "a"], ["conversation", "b"], ["heartbeat", "a"], ["heartbeat", "b"]]);
  assert.ok(lookups.every(([space, query]) => space === query));
  matters = createMatters(db, hooks);
  for (let i = 0; i < 16; i++) {
    send(i % 2 ? "a" : "b");
    await tick(10);
  }
  assert.equal(checks.length, 16);
  assert.deepEqual(deliveries, [["a", "Idea a"], ["b", "Idea b"]]);
  send("a");
  await tick(24 * 60);
  assert.equal(checks.length, 16);
});

// An idea is one row forever. A snoozed idea must be told again only with a new delivery after its time, and once stopped it
// must never return on any evidence set it was told with (A, then B as a repeat, then B alone), from the same message cited
// twice with different text lengths, after a restart or among hundreds of refusals. It keeps only source references, and a
// check whose first inference saw an idea that becomes unreadable before the second never runs the second, nor does one
// whose history search found a passage from a Space hidden meanwhile. A stop given during the second inference holds, and
// a suggestion whose access was revoked before the second inference finished never reaches a later prompt.
test("the ledger holds snoozes and refusals and keeps only references", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "latest" };
  const version = text => createHash("sha256").update(JSON.stringify(text)).digest("hex");
  const boards = "Zostały mi deski po ławce.";
  let now = Date.parse("2026-07-01T08:00:00Z");
  const hidden = new Set();
  let hiding = false, hideShed = false;
  const plans = [], decisions = [], delivered = [];
  const feeder = { message: "Może zbudujecie ze Stasiem karmnik z desek po ławce?", evidence: [1, 2], hypothesis: "Wspólny poranny projekt.", repeats: 0 };
  const number = input => input.ideas.find(idea => idea.message.includes("karmnik")).number;
  const answers = [feeder, feeder, input => ({ ...feeder, evidence: [1], repeats: number(input) }), { ...feeder, evidence: [1] },
    feeder, { ...feeder, evidence: [1] }, { ...feeder, evidence: [1, 2, 3] },
    input => ({ message: "A może budka lęgowa dla ptaków?", evidence: [2], hypothesis: "Staś lubi ptaki.", repeats: number(input) })];
  const hooks = {
    now: () => now, backgroundWork: { enabled: true }, settings: () => ({}), updateWake: async () => {},
    initiativeSpaces: [{ spaceId: "home" }], integrations: { list: () => [] },
    allowed: () => true, readable: (s, evidence) => evidence.every(item => !hidden.has(item.id)),
    // The history search finds, in full, a message the recent conversation holds only in part.
    lookup: () => [{ sourceId: "tet", id: "boards", version: version(boards), data: { role: "user", text: boards } },
      ...hideShed ? [(hidden.add("shed"), { sourceId: "tet", id: "shed", version: "shed", data: { role: "user", text: "Szopa jest pusta." } })] : []],
    recent: () => ({ lastAt: 0, messages: [
      { id: "boards", role: "user", text: boards.slice(-12), version: version(boards) },
      { id: "birds", role: "user", text: "Staś co rano patrzy na sikorki za oknem.", version: "birds" }] }),
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        const input = JSON.parse(prompt.split("\n").at(-1));
        if (input.evidence) {
          decisions.push(input.ideas);
          const answer = answers.shift();
          return { output: typeof answer === "function" ? answer(input) : answer };
        }
        plans.push(input.ideas);
        if (hiding) hidden.add("birds");
        return { output: { question: hiding ? "Czy wrócić do karmnika z desek po ławce?" : "Co zrobić z deskami?", historyQuery: "deski", checkSource: false } };
      } } },
    async startEvent(s, event, signal, claim) {
      if (!claim("tet", hooks.recent(s))) return;
      const { message } = matters.ideas.read(s, event.eventId);
      await matters.events.respond(event, "tet", "say", { text: message }, () => delivered.push(event.eventId));
    },
  };
  let matters = createMatters(db, hooks);
  async function check(wait = 0) {
    now += wait;
    matters.afterMessage("home", origin);
    now += 600000;
    await matters.check(signal);
  }
  const hour = 3600000;
  const snooze = event => matters.ideas.change("home", event, { action: "snooze", until: new Date(now + hour).toISOString() });
  await check();
  const [first] = delivered;
  const idea = matters.ideas.read("home", first);
  assert.equal(idea.status, "told");
  assert.equal(idea.hypothesis, "Wspólny poranny projekt.");
  assert.deepEqual(idea.evidence.map(({ source, id, ...rest }) => [source, id, Object.keys(rest)]), [
    ["conversation", "boards", ["version"]], ["conversation", "birds", ["version"]]]);
  // Told on A, snoozed: A stays unsaid until the time comes.
  const { until } = snooze(first);
  assert.equal(matters.ideas.change("home", first, { action: "correct", note: "Po wyjeździe." }).until, until);
  await check();
  assert.equal(delivered.length, 1);
  // Retold on B as a repeat, snoozed, then B alone is the same idea.
  await check(hour);
  assert.equal(delivered.length, 2);
  assert.notEqual(delivered[1], first);
  snooze(delivered[1]);
  await check(hour);
  assert.equal(delivered.length, 3);
  const retold = matters.ideas.read("home", delivered[2]);
  assert.equal(retold.id, idea.id);
  assert.equal(retold.keys.length, 2);
  assert.deepEqual(retold.evidence.map(item => item.id), ["boards", "birds"]);
  matters.ideas.change("home", delivered[2], { action: "stop", note: "Nie wracaj już do tego." });
  // A, B and the same message cited twice stay unsaid, also after a restart.
  await check(24 * hour);
  matters = createMatters(db, hooks);
  await check();
  await check();
  assert.equal(delivered.length, 3);
  for (let i = 0; i < 130; i++) {
    matters.ideas.open("home", "old" + i, undefined, { message: "Pomysł " + i, hypothesis: "", conversation: "tet", reason: "conversation",
      sources: [{ sourceId: "tet", id: "old" + i, version: "1" }] });
    matters.ideas.change("home", "old" + i, { action: "stop" });
  }
  await check();
  assert.equal(delivered.length, 3);
  assert.ok(plans.at(-1).length <= 12);
  assert.deepEqual(plans.at(-1).find(idea => idea.message.includes("karmnik")).outcomes.at(-1), { action: "stop", note: "Nie wracaj już do tego." });
  assert.equal(answers.length, 0);
  // A stop given while the second inference runs holds, although the model repeats the snoozed idea.
  const tits = matters.ideas.open("home", "tits", undefined, { message: "Policzcie sikorki.", hypothesis: "", conversation: "tet",
    reason: "conversation", sources: [{ sourceId: "tet", id: "birds", version: "birds" }] });
  matters.ideas.told(tits.id, tits.delivery);
  matters.ideas.change("home", tits.delivery, { action: "snooze", until: new Date(now + 1000).toISOString() });
  answers.push(input => {
    matters.ideas.change("home", "tits", { action: "stop" });
    return { message: "Policzcie sikorki.", evidence: [2], hypothesis: "", repeats: input.ideas.find(idea => idea.message.includes("sikorki")).number };
  });
  await check(24 * hour);
  assert.equal(matters.ideas.read("home", "tits").status, "stopped");
  assert.equal(delivered.length, 3);
  // A Space hidden while the history search runs keeps the passage it found from the second inference.
  hideShed = true;
  let seen = decisions.length;
  await check();
  assert.equal(decisions.length, seen);
  hideShed = false;
  // Access revoked while the second inference runs keeps the suggestion out of the next prompt.
  answers.push(() => (hidden.add("birds"), { message: "Zbudujcie budkę lęgową.", evidence: [2], hypothesis: "", repeats: 0 }));
  await check();
  hidden.delete("birds");
  assert.equal(answers.length, 0);
  assert.equal(delivered.length, 3);
  // The Space is hidden while the first inference, whose question quotes the idea, runs: the second never runs.
  hiding = true;
  seen = decisions.length;
  await check();
  assert.ok(plans.at(-1).every(({ message }) => !message.includes("budkę")));
  assert.ok(plans.at(-1).some(({ message }) => message.includes("karmnik")));
  assert.equal(decisions.length, seen);
  assert.equal(delivered.length, 3);
});

// Mail, calendar and weather change in the same minutes. One took the shared allowance and the changes of the others were
// marked as seen without any check. So were changes that came at night or after the day's allowance was spent.
test("observers share a check and every change waits until one considers it", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal, hour = 3600000;
  let now = Date.parse("2026-07-01T10:00:00Z");
  const version = { mail: 0, calendar: 0, weather: 0 }, considered = [], told = [];
  let answer = { message: "" }, warning, input, changes;
  const matters = createMatters(db, {
    now: () => now, backgroundWork: { enabled: true }, changed() {}, settings: () => ({ memory: { "O tobie": ["Masz działkę."] } }),
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" }, initiativeSpaces: [{ spaceId: "home" }],
    integrations: {
      list: () => Object.keys(version).map(id => ({ id, revision: "a", observer: true, tools: {}, ...(id === "weather" && { alerts: true }) })),
      changes: (s, id, previous) => ({ checkpoint: { token: version[id] }, records: !previous || previous.token === version[id] ? []
        : changes ?? [{ id, version: String(version[id]), data: id === "weather" ? warning : id + " " + version[id] }] }),
    },
    updateWake: async () => new Date(now + 60000).toISOString(), allowed: () => true, readable: () => true, lookup: () => [],
    recent: () => ({ messages: [{ id: "m", role: "user", text: "hej" }], start: 1, lastAt: 0 }),
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } }, client: { async rpc(_, { prompt }) {
      input = JSON.parse(prompt.split("\n").at(-1));
      if (input.evidence) return { output: { evidence: [1], hypothesis: "", repeats: 0, ...answer } };
      considered.push(input.observations);
      return { output: { question: "Co z tego wynika?", historyQuery: "", checkSource: false } };
    } } },
    async startEvent(s, event, signal, claim) {
      if (claim("tet", { lastAt: 0 })) await matters.events.respond(event, "tet", "say", { text: "Tak." }, () => told.push(event.text));
    },
  });
  const pass = async time => { for (const end = now + time; now < end;) { now += 10 * 60000; await matters.check(signal); } };
  matters.afterMessage("home", { source: "seszat", environmentId: "home", threadId: "tet", messageId: "m" });
  await matters.check(signal);
  version.mail = version.calendar = 1;
  await pass(2 * hour);
  assert.deepEqual(considered, [["mail 1", "calendar 1"]]);
  assert.deepEqual(input.memory, { "O tobie": ["Masz działkę."] });
  // The day's allowance is spent. The change waits for the next one, through a night of quiet hours.
  for (let i = 0; i < 16; i++) db.prepare("INSERT INTO tet_opportunities VALUES (?)").run(now - 6 * hour + i * 11 * 60000);
  version.mail = 2;
  // An official warning needs no allowance.
  warning = { alert: true, event: "Burze z gradem", endsAt: "2026-07-01T20:00:00Z" };
  version.weather = 1;
  await pass(3 * hour);
  assert.equal(considered.length, 1);
  assert.equal(told.length, 1);
  assert.match(told[0], /Burze z gradem/);
  // The mail still waits for the allowance. The next warning does not wait with it.
  warning = { ...warning, event: "Silny wiatr" };
  version.weather = 2;
  await pass(hour);
  assert.match(told[1], /Silny wiatr/);
  answer = { message: "Zapytaj o termin", later: "2026-07-05T09:00:00Z" };
  await pass(24 * hour);
  assert.deepEqual(considered.slice(1), [["mail 2"]]);
  // An idea kept for later reaches Tet on its day, not before.
  assert.equal(told.length, 2);
  await pass(4 * 24 * hour);
  assert.equal(told.length, 3);
  assert.match(told[2], /set this idea aside.*Zapytaj o termin/s);
  // A flood of long changes is shortened, never dropped, and a warning withdrawn in the same batch is not passed on.
  answer = { message: "" };
  changes = Array.from({ length: 100 }, (_, i) => ({ id: "m" + i, version: "1", data: "x".repeat(5000) }))
    .concat({ id: "w", version: "1", data: warning }, { id: "w", version: "1:expired", available: false, data: null });
  version.mail = 3;
  await pass(12 * hour);
  assert.equal(considered.at(-1).length, 100);
  assert.equal(told.length, 3);
});

// A ticket link has a question mark in its address, so two sentences with one were refused as three.
test("a link does not add sentences to what Tet says about a matter", () => {
  assert.equal(sentences("Gotowe, szczegóły są w [Czy to działa?](https://work.example/kata?issue=01A). Zajrzyj na kartę."), 2);
  assert.equal(sentences("Zobacz https://work.example/kata?issue=01A. Potem daj znać."), 2);
  assert.equal(sentences("Zobacz https://work.example/kata?issue=01A. Dwa. Trzy."), 3);
});

// A watch without an end must keep running, and nothing but the person may bring a cancelled one back.
test("a forecast watch runs until it is cancelled, reports a change once and never comes back", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const hour = 3600000;
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  let now = Date.parse("2026-07-01T08:00:00Z");
  let forecast = "sun in Gdynia", revision = "a", connected = true, reading, told = 0;
  const hooks = {
    now: () => now, backgroundWork: { enabled: true }, changed() {}, settings: () => ({}),
    updateWake: async () => new Date(now + 60000).toISOString(),
    integrations: {
      list: () => connected ? [{ id: "weather", name: "Forecast", revision }] : [],
      async read() { await reading; return forecast; },
    },
    allowed: () => true, recent: () => ({ messages: [], version: "1", lastAt: 0 }),
    home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        return { output: prompt.includes('"findings":[') ? { updates: [{ finding: 1, message: "Sopot is better now." }] }
          : { findings: [{ evidence: [1], finding: "Sopot is better now.", uncertainty: "" }] } };
      } } },
    async startEvent(s, event, signal, claim) {
      if (claim("tet", hooks.recent(s))) await matters.events.respond(event, "tet", "say", { text: "Sopot is better now." }, () => { told++; });
    },
  };
  let matters = createMatters(db, hooks);
  const watch = (title, until) => matters.add("personal", origin, "monitor",
    { integration: "weather", tool: "read", args: {}, title, everyMinutes: 60, until }, signal);
  const later = async (time = hour) => { now += time; await matters.check(signal); };

  const { id } = await watch("The best place changes");
  const row = matters.monitors("personal")[0];
  assert.deepEqual([row.source, row.everyMinutes, row.until, row.status, row.problem], ["Forecast", 60, undefined, "active", null]);
  // Unchanged data, a missing forecast and a restart a year later stay silent and keep the watch.
  await later();
  forecast = null;
  await later();
  assert.equal(matters.monitors("personal")[0].problem, "check");
  forecast = "sun in Gdynia";
  matters = createMatters(db, hooks);
  await later(365 * 24 * hour);
  assert.equal(matters.monitors("personal")[0].problem, null);
  assert.equal(told, 0);
  forecast = "sun in Sopot";
  await later();
  await later();
  assert.equal(told, 1);

  // A paused watch goes on when resumed. A lost source pauses it, but its entry stays.
  await matters.manage("personal", id, "pause");
  await matters.manage("personal", id, "resume");
  connected = false;
  await later();
  const lost = matters.monitors("personal")[0];
  assert.deepEqual([lost.source, lost.status, lost.problem], ["Forecast", "paused", "source"]);
  await assert.rejects(matters.manage("personal", id, "resume"), { status: 409 });
  connected = true;
  await matters.manage("personal", id, "resume");

  // The person cancels while a changed forecast is still being read.
  forecast = "rain";
  const { promise, resolve } = Promise.withResolvers();
  reading = promise;
  const late = later();
  await matters.manage("personal", id, "cancel");
  resolve();
  await late;
  matters = createMatters(db, hooks);
  await matters.manage("personal", id, "resume");
  await later();
  assert.deepEqual([matters.monitors("personal"), told], [[], 1]);

  // An agreed end still counts, as in every watch saved before the end became optional.
  await watch("Until noon", new Date(now + 90 * 60000).toISOString());
  await later();
  assert.equal(matters.monitors("personal").length, 1);
  forecast = "sun";
  await later();
  assert.deepEqual([matters.monitors("personal"), told], [[], 1]);
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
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
  let reads = 0, checks = 0, delivered = 0;
  const hooks = {
    now: () => now, allowBackgroundInference: true, changed() {}, settings: () => ({}),
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: [{ spaceId: "home", integration: "forecast", tool: "weather", args: { days: 2 }, heartbeat: true }],
    integrations: {
      list: () => [{ id: "forecast", revision: "a", observer: true, readTools: ["weather"] }],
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
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        if (prompt.includes('"reason":"conversation"')) return { output: { question: "", historyQuery: "", checkSource: false } };
        assert.match(prompt, /"reason":"heartbeat"/);
        if (!prompt.includes("Leftover boards")) {
          checks++;
          return { output: { question: "Weekend?", historyQuery: "boards", checkSource: true } };
        }
        return { output: { message: "Build together?", evidence: [2, 3], hypothesis: "", repeats: 0 } };
      } } },
    async deliver(s, id, message, signal, current) {
      if (!await current()) throw new Error("Changed forecast");
      assert.match(message, /home\/tet#bench/);
      delivered++;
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
    now: () => now, allowBackgroundInference: true, settings: () => ({}), updateWake: async () => {},
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: ["a", "b"].map(spaceId => ({ spaceId, heartbeat: true })),
    integrations: { list: () => [] },
    allowed: (s, ref) => ref.threadId === "tet" && !ref.messageId, readable: () => true,
    recent: s => ({ messages: [{ id: s, role: "user", text: s }], lastAt: 0 }),
    lookup(s, query) {
      lookups.push([s, query]);
      return [{ sourceId: "tet", id: "old", version: "1", data: s }];
    },
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        const { reason, conversation, evidence } = JSON.parse(prompt.split("\n").at(-1));
        if (evidence) return { output: { message: "Idea " + evidence[1].data, evidence: [2], hypothesis: "", repeats: 0 } };
        const space = conversation[0].text;
        checks.push([reason, space]);
        return { output: { question: "Revisit?", historyQuery: space, checkSource: false } };
      } } },
    async deliver(s, id, message, signal, current) {
      if (await current()) deliveries.push([s, message.split("\n")[0]]);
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
  for (const space of ["b", "a", "b", "a", "b"]) {
    send(space);
    await tick(10);
  }
  assert.equal(checks.length, 8);
  assert.deepEqual(deliveries, [["a", "Idea a"], ["b", "Idea b"]]);
  send("a");
  await tick(24 * 60);
  assert.equal(checks.length, 8);
});

// A snoozed idea must be told again only with a new delivery after its time, and a stopped one never again: not as a variant,
// not from the same message cited twice with different text lengths, not on evidence it was retold with, not after a restart
// and not when hundreds of refusals exist. An idea keeps only source references, and one resting on a source the Space can no
// longer read stays out of every inference, even when access ends between the two.
test("the ledger holds snoozes and refusals and keeps only references", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "latest" };
  const version = text => createHash("sha256").update(JSON.stringify(text)).digest("hex");
  const boards = "Zostały mi deski po ławce.";
  let now = Date.parse("2026-07-01T08:00:00Z");
  let hidden = false, hiding = false;
  const plans = [], decisions = [], delivered = [];
  const feeder = { message: "Może zbudujecie ze Stasiem karmnik z desek po ławce?", evidence: [1, 2], hypothesis: "Wspólny poranny projekt.", repeats: 0 };
  const answers = [feeder, feeder, { ...feeder, evidence: [1], repeats: 1 },
    { message: "A może budka lęgowa dla ptaków?", evidence: [2], hypothesis: "Staś lubi ptaki.", repeats: 1 },
    { ...feeder, evidence: [1, 2, 3] }, { ...feeder, evidence: [1] }, { message: "", evidence: [], hypothesis: "", repeats: 0 }];
  const hooks = {
    now: () => now, allowBackgroundInference: true, settings: () => ({}), updateWake: async () => {},
    initiativeSpaces: [{ spaceId: "home" }], integrations: { list: () => [] },
    allowed: () => true, readable: (s, evidence) => !hidden || !evidence.some(item => item.id === "boards"),
    // The history search finds, in full, a message the recent conversation holds only in part.
    lookup: () => [{ sourceId: "tet", id: "boards", version: version(boards), data: { role: "user", text: boards } }],
    recent: () => ({ lastAt: 0, messages: [
      { id: "boards", role: "user", text: boards.slice(-12), version: version(boards) },
      { id: "birds", role: "user", text: "Staś co rano patrzy na sikorki za oknem.", version: "birds" }] }),
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        const input = JSON.parse(prompt.split("\n").at(-1));
        if (input.evidence) {
          decisions.push(input.ideas);
          return { output: answers.shift() };
        }
        plans.push(input.ideas);
        if (hiding) hidden = true;
        return { output: { question: "Co zrobić z deskami?", historyQuery: "deski", checkSource: false } };
      } } },
    async deliver(s, id, message, signal, current) {
      if (await current()) delivered.push(id);
    },
  };
  let matters = createMatters(db, hooks);
  async function check() {
    matters.afterMessage("home", origin);
    now += 600000;
    await matters.check(signal);
  }
  await check();
  const [first] = delivered;
  const idea = matters.ideas.read("home", first);
  assert.equal(idea.status, "told");
  assert.equal(idea.hypothesis, "Wspólny poranny projekt.");
  assert.deepEqual(idea.evidence.map(({ source, id, ...rest }) => [source, id, Object.keys(rest)]), [
    ["conversation", "boards", ["version"]], ["conversation", "birds", ["version"]]]);
  const until = new Date(now + 3600000).toISOString();
  matters.ideas.change("home", first, { action: "snooze", until });
  assert.equal(matters.ideas.change("home", first, { action: "correct", note: "Po wyjeździe." }).until, until);
  await check();
  assert.equal(delivered.length, 1);
  now += 3000000;
  await check();
  assert.equal(delivered.length, 2);
  assert.notEqual(delivered[1], first);
  assert.equal(matters.ideas.read("home", first).eventId, delivered[1]);
  assert.equal(matters.ideas.read("home", first).aliases.length, 1);
  matters.ideas.change("home", delivered[1], { action: "stop", note: "Nie wracaj już do tego." });
  await check();
  matters = createMatters(db, hooks);
  await check();
  for (let i = 0; i < 130; i++) {
    matters.ideas.open("home", "old" + i, { message: "Pomysł " + i, hypothesis: "", conversation: "tet", reason: "conversation",
      sources: [{ sourceId: "tet", id: "old" + i, version: "1" }] });
    matters.ideas.change("home", "old" + i, { action: "stop" });
  }
  await check();
  assert.equal(delivered.length, 2);
  assert.ok(plans.at(-1).length <= 12);
  assert.deepEqual(plans.at(-1).at(-1).outcomes.at(-1), { action: "stop", note: "Nie wracaj już do tego." });
  // The Space is hidden while the first inference runs.
  hiding = true;
  await check();
  assert.equal(answers.length, 0);
  assert.ok(plans.at(-1).some(({ message }) => message.includes("karmnik")));
  assert.ok(decisions.at(-1).every(({ message }) => !message.includes("karmnik")));
});

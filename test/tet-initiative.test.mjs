// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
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
    allowed: (s, thread) => { assert.deepEqual(thread, ref); return s === "home"; },
    recent: () => ({ messages: [{ id: "original", role: "user", text: "Birds" }], lastAt: 0 }),
    lookup(s, thread, query) {
      assert.deepEqual([s, thread, query], ["home", ref, "boards"]);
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
        return { output: { message: "Build together?", evidence: [2, 3] } };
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

// A second Space must neither double the heartbeat and daily allowance nor borrow the first Space's history.
test("conversation and heartbeat checks rotate contacts within one durable allowance", async t => {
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
    allowed: (s, ref) => ref.threadId === s && !ref.messageId,
    recent: s => ({ messages: [{ id: s, role: "user", text: s }], lastAt: 0 }),
    lookup(s, ref, query) {
      lookups.push([s, ref.threadId, query]);
      return [{ sourceId: s, id: "old", version: "1", data: s }];
    },
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        const { reason, conversation, evidence } = JSON.parse(prompt.split("\n").at(-1));
        if (evidence) return { output: { message: "Idea " + evidence[1].data, evidence: [2] } };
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
    matters.afterMessage(s, { source: "seszat", environmentId: "home", threadId: s, messageId: "latest" });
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
  assert.ok(lookups.every(([space, thread, query]) => space === thread && thread === query));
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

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
    trial: { spaceId: "home", integration: "forecast", tool: "weather", args: { days: 2 }, heartbeat: true },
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

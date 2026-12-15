// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
// Exercise the native AI package staged by ./build-seszat.sh --package, including its SDK dependencies.
import { createMatters } from "../build/seszat/tet/matters.mjs";

// A correction arriving during review must invalidate the old draft, including after a home restart.
test("only the corrected publication returns, with one status while review is unavailable", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const ref = { source: "seszat", environmentId: "work", threadId: "letter" };
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  const runId = "run";
  const events = new Map();
  let now = 0, version = 1, reviews = 0, forwards = 0;
  const hooks = {
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        assert.equal(method, "server.runEphemeral");
        reviews++;
        if (version === 1) {
          await matters.controlJob("home", { ref, runId, text: "Oak 2" }, false, { ...origin, messageId: "fix" });
          version++;
          return { output: { meetsRequirements: true, message: "Old draft" } };
        }
        if (reviews === 2) throw new Error("Offline");
        assert.match(prompt, /The new address is Oak 2/);
        assert.match(prompt, /Use contract D-17/);
        return { output: { meetsRequirements: true, message: "I checked Oak 2." } };
      } } },
    now: () => now, allowBackgroundInference: true, allowed: () => true, jobInSpace: () => true,
    changed() {}, updateWake: () => new Date(now + 60000).toISOString(),
    ownerWords: (_, ref) => ref.messageId === "fix" ? "The new address is Oak 2." : "Draft the letter.",
    recent: () => ({ messages: [{ role: "user", text: "Play some jazz" }], version: "music" }),
    control: () => { forwards++; },
    jobResult: () => ({ status: "completed", runId, answer: "Raw worker report",
      document: { version, messageId: "draft-" + version, attachmentId: "file-" + version, text: "Oak " + version } }),
    async deliver(space, id, message, signal, current) {
      assert.equal(space, "home");
      assert.ok(await current());
      events.set(id, message);
    },
  };
  let matters = createMatters(db, hooks);
  await matters.launch("home", origin, { title: "Letter", brief: "Use contract D-17", commandId: "start" },
    signal, () => ({ ref, messageId: "first" }));
  async function wake() {
    now += 300000;
    await matters.check(signal);
  }
  await wake();
  assert.equal(events.size, 0);
  assert.equal(forwards, 1);
  matters = createMatters(db, hooks);
  await wake();
  assert.equal(events.size, 1);
  assert.ok(matters.list("home")[0].risk);
  await wake();
  await wake();
  assert.equal(events.size, 2);
  const [status, checked] = events.values();
  assert.match(status, /haven't checked/);
  assert.match(checked, /I checked Oak 2/);
  for (const text of events.values()) {
    assert.match(text, /t3-thread:\/\/v2\/work\/letter#draft-2/);
    assert.doesNotMatch(text, /Raw worker report|Old draft/);
  }
  assert.equal(matters.list("home").length, 0);
});

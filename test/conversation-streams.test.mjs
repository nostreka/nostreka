// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { connections } from "../build/seszat/client/hosts.mjs";
import { follow } from "../build/seszat/client/thread.mjs";

const at = "2026-01-01T00:00:00Z";
const host = { ready: true, environmentId: "env", generation: 1, routeId: "grant",
  config: { settings: {}, environment: { capabilities: {} } } };
const snapshot = (text, snapshotSequence) => ({ kind: "snapshot", snapshotSequence, projection: {
  thread: { id: "thread", title: "Test", modelSelection: { model: "test" } },
  runs: [], subagents: [], runtimeRequests: [], turnItems: [], visibleTurnItems: [],
  messages: [{ id: "answer", threadId: "thread", createdAt: at, streaming: true, role: "assistant", text, attachments: [] }],
} });
const delta = (offset, sequence) => ({ kind: "text-delta", target: "message", id: "answer", occurredAt: at,
  offset, sequence, chunk: "!", done: true });
const sync = { kind: "synchronized" };

// A bad text offset must never let a truncated reply become current or advance its resume cursor.
test("resume replays into the matching projection and recovers a missing delta", { timeout: 3000 }, async t => {
  const inputs = [];
  function read(routeId, resume, ...streams) {
    const painted = Promise.withResolvers();
    const client = { async *subscribe(tag, input, { signal }) {
      inputs.push(input);
      yield* streams.shift();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    } };
    const stream = follow({ ...host, routeId, client }, "thread", undefined, painted.resolve, resume);
    t.after(() => stream.stop());
    return painted.promise.then(data => {
      const checkpoint = stream.checkpoint();
      stream.stop();
      return { data, checkpoint };
    });
  }
  const first = await read("grant", undefined, [snapshot("Hello", 5), sync]);
  const resumed = await read("grant", first.checkpoint, [delta(5, 8), sync]);
  assert.equal(resumed.data.messages[0].text, "Hello!");
  assert.equal(inputs[1].afterSequence, 5);
  const repaired = await read("grant", first.checkpoint, [delta(7, 9), sync], [snapshot("Hello!!", 9), sync]);
  assert.equal(repaired.data.messages[0].text, "Hello!!");
  assert.equal(inputs[2].acceptTextDeltas, true);
  assert.equal(inputs[3].afterSequence, undefined);
  await read("another-grant", repaired.checkpoint, [snapshot("New", 1), sync]);
  assert.equal(inputs[4].afterSequence, undefined);
});

// Repository metadata can arrive ahead of a thread edit and must never erase the catalog or trigger a full read.
test("a single active snapshot survives metadata enrichment while the archive loads", { timeout: 3000 }, async t => {
  const archive = Promise.withResolvers(), edited = Promise.withResolvers();
  let archivedReads = 0;
  const client = {
    threads: { listArchived() { archivedReads++; return archive.promise; } },
    async *subscribeConfig() {},
    async *subscribe(tag, input, { signal }) {
      const projects = [{ id: "a" }, { id: "b" }];
      yield { kind: "snapshot", snapshot: { snapshotSequence: 10, projects, threads: [{ id: "a" }], archivedThreads: [] } };
      yield { kind: "snapshot", resolvedRepositoryIdentityRoots: ["/a"],
        snapshot: { snapshotSequence: 12, projects: projects.slice(0, 1), threads: [], archivedThreads: [] } };
      yield { kind: "thread.updated", location: "active", sequence: 11, thread: { id: "a", title: "Edited" } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  };
  const events = [];
  const pool = connections({ native() {}, changed() {},
    openHost(spec, ready) {
      const current = { ...host, client, close() {} };
      queueMicrotask(() => ready(current));
      return current;
    },
    emit(type, data) {
      events.push(type);
      if (type === "snapshot") archive.resolve({ threads: [{ id: "old", archivedAt: at }] });
      if (data.threads?.[0]?.title === "Edited") edited.resolve();
    },
  });
  t.after(() => pool.detach("env"));
  pool.register({ environmentId: "env", auth: {} });
  await edited.promise;
  assert.equal(archivedReads, 1);
  assert.deepEqual(events, ["registered", "snapshot", "delta", "delta"]);
  assert.deepEqual([...pool.hosts.get("env").threads.keys()], ["a", "old"]);
  assert.equal(pool.hosts.get("env").projects.length, 2);
});

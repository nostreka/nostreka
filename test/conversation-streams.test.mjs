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

// A failing stream used to make the thread read-only, which removed the composer with its draft.
test("a failing stream reports a reconnection without locking the thread, and recovers", { timeout: 3000 }, async t => {
  const updates = [], recovered = Promise.withResolvers();
  let attempts = 0;
  const client = { async *subscribe(tag, input, { signal }) {
    yield snapshot("Hello", ++attempts);
    yield sync;
    if (attempts === 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
      throw new Error("Socket closed");
    }
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  } };
  const stream = follow({ ...host, client }, "thread", undefined, value => {
    updates.push(value);
    if (updates.some(u => u.reconnecting) && value.messages) recovered.resolve(value);
  });
  t.after(() => stream.stop());
  const last = await recovered.promise;
  assert.equal(updates.some(u => u.error || u.readOnly), false);
  assert.ok("reconnecting" in last && !last.reconnecting);
});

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

// Work commentary, the person's own words or a scheduled prompt must never count as new messages after a visit.
test("only finished answers and other people's messages count as new", { timeout: 3000 }, async t => {
  const painted = Promise.withResolvers();
  const minute = n => new Date(Date.parse(at) + n * 60_000).toISOString();
  const runs = [{ id: "done", status: "completed", startedAt: minute(1), completedAt: minute(4) }, { id: "live", status: "running", startedAt: minute(6) }]
    .map(run => ({ ...run, threadId: "thread" }));
  const messages = [["ask", "user", { senderSubject: "me" }], ["note", "assistant", { runId: "done" }], ["answer", "assistant", { runId: "done" }],
    ["colleague", "user", { senderSubject: "ola" }], ["scheduled", "user", { senderSubject: "ola", scheduledTaskId: "task" }], ["interim", "assistant", { runId: "live" }]]
    .map(([id, role, rest], i) => ({ id, role, threadId: "thread", createdAt: minute(i + 1), text: id, attachments: [],
      createdBy: role === "user" ? "user" : "agent", streaming: false, ...rest }));
  const visibleTurnItems = messages.filter(m => m.runId).map(m => ({ visibility: "local", sourceThreadId: "thread", sourceItemId: "item-" + m.id,
    item: { id: "item-" + m.id, type: "assistant_message", threadId: "thread", messageId: m.id, runId: m.runId, status: "completed", text: m.text,
      startedAt: m.createdAt, completedAt: m.createdAt, updatedAt: m.createdAt } }));
  const { projection } = snapshot("", 1);
  Object.assign(projection, { runs, messages, visibleTurnItems, turnItems: visibleTurnItems.map(row => row.item) });
  projection.thread.personalStates = { me: { lastVisitedAt: at } };
  const client = { async *subscribe(tag, input, { signal }) {
    yield { kind: "snapshot", snapshotSequence: 1, projection };
    yield sync;
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  } };
  const config = { settings: {}, environment: { capabilities: { threadVisitedTracking: true } } };
  const stream = follow({ ...host, config, person: { subject: "me", expiresAt: "2999-01-01" }, client }, "thread", undefined, painted.resolve);
  t.after(() => stream.stop());
  const { messages: shown, reading } = await painted.promise;
  assert.equal(reading.since, Date.parse(at));
  assert.deepEqual(shown.filter(m => m.incoming).map(m => m.id), ["answer", "colleague"]);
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

// Catches a Fleet name left on screen after locking Fleet, or sent back to a host as its own.
test("a computer has its Fleet name only while Fleet is open", t => {
  const events = [];
  const pool = connections({ native() {}, changed() {}, openHost: spec => ({ ...spec, close() {} }),
    emit(type, data) { if (["registered", "renamed"].includes(type)) events.push([type, data.name, data.ownName]); } });
  t.after(() => pool.detach("env"));
  pool.setNames({ route: "Hephaistos" });
  pool.register({ environmentId: "env", routeId: "route", name: "Hephaistos-Seszat", auth: {} });
  const computer = pool.hosts.get("env");
  pool.setNames({ route: "Workshop" });
  assert.equal(computer.name, "Workshop");
  pool.setNames();
  assert.equal(computer.name, "Hephaistos-Seszat");
  assert.deepEqual(events, [["registered", "Hephaistos", "Hephaistos-Seszat"], ["renamed", "Workshop", undefined],
    ["renamed", "Hephaistos-Seszat", undefined]]);
});

// Resuming across pools reuses the cached cursor, applies missed edits/removals/archive changes,
// and skips listArchived when no removal occurred.
test("shell resume uses the cached cursor and applies missed edits, removals and archiving", { timeout: 3000 }, async t => {
  const environmentId = "env-resume", url = "http://127.0.0.1:4101";
  const person = { subject: "alice" };
  let archivedReads = 0, archivedRows = [{ id: "c", title: "C", archivedAt: at }, { id: "d", title: "D", archivedAt: at }];
  const inputs = [];
  function openPool(stream) {
    const events = [], ready = Promise.withResolvers();
    const client = {
      threads: { async listArchived() { archivedReads++; return { threads: archivedRows }; } },
      async *subscribeConfig() {},
      async *subscribe(tag, input, { signal }) {
        inputs.push(input);
        yield* stream(signal);
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
      },
    };
    const pool = connections({ changed() {},
      openHost(spec, onChange) {
        const current = { ...host, ...spec, environmentOwnerSubject: "alice", client, close() {} };
        queueMicrotask(() => onChange(current));
        return current;
      },
      emit(type, data) {
        events.push({ type, data });
        if (type === "snapshot") ready.resolve(data);
      },
    });
    pool.register({ environmentId, url, auth: {}, person });
    return { pool, events, ready: ready.promise };
  }

  const first = openPool(async function* () {
    yield { kind: "snapshot", snapshot: { snapshotSequence: 10, projects: [{ id: "p1", title: "P1" }],
      threads: [{ id: "a", title: "A" }, { id: "b", title: "B" }], archivedThreads: [] } };
  });
  t.after(() => first.pool.detach(environmentId));
  await first.ready;
  assert.equal(inputs[0].afterSequence, undefined);
  assert.equal(inputs[0].requestCompletionMarker, true);
  assert.equal(archivedReads, 1);
  first.pool.detach(environmentId, { keepCache: true });

  archivedRows = [{ id: "b", title: "B", archivedAt: at }];
  const gate = Promise.withResolvers(), replayed = Promise.withResolvers();
  const second = openPool(async function* () {
    yield { kind: "snapshot", resolvedRepositoryIdentityRoots: ["/p1"],
      snapshot: { snapshotSequence: 15, projects: [], threads: [], archivedThreads: [] } };
    yield { kind: "thread.updated", location: "active", sequence: 11, thread: { id: "a", title: "A edited" } };
    yield { kind: "thread.updated", location: "active", sequence: 12, thread: { id: "c", title: "C active", archivedAt: null } };
    yield { kind: "thread.removed", location: "active", sequence: 13, threadId: "b" };
    yield { kind: "thread.removed", location: "active", sequence: 14, threadId: "d" };
    yield { kind: "project.updated", sequence: 15, project: { id: "p2", title: "P2" } };
    replayed.resolve();
    await gate.promise;
    yield { kind: "synchronized", throughSequence: 16 };
  });
  t.after(() => second.pool.detach(environmentId));
  await replayed.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(second.events.map(e => e.type), ["registered"]);
  assert.equal(second.pool.hosts.get(environmentId).threads.size, 0);
  gate.resolve();
  const resumed = await second.ready;
  assert.equal(inputs[1].afterSequence, 10);
  assert.equal(archivedReads, 2);
  const byId = new Map(resumed.threads.map(row => [row.id, row]));
  assert.deepEqual([...byId.keys()].sort(), ["a", "b", "c"]);
  assert.equal(byId.get("a").title, "A edited");
  assert.equal(byId.get("c").archivedAt, null);
  assert.equal(byId.get("b").archivedAt, at);
  assert.deepEqual(resumed.projects.map(p => p.id), ["p1", "p2"]);
  second.pool.detach(environmentId, { keepCache: true });

  const third = openPool(async function* () {
    yield { kind: "synchronized", throughSequence: 16 };
  });
  t.after(() => third.pool.detach(environmentId));
  const unchanged = await third.ready;
  assert.equal(inputs[2].afterSequence, 16);
  assert.equal(archivedReads, 2);
  assert.deepEqual(unchanged.threads.map(row => row.id).sort(), ["a", "b", "c"]);
});

// Cached rows must never leak before server confirmation, across people, or after denial/removal/snapshot-required.
test("shell cache never publishes before confirmation and drops on denial, person change or snapshot-required", { timeout: 3000 }, async t => {
  const environmentId = "env-auth", url = "http://127.0.0.1:4102";
  function openPool(subject, subscribe) {
    const events = [], ready = Promise.withResolvers(), denied = Promise.withResolvers();
    const inputs = [];
    const client = {
      threads: { listArchived: async () => ({ threads: [] }) },
      async *subscribeConfig() {},
      async *subscribe(tag, input, { signal }) {
        inputs.push(input);
        yield* subscribe(input, signal);
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
      },
    };
    const pool = connections({ changed() {},
      openHost(spec, onChange) {
        const current = { ...host, ...spec, environmentOwnerSubject: "alice", client, close() {} };
        queueMicrotask(() => onChange(current));
        return current;
      },
      emit(type, data) {
        events.push({ type, data });
        if (type === "snapshot") ready.resolve(data);
        if (type === "disconnected" && data.denied) denied.resolve(data);
      },
    });
    pool.register({ environmentId, url, auth: {}, person: { subject } });
    return { pool, events, inputs, ready: ready.promise, denied: denied.promise };
  }

  const seed = openPool("alice", async function* () {
    yield { kind: "snapshot", snapshot: { snapshotSequence: 5, projects: [], threads: [{ id: "secret" }], archivedThreads: [] } };
  });
  t.after(() => seed.pool.detach(environmentId));
  await seed.ready;
  seed.pool.detach(environmentId, { keepCache: true });

  const rejected = openPool("alice", async function* () {
    yield { kind: "thread.updated", location: "active", sequence: 6, thread: { id: "secret", title: "Updated" } };
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  });
  t.after(() => rejected.pool.detach(environmentId));
  await rejected.denied;
  assert.equal(rejected.inputs[0].afterSequence, 5);
  assert.equal(rejected.events.some(e => e.type === "snapshot" || e.type === "delta"), false);
  assert.equal(rejected.pool.hosts.get(environmentId).threads.size, 0);

  const afterDenial = openPool("alice", async function* () {
    yield { kind: "snapshot", snapshot: { snapshotSequence: 7, projects: [], threads: [{ id: "secret" }], archivedThreads: [] } };
  });
  t.after(() => afterDenial.pool.detach(environmentId));
  await afterDenial.ready;
  assert.equal(afterDenial.inputs[0].afterSequence, undefined);
  afterDenial.pool.detach(environmentId, { keepCache: true });

  const otherPerson = openPool("bob", async function* () {
    yield { kind: "snapshot", snapshot: { snapshotSequence: 7, projects: [], threads: [{ id: "public" }], archivedThreads: [] } };
  });
  t.after(() => otherPerson.pool.detach(environmentId));
  await otherPerson.ready;
  assert.equal(otherPerson.inputs[0].afterSequence, undefined);
  otherPerson.pool.detach(environmentId, { keepCache: true });

  let attempts = 0;
  const fallback = openPool("alice", async function* () {
    if (++attempts === 1) { yield { kind: "snapshot-required" }; return; }
    yield { kind: "snapshot", snapshot: { snapshotSequence: 20, projects: [], threads: [{ id: "fresh" }], archivedThreads: [] } };
  });
  t.after(() => fallback.pool.detach(environmentId));
  const fresh = await fallback.ready;
  assert.deepEqual(fallback.inputs.map(i => i.afterSequence), [7, undefined]);
  assert.deepEqual(fresh.threads.map(row => row.id), ["fresh"]);
  fallback.pool.detach(environmentId);

  const afterDetach = openPool("alice", async function* () {
    yield { kind: "snapshot", snapshot: { snapshotSequence: 20, projects: [], threads: [{ id: "fresh" }], archivedThreads: [] } };
  });
  t.after(() => afterDetach.pool.detach(environmentId));
  await afterDetach.ready;
  assert.equal(afterDetach.inputs[0].afterSequence, undefined);
});

// Starting a run clears the end of the previous one. Without the new run's own time the thread sank in the list.
// A failure is marked until the person opens the thread, and a usage limit is not called a failure.
test("a thread's time never goes back when it starts working, and an unseen failure is marked", { timeout: 3000 }, async t => {
  const [before, started, ended] = ["2026-12-23T12:49:00Z", "2026-12-23T14:25:00Z", "2026-12-23T14:42:00Z"];
  const run = fields => ({ id: "a", title: "A", latestUserAuthoredMessageAt: before, latestRunStartedAt: before, status: "completed", ...fields });
  const states = [
    run({ latestRunCompletedAt: started }),
    run({ status: "running", activeRunId: "r2", latestRunRequestedAt: started, latestRunStartedAt: null, latestRunCompletedAt: null }),
    run({ status: "failed", latestRunStartedAt: started, latestRunCompletedAt: ended }),
    run({ status: "failed", latestRunStartedAt: started, latestRunCompletedAt: ended, lastErrorClass: "usage_limit" }),
    run({ status: "failed", latestRunStartedAt: started, latestRunCompletedAt: ended, lastVisitedAt: ended }),
  ];
  const rows = [], done = Promise.withResolvers();
  const client = {
    threads: { listArchived: async () => ({ threads: [] }) },
    async *subscribeConfig() {},
    async *subscribe(tag, input, { signal }) {
      yield { kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], threads: [states[0]], archivedThreads: [] } };
      for (const [i, thread] of states.slice(1).entries()) yield { kind: "thread.updated", location: "active", sequence: i + 2, thread };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  };
  const pool = connections({ changed() {},
    openHost(spec, ready) {
      const current = { ...host, client, close() {} };
      queueMicrotask(() => ready(current));
      return current;
    },
    emit(type, data) {
      rows.push(...data.threads ?? []);
      if (rows.length === states.length) done.resolve();
    },
  });
  t.after(() => pool.detach("env-outcome"));
  pool.register({ environmentId: "env-outcome", auth: {} });
  await done.promise;
  assert.deepEqual(rows.map(row => Date.parse(row.lastMessageAt)), [started, started, ended, ended, ended].map(Date.parse));
  assert.deepEqual(rows.map(row => row.outcome), [undefined, undefined, "failed", "limit", undefined]);
});

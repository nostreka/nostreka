// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { connections } from "../build/seszat/client/hosts.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";

// A sleeping machine must not hold back a healthy search or let a replaced session contribute hits.
test("search returns partial results from the current hosts while others wake", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hosts = new Map();
  for (const environmentId of ["sleeping", "ready", "replaced"]) {
    hosts.set(environmentId, { environmentId, generation: 1, catalogSynced: Promise.resolve(true), ready: environmentId !== "sleeping",
      parked: environmentId === "sleeping", threads: new Map([["thread", { id: "thread" }]]),
      config: { environment: { capabilities: { scopedThreadSearch: true } } },
      client: { threads: { search: async () => ({ matches: [{ threadId: "thread", messageId: "msg", snippet: "here" }] }) } } });
  }
  const app = workspace({ hosts, emit() {} });
  const wake = Promise.withResolvers();
  const search = app.searchConversations({ query: "here" }, undefined, (host, run) =>
    host.parked ? wake.promise.then(() => run(host)) : run(host));
  await setImmediate();
  hosts.get("replaced").generation++;
  t.mock.timers.tick(1500);
  const result = await search;
  wake.resolve();
  assert.equal(result.partial, true);
  assert.deepEqual(result.hits.map(hit => hit.ref.environmentId), ["ready"]);
  hosts.delete("sleeping");
  const complete = await app.searchConversations({ query: "here" });
  assert.equal(complete.partial, false);
  assert.equal(complete.hits.length, 2);
});

// Repeated panels may skip a settled run's snapshot only within its original grant and access generation.
test("job summaries reuse verified runs and refresh them after access or run changes", async t => {
  const environmentId = "host";
  let generation = 1, reads = 0, allowed = true, status = "completed";
  const client = {
    getState: async () => ({ phase: "connected", environmentId, generation }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: allowed, scopes: ["orchestration:read"] }),
    threads: {
      list: async () => [{ id: ref.threadId, title: "Work", latestRunId: "run", status,
        activeRunId: status === "running" ? "run" : null }],
      async getSnapshot(threadId) {
        reads++;
        return { projection: { thread: { id: threadId, lineage: {} }, runs: [{ threadId, id: "run", userMessageId: messageId, status }] } };
      },
    },
  };
  const host = { ready: true, client, environmentId };
  const server = { onclose() {}, async send(message) { device.onmessage(message); } };
  const device = { async send(message) { server.onmessage(message); } };
  serveWork(server, ":memory:", "grant", host);
  t.after(() => server.onclose());
  const request = workClient(device);
  const space = "personal", commandId = crypto.randomUUID();
  const { ref, messageId } = await request("prepare", { space, commandId });
  const jobs = () => request("jobs", { space });
  assert.equal((await jobs())[0].status, "completed");
  assert.equal((await jobs())[0].status, "completed");
  assert.equal(reads, 1);
  assert.deepEqual(await request("jobs", { space: "other" }), []);
  generation++;
  await jobs();
  assert.equal(reads, 2);
  status = "running";
  assert.equal((await jobs())[0].running, true);
  assert.equal(reads, 3);
  allowed = false;
  await assert.rejects(jobs(), { status: 503 });
  assert.deepEqual(await request("jobs", { space, commandId }), [{ ref, messageId }]);
});

// A ready host can expose active rows before its archive arrives, even after waking from idle.
test("search waits for the full catalog and reports a timed-out or interrupted sync", { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const archive = Promise.withResolvers(), active = Promise.withResolvers();
  let searches = 0;
  const client = {
    threads: { listArchived: () => archive.promise,
      search: async () => { searches++; return { matches: [{ threadId: "old", messageId: "msg", snippet: "here" }] }; } },
    async *subscribeConfig() {},
    async *subscribe(tag, input, { signal }) {
      yield { kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], threads: [{ id: "live" }], archivedThreads: [] } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  };
  const pool = connections({ native() {}, changed() {}, emit(type) { if (type === "snapshot") active.resolve(); },
    openHost({ environmentId }, ready) {
      const host = { environmentId, client, ready: true, close() {},
        config: { environment: { capabilities: { scopedThreadSearch: true } } } };
      queueMicrotask(() => ready(host));
      return host;
    },
  });
  t.after(() => pool.detach("env"));
  const app = workspace({ hosts: pool.hosts, emit() {} });
  pool.register({ environmentId: "env" });
  await active.promise;
  const timedOut = app.searchConversations({ query: "here" });
  await setImmediate();
  t.mock.timers.tick(9000);
  assert.deepEqual(await timedOut, { partial: true, hits: [] });
  assert.equal(searches, 0);
  const pending = app.searchConversations({ query: "here" });
  await setImmediate();
  archive.resolve({ threads: [{ id: "old" }] });
  const result = await pending;
  assert.equal(result.partial, false);
  assert.equal(result.hits[0].ref.threadId, "old");
  assert.equal(searches, 1);
  pool.suspend("env");
  assert.deepEqual(await app.searchConversations({ query: "here" }), { partial: true, hits: [] });
  assert.equal(searches, 1);
});

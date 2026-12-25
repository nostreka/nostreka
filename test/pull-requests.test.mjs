// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { connections } from "../build/seszat/client/hosts.mjs";
import { linkedRequests } from "../client/pull-requests.mjs";

test("An older shell delta cannot resurrect a failure after refresh or restore a dismissed link", () => {
  const snapshot = { state: "open", checksState: "failing", syncedAt: "2026-01-01T12:00:00Z" };
  const link = { url: "https://forge.example/change/2", snapshot };
  const thread = { pullRequests: [link, { ...link, source: "stack-dismissed" }] };
  const previous = linkedRequests(thread);
  assert.equal(previous.length, 1);
  assert.equal(previous[0].attention, true);
  previous[0] = { ...previous[0], attention: false, readAt: previous[0].readAt + 1 };
  assert.equal(linkedRequests(thread, previous)[0].attention, false);
  assert.equal(linkedRequests({ pullRequests: [] }, previous), undefined);
  snapshot.state = "merged";
  assert.equal(linkedRequests(thread)[0].attention, false);
});

// The engine repeats its last answer, however old, to a client that doesn't ask for a current one.
test("opening a thread and Refresh both show the code host's current state", async t => {
  const shown = Promise.withResolvers();
  const read = number => ({ host: "forge.example", repository: "a/b", number, url: "https://forge.example/a/b/" + number,
    snapshot: { state: number === 2 ? "merged" : "open", checksState: "passing", syncedAt: "2026-01-01T12:00:00Z" } });
  const asked = [];
  const client = {
    threads: { listArchived: async () => ({ threads: [] }) },
    async *subscribeConfig() {},
    async *subscribe(tag, input, { signal }) {
      yield { kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], archivedThreads: [],
        threads: [{ id: "thread", pullRequests: [read(1), read(2)] }] } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
    async rpc(tag, { number, allowStale }) {
      asked.push(number);
      return allowStale === false ? { state: "open", checksState: "failing", observedAt: Date.now() }
        : { state: "open", checksState: "passing", observedAt: Date.parse("2026-01-01T12:00:00Z") };
    },
  };
  const pool = connections({ native() {}, changed() {}, emit(type) { if (type === "snapshot") shown.resolve(); },
    openHost({ environmentId }, ready) {
      const host = { environmentId, client, ready: true, close() {}, config: { environment: { capabilities: {} } } };
      queueMicrotask(() => ready(host));
      return host;
    } });
  t.after(() => pool.detach("env"));
  pool.register({ environmentId: "env" });
  await shown.promise;
  const host = pool.hosts.get("env");
  for (const [manual, numbers] of [[false, [1]], [true, [1, 2]]]) {
    host.threads.get("thread").pullRequests[0].checksState = "passing";
    assert.equal(await host.refreshPullRequests("thread", new AbortController().signal, manual), true);
    assert.equal(host.threads.get("thread").pullRequests[0].checksState, "failing");
    assert.deepEqual(asked.splice(0), numbers);
  }
});

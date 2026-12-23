// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { searchComposerItems } from "../client/t3/composerItems.js";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

// Catches a host left searching a large folder for every key typed, and suggestions offered where the host has no
// project folder or cannot search.
test("a thread's file search follows the last key and needs a project and a host that can search", async t => {
  const at = "2026-01-01T00:00:00.000Z";
  const reads = [];
  const lifetime = new AbortController();
  async function open(name, projectId, capabilities) {
    const source = { thread: { id: "main", title: "Main", projectId, workspaceRoot: "/work",
      modelSelection: { instanceId: "claude", model: "test" } },
      runs: [], subagents: [], checkpoints: [], runtimeRequests: [], turnItems: [], visibleTurnItems: [],
      messages: [{ id: "ask", threadId: "main", role: "user", createdBy: "user", text: "Hi", attachments: [], createdAt: at }] };
    const host = { ready: true, environmentId: name, name, generation: 1, url: "http://127.0.0.1:1", personal: true,
      projects: projectId ? [{ id: projectId, title: "Project" }] : [], controller: new AbortController(), pools: null,
      threads: new Map([["main", { id: "main", title: "Main", projectId }]]),
      config: { settings: {}, environment: { capabilities },
        providers: [{ instanceId: "claude", driver: "claudeAgent", enabled: true, installed: true }] }, client: { rpc: async () => ({}) },
      threadReadSignal: lifetime.signal,
      readThreadResource(input, signal) {
        const pending = Promise.withResolvers();
        reads.push({ input, signal, ...pending });
        signal.addEventListener("abort", () => pending.reject(signal.reason));
        return pending.promise;
      } };
    const shown = Promise.withResolvers();
    const app = workspace({ hosts: new Map([[name, host]]),
      emit(type, { update }) { if (type === "view" && update.state?.messages.length) shown.resolve(update.state); },
      followThread(_, threadId, focus, update) {
        setTimeout(() => update(transcript(source, name)));
        return { threadId, stop() {}, projection: () => source };
      } });
    t.after(() => app.dispose());
    await app.open({ id: "view", environmentId: name, threadId: "main" });
    const state = await shown.promise;
    return { state, search: query => app.call("view", "readThreadResource",
      { threadId: "main", revision: state.readRevision, kind: "search", query }) };
  }
  const { state, search } = await open("laptop", "project", { threadFileSearch: true });
  assert.equal(state.fileSearch, true);
  const first = assert.rejects(search("no"));
  const second = search("note");
  await first;
  assert.equal(reads[0].signal.aborted, true);
  assert.deepEqual(reads[1].input, { kind: "search", threadId: "main", query: "note" });
  reads[1].resolve({ kind: "search", files: ["note.md"], truncated: false });
  assert.deepEqual((await second).files, ["note.md"]);
  for (const [name, project, capabilities] of [["older", "project", {}], ["loose", null, { threadFileSearch: true }]]) {
    const other = await open(name, project, capabilities);
    assert.equal(other.state.fileSearch, undefined);
    await assert.rejects(other.search("note"));
  }
  assert.equal(reads.length, 2);
});

// Catches Enter inserting a file found for an earlier query while the next answer is still on its way.
test("matches for an earlier query stay only while they fit the text", () => {
  const items = [{ command: "compact" }, { file: true, query: "k", key: "@src/kernel.js" }];
  const keys = query => searchComposerItems(items, { kind: "@", query }).map(item => item.key);
  assert.deepEqual(keys("k"), ["@src/kernel.js"]);
  assert.deepEqual(keys("Kern"), ["@src/kernel.js"]);
  assert.deepEqual(keys("kacper"), []);
  assert.deepEqual(searchComposerItems(items, { kind: "/", query: "" }).map(item => item.key), ["/compact"]);
});

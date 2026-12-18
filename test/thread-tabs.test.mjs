// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { threadTabs } from "../build/seszat/client/thread-tabs.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

// A delayed snapshot must not lose a reveal, expose hidden research or resurrect a closed page.
test("host updates only the owning thread and reconciles events arriving during preview.list", async t => {
  const parent = { id: "parent" };
  const host = { controller: new AbortController(), config: { environment: { capabilities: { serverBrowser: true } } },
    threads: new Map([[parent.id, parent], ["other", { id: "other" }],
      ["child", { id: "child", parentId: parent.id, nested: true, live: true }]]) };
  t.after(() => host.controller.abort());
  const snapshot = Promise.withResolvers(), feeds = new Map(), changed = [];
  host.client = {
    subscribe(method) { return new ReadableStream({ start(c) { feeds.set(method, c); } }); },
    rpc() { return snapshot.promise; },
  };
  const tabs = threadTabs(host, rows => changed.push(...rows));
  const events = feeds.get("subscribePreviewEvents");
  const hidden = { threadId: parent.id, tabId: "page", runtime: "server", reveal: false,
    navStatus: { url: "https://example.com/login?code=private" } };
  const event = { serverEpoch: "A", threadId: parent.id, tabId: hidden.tabId };
  events.enqueue({ ...event, type: "navigated", revision: 3, snapshot: { ...hidden, reveal: true } });
  snapshot.resolve({ serverEpoch: "A", revision: 2, sessions: [hidden,
    { ...hidden, tabId: "popup", openerTabId: "background" }, { ...hidden, tabId: "background" }] });
  await setImmediate();
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["preview", "agent"]);
  assert.equal(parent.tabs[0].title, "https://example.com");
  assert.doesNotMatch(JSON.stringify(parent), /private/);
  const stable = parent.tabs;
  tabs.refresh([]);
  assert.equal(parent.tabs, stable);
  events.enqueue({ ...event, type: "closed", revision: 4 });
  events.enqueue({ ...event, type: "opened", revision: 3, snapshot: { ...hidden, reveal: true } });
  const device = { hostId: "mac", id: "phone", platform: "ios" };
  feeds.get("subscribeDeviceState").enqueue({ hosts: [{ id: "mac", kind: "ssh" }],
    devices: [device], sessions: [{ threadId: "child", hostId: "mac", deviceId: "phone" }] });
  await setImmediate();
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["device", "agent"]);
  assert.equal(parent.tabs[0].sessionThreadId, "child");
  // Settling the parent must leave the child's tab reachable without keeping the device open.
  parent.settledAt = new Date().toISOString();
  tabs.refresh([]);
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["agent"]);
  assert.ok(changed.every(row => row === parent));
});

// A tab from another thread or a stale viewer must never receive pixels after access changes.
test("native preview tabs cannot send messages or keep a stream after the tab disappears", async t => {
  const tab = { kind: "preview", tabId: "page" }, row = { id: "thread", tabs: [tab] };
  const host = { environmentId: "host", ready: true, generation: 1, controller: new AbortController(),
    threads: new Map([[row.id, row]]), projects: [], config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  let closed = false;
  host.openMedia = () => Object.assign(new EventTarget(), { close() { closed = true; } });
  const app = workspace({ hosts: new Map([[host.environmentId, host]]), native: true, emit() {},
    followThread(_, threadId) {
      return { threadId, stop() {}, promptSuggestion() {}, projection: () => ({ thread: row }) };
    } });
  t.after(() => app.dispose());
  const threadId = row.id;
  await app.open({ id: "view", environmentId: host.environmentId, threadId, threadTab: tab });
  await assert.rejects(app.call("view", "send", {}), { status: 403 });
  await assert.rejects(app.call("view", "threadMediaOpen", { threadId, tab: { ...tab, tabId: "sibling" } }), { status: 404 });
  const viewer = await app.call("view", "threadMediaOpen", { threadId, tab });
  await assert.rejects(app.call("view", "separateThreadTab", { ...viewer, separate: true }), { status: 403 });
  const reading = app.call("view", "threadMediaRead", viewer);
  row.tabs = [];
  app.changed(host, [row]);
  await assert.rejects(reading);
  assert.ok(closed);
});

// Closing a split or detached viewer must remove its own tab even without a parent conversation.
test("closeThreadTab removes only the local child", async () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const handle = runInNewContext("(" + source.match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => null, panels: new WeakMap(), threadTabDescriptor: view => view.threadTab,
  });
  const removed = [];
  const win = { gBrowser: { removeTab: tab => removed.push(tab) } };
  for (const splitView of [true, false]) {
    const tab = { splitView };
    await handle({ win, tab, view: { threadTab: { kind: "preview" }, separateThreadTab: !splitView } }, "closeThreadTab");
    assert.equal(removed.pop(), tab);
  }
  assert.equal(removed.length, 0);
});

// A link to a child message must retain its target after the parent settles and has no visible tabs.
test("child links resolve through the host's parent even without a tab list", async t => {
  const parent = { id: "parent", settledAt: "2026-01-01T00:00:00Z" };
  const ref = { source: "seszat", environmentId: "host", threadId: "child", messageId: "msg" };
  const host = { environmentId: "host", ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([[parent.id, parent], [ref.threadId, { id: ref.threadId, nested: true, parentId: parent.id }]]) };
  const app = workspace({ hosts: new Map([[host.environmentId, host]]), emit() {},
    followThread: () => ({ threadId: parent.id, stop() {}, projection: () => ({ thread: parent }) }) });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: host.environmentId, threadId: parent.id });
  const target = { ref, parentThreadId: parent.id, spaceId: "personal" };
  assert.deepEqual(await app.call("view", "reference", { ref }), target);
  assert.deepEqual(await app.resolve(ref), target);
  parent.nested = true;
  await assert.rejects(app.resolve(ref), { status: 404 });
  host.threads.delete(parent.id);
  await assert.rejects(app.call("view", "reference", { ref }), { status: 404 });
});

// A child link must not bypass Tet's refusal to open its parent from another Space.
test("Space A cannot follow a link to the child of a private thread in Space B", async t => {
  const environmentId = "host", parent = { source: "seszat", environmentId, threadId: "B" };
  const ref = { ...parent, threadId: "child", messageId: "msg" };
  const host = { environmentId, ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([["A", { id: "A" }], ["B", { id: "B" }], ["child", { id: "child", nested: true, parentId: "B" }]]) };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit() {},
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => ({ thread: host.threads.get(threadId) }) }) });
  t.after(() => app.dispose());
  app.setHome({ async request({ method, spaceId, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "catalog") return ok({ spaces: [{ id: "A" }, { id: "B" }], assignments: [{ ref: parent, spaceId: "B" }] });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "reference") {
      assert.deepEqual(params.ref, parent);
      return spaceId === "A" ? { status: 404, data: {} } : ok({ ref: parent, spaceId: "B" });
    }
    return new Promise(() => {});
  } });
  await app.open({ id: "spaces", environmentId, mode: "spaces", spaceId: "A" });
  await app.open({ id: "view", environmentId, threadId: "A", spaceId: "A" });
  await assert.rejects(app.call("view", "reference", { ref: parent }), { status: 404 });
  await assert.rejects(app.call("view", "reference", { ref }), { status: 404 });
  await assert.rejects(app.resolveConversation({ ref: { ...parent, messageId: "msg" }, spaceId: "A" }), { status: 404 });
  assert.deepEqual(await app.resolveConversation({ ref, spaceId: "B" }), { ref, parentThreadId: "B", spaceId: "B" });
});

// A child must show live work and answer its own requests only while the host confirms its parent.
test("agent conversations require matching lineage and keep provider children read-only", { timeout: 3000 }, async t => {
  const parentThreadId = "parent", threadId = "child", environmentId = "host";
  const spec = { id: "view", environmentId, threadId, parentThreadId };
  const thread = { id: threadId, modelSelection: { model: "test" }, creationSource: "mcp",
    lineage: { relationshipToParent: "subagent", parentThreadId } };
  const item = { id: "tool", threadId, type: "command_execution", input: "pwd", status: "completed", updatedAt: "2026-01-01T00:00:00Z" };
  const projection = { thread, messages: [], runs: [], subagents: [],
    visibleTurnItems: [{ sourceThreadId: threadId, sourceItemId: item.id, visibility: "local", item }],
    turnItems: [item, { type: "user_input_request", threadId, requestId: "q", questions: [{ id: "color" }] }],
    runtimeRequests: [{ id: "q", status: "pending", kind: "user_input", responseCapability: { type: "live" } }] };
  let answer, update;
  const client = { threads: { respondToRequest(id, params) { answer = [id, params.answers]; } },
    async *subscribe(method, input, { signal }) {
      assert.equal(input.threadId, threadId);
      yield { kind: "snapshot", snapshotSequence: 1, projection };
      yield { kind: "synchronized" };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    } };
  const host = { environmentId, client, ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([[parentThreadId, { id: parentThreadId }], [threadId, { id: threadId, parentId: parentThreadId, nested: true }]]) };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit(type, data) {
    if (type === "view") update.resolve(data.update);
  } });
  t.after(() => app.dispose());
  async function open() {
    update = Promise.withResolvers();
    await app.open(spec);
    return update.promise;
  }
  await assert.rejects(app.open({ ...spec, parentThreadId: undefined }), { status: 404 });
  await assert.rejects(app.open({ ...spec, threadId: "task" }), { status: 404 });
  const { state } = await open();
  assert.equal(state.workLog[0].entries[0].label, "pwd");
  assert.equal(state.modelLocked, true);
  assert.equal(state.readOnly, false);
  await assert.rejects(app.call(spec.id, "chooseModel", { id: "" }), { status: 409 });
  // A sibling's attachment must be as inaccessible to send as it is to preview.
  host.threads.set("sibling", { id: "sibling", parentId: parentThreadId, nested: true });
  const ref = { source: "seszat", environmentId, threadId: "sibling", messageId: "m", fileId: "attachment" };
  await assert.rejects(app.call(spec.id, "previewFile", { ref }), { status: 404 });
  await assert.rejects(app.call(spec.id, "send", { files: [{ ref }] }), { status: 404 });
  const reply = { threadId, requestId: state.requests[0].id, answers: { color: "Blue" } };
  await app.call(spec.id, "respond", reply);
  assert.deepEqual(answer, [threadId, reply.answers]);
  thread.creationSource = "provider";
  const provider = await open();
  assert.equal(provider.state.readOnly, true);
  assert.deepEqual(provider.state.workLog, state.workLog);
  await assert.rejects(app.call(spec.id, "send", { text: "Hello" }), { status: 409 });
  thread.lineage.parentThreadId = "another";
  assert.equal((await open()).type, "clear");
});

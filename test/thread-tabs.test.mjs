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
  assert.ok(changed.every(row => row === parent));
});

// A tab from another thread or a stale viewer must never receive pixels after access changes.
test("native child views cannot send messages or keep a stream after the tab disappears", async t => {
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

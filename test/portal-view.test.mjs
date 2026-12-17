// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { serveDevice } from "../build/seszat/web/channel.mjs";
import { applyViewDelta } from "../build/seszat/web/page/bridge.js";
import { binaryExchange, jobPages, searchResults } from "../build/seszat/web/page/exchange.js";

const wire = message => JSON.parse(JSON.stringify(message));

function webContact(t, tet) {
  const server = { binary: true, async send(message) { browser.onmessage(wire(message)); } };
  const browser = { async send(message) { server.onmessage(wire(message)); } };
  serveDevice(server, "device", { tet, web: true }, () => true);
  t.after(() => server.onclose());
  return binaryExchange(browser);
}

// Streaming must not resend history, lose a coalesced focus or apply edits to a missed version.
test("portal polls replay changed fields and recover a lost reply", { timeout: 5000 }, async t => {
  const ref = { environmentId: "home", threadId: "conversation" };
  let messages = Array.from({ length: 40 }, (_, i) => ({ id: String(i), ref, text: "a".repeat(1024) }));
  let next, version = 0;
  const ok = value => ({ status: 200, data: { value } });
  const tet = { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") return ok({ homeEnvironmentId: "home", available: true, spaces: [{ id: "personal" }] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact") {
      if (params.after) await new Promise(resolve => { next = resolve; });
      return ok({ ref, version: ++version, messages, requests: [] });
    }
    throw new Error(method);
  } };
  const request = webContact(t, tet);
  const { revision: seen } = await request("navigation", {});
  const opened = await request("open", { mode: "tet", seen });
  const { id } = opened;
  let { state, version: after } = opened;
  const poll = () => request("poll", { id, after, seen, delta: true });
  const push = async rows => {
    messages = rows;
    next();
    await setImmediate();
  };
  assert.deepEqual(state.messages, messages);
  assert.equal(opened.revision, seen);
  assert.equal(opened.navigation, undefined);
  await request("call", { id, method: "focusMessage", params: { messageId: "1" } });
  for (let i = 0; i < 3; i++) {
    const last = messages.at(-1);
    await push([...messages.slice(0, -1), { ...last, text: last.text + "b".repeat(128), streaming: i < 2 }]);
    const reply = await poll();
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 512);
    assert.equal(reply.navigation, undefined);
    assert.equal(applyViewDelta(state, after - 1, reply.delta), undefined);
    state = applyViewDelta(state, after, reply.delta);
    after = reply.version;
    assert.deepEqual(state.messages, messages);
    assert.equal(state.focusId, i === 0 ? "1" : undefined);
  }
  await push([{ id: "new", text: "first" }, { ...messages.at(-1), text: "edited", streaming: undefined }, messages[1]]);
  const lost = await poll();
  assert.deepEqual(applyViewDelta(state, after, lost.delta).messages, wire(messages));
  const recovered = await poll();
  assert.deepEqual(recovered.state.messages, wire(messages));
  assert.equal(recovered.delta, undefined);
  await push([]);
  const legacy = await request("poll", { id, after: recovered.version, seen });
  assert.deepEqual(legacy.state.messages, []);
});

// A late host must not revive another channel's replies, while idle parking preserves a successful search.
test("portal search discards disconnected and replaced sessions", () => {
  const threads = ["closed", "replaced", "parked"].map(environmentId => ({ environmentId, threadId: "thread" }));
  const values = threads.map(ref => {
    const host = { request() {}, session: Symbol(), route: { service: "host" }, nav: { threads: [ref] } };
    return { host, request: host.request, session: host.session, value: { hits: [{ ref: { ...ref, source: "seszat" } }] } };
  });
  values[0].host.session = null;
  values[1].host.session = Symbol();
  values[2].host.channel = null;
  const collect = values => searchResults({ values, partial: false }, { threads }, false);
  assert.deepEqual(collect(values), { hits: values[2].value.hits, partial: true });
  assert.equal(collect(values.slice(2)).partial, false);
});

// A contact grant alone must never expose or keep control of a work host's page.
test("Tet forwards browser input only through the current job's work-host view", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const job = { environmentId: "work", threadId: "job" };
  const tab = { kind: "preview", tabId: "form" };
  let granted = false, pages, closed;
  const calls = [];
  const views = jobPages(async (action, data) => {
    if (action === "open") {
      assert.equal(data.grant, "worker");
      assert.ok(data.pagesOnly);
      return { value: { id: "worker-view", state: { ...job, threadTabs: [tab, { kind: "device" }] } } };
    }
    if (action === "close") { closed = data.id; return; }
    if (action === "poll") return new Promise(() => {});
    calls.push(data);
    return { value: { id: "viewer" } };
  }, route => {
    if (!granted) throw new Error();
    route.grant = "worker";
  }, controller.signal, next => { pages = next; });
  assert.deepEqual(views.sync([job]), []);
  await assert.rejects(views.call("threadMediaOpen", { tab }), { status: 403 });
  granted = true;
  views.sync([job]);
  await setImmediate();
  assert.deepEqual(pages, [tab]);
  const viewer = await views.call("threadMediaOpen", { threadId: "tet", tab });
  await views.call("threadMediaSend", { ...viewer, data: { type: "control" } });
  assert.ok(calls.every(call => call.id === "worker-view" && call.params.threadId === "job"));
  granted = false;
  assert.deepEqual(views.sync([job]), []);
  assert.equal(closed, "worker-view");
  await assert.rejects(views.call("threadMediaRead", viewer), { status: 403 });
});

// The web contact allowlist must not block memory or reminders, or open the general editor.
test("web contact can review memory and manage reminders in the open conversation", async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "conversation" };
  const ok = value => ({ status: 200, data: { value } });
  const tet = { homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") return ok({ homeEnvironmentId: "home", available: true, contactMemory: true,
      spaces: [{ id: "personal" }], contacts: [{ spaceId: "personal", ref }] });
    if (method === "contactWork") return ok({ requests: [], files: [] });
    if (method === "contactMemory") return ok(params.undoRevision);
    if (method === "reminders") return ok([{ id: "monday" }]);
    if (method === "changeReminder") return ok(params.revision);
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ ref, version: 1, messages: [], requests: [] });
    if (method === "contact") return new Promise(() => {});
    throw new Error(method);
  } };
  const request = webContact(t, tet);
  const { revision: seen } = await request("navigation", {});
  const opened = await request("open", { mode: "tet", seen });
  const { id } = opened;
  const call = (method, params) => request("call", { id, method, params });
  assert.equal(opened.state.contactMemory, true);
  assert.equal(await call("contactMemory", { targetThreadId: ref.threadId, undoRevision: 7 }), 7);
  await assert.rejects(call("contactMemory", { targetThreadId: "other" }));
  await assert.rejects(call("editGuidance", {}));
  const [reminder] = await call("reminders", {});
  assert.equal(await call("changeReminder", { id: reminder.id, action: "edit", revision: 3 }), 3);
});

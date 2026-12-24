// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { browserBroker } from "../build/seszat/browser/broker.mjs";
import { connectWorker } from "../build/seszat/browser/worker.mjs";
import { browserTabs } from "../build/seszat/client/browser-page.mjs";
import { remoteViewer, syncBrowserLocale } from "../build/seszat/client/browser-service.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { browserClient, packet } from "../build/seszat/shared/browser-protocol.mjs";
import { encryptedChannel } from "../build/seszat/shared/channel.mjs";

const random = () => randomBytes(32).toString("base64url");
const operator = random();
const image = randomBytes(300_000);

async function until(check) {
  for (const deadline = Date.now() + 5000; !check();) {
    assert.ok(Date.now() < deadline, "Timed out.");
    await delay(2);
  }
}

// Two tabs behind the real broker. Tests decide when each command finishes.
function browser(features = {}, manage) {
  const settings = { scope: "thread", revision: 0 };
  const tabs = ["one", "two"].map(tab => ({ tab, environment: "work", thread: "thread", peer: "agent", version: 1,
    generation: 1, partition: "thread", controller: "executor", owner: null, private: false }));
  const jobs = [], saved = new Set(), closed = [], ended = [], controls = [];
  const connect = browserBroker({ id: "boot", hello: { settings, uploads: true, signIn: true, ...features }, async call(q) {
    if (q.op === "run") return { meta: { generation: 3 } };
    if (q.op === "disconnect") ended.push(q);
    if (q.op === "personal") {
      const tab = tabs.find(row => row.tab === q.ref) ?? { ...tabs[0], tab: q.ref, thread: "page",
        environment: "personal", peer: "@personal", personal: true, controller: "owner", owner: q.as.peer };
      if (!tabs.includes(tab)) tabs.push(tab);
      return { meta: { record: { ...tab } } };
    }
    if (q.op === "reopen") return { meta: saved.has(q.tab) ? { record: { ...tabs[0], tab: "again" } } : { refused: "expired" } };
    if (q.op === "catalog") return { meta: { catalog: { revision: 1, tabs: structuredClone(tabs), closed: structuredClone(closed) } } };
    const record = tabs.find(row => row.tab === q.tab);
    if (q.op === "invite") {
      if (q.generation !== record.generation) return { meta: { refused: "controller" } };
      Object.assign(record, q.target ?? { peer: "@personal", thread: "page", environment: "personal" });
      record.generation++;
      return { meta: { record: { ...record } } };
    }
    if (q.op === "control") {
      if (q.generation !== record.generation) return { meta: { refused: "controller" } };
      controls.push(q);
      const owner = q.controller === "owner";
      Object.assign(record, { controller: q.controller, owner: owner ? q.as.peer : null, private: q.private,
        generation: record.generation + 1, version: record.version + 1, ...(q.request && { returned: q.request }) });
      return { meta: { record: { ...record } } };
    }
    if (q.op === "stay") {
      Object.assign(record, { partition: "shared", generation: record.generation + 1, version: record.version + 1 });
      return { meta: { record: { ...record }, settings: { scope: "shared", revision: 1 } } };
    }
    if (q.op !== "command") return { meta: {} };
    const job = { q, ...Promise.withResolvers() };
    job.finish = (bytes = image) => job.resolve({ meta: { n: q.command.n, record: { ...record } }, bytes });
    jobs.push(job);
    return job.promise;
  } }, manage);
  return { connect, jobs, tabs, saved, closed, ended, controls };
}

// Real AES-GCM endpoints over in-memory links. Every connection is one device.
async function attach(t, connect, device = random(), scope = "owner", session, dialed) {
  const grant = { id: random(), host: operator, device, service: "browser", secret: random(), mode: "control",
    browser: { host: operator, device, scope, placement: scope === "owner" ? "existing-only" : "open", generation: 1,
      ...(session && { session }) }, ...(session === "web" && { web: true }) };
  grant.browser.route = grant.id;
  const host = {}, viewer = {};
  function start(link, peer, side) {
    const ready = Promise.withResolvers();
    Object.assign(link, {
      id: 1, nonce: random(), alive: () => !link.closed, useRelay() {},
      signal: message => queueMicrotask(() => peer.signaled(message)),
      forward: bytes => peer.receive(bytes),
      stop(code, reason) { if (link.closed) return; link.closed = true; link.finish(code, reason); peer.stop(code, reason); },
    });
    link.channel = encryptedChannel({ ...grant, side }, link, { Peer: null, onopen: ready.resolve });
    return ready.promise;
  }
  const both = Promise.all([start(host, viewer, "host"), start(viewer, host, "device")]);
  t.after(() => host.stop());
  host.connected(viewer.nonce);
  viewer.connected(host.nonce);
  await both;
  host.relayed(true);
  viewer.relayed(true);
  const route = { ...grant, side: "device" }, { channel } = viewer;
  connect({ ...route, side: "host" }, host.channel, () => !host.closed);
  if (dialed) return dialed({ route, channel });
  const client = browserClient(channel), info = await client.hello(route);
  const lost = new AbortController(), close = channel.onclose;
  channel.onclose = code => { close(code); lost.abort(); };
  return { route, channel, client, info, device, signal: lost.signal };
}

test("the owner lists pages across conversations without capturing or taking them", async t => {
  const { connect, tabs, jobs, controls } = browser();
  Object.assign(tabs[0], { title: "https://example.org/private", origin: "https://example.org/path", edited: true });
  Object.assign(tabs[1], { thread: "other", private: true, controller: "owner", owner: "elsewhere",
    title: "Private", origin: "https://example.org", edited: true });
  let route, channel;
  await attach(t, connect, random(), "owner", "web", dialed => { ({ route, channel } = dialed); });
  const pages = browserTabs((_, handlers) => { queueMicrotask(() => handlers.onopen(channel)); return channel; });
  t.after(() => pages.close());
  const rows = await pages.catalog(route);
  assert.deepEqual(rows, [
    { remote: descriptor("one"), environmentId: "work", title: "", origin: "https://example.org",
      controller: "agent", edited: true, private: false, idle: 0, personal: false, generation: 1 },
    { remote: { ...descriptor("two"), thread: "other" }, environmentId: "work", title: "", origin: "",
      controller: "another-viewer", edited: false, private: true, idle: 0, personal: false, generation: 1 },
  ]);
  tabs[0].thread = "moved";
  await assert.rejects(pages.open(route, rows[0].remote, rows[0]), { status: 410 });
  tabs.length = 0;
  assert.deepEqual(await pages.catalog(route), []);
  assert.deepEqual([jobs, controls], [[], []]);
});

test("a personal tab belongs to no executor until invited, and leaves its catalog on detach", async t => {
  const { connect, tabs, controls, jobs } = browser({ personalTabs: true });
  const executor = await attach(t, connect, random(), "executor");
  const target = { peer: executor.device, thread: "chosen", environment: "work" };
  const visible = async () => (await executor.client.call({ op: "catalog", ...target })).meta.tabs;
  const { route, channel } = await attach(t, connect, random(), "owner", "web", link => link);
  const pages = browserTabs((_, handlers) => { queueMicrotask(() => handlers.onopen(channel)); return channel; });
  t.after(() => pages.close());
  assert.equal((await pages.capabilities(route)).personalTabs, true);
  assert.equal(executor.info.personalTabs, undefined);
  const ref = randomUUID();
  const open = () => pages.personal(route, "https://example.org", ref);
  const page = await open();
  assert.deepEqual(await open(), page);
  assert.equal(tabs.length, 3);
  assert.equal(page.controller, "you");
  assert.equal(page.remote.peer, "@personal");
  assert.deepEqual(await visible(), []);
  const shared = await pages.invite(route, page, target);
  assert.equal((await visible())[0].tab, page.remote.tab);
  assert.equal(shared.controller, "you");
  await assert.rejects(pages.invite(route, page, null), { status: 409 });
  await assert.rejects(pages.invite(route, shared, { ...target, peer: "@personal" }), { status: 409 });
  const detached = await pages.invite(route, shared, null);
  assert.deepEqual(detached.remote, page.remote);
  assert.deepEqual(await visible(), []);
  assert.deepEqual([jobs, controls], [[], []]);
});

const descriptor = tab => ({ browser: operator, worker: "boot", tab, thread: "thread", peer: "agent" });
async function watch(t, service, tab) {
  const viewer = await remoteViewer(service, descriptor(tab), "work", new AbortController().signal);
  t.after(() => viewer.close());
  const { epoch } = await viewer.read();
  return { viewer, epoch, command: (id, op = "attach", at = epoch) =>
    viewer.send({ type: "gecko", epoch: at, id, command: { op, n: id } }) };
}
async function reply(viewer) {
  const parts = [];
  for (;;) {
    const frame = await viewer.read(undefined, true);
    if (frame?.type !== "frame") return frame;
    parts.push(frame.bytes);
    if (frame.more) continue;
    const raw = Buffer.concat(parts), end = 4 + raw.readUInt32BE();
    assert.equal(raw.length, frame.total);
    return { id: frame.gecko, meta: JSON.parse(raw.toString("utf8", 4, end)), bytes: raw.subarray(end) };
  }
}

test("an executor can hit-test and drag without using a viewer's text selection", async t => {
  const { connect, jobs } = browser();
  const { client } = await attach(t, connect, random(), "executor");
  const scope = { environment: "work", thread: "thread", run: "active" };
  const { meta } = await client.call({ op: "run", ...scope });
  const send = command => client.call({ op: "command", ...scope, execution: meta.generation,
    worker: "boot", tab: "one", generation: 1, command });
  const pos = { rev: 3, x: 45, v: 20, y: 0 };
  const hover = send({ op: "hover", ...pos });
  await until(() => jobs.length === 1);
  jobs[0].resolve({ meta: { hit: { id: 8 } } });
  const { hit } = (await hover).meta;
  assert.equal(hit.id, 8);
  const command = { op: "mouseDrag", ...pos, id: hit.id, endX: 240, endY: 130 };
  const drag = send(command);
  await until(() => jobs.length === 2);
  assert.deepEqual(jobs[1].q.command, { ...command, metadataOnly: true });
  const interrupted = { refused: "htmlDrag", outcome: "unknown" };
  jobs[1].resolve({ meta: interrupted });
  assert.deepEqual((await drag).meta, interrupted);
  assert.equal((await send({ ...command, op: "drag" })).meta.refused, "request");
});

// Only a person holds the button down across commands. The other devices hear of a drag once, when it ends.
test("the owner can drag in a page and an executor cannot", async t => {
  const { connect, jobs } = browser();
  const grab = { op: "grab", step: "start", hold: 5, rev: 3, x: 45, v: 20, y: 0, endX: 51, endY: 20 };
  const agent = await attach(t, connect, random(), "executor");
  const scope = { environment: "work", thread: "thread", run: "active" };
  const { meta } = await agent.client.call({ op: "run", ...scope });
  const refused = await agent.client.call({ op: "command", ...scope, execution: meta.generation,
    worker: "boot", tab: "one", generation: 1, command: grab });
  assert.equal(refused.meta.refused, "request");
  assert.equal(jobs.length, 0);

  const owner = await attach(t, connect), other = await attach(t, connect);
  let heard = 0;
  other.client.subscribe(() => heard++);
  for (const [command, news] of [[grab, 0], [{ ...grab, step: "move" }, 0], [{ ...grab, step: "end" }, 1]]) {
    const sent = owner.client.call({ op: "command", worker: "boot", tab: "one", generation: 1, command });
    await until(() => jobs.length);
    const job = jobs.pop();
    assert.deepEqual(job.q.command, command);
    job.resolve({ meta: { taken: true } });
    assert.equal((await sent).meta.taken, true);
    await delay(10);
    assert.equal(heard, news);
  }
});

// A click must reach Firefox while an earlier image is still in transit, in order and only so far ahead.
test("viewer commands overlap in order and stop at a bounded backlog", { timeout: 10000 }, async t => {
  const { connect, jobs } = browser();
  const service = await attach(t, connect);
  const { viewer, command } = await watch(t, service, "one");
  let sent = 0;
  const sending = (async () => { for (let id = 1; id <= 12; id++) { await command(id); sent = id; } })();
  await until(() => jobs.length === 10);
  await delay(20);
  assert.deepEqual([sent, jobs.length], [10, 10]);
  for (let i = 0; i < 12; i++) {
    await until(() => jobs[i]);
    jobs[i].finish();
    const { id, meta, bytes } = await reply(viewer);
    assert.deepEqual([id, meta.n], [i + 1, i + 1]);
    assert.deepEqual(bytes, image);
  }
  await sending;
  assert.deepEqual(jobs.map(job => job.q.command.n), Array.from({ length: 12 }, (_, i) => i + 1));

  // A view that stops reading holds later commands back instead of losing its session.
  const large = randomBytes(9 * 1024 * 1024);
  const received = Promise.withResolvers(), deliver = service.channel.onbinary;
  let remaining;
  service.channel.onbinary = (id, chunk) => {
    remaining ??= 4 + new DataView(chunk.buffer, chunk.byteOffset).getUint32(0);
    deliver(id, chunk);
    remaining -= chunk.length;
    if (!remaining) received.resolve();
  };
  await command(13);
  await until(() => jobs[12]);
  jobs[12].finish(large);
  await received.promise;
  await setImmediate();
  let accepted = false;
  const held = command(14).then(() => { accepted = true; });
  await delay(20);
  assert.deepEqual([accepted, jobs.length], [false, 13]);
  assert.deepEqual((await reply(viewer)).bytes, large);
  await held;
  await until(() => jobs.length === 14);
  assert.equal(viewer.terminal, undefined);
});

// Taking private control during an image must withdraw those pixels without closing the device's other tabs.
test("a control change withdraws one reply and keeps both devices connected", { timeout: 10000 }, async t => {
  const { connect, jobs } = browser();
  const [first, second] = [await attach(t, connect), await attach(t, connect)];
  const one = await watch(t, first, "one"), two = await watch(t, first, "two"), other = await watch(t, second, "one");
  const gate = Promise.withResolvers(), reading = Promise.withResolvers(), deliver = second.channel.onbinary;
  second.channel.onbinary = async (...args) => {
    reading.resolve();
    await gate.promise;
    return deliver(...args);
  };
  await other.command(1);
  await until(() => jobs.length === 1);
  // Keep the reply larger than a full Browser receive window.
  jobs[0].finish(randomBytes(1024 * 1024));
  await reading.promise;
  await one.viewer.change({ take: true, private: true, epoch: one.epoch });
  const mine = await one.viewer.read();
  assert.deepEqual([mine.controller, mine.private], ["you", true]);
  gate.resolve();
  let control;
  do {
    control = await other.viewer.read(undefined, true);
    assert.notEqual(control?.type, "frame", "Pixels from before the private session.");
    assert.notEqual(control?.type, "closed", "The control change closed the channel.");
  } while (control?.type !== "control");
  assert.deepEqual([control.controller, control.private], ["another-viewer", true]);
  await assert.rejects(other.command(2, "attach", control.epoch), { status: 403 });
  // Input from before the change never reaches Firefox.
  await one.command(3, "point");
  await two.command(4);
  await until(() => jobs.length === 2);
  assert.equal(jobs[1].q.command.n, 4);
  jobs[1].finish();
  assert.deepEqual((await reply(two.viewer)).bytes, image);
  assert.ok(first.channel.active && second.channel.active);
  assert.equal((await second.client.call({ op: "catalog" })).meta.tabs[0].title, null);
});

// A dropped channel must reopen the page by itself and never repeat a click whose result was lost.
test("a viewer reopens on the next channel without replaying input", { timeout: 10000 }, async t => {
  const { connect, jobs, saved } = browser();
  const tab = { kind: "preview", tabId: "one", remoteBrowser: descriptor("one") };
  const row = { id: "thread", tabs: [tab] };
  const host = { environmentId: "work", ready: true, generation: 1, controller: new AbortController(), projects: [],
    browserOperator: "agent", threads: new Map([[row.id, row]]),
    config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  let state, projection = { thread: row };
  const app = workspace({ hosts: new Map([["work", host]]), native: true,
    emit(type, payload) { if (type === "view") state = payload.update.state; },
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => projection }) });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "work", threadId: "thread", threadTab: tab });
  const call = (method, params) => app.call("view", method, params);
  const service = await attach(t, connect);
  app.setBrowserHost(operator, service);
  const old = await call("threadMediaOpen", { threadId: "thread", tab });
  const { epoch: before } = await call("threadMediaRead", { id: old.id });
  assert.deepEqual(await call("threadMediaControl", { id: old.id, change: { take: true, private: true, epoch: before } }), { changed: true });
  const { epoch } = await call("threadMediaRead", { id: old.id });
  const send = (id, op) => call("threadMediaSend", { id: old.id, data: { type: "gecko", epoch, id, command: { op, n: id } } });
  await send(1, "attach");
  await until(() => jobs.length === 1);
  // The native tab must stay mounted while the work host reconnects, including its initial snapshot.
  const visible = () => {
    assert.equal(state.inspectable, true);
    assert.equal(state.offline, false);
    assert.deepEqual(state.threadTabs, [tab]);
  };
  host.ready = false;
  host.controller.abort();
  app.changed(host, []);
  visible();
  jobs[0].finish();
  assert.equal((await call("threadMediaRead", { id: old.id })).type, "frame");
  Object.assign(host, { ready: true, generation: 2, controller: new AbortController() });
  projection = undefined;
  app.changed(host, []);
  visible();
  await send(2, "point");
  await until(() => jobs.length === 2);
  host.ready = false;
  app.changed(host, []);
  visible();
  service.channel.close();
  app.setBrowserHost(operator, null, service.route.id);
  assert.deepEqual(await call("threadMediaRead", { id: old.id }), { type: "closed", code: 1012 });
  await call("threadMediaClose", { id: old.id });
  await assert.rejects(call("threadMediaOpen", { threadId: "thread", tab: { ...tab, tabId: "two" } }));
  // A route that comes back after the first-open timeout must still wake the original view.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reopening = call("threadMediaOpen", { threadId: "thread", tab });
  app.setBrowserHost(operator, null, "older-route", true);
  await setImmediate();
  t.mock.timers.tick(22000);
  t.mock.timers.reset();
  const replacement = await attach(t, connect, service.device);
  app.setBrowserHost(operator, replacement);
  const next = await reopening;
  jobs[1].finish();
  const control = await call("threadMediaRead", { id: next.id });
  assert.deepEqual([control.controller, control.epoch, control.private], ["you", epoch, true]);
  host.ready = true;
  projection = { thread: row };
  host.threadTabs = { pending: true };
  row.tabs = undefined;
  app.changed(host, []);
  visible();
  row.tabs = [tab];
  host.threadTabs.pending = false;
  app.changed(host, []);
  visible();
  await delay(20);
  assert.equal(jobs.length, 2);
  // An expired page comes back as a new tab. The old row stays until that tab is confirmed.
  const again = { ...tab, tabId: "again", remoteBrowser: descriptor("again") }, closed = [];
  host.client = { async rpc(method, { tabId }) { closed.push([method, tabId]); row.tabs = [again]; } };
  row.tabs = [{ ...tab, remoteBrowserState: "expired" }];
  const reopen = () => call("threadSessionReopen", { threadId: "thread", tab });
  await assert.rejects(reopen(), { status: 404 });
  assert.deepEqual(closed, []);
  saved.add("one");
  assert.deepEqual(await reopen(), { tab: again });
  assert.deepEqual(closed, [["preview.close", "one"]]);
  row.tabs = [tab];
  // Withdrawal ends a pending redial only for the matching route.
  app.setBrowserHost(operator, null, replacement.route.id);
  const withdrawn = assert.rejects(call("threadMediaOpen", { threadId: "thread", tab }), { status: 403 });
  app.setBrowserHost(operator, null, replacement.route.id, true);
  await withdrawn;
  host.denied = true;
  app.changed(host, []);
  assert.equal(state, undefined);
  await assert.rejects(call("threadMediaRead", { id: next.id }));
});

// The host cannot see what Browser told a web page. The page's word alone must not close a live tab.
test("a web page reopens an expired tab but cannot close a live one through its host", { timeout: 10000 }, async t => {
  const tab = { kind: "preview", tabId: "one", remoteBrowser: descriptor("one") };
  const again = { ...tab, tabId: "again", remoteBrowser: descriptor("again") };
  const row = { id: "thread", tabs: [tab, again] }, calls = [];
  const host = { environmentId: "work", ready: true, generation: 1, controller: new AbortController(), projects: [],
    browserOperator: "agent", threads: new Map([[row.id, row]]), client: { async rpc(method) { calls.push(method); } },
    config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  const app = workspace({ hosts: new Map([["work", host]]), emit() {},
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => ({ thread: row }) }) });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "work", threadId: "thread" });
  const reopen = (reopened = "again") => app.call("view", "threadSessionReopen", { threadId: "thread", tab, reopened });
  assert.deepEqual(await reopen(), { tab: again });
  assert.ok(!calls.includes("preview.close"));
  await assert.rejects(app.call("view", "threadSessionClose", { threadId: "thread", tab }), { status: 403 });
  row.tabs = [{ ...tab, remoteBrowserState: "expired" }, again];
  // Without a new tab the expired one stays, with its offer to open it again.
  await reopen("one");
  row.tabs.push({ kind: "preview", tabId: "local" });
  await reopen("local");
  assert.ok(!calls.includes("preview.close"));
  await reopen();
  assert.equal(calls.at(-1), "preview.close");
});

// Losing the control connection while a tab opens must not block every later try.
test("a web page dials Browser again after a failed start", { timeout: 10000 }, async t => {
  let dials = 0;
  const pages = browserTabs(() => { dials++; throw new Error("No control connection."); });
  t.after(() => pages.close());
  const open = () => pages.open({ id: "route", token: "token" }, descriptor("one"), { environmentId: "work" });
  await assert.rejects(open(), /No control connection/);
  await assert.rejects(open(), /No control connection/);
  assert.equal(dials, 2);
});

// Parts of a file must reach the worker in order, and a click must not wait behind them.
// Tabs of one web session must not end each other, and no session may maintain Browser for everyone.
test("web tabs keep their own channels and a session cannot update or restart Browser", { timeout: 10000 }, async t => {
  for (const views of [true, undefined]) {
    const { connect, jobs, tabs, ended } = browser({ views }, async () => ({ accepted: true }));
    const device = random(), desktop = await attach(t, connect);
    const pages = [await attach(t, connect, device, "owner", "web"), await attach(t, connect, device, "owner", "web")];
    const [first, second] = [await watch(t, pages[0], "one"), await watch(t, pages[1], "one")];
    await first.viewer.change({ take: true, private: true, epoch: first.epoch });
    assert.deepEqual([tabs[0].owner, tabs[0].private], [device, true]);
    await second.viewer.read();
    await second.command(1, "attach", 2);
    await until(() => jobs.length === 1);
    assert.equal(jobs[0].q.as.peer, device);
    assert.equal(!!jobs[0].q.as.view, !!views);
    for (const op of ["status", "update", "restart"]) {
      const request = { op, tabSet: "a".repeat(64) };
      assert.equal((await pages[0].client.call(request)).meta.refused, "request");
      assert.equal((await desktop.client.call(request)).meta.accepted, true);
    }
    pages[0].channel.close();
    await until(() => pages[0].signal.aborted);
    assert.ok(pages[1].channel.active && !second.viewer.terminal);
    assert.equal(ended.length, views ? 1 : 0);
    assert.deepEqual([tabs[0].owner, tabs[0].private], [device, true]);
    pages[1].channel.close();
    await until(() => ended.length === (views ? 2 : 1));
    assert.notEqual(ended.at(-1).view, jobs[0].q.as.view ? undefined : "");
    // A phone holds one channel at a time, like a desktop.
    const phone = await attach(t, connect, random(), "owner", "mobile");
    await attach(t, connect, phone.device, "owner", "mobile");
    await until(() => phone.signal.aborted);
  }
  // The mark on the channel and the sealed assignment have to agree.
  const { connect } = browser();
  for (const [web, assignment] of [[true, {}], [undefined, { session: "web" }], [true, { session: "mobile" }],
    [true, { session: "web", scope: "executor" }], [undefined, { session: "desktop" }]]) {
    let closed = false;
    const route = { id: "r", side: "host", service: "browser", host: operator, device: "d", web,
      browser: { host: operator, device: "d", route: "r", scope: "owner", placement: "open", generation: 1, ...assignment } };
    connect(route, { active: true, close() { closed = true; } }, () => true);
    assert.ok(closed);
  }
});

test("file contents arrive in order beside other input", { timeout: 10000 }, async t => {
  const { connect, jobs } = browser();
  const service = await attach(t, connect);
  assert.equal(service.info.uploads, true);
  const { meta } = await service.client.call({ op: "control", tab: "one", worker: "boot", generation: 1, controller: "owner" });
  const epoch = meta.record.generation;
  const viewer = await remoteViewer(service, descriptor("one"), "work", new AbortController().signal);
  t.after(() => viewer.close());
  // The last part is short, so it could overtake the end of the one before it.
  const parts = [65536, 65536, 65536, 900].map(size => randomBytes(size));
  for (const [i, part] of parts.entries()) {
    await viewer.send({ type: "gecko", epoch, id: i + 1, base64: part.toString("base64"),
      command: { op: "upload", step: "data", upload: "u", file: 0, offset: i * 65536 } });
  }
  await viewer.send({ type: "gecko", epoch, id: 5, command: { op: "point", n: 5 } });
  await until(() => jobs.length === 5);
  assert.notEqual(jobs.at(-1).q.command.op, "point");
  const data = jobs.map(job => job.q.command).filter(command => command.op === "upload");
  assert.deepEqual(data.map(command => command.offset), [0, 65536, 131072, 196608]);
  assert.deepEqual(data.map(command => Buffer.from(command.data, "base64")), parts);
  for (const job of jobs) job.finish(Buffer.alloc(0));
});

// One device's slow pages must not make the broker drop every device while Firefox is still working.
// A password or a signed answer goes from the window to the worker once. The page showing the tab must never receive it.
test("a sign-in passes beside the viewer and ends with its control", { timeout: 10000 }, async t => {
  const { connect, jobs } = browser();
  const service = await attach(t, connect);
  const { meta } = await service.client.call({ op: "control", tab: "one", worker: "boot", generation: 1, controller: "owner", private: true });
  const { viewer, epoch } = await watch(t, service, "one");
  assert.equal(epoch, meta.record.generation);
  const values = [{ id: 3, text: "secret" }];
  const sent = viewer.signIn(epoch, { op: "login", rev: 1, values, submit: true });
  await until(() => jobs.length === 1);
  assert.deepEqual(jobs[0].q.command, { op: "login", rev: 1, values, submit: true, loginEditor: "codepoints" });
  assert.equal(jobs[0].q.as.role, "owner");
  jobs[0].finish();
  assert.deepEqual(await sent, { refused: undefined });
  await assert.rejects(viewer.signIn(epoch - 1, { op: "passkey", id: 1, error: "NotAllowedError" }), /changed/);
  assert.equal(jobs.length, 1);
});

// An agent may name the field it needs help with. Only the person in control can be led there.
test("an agent keeps a field and only the owner in control reveals it", { timeout: 10000 }, async t => {
  const { connect, jobs } = browser({ keptFields: true });
  const agent = await attach(t, connect, random(), "executor");
  assert.equal(agent.info.keptFields, true);
  const scope = { environment: "work", thread: "thread", run: "active" };
  const { meta } = await agent.client.call({ op: "run", ...scope });
  const ask = command => agent.client.call({ op: "command", ...scope, execution: meta.generation,
    worker: "boot", tab: "one", generation: 1, command });
  assert.equal((await ask({ op: "reveal", kept: "field" })).meta.refused, "request");
  const keeping = ask({ op: "keep", kind: "code" });
  await until(() => jobs.length === 1);
  assert.equal(jobs[0].q.as.role, "executor");
  jobs[0].resolve({ meta: { kept: "field", origin: "https://shop.example" } });
  assert.deepEqual((({ kept, origin }) => ({ kept, origin }))((await keeping).meta), { kept: "field", origin: "https://shop.example" });

  const service = await attach(t, connect);
  assert.equal(service.info.keptFields, true);
  const viewer = await remoteViewer(service, descriptor("one"), "work", new AbortController().signal);
  t.after(() => viewer.close());
  const watching = await viewer.read();
  assert.equal(watching.keptFields, undefined);
  const reveal = epoch => viewer.send({ type: "gecko", epoch, id: 1, command: { op: "reveal", kept: "field" } });
  await assert.rejects(reveal(watching.epoch), { status: 403 });
  await viewer.change({ take: true, private: true, epoch: watching.epoch });
  const mine = await viewer.read();
  assert.deepEqual([mine.controller, mine.private, mine.keptFields, mine.released], ["you", true, true, undefined]);
  await reveal(mine.epoch);
  await until(() => jobs.length === 2);
  assert.deepEqual([jobs[1].q.as.role, jobs[1].q.command], ["owner", { op: "reveal", kept: "field" }]);
  jobs[1].resolve({ meta: { found: true, target: 4, box: [0, 0, 1, 1] }, bytes: image });
  assert.equal((await reply(viewer)).meta.found, true);
  assert.equal((await service.client.call({ op: "command", worker: "boot", tab: "one", generation: mine.epoch,
    command: { op: "keep", kind: "code" } })).meta.refused, "request");

});

// Seszat asks for help without a field when this refusal arrives, so an older worker must never see the command.
test("a worker that cannot keep fields is never asked to", { timeout: 10000 }, async t => {
  for (const features of [{}, { keptFields: "yes" }]) {
    const { connect, jobs } = browser(features);
    const agent = await attach(t, connect, random(), "executor"), service = await attach(t, connect);
    assert.deepEqual([agent.info.keptFields, service.info.keptFields], [undefined, undefined]);
    const scope = { environment: "work", thread: "thread", run: "active" };
    const { meta } = await agent.client.call({ op: "run", ...scope });
    const target = { op: "command", worker: "boot", tab: "one" };
    for (const command of [{ op: "keep", kind: "code" }, { op: "keep", id: 1, rev: 1, y: 0 }]) {
      const reply = await agent.client.call({ ...target, ...scope, execution: meta.generation, generation: 1, command });
      assert.equal(reply.meta.refused, "request");
    }
    const { meta: { record } } = await service.client.call({ op: "control", worker: "boot", tab: "one", generation: 1, controller: "owner" });
    const reply = await service.client.call({ ...target, generation: record.generation, command: { op: "reveal", kept: "field" } });
    assert.equal(reply.meta.refused, "request");
    assert.equal(jobs.length, 0);
  }
});

// Two windows can show one page. A button pressed for what this one shows must not act on what the other one just did.
test("taking and handing back act only on the control period on screen", { timeout: 10000 }, async t => {
  const { connect, tabs } = browser();
  const service = await attach(t, connect), other = await attach(t, connect);
  const viewer = await remoteViewer(service, descriptor("one"), "work", new AbortController().signal);
  t.after(() => viewer.close());
  const control = ({ client }, more) => client.call({ op: "control", tab: "one", worker: "boot", generation: tabs[0].generation, ...more });
  const { epoch } = await viewer.read();
  assert.deepEqual(await viewer.change({ take: true, epoch }), { changed: true });
  const shared = tabs[0].generation;
  // Another window of this device makes the page private. Handing back what is on screen would show it to the agent.
  await control(service, { controller: "owner", private: true });
  for (const change of [{ take: false, epoch: shared }, { take: true, epoch: shared }, { take: false }]) {
    const record = structuredClone(tabs[0]);
    assert.deepEqual(await viewer.change(change), { changed: false });
    assert.deepEqual(tabs[0], record);
  }
  assert.deepEqual(await viewer.change({ take: false, epoch: tabs[0].generation }), { changed: true });
  assert.equal(tabs[0].controller, "executor");
  // Another device that takes the page has not handed it back, nor has its own hand-back come from here.
  assert.deepEqual(await viewer.change({ take: true, epoch: tabs[0].generation }), { changed: true });
  const mine = tabs[0].generation;
  await control(other, { controller: "owner" });
  await control(other, { controller: "executor" });
  assert.deepEqual(await viewer.change({ take: false, epoch: mine }), { changed: false });
});

// Seszat answers the agent's question from the tab's record, also when the person's view is long gone.
test("a hand-back names the request it answers, and only where Browser can keep it", { timeout: 10000 }, async t => {
  for (const returns of [true, undefined, "yes"]) {
    const { connect, tabs, controls } = browser({ returns });
    const agent = await attach(t, connect, random(), "executor"), service = await attach(t, connect);
    assert.deepEqual([agent.info.returns, service.info.returns], [undefined, returns === true ? true : undefined]);
    const { viewer, epoch } = await watch(t, service, "one");
    await viewer.change({ take: true, epoch, request: "page:1" });
    const control = await viewer.read();
    assert.equal(control.returned, returns === true ? null : undefined);
    const target = { op: "control", worker: "boot", tab: "one", generation: control.epoch };
    for (const more of [{ controller: "executor", request: "x".repeat(129) }, { controller: "executor", request: 7 },
      { controller: "executor", request: "" }, { controller: "owner", request: "page:1" }])
      assert.equal((await service.client.call({ ...target, ...more })).meta.refused, "request");
    assert.equal(tabs[0].controller, "owner");
    // An older Browser gets the page back without it, and the person confirms in the conversation.
    assert.deepEqual(await viewer.change({ take: false, epoch: control.epoch, request: "page:1" }), { changed: true });
    assert.deepEqual(controls.map(q => [q.controller, q.request]), [["owner", undefined], ["executor", returns === true ? "page:1" : undefined]]);
    // Every window hears which request that was, also after somebody takes the page again.
    const { viewer: later } = await watch(t, await attach(t, connect), "one");
    assert.deepEqual(await later.change({ take: true, epoch: tabs[0].generation }), { changed: true });
    let next;
    do next = await later.read(); while (next?.controller !== "you");
    assert.equal(next.returned, returns === true ? "page:1" : undefined);
  }
});

// The web page loads this file only when it first shows a tab, so its view can come from before an update. Its message
// can have waited behind others and does not say what the person had on screen.
test("a view from before an update ends only a private period it started itself", { timeout: 10000 }, async t => {
  const { connect, tabs } = browser({ keptSignIns: true });
  const service = await attach(t, connect);
  const { viewer } = await watch(t, service, "one");
  const elsewhere = more => service.client.call({ op: "control", tab: "one", worker: "boot", generation: tabs[0].generation, controller: "owner", ...more });
  const shown = async () => { for (;;) if ((await viewer.read())?.epoch === tabs[0].generation) return; };
  const release = () => viewer.send({ type: "releaseControl" });
  await viewer.send({ type: "takeControl" });
  await release();
  assert.equal(tabs[0].controller, "executor");
  // Another window goes private. This view hears of it before its older release leaves.
  await viewer.send({ type: "takeControl" });
  await elsewhere({ private: true });
  await shown();
  const record = structuredClone(tabs[0]);
  await assert.rejects(release(), { status: 409 });
  assert.deepEqual(tabs[0], record);
  await elsewhere({ controller: "executor" });
  await shown();
  // Its own one can also have moved on by staying signed in.
  for (const stay of [false, true]) {
    await viewer.send({ type: "takeControl", private: true });
    const { generation } = tabs[0];
    if (stay) await viewer.send({ type: "stay" });
    assert.deepEqual([tabs[0].private, tabs[0].generation], [true, generation + (stay ? 1 : 0)]);
    await release();
    assert.equal(tabs[0].controller, "executor");
  }
  await viewer.send({ type: "takeControl", private: true });
  await elsewhere({ private: true });
  await shown();
  await assert.rejects(release(), { status: 409 });
});

// The viewer still settles while Browser refuses the sign-in, so its refusal comes before the hand-back.
test("a sign-in refused while the page goes back keeps the page once", { timeout: 10000 }, async t => {
  const { connect, jobs, tabs } = browser();
  const { viewer, epoch } = await watch(t, await attach(t, connect), "one");
  await viewer.change({ take: true, epoch });
  const { generation } = tabs[0], at = Date.now();
  const refuse = async () => {
    const { length } = jobs, sent = viewer.signIn(generation, { op: "login", rev: 1, values: [], submit: true });
    await until(() => jobs.length > length);
    jobs.at(-1).resolve({ meta: { refused: "stale" }, bytes: Buffer.alloc(0) });
    await sent;
    await delay(1);
  };
  const back = waited => viewer.change({ take: false, epoch: generation, waited });
  await refuse();
  t.mock.method(Date, "now", () => at + 10_000);
  assert.deepEqual(await back(11_000), { changed: false, unsent: true });
  await refuse();
  // By now the person has read about that one and signed in another way.
  t.mock.method(Date, "now", () => at + 20_000);
  assert.deepEqual(await back(500), { changed: true });
});

// The worker drops what still waits when the page changes hands. The viewer cannot know about a sign-in that passed beside it.
test("a page goes back only after a sign-in from this computer was answered", { timeout: 10000 }, async t => {
  const login = (viewer, epoch) => viewer.signIn(epoch, { op: "login", rev: 1, values: [], submit: true });
  const cancel = (viewer, epoch) => viewer.send({ type: "gecko", epoch, id: 1, command: { op: "passkey", id: 1, error: "NotAllowedError" } });
  for (const answer of [login, cancel]) for (const refused of [undefined, "stale"]) {
    const { connect, jobs, tabs } = browser();
    const { viewer, epoch } = await watch(t, await attach(t, connect), "one");
    await viewer.change({ take: true, epoch });
    const { generation } = tabs[0];
    const sent = answer(viewer, generation);
    await until(() => jobs.length === 1);
    const back = viewer.change({ take: false, epoch: generation });
    await delay(20);
    assert.equal(tabs[0].controller, "owner");
    jobs[0].resolve({ meta: refused ? { refused } : { record: { ...tabs[0] } }, bytes: Buffer.alloc(0) });
    await sent;
    assert.deepEqual(await back, refused ? { changed: false, unsent: true } : { changed: true });
    assert.equal(tabs[0].controller, refused ? "owner" : "executor");
    // The person looks at it and hands it back again.
    if (refused) assert.deepEqual(await viewer.change({ take: false, epoch: generation }), { changed: true });
  }
  // A view that closes while it waits keeps the page.
  const { connect, jobs, tabs } = browser();
  const { viewer, epoch } = await watch(t, await attach(t, connect), "one");
  await viewer.change({ take: true, epoch });
  const { generation } = tabs[0];
  void login(viewer, generation);
  await until(() => jobs.length === 1);
  const back = viewer.change({ take: false, epoch: generation });
  viewer.close();
  jobs[0].finish();
  assert.deepEqual(await back, { changed: false, unsent: true });
  assert.equal(tabs[0].generation, generation);
});

// The person often puts the phone away or closes the tab right after Hand back.
test("a hand-back is answered after its viewer has closed", { timeout: 10000 }, async t => {
  const tab = { kind: "preview", tabId: "one", remoteBrowser: descriptor("one") }, asked = [];
  let handler, latest, seen;
  async function desktop(connect, gate) {
    const service = await attach(t, connect), { client } = service;
    service.client = { ...client, async call(body, ...rest) {
      const result = await client.call(body, ...rest);
      if (body.controller !== "executor") return result;
      // Another window of this device can have the page again before the reply arrives.
      await client.call({ op: "control", tab: "one", worker: "boot", generation: result.meta.record.generation, controller: "owner" });
      await gate;
      return result;
    } };
    const projection = { thread: { id: "thread" }, messages: [], runs: [], subagents: [], visibleTurnItems: [], turnItems: [], runtimeRequests: [] };
    const work = { async rpc(method, params) { asked.push([method, params]); throw new Error("Offline"); } };
    const host = { environmentId: "work", client: work, ready: true, controller: new AbortController(), projects: [], browserOperator: "agent",
      config: { environment: { capabilities: {} }, providers: [], settings: {} }, threads: new Map([["thread", { id: "thread", tabs: [tab] }]]) };
    const app = workspace({ hosts: new Map([["work", host]]), native: async () => {}, emit(type, { update }) { if (type === "view" && update.state) latest = update.state; },
      followThread: (_, threadId, focus, handle) => (handler = { handle }) && ({ threadId, stop() {}, projection: () => projection }) });
    t.after(() => app.dispose());
    await app.open({ id: "view", environmentId: "work", threadId: "thread", threadTab: tab });
    // The question is in a view of its own, which hears from Browser through its state.
    await app.open({ id: "question", environmentId: "work", threadId: "thread" });
    handler.handle({ requests: [{ id: "page:1", page: { tabId: "one", remoteBrowser: tab.remoteBrowser } }], messages: [], modelSelection: {} });
    seen = () => latest.pageRecords.map(({ remote, holder }) => [remote.tab, holder.controller, holder.returned]);
    app.setBrowserHost(operator, service);
    const { id } = await app.call("view", "threadMediaOpen", { threadId: "thread", tab });
    return (method, change) => app.call("view", method, { id, change });
  }
  async function web(connect) {
    let route, channel;
    await attach(t, connect, random(), "owner", "web", dialed => { ({ route, channel } = dialed); });
    const pages = browserTabs((_, handlers) => { queueMicrotask(() => handlers.onopen(channel)); return channel; });
    t.after(() => pages.close());
    const { id } = await pages.open(route, tab.remoteBrowser, { environmentId: "work" });
    return (method, change) => pages.call(method, { id, change });
  }
  for (const open of [desktop, web]) {
    const { connect, tabs } = browser({ returns: true }), gate = Promise.withResolvers();
    const call = await open(connect, gate.promise);
    assert.deepEqual(await call("threadMediaControl", { take: true, epoch: 1 }), { changed: true });
    const epoch = tabs[0].generation, back = call("threadMediaControl", { take: false, epoch, request: "page:1" });
    await until(() => tabs[0].generation > epoch);
    await call("threadMediaClose");
    gate.resolve();
    assert.deepEqual(await back, { changed: true });
    // Whoever has the page by now, Browser's record says that this request's page went back.
    if (open === desktop) await until(() => JSON.stringify(seen()) === '[["one","you","page:1"]]');
    // The desktop asks the work host for the tabs once, so that Seszat looks at Browser now. The answer does not matter.
    await delay(5);
    assert.deepEqual(asked.splice(0), open === desktop ? [["preview.list", { threadId: "thread" }]] : []);
  }
});

// A sign-in window must appear by itself, and closing itself must lead back instead of reporting a lost tab.
test("a view follows a window its page opens and returns when it closes", { timeout: 10000 }, async t => {
  const { connect, jobs, tabs, closed } = browser();
  const service = await attach(t, connect);
  await service.client.call({ op: "control", tab: "one", worker: "boot", generation: 1, controller: "owner" });
  const { viewer, command } = await watch(t, service, "one");
  const popup = { ...tabs[0], tab: "popup", opener: "one", front: true };
  await command(1);
  await until(() => jobs.length === 1);
  tabs.push(popup);
  jobs[0].resolve({ meta: { opened: true } });
  let message;
  do message = await viewer.read(undefined, true); while (message?.type !== "opened");
  assert.deepEqual(message, { type: "opened", tabId: "popup", front: true });

  const child = await watch(t, service, "popup");
  tabs.splice(tabs.indexOf(popup), 1);
  closed.push(popup);
  await child.command(1);
  await until(() => jobs.length === 2);
  jobs[1].resolve({ meta: { refused: "expired", opened: true } });
  do message = await child.viewer.read(undefined, true); while (message?.type !== "closed");
  assert.deepEqual(message, { type: "closed", code: 4405, opener: "one" });
});

test("only a worker that stops replying is disconnected", { timeout: 10000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "browser-worker-"));
  const ids = [];
  let socket;
  const server = createServer(peer => {
    socket = peer;
    peer.on("error", () => {});
    peer.on("data", data => {
      for (const line of data.toString().trim().split("\n")) {
        const { id, op } = JSON.parse(line);
        if (op === "hello") peer.write(packet({ id, protocol: 1, worker: "boot", lastId: 0 }));
        else ids.push(id);
      }
    });
  });
  t.after(async () => { socket?.destroy(); server.close(); await rm(home, { recursive: true, force: true }); });
  server.listen(join(home, "s"));
  await once(server, "listening");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let lost = false;
  const worker = await connectWorker(join(home, "s"), () => { lost = true; });
  const settle = async check => { for (let i = 0; i < 5000 && !check(); i++) await setImmediate(); assert.ok(check()); };
  const calls = [1, 2, 3].map(() => worker.call({ op: "command" }));
  await settle(() => ids.length === 3);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(25000);
    socket.write(packet({ id: ids[i], n: i }));
    assert.equal((await calls[i]).meta.n, i);
  }
  assert.equal(lost, false);
  const failed = assert.rejects(calls[2], /Worker disconnected/);
  t.mock.timers.tick(40000);
  await failed;
  assert.equal(lost, true);
});

// Background reconnects must not overwrite Browser locale, opening a viewer must apply the active desktop's values, and old workers must keep working.
test("owner locale sync seeds once, updates on viewer open and skips old workers", { timeout: 10000 }, async t => {
  let settings = { scope: "thread", revision: 0, languages: [], timeZone: null };
  const writes = [];
  const connect = browserBroker({ id: "boot", hello: { settings }, async call(q) {
    if (q.op === "catalog") return { meta: { catalog: { revision: 1, tabs: [] } } };
    if (q.op === "settings") {
      assert.equal(q.as.role, "owner");
      writes.push(q);
      if (q.revision !== settings.revision) return { meta: { refused: "stale", settings: { ...settings } } };
      settings = {
        scope: q.scope ?? settings.scope,
        revision: settings.revision + 1,
        languages: q.languages ?? settings.languages,
        timeZone: q.timeZone !== undefined ? q.timeZone : settings.timeZone,
      };
      return { meta: { outcome: "done", settings: { ...settings } } };
    }
    return { meta: {} };
  } });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const first = await attach(t, connect, "desktop-a");
  const second = await attach(t, connect, "desktop-b");
  // Connect seeds when unset, and omits languages when the browser supplied none.
  const seeded = await syncBrowserLocale(first, undefined);
  assert.deepEqual(seeded, { scope: "thread", revision: 1, languages: [], timeZone: zone });
  assert.equal("languages" in writes.at(-1), false);
  // A second device connecting in the background must not overwrite.
  assert.deepEqual(await syncBrowserLocale(second, ["pl", "en-US", "en"]), seeded);
  assert.equal(writes.length, 1);
  // Opening a viewer on the active desktop updates languages when they differ.
  const active = await syncBrowserLocale(second, ["en-US", "en", "pl"], true);
  assert.deepEqual(active, { scope: "thread", revision: 2, languages: ["en-US", "en", "pl"], timeZone: zone });
  assert.deepEqual(writes.at(-1).languages, ["en-US", "en", "pl"]);

  let legacyCalls = 0;
  const legacyConnect = browserBroker({ id: "legacy", hello: { settings: { scope: "thread", revision: 0 } }, async call(q) {
    if (q.op === "catalog") return { meta: { catalog: { revision: 1, tabs: [] } } };
    legacyCalls++;
    return { meta: { refused: "request" } };
  } });
  const legacy = await attach(t, legacyConnect, "desktop-a");
  assert.equal(await syncBrowserLocale(legacy, ["pl", "en-US", "en"], true), null);
  assert.equal(legacyCalls, 0);
});

// The person decides to stay signed in on the very page a helper asked about. It loads again in another container, still
// private and theirs, and only a hand-back of what they see now may give it to the agent.
test("staying signed in keeps a requested page with the person until they hand it back", { timeout: 10000 }, async t => {
  const { connect, jobs, tabs } = browser({ keptFields: true, keptSignIns: true });
  const service = await attach(t, connect);
  const { viewer, epoch } = await watch(t, service, "one");
  assert.deepEqual(await viewer.change({ take: true, private: true, epoch }), { changed: true });
  const before = await viewer.read();
  await viewer.send({ type: "stay" });
  const after = await viewer.read();
  assert.deepEqual([after.controller, after.private, after.loginScope, after.keptFields], ["you", true, "shared", true]);
  assert.ok(after.epoch > before.epoch);
  const reveal = (id, epoch) => viewer.send({ type: "gecko", epoch, id, command: { op: "reveal", kept: "field" } });
  await reveal(1, before.epoch);
  await reveal(2, after.epoch);
  await until(() => jobs.length);
  assert.deepEqual(jobs.map(({ q }) => [q.tab, q.generation, q.command.kept]), [["one", after.epoch, "field"]]);
  jobs[0].resolve({ meta: { found: true, record: { ...tabs[0] } }, bytes: Buffer.alloc(0) });
  assert.deepEqual(await viewer.change({ take: false, epoch: before.epoch }), { changed: false });
  assert.deepEqual([tabs[0].controller, tabs[0].private], ["owner", true]);
  assert.deepEqual(await viewer.change({ take: false, epoch: after.epoch }), { changed: true });
  assert.deepEqual([tabs[0].tab, tabs[0].controller, tabs[0].partition], ["one", "executor", "shared"]);
});

// An agent must never keep, list or clear sign-ins, an older worker must not be asked, and the person's choice must keep the tab private and in their hands.
test("kept sign-ins belong to the owner and need a worker that offers them", { timeout: 10000 }, async t => {
  function fixture(keptSignIns) {
    const sent = [], settings = { scope: "thread", revision: 0 };
    const tab = { tab: "one", environment: "work", thread: "thread", peer: "agent", version: 1, generation: 1,
      partition: "thread", controller: "executor", owner: null, private: false };
    const connect = browserBroker({ id: "boot", hello: { settings, ...(keptSignIns && { keptSignIns }) }, async call(q) {
      sent.push(q.op);
      if (q.op === "catalog") return { meta: { catalog: { revision: 1, tabs: [{ ...tab }] } } };
      if (q.op === "control") Object.assign(tab, { controller: "owner", owner: q.as.peer, private: q.private, generation: 2, version: 2 });
      if (q.op === "settings") {
        settings.scope = q.scope;
        return { meta: { settings: { ...settings, revision: ++settings.revision } } };
      }
      if (q.op === "stay") {
        Object.assign(tab, { partition: "shared", generation: 3, version: 3 });
        return { meta: { record: { ...tab }, settings: { scope: "shared", revision: 1 } } };
      }
      return { meta: q.op === "control" ? { record: { ...tab } } : { sites: ["example.org"] } };
    } });
    return { connect, sent, settings };
  }
  const ops = ["stay", "signins", "signout", "signoutall"];
  const admin = (service, method, args) => {
    const app = workspace({ hosts: new Map(), native: true, emit() {} });
    app.setBrowserHost(operator, service);
    return app.browserAdmin(method, { host: operator, routeId: service.route.id, ...args });
  };
  for (const [offered, scope] of [[false, "owner"], [true, "executor"]]) {
    const { connect, sent, settings } = fixture(offered);
    const service = await attach(t, connect, random(), scope);
    assert.equal(service.info.keptSignIns, undefined);
    for (const op of ops) {
      const { meta } = await service.client.call({ op, environment: "work", thread: "thread", tab: "one", worker: "boot", generation: 1, site: "example.org" });
      assert.equal(meta.refused, "request");
    }
    if (scope === "owner") {
      assert.deepEqual(await admin(service, "browserSignIns"), { available: false, kept: false });
      // Logins shared before the update must not become impossible to stop sharing.
      settings.scope = "shared";
      assert.deepEqual(await admin(service, "browserSignIns"), { available: true, kept: true });
      assert.deepEqual(await admin(service, "browserKeepSignIns", { keep: false }), { available: false, kept: false });
      const { viewer, epoch } = await watch(t, service, "one");
      await viewer.change({ take: true, private: true, epoch });
      assert.equal((await viewer.read()).canStay, false);
      await assert.rejects(viewer.send({ type: "stay" }), { status: 403 });
    }
    assert.ok(!sent.some(op => ops.includes(op)));
  }

  const { connect, sent } = fixture(true);
  const service = await attach(t, connect);
  const { viewer, epoch } = await watch(t, service, "one");
  await assert.rejects(viewer.send({ type: "stay" }), { status: 403 });
  await viewer.change({ take: true, private: true, epoch });
  assert.equal((await viewer.read()).loginScope, "thread");
  await viewer.send({ type: "stay" });
  const { loginScope, newTabScope, controller, private: hidden } = await viewer.read();
  assert.deepEqual([loginScope, newTabScope, controller, hidden], ["shared", "shared", "you", true]);
  assert.deepEqual(await admin(service, "browserSignOut", { site: "example.org" }), { available: true, sites: ["example.org"], kept: true });
  assert.ok(sent.includes("signout"));
});

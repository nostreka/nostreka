// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { serveDevice } from "../build/seszat/web/channel.mjs";
import * as exchanges from "../build/seszat/web/page/exchange.js";

const wire = message => JSON.parse(JSON.stringify(message));
const archive = { source: "backup", environmentId: "Hermes", threadId: "pomidory" };

function importedHome(t) {
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home", tetOnly: true,
    hosts: [{ name: "Home", environmentId: "home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }] });
  t.after(() => home.close());
  const messages = Array.from({ length: 14 }, (_, i) => ({ id: "m" + i, role: i % 2 ? "assistant" : "user", author: "You",
    text: "Wpis " + i, createdAt: "2026-12-20T09:00:00Z",
    files: [1, 12].includes(i) ? [{ id: "f" + i, name: `zdjecie-${i}.png`, mime: "image/png", base64: "YQ==" }] : [] }));
  createLibrary(home.db).importConversation({ ...archive, title: "Pomidory", messages });
  const tet = { owner: "owner", homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; }
    catch (error) { return { status: error.status ?? 500, data: { error: error.message } }; }
  } };
  return { home, tet, live: () => JSON.parse(home.db.prepare("SELECT continuation FROM lib_threads WHERE info IS NOT NULL").get().continuation) };
}

function workHost(t) {
  const environmentId = "laptop", created = [], sent = [];
  const provider = { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: [{ slug: "example" }], supportedRuntimeModes: ["auto"] };
  const host = { environmentId, name: "Laptop", url: "http://127.0.0.1:1", ready: true, projects: [], threads: new Map(), controller: new AbortController(),
    config: { providers: [provider], settings: { defaultRuntimeMode: "auto", providerInstances: { codex: provider } },
      environment: { capabilities: {} } },
    fetch: async () => new Response(null, { status: 204 }),
    client: { httpBaseUrl: "http://127.0.0.1:1", getConfig: async () => host.config,
      rpc: async () => ({ attachmentId: "pending-" + randomUUID(), relativeUrl: "/api/attachments/upload/a.b" }),
      threads: {
        async create(input) {
          if (host.threads.has(input.threadId)) throw new Error("Thread ID taken");
          created.push(input);
          host.threads.set(input.threadId, { id: input.threadId });
        },
        get: async id => ({ thread: { id, runtimeMode: "auto", modelSelection: { instanceId: "codex", model: "example" } }, runs: [] }),
        async send(id, input) { sent.push([id, input]); },
        async readMessageContext({ threadId, messageId }) {
          const landed = created.some(c => c.initialMessage.messageId === messageId) || sent.some(([, m]) => m.messageId === messageId);
          if (!landed) throw Object.assign(new Error(), { _tag: "SeszatMessageNotFoundError" });
          return { thread: { id: threadId }, target: { role: "user", messageId } };
        },
      } } };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit() {}, pickedFile: file => file,
    followThread(_, threadId, focus, update) {
      queueMicrotask(() => update({ messages: [], requests: [], modelSelection: { instanceId: "codex", model: "example" } }));
      return { threadId, stop() {}, projection: () => null, older() {} };
    } });
  t.after(() => app.dispose());
  return { host, app, created, sent };
}

// Runs the portal itself against a real home and the shared conversation code of a work host.
async function openPortal(t, { tet, work }) {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const route = (service, mode) => ({ id: service, host: service, service, web: true, mode });
  const routes = [route("tet", "control"), route("host", "control")];
  const state = { loseAnswer: false, calls: [] };
  const { host, app } = work;
  const toHost = async (action, data) => {
    if (action === "navigation") return { environments: [{ environmentId: "laptop", name: "Laptop", ready: true }],
      threads: [...host.threads.values()].map(({ id }) => ({ environmentId: "laptop", threadId: id, title: "Nowy" })) };
    if (action === "open") {
      if (data.threadId && !host.threads.has(data.threadId)) throw Object.assign(new Error(), { status: 404 });
      const id = randomUUID();
      const view = await app.open({ ...data, id });
      return { id, version: 1, state: wire(view), navigation: await toHost("navigation"), revision: randomUUID() };
    }
    if (action === "close") return app.close(data.id);
    state.calls.push([data.method, data.params]);
    const files = data.params.files && await Promise.all(data.params.files.map(async ({ name, mime, file }) =>
      ({ name, mime, base64: Buffer.from(await file.arrayBuffer()).toString("base64") })));
    const value = await app.call(data.id, data.method, { ...data.params, ...(files && { files }) }, { operationId: data.operationId });
    if (data.method === "send" && state.loseAnswer) throw Object.assign(new Error("No confirmation received."), { status: 503 });
    return data.method === "send" ? { environmentId: "laptop", threadId: work.created[0].threadId } : wire(value ?? null);
  };
  function connectRoute({ service }, options) {
    const channel = { binary: true, active: true, relayOnly() {}, recordUse() {}, close() { channel.active = false; } };
    if (service === "host") channel.invoke = toHost;
    else {
      const server = { binary: true, sendBinary: (id, bytes) => browser.onbinary(id, bytes),
        async send(message) { browser.onmessage(wire(message)); } };
      const browser = { async send(message) { server.onmessage(wire(message)); }, sendBinary: (id, bytes) => server.onbinary(id, bytes) };
      serveDevice(server, "browser", { tet, web: true }, () => true);
      t.after(() => server.onclose());
      channel.invoke = exchanges.binaryExchange(browser);
    }
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function") + "\nconnectPortal",
    { ...exchanges, binaryExchange: channel => channel.invoke, connectRoute, attachControl: async () => ({ close() {}, subscribe() {} }),
      document: Object.assign(new EventTarget(), { hidden: false }), window, crypto, AbortController, AbortSignal, Blob,
      BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
      localStorage: { getItem() {} }, defaultHost: () => null, forgetDevice() {}, t: en => en, button() {},
      device: async () => ({ client: { id: "browser", unlocked: true, attach() {}, status: async () => ({}),
        routes: async () => routes.map(r => ({ ...r })) }, names: new Map([["host", "Laptop"]]) }) });
  const portal = connectPortal({ gate() {}, resetView() {}, guidanceChanged() {}, forget() {}, pause() {}, active: () => null,
    restore: () => ({}), modes: () => ({}), renderNav() {},
    async open() {} });
  await portal.start();
  while (!portal.navigation().environments.length || !portal.navigation().home) await delay(5);
  const openChat = async () => {
    const chat = { mode: "thread", originRef: archive, spaceId: "personal" };
    portal.target(chat);
    return (await portal.post("open", chat)).value;
  };
  const call = async (id, method, params, operationId) => (await portal.post("call", { id, method, params, operationId })).value;
  async function reply(id, text) {
    const operationId = randomUUID();
    const checkpoint = await call(id, "prepareSend", { operationId, method: "send" });
    return { checkpoint, send: () => call(id, "send", { text, files: [] }, operationId) };
  }
  return { openChat, call, reply, state };
}

// Catches a second thread for one imported chat, a first reply without its context and photos, and a lost answer sent twice.
test("a web reply continues an imported chat in one thread with its last messages", { timeout: 20_000 }, async t => {
  const { tet, live } = importedHome(t);
  const work = workHost(t);
  const { openChat, call, reply, state } = await openPortal(t, { tet, work });
  const first = await openChat(), second = await openChat();
  assert.equal(first.state.continuable, true);
  // Both tabs prepare before the thread exists. The later one keeps its text and joins the thread on the next try.
  const a = await reply(first.id, "Ile krzaków?"), b = await reply(second.id, "A pomidory?");
  await a.send();
  await assert.rejects(b.send());
  assert.equal(await call(second.id, "sendOutcome", b.checkpoint), null);
  await (await reply(second.id, "A pomidory?")).send();
  assert.equal(work.created.length, 1);
  const [{ threadId, initialMessage }] = work.created;
  assert.equal(threadId, live().threadId);
  assert.deepEqual(work.sent.map(([id, m]) => [id, m.text]), [[threadId, "A pomidory?"]]);
  const [{ payload }] = initialMessage.context.records;
  assert.deepEqual(payload.entries.map(e => e.text), Array.from({ length: 12 }, (_, i) => "Wpis " + (i + 2)));
  assert.deepEqual(initialMessage.attachments.map(f => f.name), ["zdjecie-12.png"]);

  state.loseAnswer = true;
  const lost = await reply(second.id, "Jeszcze jedno");
  await assert.rejects(lost.send(), { status: 503 });
  assert.equal((await call(second.id, "sendOutcome", lost.checkpoint)).threadId, threadId);
  assert.equal(await call(second.id, "sendOutcome", { ...lost.checkpoint, messageId: "never sent" }), null);

  const { threads } = exchanges.portalNavigation([{ route: {}, nav: { environments: [], threads: [{ ...live(), title: "Nowy" }] } }],
    [{ route: {}, nav: { home: true, homeId: "home", spaces: [{ id: "personal" }], history: [{ ref: archive, title: "Pomidory",
      spaceId: "personal", live: live() }] } }], new Map());
  assert.deepEqual(threads.map(row => [row.threadId, row.title, row.originRef]), [[threadId, "Pomidory", archive]]);
});

// Catches an offline computer claiming the chat for good before anything could be sent.
test("an unreachable work host leaves an imported chat unreserved", { timeout: 20_000 }, async t => {
  const { home, tet } = importedHome(t);
  const work = workHost(t);
  const { openChat, reply } = await openPortal(t, { tet, work });
  const chat = await openChat();
  work.app.open = async () => { throw Object.assign(new Error("This host is offline."), { status: 503 }); };
  await assert.rejects(reply(chat.id, "Halo?"), { status: 503 });
  assert.equal(home.db.prepare("SELECT continuation FROM lib_threads WHERE info IS NOT NULL").get().continuation, null);
});

// Catches the desktop app sending only the names of the photos it takes along from an imported chat.
test("a desktop reply takes the recent files of an imported chat along", async t => {
  const { tet } = importedHome(t);
  const { host, created } = workHost(t);
  const app = workspace({ hosts: new Map([["laptop", host]]), emit() {} });
  t.after(() => app.dispose());
  app.setHome(homeGrant(tet));
  await app.refresh();
  await app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  await app.call("desktop", "send", { text: "Ile krzaków?" }).catch(error => { if (!created.length) throw error; });
  assert.deepEqual(created[0].initialMessage.attachments.map(f => f.name), ["zdjecie-12.png"]);
  assert.match(JSON.stringify(created[0].initialMessage.context), /Wpis 13/);
});

// Catches a recovery check that fails because the native host returns the same fields in another order.
test("a send is recognized after its fields were reordered on the way", async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "contact" };
  const tet = { owner: "owner", homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes" || method === "contact" && params.after) return new Promise(() => {});
    return { status: 200, data: { value: {
      catalog: { homeEnvironmentId: "home", owner: "owner", available: true, postCheckpoints: true, spaces: [{ id: "personal" }],
        assignments: [], history: [], contact: ref },
      history: { messages: [] }, panel: {}, contact: { version: 1, ref, messages: [], requests: [] },
      preparePost: { ref, messageId: "message" }, postOutcome: { ref, messageId: "message" } }[method] } };
  } };
  const server = { async send(message) { browser.onmessage(wire(message)); } };
  const browser = { async send(message) { server.onmessage(wire(message)); } };
  serveDevice(server, "browser", { tet, web: true }, () => true);
  t.after(() => server.onclose());
  const request = exchanges.binaryExchange(browser);
  const { id } = await request("open", { mode: "tet" });
  const sent = await request("call", { id, method: "prepareSend", params: { operationId: randomUUID(), method: "send" } });
  const params = Object.fromEntries(Object.entries({ ...sent, ref: Object.fromEntries(Object.entries(sent.ref).reverse()) }).reverse());
  assert.deepEqual(await request("call", { id, method: "sendOutcome", params }), ref);
  await assert.rejects(request("call", { id, method: "sendOutcome", params: { ...params, messageId: "other" } }), { status: 403 });
});

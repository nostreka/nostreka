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

function importedHome(t, { isolated = false } = {}) {
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home", tetOnly: true,
    hosts: [{ name: "Home", environmentId: "home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }] });
  t.after(() => home.close());
  const messages = Array.from({ length: 14 }, (_, i) => ({ id: "m" + i, role: i % 2 ? "assistant" : "user", author: "You",
    text: "Wpis " + i, createdAt: "2026-12-20T09:00:00Z",
    // The five files the source could not deliver come before the one it could.
    files: i === 1 || i === 12 ? [...Array.from({ length: 5 }, (_, n) => ({ id: "gone" + n, name: `brak-${n}.png`, mime: "image/png", missing: true })),
      { id: "f" + i, name: `zdjecie-${i}.png`, mime: "image/png", base64: "YQ==" }] : [] }));
  const lib = createLibrary(home.db);
  const space = isolated ? lib.createSpace({ name: "Dom", seesOthers: false }).id : "personal";
  lib.importConversation({ ...archive, title: "Pomidory", messages }, { spaceId: space });
  const tet = { owner: "owner", homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    try { return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } }; }
    catch (error) { return { status: error.status ?? 500, data: { error: error.message } }; }
  } };
  return { home, tet, lib, space, live: () => JSON.parse(home.db.prepare("SELECT continuation FROM lib_threads WHERE info IS NOT NULL").get().continuation) };
}

function workHost(t) {
  const environmentId = "laptop", created = [], sent = [];
  // The engine accepts each command once and knows a new thread before the host lists it.
  const engine = new Map(), accepted = new Set();
  const list = () => { for (const [id, thread] of engine) host.threads.set(id, thread); };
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
          if (accepted.has(input.commandId)) return;
          if (engine.has(input.threadId)) throw Object.assign(new Error("Failed to launch thread"), { threadIdTaken: true });
          accepted.add(input.commandId);
          created.push(input);
          engine.set(input.threadId, { id: input.threadId });
        },
        get: async id => ({ thread: { id, runtimeMode: "auto", modelSelection: { instanceId: "codex", model: "example" } }, runs: [] }),
        async send(id, input) {
          if (accepted.has(input.commandId)) return;
          accepted.add(input.commandId);
          sent.push([id, input]);
        },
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
  return { host, app, created, sent, list };
}

// Runs the portal itself against a real home and the shared conversation code of a work host.
async function openPortal(t, { tet, work }) {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const route = (service, mode) => ({ id: service, host: service, service, web: true, mode });
  const routes = [route("tet", "control"), route("host", "control")];
  const state = { lose: false };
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
    if (data.method === "sendOutcome" && state.lose === "all") throw Object.assign(new Error("Offline"), { status: 503 });
    const files = data.params.files && await Promise.all(data.params.files.map(async ({ name, mime, file }) =>
      ({ name, mime, base64: Buffer.from(await file.arrayBuffer()).toString("base64") })));
    const value = await app.call(data.id, data.method, { ...data.params, ...(files && { files }) }, { operationId: data.operationId });
    if (data.method === "send" && state.lose) throw Object.assign(new Error("No confirmation received."), { status: 503 });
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
  const portal = connectPortal({ gate() {}, resetView() {}, guidanceChanged() {}, forget() {}, pause() {}, active: () => state.view,
    restore: () => ({}), modes: () => ({}), renderNav() {},
    async open() {} });
  await portal.start();
  while (!portal.navigation().environments.length || !portal.navigation().home) await delay(5);
  // The home announces a changed Space through navigation.
  const rearchive = id => { portal.navigation().spaces.find(space => space.id === id).archived = true; };
  return { portal, state, sealed: new Map(), rearchive };
}

// One browser tab with the page's own code for drafts and sending. A reload keeps only what was sealed.
function tab({ portal, sealed, state }) {
  const web = readFileSync(new URL("../build/seszat/web/page/web.js", import.meta.url), "utf8");
  const names = "draft|edit|replyScope|sealReply|sendKey|saveSend|recoverSend|submit|settle|keepReply";
  const code = [...web.matchAll(new RegExp(`^(?:async )?function (?:${names})\\([\\s\\S]*?^}|^const (?:uncertain|continuing) = [\\s\\S]*?;$`, "gm"))].join("\n");
  const memory = {}, drafts = new Map();
  const page = runInNewContext(code + `
    async function show(route) {
      portal.target(route);
      const scope = replyScope(route.archive ?? route.originRef);
      const kept = await replyDraft(scope);
      const { value } = await portal.post("open", route);
      view = { route, id: value.id, state: value.state, checkpoint: true, sealed: scope, draft: "draft", controller: new AbortController() };
      state.view = view;
      if (kept) keepReply(view, kept, value.state.messages);
      if (route.originRef) view.pending = kept?.pending;
      return value.state;
    }
    function send(files = []) {
      const active = view;
      return submit(active, "send", { text: draft().text, files }, async (method, params, operationId) =>
        (await portal.post("call", { id: active.id, method, params, operationId })).value).then(sent => { edit({ text: "" }); return sent; });
    }
    ({ show, send, type: text => edit({ text }), text: () => draft().text })`, { portal, state, crypto, AbortController, DOMException, structuredClone,
    view: null, drafts, slot: "slot", login: "browser", opening: { hidden: true }, t: en => en, report() {}, publish() {},
    post: portal.post, sessionStorage: { getItem: k => memory[k] ?? null, setItem: (k, v) => { memory[k] = v; }, removeItem: k => delete memory[k] },
    async replyDraft(scope, value) {
      if (value === undefined) return sealed.has(scope) ? JSON.parse(sealed.get(scope)) : null;
      if (value) sealed.set(scope, JSON.stringify(value)); else sealed.delete(scope);
    } });
  return page;
}
const chat = () => ({ mode: "thread", originRef: archive });
const texts = ({ created, sent }) => [...created.map(c => c.initialMessage), ...sent.map(([, m]) => m)].map(m => m.text.split("\n")[0]);

// Catches a second thread for one chat, a text lost by the tab that came second, and a first reply without its context,
// its available photos or the count of the missing ones.
test("two tabs replying at once share one thread and each text is sent once", { timeout: 20_000 }, async t => {
  const { tet, live } = importedHome(t);
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  const tabs = [tab(portal), tab(portal)];
  assert.equal((await tabs[0].show(chat())).continuable, true);
  await tabs[1].show(chat());
  tabs[0].type("Ile krzaków?");
  tabs[1].type("A pomidory?");
  const results = await Promise.allSettled(tabs.map(page => page.send()));
  const late = results.findIndex(result => result.status === "rejected");
  assert.equal(results[late].reason.status, 409);
  assert.equal(results[1 - late].value.threadId, live().threadId);
  const text = late ? "A pomidory?" : "Ile krzaków?";
  assert.equal(tabs[late].text(), text);
  work.list();
  await tabs[late].send();
  assert.equal(work.created.length, 1);
  assert.deepEqual(texts(work).sort(), ["A pomidory?", "Ile krzaków?"]);
  const [{ initialMessage }] = work.created;
  const [{ payload }] = initialMessage.context.records;
  assert.deepEqual(payload.entries.map(e => e.text), Array.from({ length: 12 }, (_, i) => "Wpis " + (i + 2)));
  assert.deepEqual(initialMessage.attachments.map(f => f.name), ["zdjecie-12.png"]);
  assert.deepEqual(payload.notAttached, { pictures: 5, otherFiles: 0 });

  const { threads } = exchanges.portalNavigation([{ route: {}, nav: { environments: [], threads: [{ ...live(), title: "Nowy" }] } }],
    [{ route: {}, nav: { home: true, homeId: "home", spaces: [{ id: "personal" }], history: [{ ref: archive, title: "Pomidory",
      spaceId: "personal", live: live() }] } }], new Map());
  assert.deepEqual(threads.map(row => [row.threadId, row.title, row.originRef]), [[live().threadId, "Pomidory", archive]]);
});

// Catches a lost answer sent twice: while the host does not list the thread yet, and again after a reload.
test("an unconfirmed reply is sent once, also after a reload", { timeout: 20_000 }, async t => {
  const { tet } = importedHome(t);
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  const first = tab(portal);
  await first.show(chat());
  first.type("Ile krzaków?");
  portal.state.lose = "all";
  await assert.rejects(first.send(), /No confirmation/);
  assert.equal(first.text(), "Ile krzaków?");
  const reloaded = tab(portal);
  await reloaded.show(chat());
  assert.equal(reloaded.text(), "Ile krzaków?");
  portal.state.lose = "answer";
  const { threadId } = await reloaded.send();
  assert.deepEqual(texts(work), ["Ile krzaków?"]);
  assert.equal(portal.sealed.size, 0);
  assert.equal(work.created[0].threadId, threadId);

  // An unsent draft follows the chat to its new thread.
  reloaded.type("Dopisz jeszcze");
  work.list();
  const continued = tab(portal);
  await continued.show({ environmentId: "laptop", threadId, archive });
  assert.equal(continued.text(), "Dopisz jeszcze");
});

// Catches personal instructions reaching an isolated Space, and a reply slipping into an archived one.
test("a continued chat keeps the rules of its Space", { timeout: 20_000 }, async t => {
  const { tet, lib, space } = importedHome(t, { isolated: true });
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  const page = tab(portal);
  await page.show({ ...chat(), spaceId: space });
  page.type("Pierwsza");
  const { threadId } = await page.send();
  work.list();
  assert.equal(work.created[0].initialMessage.context.excludePersonalGuidance, true);
  await page.show({ environmentId: "laptop", threadId, archive });
  page.type("Druga");
  await page.send();
  assert.equal(work.sent[0][1].context.excludePersonalGuidance, true);
  lib.updateSpace(space, { archived: true });
  portal.rearchive(space);
  page.type("Trzecia");
  await assert.rejects(page.send(), { status: 409 });
  assert.deepEqual(texts(work), ["Pierwsza", "Druga"]);
  assert.equal(page.text(), "Trzecia");
});

// Catches an offline computer claiming the chat for good before anything could be sent.
test("an unreachable work host leaves an imported chat unreserved", { timeout: 20_000 }, async t => {
  const { home, tet } = importedHome(t);
  const work = workHost(t);
  const page = tab(await openPortal(t, { tet, work }));
  await page.show(chat());
  page.type("Halo?");
  work.app.open = async () => { throw Object.assign(new Error("This host is offline."), { status: 503 }); };
  await assert.rejects(page.send(), { status: 503 });
  assert.equal(page.text(), "Halo?");
  assert.equal(home.db.prepare("SELECT continuation FROM lib_threads WHERE info IS NOT NULL").get().continuation, null);
});

// Catches the desktop app sending only the names of the photos it takes along from an imported chat.
test("a desktop reply takes the recent files of an imported chat along", async t => {
  const { tet } = importedHome(t);
  const { host, created } = workHost(t);
  const app = workspace({ hosts: new Map([["laptop", host]]), emit() {}, followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => null }) });
  t.after(() => app.dispose());
  app.setHome(homeGrant(tet));
  await app.refresh();
  await app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  await app.call("desktop", "send", { text: "Ile krzaków?" });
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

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
  const latest = new Map();
  const work = { host, created, sent, list, latest, slow: false };
  const message = ({ messageId, text }, threadId) => ({ id: messageId, role: "user", text, files: [], ref: { source: "seszat", environmentId, threadId, messageId } });
  work.app = workspace({ hosts: new Map([[environmentId, host]]), pickedFile: file => file,
    emit(type, { id, update }) { if (type === "view" && update.state) latest.set(id, update.state); },
    followThread(_, threadId, focus, update) {
      const messages = () => [...created.map(c => c.initialMessage), ...sent.map(([, m]) => m)].map(m => message(m, threadId));
      setTimeout(() => update({ messages: messages(), requests: [], modelSelection: { instanceId: "codex", model: "example" } }), work.slow ? 15 : 0);
      return { threadId, stop() {}, projection: () => null, older() {} };
    } });
  t.after(() => work.app.dispose());
  return work;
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
      // As the web host does, wait briefly for a quick history.
      await delay(5);
      return { id, version: 1, checkpoint: true, state: wire(work.latest.get(id) ?? view), navigation: await toHost("navigation"), revision: randomUUID() };
    }
    if (action === "poll") {
      await delay(5);
      return { id: data.id, version: 2, state: work.latest.has(data.id) ? wire(work.latest.get(data.id)) : undefined };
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

// One browser tab running the page's own code for opening, drafts and sending. A reload keeps only what was sealed.
function tab({ portal, sealed, state }) {
  const web = readFileSync(new URL("../build/seszat/web/page/web.js", import.meta.url), "utf8");
  const names = "draftKey|draft|edit|storeDraft|moveDraft|replyScope|sealReply|sendKey|saveSend|recoverSend|submit|settle|modes|chatModesKey|autoTiersKey|openArchive|open";
  const code = [...web.matchAll(new RegExp(`^(?:async )?function (?:${names})\\([\\s\\S]*?^}|^const (?:uncertain|continuing|importedChat|filled) = [\\s\\S]*?;$`, "gm"))].join("\n");
  const memory = {}, element = {};
  const storage = { getItem: k => memory[k] ?? null, setItem: (k, v) => { memory[k] = v; }, removeItem: k => delete memory[k] };
  return runInNewContext(code + `
    function update(data) { view.state = current = data.state; state.view = view; }
    async function show(route) { await open(route); return view.state; }
    function send() {
      const active = view;
      return submit(active, "send", { text: draft().text, files: [] }, async (method, params, operationId) =>
        (await post("call", { id: active.id, method, params, operationId })).value).then(sent => { edit({ text: "" }); return sent; });
    }
    ({ show, send, type: text => edit({ text }), text: () => draft().text })`, { portal, state, crypto, AbortController, DOMException,
    view: null, current: null, lastThread: null, generation: 0, opened: true, choosingHost: false, drafts: new Map(), slot: "slot", login: "browser",
    opening: { hidden: true }, t: en => en, report() {}, publish() {}, browse() {}, observe() {}, observeArchive() {}, get: () => element,
    pause: ms => new Promise(resolve => setTimeout(resolve, ms)), post: portal.post, location: { hash: "" }, history: {},
    sessionStorage: storage, localStorage: storage,
    async replyDraft(scope, value) {
      if (value === undefined) return sealed.has(scope) ? JSON.parse(sealed.get(scope)) : null;
      if (value) sealed.set(scope, JSON.stringify(value)); else sealed.delete(scope);
    } });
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
  assert.deepEqual(payload.entries.flatMap(e => e.files), ["zdjecie-12.png"]);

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

async function lostReply(t, { slow }) {
  const { tet, live } = importedHome(t);
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  return { work, portal,
    async lose(text) {
      const page = tab(portal);
      await page.show(chat());
      page.type(text);
      portal.state.lose = "all";
      await assert.rejects(page.send(), /No confirmation/);
      work.list();
      work.slow = slow;
      return page;
    },
    async reload() {
      const page = tab(portal);
      await page.show({ environmentId: "laptop", threadId: live().threadId, archive });
      await delay(20);
      return page;
    } };
}

// Catches a reload into the continuation that forgets which message is unconfirmed, while its history still loads
// or once the person looks at another chat and comes back.
test("the continuation settles an unconfirmed reply before its history loads", { timeout: 20_000 }, async t => {
  const { work, portal, lose, reload } = await lostReply(t, { slow: true });
  await lose("Pierwsza");
  const unknown = await reload();
  const { route } = portal.state.view;
  await unknown.show({ environmentId: "laptop" });
  await unknown.show({ ...route });
  await delay(20);
  assert.equal(unknown.text(), "Pierwsza");
  portal.state.lose = false;
  await unknown.send();
  assert.deepEqual(texts(work), ["Pierwsza"]);

  await lose("Druga");
  portal.state.lose = false;
  assert.equal((await reload()).text(), "");
  assert.equal(portal.sealed.size, 0);
  assert.deepEqual(texts(work), ["Pierwsza", "Druga"]);
});

// Catches a reload that deletes text written after the unconfirmed message, once the history shows that message.
test("text written after an unconfirmed reply survives a reload", { timeout: 20_000 }, async t => {
  const { work, portal, lose, reload } = await lostReply(t, { slow: false });
  (await lose("Pierwsza")).type("NEW");
  portal.state.lose = false;
  const page = await reload();
  assert.equal(page.text(), "NEW");
  await page.send();
  assert.deepEqual(texts(work), ["Pierwsza", "NEW"]);
});

// Catches a sent draft coming back in the other view of the same chat, from where it would go out as a new message.
test("an imported chat and its continuation share one draft in the same tab", { timeout: 20_000 }, async t => {
  const { tet } = importedHome(t);
  const work = workHost(t);
  const page = tab(await openPortal(t, { tet, work }));
  await page.show(chat());
  page.type("Pierwsza");
  const { threadId } = await page.send();
  work.list();
  await page.show(chat());
  page.type("Druga");
  await page.show({ environmentId: "laptop", threadId, archive });
  assert.equal(page.text(), "Druga");
  await delay(20);
  await page.send();
  // A search result opens the archive at an old message.
  await page.show({ mode: "thread", originRef: { ...archive, messageId: "m3" } });
  assert.equal(page.text(), "");
  page.type("Trzecia");
  await page.show({ environmentId: "laptop", threadId, archive });
  assert.equal(page.text(), "Trzecia");
  assert.deepEqual(texts(work), ["Pierwsza", "Druga"]);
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

// Catches an imported chat that stays empty on the desktop because the work host answered before the home sent its history.
// The page keeps the last view that arrives while it opens.
test("an imported chat opens with its messages when the work host answers first", async t => {
  const { tet } = importedHome(t);
  const { host } = workHost(t);
  host.config.environment.capabilities.threadModelRouting = true;
  host.client.rpc = async () => ({});
  const views = [];
  const app = workspace({ hosts: new Map([["laptop", host]]), followThread() {},
    emit(type, { update }) { if (type === "view") views.push(update.state.messages.length); } });
  t.after(() => app.dispose());
  app.setHome(homeGrant({ ...tet, async request(call, signal) {
    if (call.method === "history") await delay(50);
    return tet.request(call, signal);
  } }));
  await app.refresh();
  const { messages } = await app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  assert.equal(views[0], 0);
  assert.equal(messages.length, 14);
  assert.equal(views.at(-1), 14);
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

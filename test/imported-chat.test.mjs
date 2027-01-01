// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { joinParts, reconcileHandoffs, refusals } from "../build/seszat/shared/transport.mjs";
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

function workHost(t, native) {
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
          engine.set(input.threadId, { id: input.threadId, title: input.title });
        },
        getSnapshot: async id => {
          // The real engine answers the same for a deleted thread and for one that never started.
          if (!engine.has(id) || engine.get(id).deletedAt) throw Object.assign(new Error(), { status: 404 });
          return { projection: { thread: engine.get(id) } };
        },
        get: async id => {
          // A test can also list a thread without starting it here.
          if (engine.get(id)?.deletedAt || (!engine.has(id) && !host.threads.has(id)))
            throw Object.assign(new Error("Failed to load thread"), { _tag: "OrchestrationV2GetThreadProjectionError" });
          return { thread: { id, runtimeMode: "auto", modelSelection: { instanceId: "codex", model: "example" } }, runs: [] };
        },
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
  // Deleting takes the thread off every list, but the engine still knows its ID.
  const remove = id => { engine.get(id).deletedAt = "2026-12-26T09:00:00Z"; host.threads.delete(id); };
  const work = { host, created, sent, list, remove, latest, slow: false };
  const message = ({ messageId, text }, threadId) => ({ id: messageId, role: "user", text, files: [], ref: { source: "seszat", environmentId, threadId, messageId } });
  work.app = workspace({ hosts: new Map([[environmentId, host]]), native, pickedFile: file => file,
    emit(type, { id, update } = {}) { if (type === "view" && update.state) latest.set(id, update.state); },
    followThread(_, threadId, focus, update) {
      const messages = () => [...created.map(c => c.initialMessage), ...sent.map(([, m]) => m)].map(m => message(m, threadId));
      setTimeout(() => update({ messages: messages(), requests: work.requests ?? [], modelSelection: { instanceId: "codex", model: "example" } }), work.slow ? 15 : 0);
      return { threadId, stop() {}, projection: () => work.projection ?? null, older() {} };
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
      threads: [...host.threads.values()].map(({ id, title = "Nowy" }) => ({ environmentId: "laptop", threadId: id, title })) };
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
    const files = data.params.files && await Promise.all(data.params.files.map(async ({ name, mime, file, reuse }) =>
      ({ name, mime, ...(reuse && { reuse }), base64: Buffer.from(await file.arrayBuffer()).toString("base64") })));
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
    { refusals, ...exchanges, joinParts, reconcileHandoffs, binaryExchange: channel => channel.invoke, connectRoute, attachControl: async () => ({ close() {}, subscribe() {} }),
      document: Object.assign(new EventTarget(), { hidden: false }), window, crypto, AbortController, AbortSignal, Blob,
      BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
      localStorage: { getItem() {} }, choices: { getItem() {} }, defaultHost: () => null, forgetDevice() {}, t: en => en, button() {},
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

// A split browser must reserve even when it answers an agent’s card and release the assignment if the source refuses.
test("an agent’s move over Connect uses the home and the work host", async t => {
  const { tet, lib, space } = importedHome(t, { isolated: true });
  const work = workHost(t);
  const { host } = work;
  const thread = { id: "thread", title: "Work", activeRunId: "run" };
  host.generation = 1;
  const route = { environmentId: host.environmentId, threadId: thread.id, operator: "host" };
  lib.assign({ source: "seszat", ...route }, space);
  host.threads.set(thread.id, thread);
  host.config.environment.capabilities = { peerLinks: true, threadHandoffReservation: true };
  work.projection = { thread };
  work.requests = [{ id: "card", kind: "handoff" }];
  const starts = [];
  host.client.rpc = async (method, input) => {
    if (method === "threadHandoff.options") return { options: [] };
    starts.push({ method, input, move: lib.handoffs()[0] });
    throw Object.assign(new Error("Link expired"), { _tag: "ThreadHandoffError", reason: "refused" });
  };
  const { portal } = await openPortal(t, { tet, work });
  const { value: { id } } = await portal.post("open", route, t.signal);
  const params = { handoff: true, threadId: thread.id, requestId: "card", environmentId: "office" };
  await assert.rejects(portal.post("call", { id, method: "respond", params }, t.signal), /Link expired/);
  assert.equal(starts.length, 1);
  const [{ method, input, move }] = starts;
  assert.equal(method, "threadHandoff.start");
  assert.deepEqual(input, { threadId: thread.id, turnItemId: "card", environmentId: "office",
    handoffId: move.handoffId });
  assert.deepEqual(lib.handoffs(), []);
  assert.equal(lib.spaceOf(move, { requireAssignment: true }), null);
});

// One browser tab running the page's own code for opening, drafts and sending. A reload keeps only what was sealed.
function tab({ portal, sealed, state }) {
  const web = readFileSync(new URL("../build/seszat/web/page/web.js", import.meta.url), "utf8");
  const names = "draftKey|draft|edit|storeDraft|moveDraft|replyScope|sealReply|sendKey|saveSend|recoverSend|submit|settle|modes|chatModesKey|autoTiersKey|openArchive|open|post|recover|sending|showField|sendFromSpace|startThread|closeView|forgetSent|openStarted|loadedState|refreshActivity|clearDraft|recordVisit";
  const code = [...web.matchAll(new RegExp(`^(?:async )?function (?:${names})\\([\\s\\S]*?^}|^const (?:uncertain|continuing|importedChat|filled|holder|spaceHash) = [\\s\\S]*?;$`, "gm"))].join("\n");
  const memory = {}, element = {};
  const storage = { getItem: k => memory[k] ?? null, setItem: (k, v) => { memory[k] = v; }, removeItem: k => delete memory[k] };
  return runInNewContext(code + `
    function update(data) { view.state = current = data.state; state.view = view; }
    async function show(route) { await open(route); return view.state; }
    function send(revisions) {
      const active = view;
      return submit(active, "send", { text: draft().text, files: [], revisions }, async (method, params, operationId) =>
        (await post("call", { id: active.id, method, params, operationId })).value).then(sent => { edit({ text: "" }); return sent; });
    }
    ({ show, send, type: (text, spaceId) => edit({ text, spaceId }), text: () => draft().text, target: () => draft().spaceId, start: spaceId => startThread("laptop", draft().text.trim(), spaceId ?? view.route.spaceId),
      field: () => ({ sending: typeof sending === "function" && sending(), unconfirmed: !!view.pending?.unconfirmed }), settle: () => recoverSend(view) })`, { portal, state, crypto, AbortController, DOMException,
    view: null, current: null, lastThread: null, generation: 0, opened: true, choosingHost: false, drafts: new Map(), slot: "slot", login: "browser",
    opening: state.opening ??= { hidden: true }, noConfirmation: () => "No confirmation received.", notSent: "The message wasn’t sent.", continuationDeleted: exchanges.continuationDeleted, report() {}, publish() {}, browse() {}, observe() {}, observeArchive() {}, get: () => element,
    pause: ms => new Promise(resolve => setTimeout(resolve, ms)), location: { hash: "", pathname: "", search: "" }, history: { replaceState() {} },
    sessionStorage: storage, localStorage: storage, choices: storage, nav: { spaces: [] }, allSpaces: "all", starting: new Set(), spaceThreads: () => ({}), t: en => en, AbortSignal, setTimeout,
    async replyDraft(scope, value) {
      if (value === undefined) return sealed.has(scope) ? JSON.parse(sealed.get(scope)) : null;
      if (value) sealed.set(scope, JSON.stringify(value)); else sealed.delete(scope);
    } });
}
const chat = () => ({ mode: "thread", originRef: archive });
const texts = ({ created, sent }) => [...created.map(c => c.initialMessage), ...sent.map(([, m]) => m)].map(m => m.text.split("\n")[0]);

test("a split portal fetches a selected version from Tet only for the chosen Space", { timeout: 10000 }, async t => {
  const { tet, space } = importedHome(t, { isolated: true });
  const work = workHost(t);
  work.host.config.environment.capabilities.fileDeliveryVersion = 1;
  const revision = { spaceId: space, itemId: "item", revisionId: "old" };
  const fileRef = { version: 1, ...revision, delivery: "confirmed", origin: "file", currentRevisionId: "new" };
  const reads = [], searches = [];
  const session = await openPortal(t, { work, tet: { ...tet, async request(call, signal) {
    if (call.method === "openSaved") {
      reads.push([call.spaceId, call.params.versionId]);
      return { status: 200, data: { value: { fileRef, name: "old.pdf", mime: "application/pdf", base64: "YQ==" } } };
    }
    if (call.method === "fileSearch") {
      searches.push([call.spaceId, call.params.query]);
      return { status: 200, data: { value: { items: [], nextOffset: null, incomplete: false, gaps: [] } } };
    }
    const result = await tet.request(call, signal);
    if (call.method === "catalog") Object.assign(result.data.value, { fileDeliveryVersion: 1, fileSearchVersion: 1 });
    return result;
  } } });
  const page = tab(session);
  await page.show({ environmentId: "laptop", spaceId: space });
  // The work host cannot search the library, so the page asks the home for the Space of the draft.
  const route = { environmentId: "laptop", spaceId: space };
  session.portal.target(route);
  const view = await session.portal.post("open", route, t.signal);
  await session.portal.post("call", { id: view.value.id, method: "fileSearch", params: { query: "offer" } }, t.signal);
  assert.deepEqual(searches.map(([, query]) => query), ["offer"]);
  page.type("Review");
  assert.deepEqual(reads, []);
  await page.send([revision]);
  assert.deepEqual(reads, [[space, "old"]]);
  assert.deepEqual(work.created[0].initialMessage.attachments[0].reuse, { itemId: "item", revisionId: "old" });
});

// A worker in a split portal sees Personal. Only the home can prove which Space received the first message.
test("retrying a new draft in the visible composer keeps its Space and sends it once", { timeout: 20_000 }, async t => {
  const { tet, lib, space } = importedHome(t, { isolated: true });
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  const page = tab(portal);
  await page.show({ environmentId: "laptop", spaceId: space });
  page.type("Studio notes");
  portal.state.lose = "all";
  await assert.rejects(page.send(), /No confirmation/);
  assert.equal(page.text(), "Studio notes");
  portal.state.lose = false;
  const sent = await page.send();
  assert.deepEqual(texts(work), ["Studio notes"]);
  assert.equal(lib.spaceOf({ source: "seszat", ...sent }, { requireAssignment: true }), space);
  work.list();
  await page.show(sent);
  assert.equal(portal.portal.navigation().threads.find(row => row.threadId === sent.threadId).spaceId, space);
});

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

  // A thread renamed on its computer shows the new name here too.
  const { threads } = exchanges.portalNavigation([{ route: {}, nav: { environments: [], threads: [{ ...live(), title: "Nowy" }] } }],
    [{ route: {}, nav: { home: true, homeId: "home", spaces: [{ id: "personal" }], history: [{ ref: archive, title: "Pomidory",
      spaceId: "personal", live: live() }] } }], new Map());
  assert.deepEqual(threads.map(row => [row.threadId, row.title, row.originRef]), [[live().threadId, "Nowy", archive]]);
});

test("a refused web message stays in the field of a new thread", async t => {
  const { tet } = importedHome(t);
  const work = workHost(t);
  const page = tab(await openPortal(t, { tet, work }));
  await page.show({ environmentId: "laptop", spaceId: "personal" });
  page.type("Plan");
  work.host.client.threads.create = refuseCommand;
  await assert.rejects(page.send(), /The message wasn’t sent/);
  assert.equal(page.text(), "Plan");
  assert.equal(page.field().unconfirmed, false);
});

function refuseCommand() {
  throw Object.assign(new Error("Rejected"), { _tag: "OrchestrationDispatchCommandError" });
}

test("the web distinguishes an engine refusal from a reply already accepted", async t => {
  const { tet } = importedHome(t);
  const work = workHost(t);
  const page = tab(await openPortal(t, { tet, work }));
  await page.show(chat());
  page.type("Ile krzaków?");
  const { threads } = work.host.client, { create } = threads;
  threads.create = refuseCommand;
  await assert.rejects(page.send(), /The message wasn’t sent/);
  assert.equal(page.text(), "Ile krzaków?");
  assert.equal(page.field().unconfirmed, false);

  // A refusal on retry also settles the earlier attempt with the same IDs.
  threads.create = async () => { throw new Error("Connection lost"); };
  await assert.rejects(page.send(), /No confirmation/);
  assert.equal(page.field().unconfirmed, true);
  threads.create = refuseCommand;
  await assert.rejects(page.send(), /The message wasn’t sent/);
  assert.equal(page.field().unconfirmed, false);

  threads.create = async input => { await create(input); refuseCommand(); };
  await page.send();
  assert.deepEqual(texts(work), ["Ile krzaków?"]);
  assert.equal(page.text(), "");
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

// Catches an isolated Space taking the owner's Rules & Skills from a continued chat, and an archived one that refuses a reply.
test("a continued chat keeps the rules of its Space", { timeout: 20_000 }, async t => {
  const { tet, lib, space } = importedHome(t, { isolated: true });
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  const page = tab(portal);
  await page.show({ ...chat(), spaceId: space });
  page.type("Pierwsza");
  const { threadId } = await page.send();
  work.list();
  assert.equal(work.created[0].initialMessage.context?.excludePersonalGuidance, undefined);
  await page.show({ environmentId: "laptop", threadId, archive });
  page.type("Druga");
  await page.send();
  assert.equal(work.sent[0][1].context?.excludePersonalGuidance, undefined);
  lib.updateSpace(space, { archived: true });
  portal.rearchive(space);
  page.type("Trzecia");
  await page.send();
  assert.deepEqual(texts(work), ["Pierwsza", "Druga", "Trzecia"]);
  assert.equal(work.sent[1][1].context?.excludePersonalGuidance, undefined);
  assert.equal(lib.space(space).archived, true);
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

// Drafts contain identifiers only. Both clients fetch the selected revision again at send time.
for (const web of [false, true]) test(`a new conversation reuses an older version beside a new image (web: ${web})`, async t => {
  const { tet } = importedHome(t);
  const { app, host, created } = workHost(t);
  const fileRef = { version: 1, spaceId: "personal", itemId: "item", revisionId: "first", currentRevisionId: "last",
    origin: "file", delivery: "confirmed" };
  const revision = { spaceId: "personal", itemId: "item", revisionId: "first" };
  const reads = [];
  host.config.environment.capabilities.fileDeliveryVersion = 1;
  app.setHome(homeGrant({ ...tet, async request(call, signal) {
    if (call.method === "openSaved") {
      reads.push(call.params);
      return { status: 200, data: { value: { name: "original.pdf", mime: "application/pdf", base64: "YQ==", fileRef } } };
    }
    const result = await tet.request(call, signal);
    if (call.method === "catalog") Object.assign(result.data.value, { fileDeliveryVersion: 1,
      files: [{ id: "item", spaceId: "personal", fileRef: { ...fileRef, revisionId: "last" } }] });
    return result;
  } }));
  await app.refresh();
  const view = await app.open({ id: "pick", environmentId: "laptop", spaceId: "personal" });
  assert.equal(view.canAttachRevision, true);
  assert.deepEqual(reads, []);
  const image = { name: "photo.png", mime: "image/png", base64: "YQ==" };
  await app.call("pick", "send", { text: "Compare", ...(web ? { files: [image], revisions: [revision] } :
    { files: [image, { revision }] }), selected: [{ name: "original.pdf", space: "personal", collection: "delivery", itemId: "item", revisionId: "first", version: 1, attached: true },
    { name: "Umowy/najem.md", space: "personal", collection: "folder", revisionId: "folder-1", attached: false }] });
  assert.deepEqual(reads, [{ id: "item", versionId: "first" }]);
  assert.deepEqual(created[0].initialMessage.attachments.map(({ name, reuse }) => [name, reuse]),
    [["photo.png", undefined], ["original.pdf", { itemId: "item", revisionId: "first" }]]);
  // The agent learns which versions these are. A file from a folder stays where it is.
  const { context: { records: [{ kind, label, payload }] } } = created[0].initialMessage;
  assert.deepEqual([kind, label, payload.text], ["selection", "Selected files", "Umowy/najem.md"]);
  assert.deepEqual(payload.files.map(file => [file.itemId, file.revisionId, file.attached]), [["item", "first", true], [undefined, "folder-1", false]]);
  await assert.rejects(app.call("pick", "send", { text: "Again", selected: [{ name: "x", space: "gone", collection: "folder", revisionId: "1" }] }), { status: 409 });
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

// Catches a continued chat treated as a read-only archive: on the desktop its files, work details, tabs, forks,
// attachments and rules stay shut, and it goes offline with the home although its work host is there.
test("a continued chat works like any other thread on its work host", { timeout: 10_000 }, async t => {
  const { tet } = importedHome(t);
  const { host } = workHost(t);
  const forks = [];
  Object.assign(host, { threadReadSignal: new AbortController().signal,
    readThreadResource: async ({ kind, path }) => ({ kind, path, contents: "Plik" }) });
  host.client.threads.fork = async (from, { targetThreadId }) => {
    forks.push([from, targetThreadId]);
    host.threads.set(targetThreadId, { id: targetThreadId });
  };
  let state;
  const app = workspace({ hosts: new Map([["laptop", host]]), emit(type, { update }) { if (type === "view" && update.state) state = update.state; },
    followThread(_, threadId, focus, update) {
      const thread = { id: threadId, modelSelection: { instanceId: "codex", model: "example" } };
      const ref = { source: "seszat", environmentId: "laptop", threadId, messageId: "reply" };
      setTimeout(() => update({ requests: [], modelSelection: thread.modelSelection, messages: [{ id: "reply", role: "assistant", text: "Gotowe", ref,
        files: [{ id: "scan", name: "skan.pdf", mime: "application/pdf" }] }] }));
      return { threadId, stop() {}, older() {}, workDetail: async id => ({ id }), projection: () => ({ thread,
        messages: [], runs: [{ id: "run", threadId, status: "completed" }], visibleTurnItems: [{ sourceThreadId: threadId, visibility: "local",
          item: { type: "assistant_message", status: "completed", threadId, runId: "run", messageId: "reply" } }] }) };
    } });
  t.after(() => app.dispose());
  app.setHome(homeGrant(tet));
  await app.refresh();
  const before = await app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  // Nobody has continued it yet, so there is no thread to read from.
  assert.deepEqual([before.readRevision, before.inspectable, before.canFork, before.guidanceHome], [undefined, false, false, undefined]);
  await app.call("desktop", "send", { text: "Ile krzaków?" });
  host.threads.set(state.threadId, { id: state.threadId, title: "Pomidory 2027", tabs: [] });
  await app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  for (let i = 0; i < 200 && !state.readRevision; i++) await delay(5);
  const { threadId, readRevision } = state;
  assert.ok(readRevision);
  assert.deepEqual([state.inspectable, state.canFork, state.threadTabs, state.guidanceHome.remote, state.messages.length, state.title],
    [true, true, [], true, 15, "Pomidory 2027"]);
  assert.equal((await app.call("desktop", "readThreadResource", { kind: "file", threadId, revision: readRevision, path: "raport.md" })).contents, "Plik");
  assert.deepEqual(await app.call("desktop", "workDetail", { id: "step" }), { id: "step" });
  const scan = { source: "seszat", environmentId: "laptop", threadId, messageId: "reply", fileId: "scan" };
  assert.deepEqual((await app.call("desktop", "reference", { ref: scan })).ref, scan);
  const { ref } = await app.call("desktop", "forkThread", { messageId: "reply", runId: "run" });
  assert.deepEqual(forks, [[threadId, ref.threadId]]);
  assert.notEqual(ref.threadId, threadId);
});

// Catches ChatGPT conversations that stay read-only wherever the home runs no threads, and an older home that would refuse the reply.
test("an imported ChatGPT conversation takes a reply on a work host", { timeout: 10_000 }, async t => {
  const chat = { source: "chatgpt", environmentId: "ChatGPT", threadId: "ogrod" };
  const { tet, lib } = importedHome(t);
  for (const [threadId, recordKind] of [["ogrod", "conversation"], ["strona", "page"]]) {
    lib.importConversation({ ...chat, threadId, recordKind, title: "Ogród",
      messages: [{ id: "a", role: "user", author: "You", text: "Kiedy siać?", createdAt: "2025-01-01T10:00:00Z", files: [] }] });
  }
  const work = workHost(t);
  let old = false;
  work.app.setHome(homeGrant({ ...tet, async request(body, signal) {
    const result = await tet.request(body, signal);
    if (old && body.method === "history") delete result.data.value.context;
    return result;
  } }));
  await work.app.refresh();
  const open = threadId => work.app.open({ id: "desktop", environmentId: "laptop", originRef: { ...chat, threadId } });
  assert.equal((await open("strona")).readOnly, true);
  old = true;
  assert.equal((await open("ogrod")).readOnly, true);
  old = false;
  assert.equal((await open("ogrod")).readOnly, false);
  await work.app.call("desktop", "send", { text: "A pomidory?" });
  assert.match(JSON.stringify(work.created[0].initialMessage.context), /Kiedy siać/);
  assert.equal(lib.continuation(chat).threadId, work.created[0].threadId);
});

// Catches a tab menu without everyday actions for a continued chat, or with Delete and handoff: the home keeps pointing at this
// thread, so without it nobody could reply to the imported chat again.
test("a continued chat can be moved and deleted once its home follows the thread", () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const element = () => ({ children: [], classList: { add() {} }, append(...items) { this.children.push(...items); }, prepend(...items) { this.children = items; },
    setAttribute(name, value) { this[name] = value; }, toggleAttribute() {}, querySelectorAll: () => [], addEventListener(type, run) { this[type] = run; } });
  const thread = { id: "live", title: "Pomidory", canMarkUnread: true };
  const owner = { ready: true, environmentId: "laptop", threads: new Map([["live", thread]]), projects: new Map(),
    threadMenu: { operate: true, move: true, handoff: true, presets: [] } };
  const menu = element();
  const tab = { isConnected: true };
  function labels(originRef, catalog = null) {
    const view = { threadId: "live", environmentId: "laptop", originRef };
    runInNewContext(source.match(/^function tiedToChat\([\s\S]*?^function installThreadMenu\([\s\S]*?^}/m)[0] + "\ninstallThreadMenu", { pl: false, Services: { prompt: {} }, Cc: { "@mozilla.org/widget/clipboardhelper;1": { getService() {} } }, Ci: {},
      viewFor: () => view, ownerOf: () => owner, isContactThread: () => false, closing: new Set(), catalog, spaceOf: () => "personal",
      busy: () => false, canStopOnSettle: () => false, locale: "en", snoozeChoices: () => [] })({ document: { getElementById: () => menu, createDocumentFragment: element, createXULElement: element },
      TabContextMenu: { contextTab: tab } });
    menu.popupshowing({ target: menu });
    return menu.children[0].children.map(item => item.label).filter(Boolean);
  }
  const ordinary = labels();
  assert.ok(ordinary.includes("Rename thread") && ordinary.includes("Settle thread"));
  assert.deepEqual(ordinary.filter(label => !labels(archive).includes(label)), ["Move to another computer…", "Delete…"]);
  assert.deepEqual(labels(archive, { continuationsFollow: true }), ordinary);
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

// Catches a home merged with a work engine: clients know the home by one ID, and its conversation lives under the engine's.
test("the web app sends files to Tet on a home merged with a work engine", async t => {
  const ref = { source: "seszat", environmentId: "engine", threadId: "contact" }, received = [];
  const tet = { owner: "owner", homeEnvironmentId: "home", async request({ method, params }) {
    if (method === "changes" || method === "contact" && params.after) return new Promise(() => {});
    if (method === "sendTet") received.push(await Promise.all(params.files.map(async ({ name, stream }) => [name, await new Response(stream).text()])));
    return { status: 200, data: { value: {
      catalog: { homeEnvironmentId: "home", owner: "owner", available: true, tetOnly: true, postCheckpoints: true, spaces: [{ id: "personal" }],
        assignments: [], history: [], contact: ref },
      history: { messages: [], live: ref }, panel: {}, contact: { version: 1, ref, messages: [], requests: [] },
      preparePost: { ref, messageId: "message" }, postOutcome: { ref, messageId: "message" }, sendTet: { ref, messageId: "message" } }[method] } };
  } };
  const server = { binary: true, async send(message) { browser.onmessage(wire(message)); } };
  const browser = { async send(message) { server.onmessage(wire(message)); }, sendBinary: (id, bytes) => server.onbinary(id, bytes) };
  serveDevice(server, "browser", { tet, web: true }, () => true);
  t.after(() => server.onclose());
  const request = exchanges.binaryExchange(browser);
  const prepare = id => request("call", { id, method: "prepareSend", params: { operationId: randomUUID(), method: "send" } });
  const { id } = await request("open", { mode: "tet" });
  for (const files of [[], [{ name: "photo.png", mime: "image/png", file: new Blob(["pixels"]) }]]) {
    const { operationId, ref: destination } = await prepare(id);
    assert.deepEqual(destination, ref);
    await request("call", { id, method: "send", operationId, params: { text: "Hello", files } });
  }
  assert.deepEqual(received, [[], [["photo.png", "pixels"]]]);
  // After a reload the page asks what became of a message whose reply was lost.
  const pending = await prepare(id);
  const reopened = await request("open", { mode: "tet" });
  assert.deepEqual(await request("call", { id: reopened.id, method: "sendOutcome", params: pending }), ref);
});

// The page of a Space in the hosted page, with a real home and a real work host.
async function spacePage(t, options) {
  const { home, tet, lib, space } = importedHome(t, options);
  const work = workHost(t);
  const portal = await openPortal(t, { tet, work });
  // Outside the archive tests the host lists a new thread at once.
  const { threads } = work.host.client, { create } = threads;
  threads.create = async input => { await create(input); work.list(); };
  const page = async () => {
    const shown = tab(portal);
    await shown.show({ mode: "space", spaceId: space });
    return shown;
  };
  return { home, lib, space, work, portal, page };
}

// Catches one text that becomes two threads after a lost reply: by a second press, after a reload and after both.
test("the page of a Space starts one thread for one text", { timeout: 20_000 }, async t => {
  const { lib, space, work, portal, page } = await spacePage(t, { isolated: true });
  const first = await page();
  // The person has not finished another new thread in this Space.
  await first.show({ environmentId: "laptop", spaceId: space });
  first.type("Older draft");
  await first.show({ mode: "space", spaceId: space });
  first.type("Private plan");
  portal.state.lose = "all";
  await assert.rejects(first.start(), /No confirmation/);
  assert.equal(first.text(), "Private plan");
  assert.deepEqual({ ...first.field() }, { sending: false, unconfirmed: true });
  await assert.rejects(first.start(), /No confirmation/);
  await first.show({ environmentId: "laptop", spaceId: space });
  assert.equal(first.text(), "Older draft");
  const reloaded = await page();
  await delay(20);
  assert.equal(reloaded.text(), "Private plan");
  await assert.rejects(reloaded.start(), /No confirmation/);
  assert.deepEqual(texts(work), ["Private plan"]);
  const [created] = work.created;
  assert.equal(created.initialMessage.context?.excludePersonalGuidance, undefined);
  assert.equal(lib.spaceOf({ source: "seszat", environmentId: "laptop", threadId: created.threadId }, { requireAssignment: true }), space);
  // Once the computer answers again, the page learns that the text arrived, without another press.
  portal.state.lose = false;
  const back = await page();
  await delay(30);
  assert.equal(back.text(), "");
  assert.equal(portal.sealed.size, 0);
  assert.deepEqual(texts(work), ["Private plan"]);
  // The same words later are a new thread.
  back.type("Private plan");
  await back.start();
  assert.deepEqual(texts(work), ["Private plan", "Private plan"]);
});

// Catches a text that was edited after a lost reply and then goes out under the old message, or is cleared by it.
test("text written after an unconfirmed start is a new message", { timeout: 20_000 }, async t => {
  const { work, portal, page } = await spacePage(t);
  const shown = await page();
  shown.type("First");
  portal.state.lose = "all";
  await assert.rejects(shown.start(), /No confirmation/);
  shown.type("Second");
  portal.state.lose = false;
  await shown.settle();
  assert.equal(shown.text(), "Second");
  await shown.start();
  assert.deepEqual(texts(work), ["First", "Second"]);
  assert.equal(shown.text(), "");
});

// Catches a sent text offered again when the page was left before the confirmation, or when the new thread did not open.
test("a sent text never looks unsent", { timeout: 20_000 }, async t => {
  const { work, portal, page } = await spacePage(t);
  const shown = await page();
  shown.type("Plan");
  const reached = Promise.withResolvers(), gate = Promise.withResolvers(), { call } = work.app;
  work.app.call = async (id, method, ...rest) => {
    if (method === "send") {
      reached.resolve();
      await gate.promise;
    }
    return call(id, method, ...rest);
  };
  const started = shown.start();
  await reached.promise;
  await shown.show({ environmentId: "laptop" });
  await shown.show({ mode: "space", spaceId: "personal" });
  assert.equal(shown.text(), "Plan");
  assert.equal(shown.field().sending, true);
  await assert.rejects(shown.start(), /No confirmation/);
  gate.resolve();
  await started;
  assert.equal(shown.text(), "");
  assert.deepEqual({ ...shown.field() }, { sending: false, unconfirmed: false });
  assert.deepEqual(texts(work), ["Plan"]);

  // The computer does not list the new thread, so it cannot be opened yet.
  shown.type("Another");
  const open = work.app.open;
  work.app.open = async data => { if (data.threadId) throw Object.assign(new Error("Offline."), { status: 503 }); return open(data); };
  await shown.start();
  assert.equal(shown.text(), "");
  assert.deepEqual(texts(work), ["Plan", "Another"]);
});

// Catches a text written for one Space on the page of all of them that a reload turns into a text for Personal.
test("a reload keeps the Space chosen for a text", { timeout: 20_000 }, async t => {
  const { space, portal } = await spacePage(t);
  const all = async () => {
    const shown = tab(portal);
    await shown.show({ mode: "space", spaceId: "personal", all: true });
    return shown;
  };
  const first = await all();
  first.type("Compare offers", space);
  await delay(20);
  const reloaded = await all();
  assert.deepEqual([reloaded.text(), reloaded.target()], ["Compare offers", space]);
  // Opening the page seals the draft again, so a second reload must find the same.
  await delay(20);
  assert.equal((await all()).target(), space);
});

// Catches a field that stays locked, or an earlier unconfirmed text that is forgotten, when the computer refuses after
// the person has left: whether they return before the refusal, after it or with a reload.
test("a text refused after the person left is free again", { timeout: 20_000 }, async t => {
  for (const refused of ["prepareSend", "send"]) for (const back of ["before", "after", "reload"]) for (const earlier of [false, true]) {
    const name = [refused, back, earlier].join();
    const { work, portal, page } = await spacePage(t);
    let shown = await page();
    if (earlier) {
      shown.type("Earlier");
      portal.state.lose = "all";
      await assert.rejects(shown.start(), /No confirmation/, name);
    }
    shown.type("Plan");
    const reached = Promise.withResolvers(), gate = Promise.withResolvers(), { call } = work.app;
    work.app.call = async (id, method, ...rest) => {
      if (method !== refused) return call(id, method, ...rest);
      reached.resolve();
      await gate.promise;
      throw Object.assign(new Error("No model is ready."), { status: 409 });
    };
    const started = assert.rejects(shown.start(), { message: "No model is ready." }, name);
    await reached.promise;
    await shown.show({ environmentId: "laptop" });
    const home = { mode: "space", spaceId: "personal" };
    if (back === "before") {
      await shown.show(home);
      assert.equal(shown.field().sending, true, name);
    }
    gate.resolve();
    await started;
    if (back === "after") await shown.show(home);
    if (back === "reload") shown = await page();
    await delay(20);
    assert.deepEqual([shown.text(), { ...shown.field() }], ["Plan", { sending: false, unconfirmed: earlier }], name);
    portal.state.lose = false;
    work.app.call = call;
    await shown.settle();
    assert.equal(shown.field().unconfirmed, false, name);
    await shown.start();
    assert.deepEqual(texts(work), [...earlier ? ["Earlier"] : [], "Plan"], name);
  }
});

// Catches a locked field after a reload in the middle of a start that never left.
test("a reload while a text is being prepared frees it", { timeout: 20_000 }, async t => {
  const { work, page } = await spacePage(t);
  const shown = await page(), { call } = work.app;
  shown.type("Plan");
  const gate = Promise.withResolvers();
  work.app.call = async (id, method, ...rest) => { if (method === "prepareSend") await gate.promise; return call(id, method, ...rest); };
  const started = shown.start();
  await delay(20);
  const reloaded = await page();
  assert.deepEqual([reloaded.text(), { ...reloaded.field() }], ["Plan", { sending: false, unconfirmed: false }]);
  gate.resolve();
  await started;
});

// Catches a view that nobody sees and that stays open when the person navigates while a text is being prepared.
test("a start that stops leaves no hidden view open", { timeout: 20_000 }, async t => {
  const { work, portal, page } = await spacePage(t);
  const shown = await page(), views = new Set(), { open, close, call } = work.app;
  work.app.open = async data => { const view = await open(data); views.add(data.id); return view; };
  work.app.close = id => { views.delete(id); return close(id); };
  shown.type("Plan");
  const gate = Promise.withResolvers();
  work.app.call = async (id, method, ...rest) => { if (method === "prepareSend") await gate.promise; return call(id, method, ...rest); };
  const started = assert.rejects(shown.start(), { name: "AbortError" });
  await delay(20);
  assert.equal(views.size, 1);
  // Another view is about to replace the page.
  portal.state.opening.hidden = false;
  gate.resolve();
  await started;
  portal.state.opening.hidden = true;
  await delay(5);
  assert.deepEqual([...views], []);
  assert.deepEqual([shown.text(), shown.field().sending, texts(work)], ["Plan", false, []]);
  await shown.start();
  await delay(5);
  assert.deepEqual(texts(work), ["Plan"]);
});

// Catches a refused text that stays marked as being sent, or is lost.
test("a refused start gives the text back", { timeout: 20_000 }, async t => {
  const { work, page } = await spacePage(t);
  const shown = await page();
  shown.type("Plan");
  const { call } = work.app;
  work.app.call = async (id, method, ...rest) => {
    if (method === "send") throw Object.assign(new Error("No model is ready."), { status: 409 });
    return call(id, method, ...rest);
  };
  await assert.rejects(shown.start(), { message: "No model is ready." });
  assert.equal(shown.text(), "Plan");
  assert.deepEqual({ ...shown.field() }, { sending: false, unconfirmed: false });
  work.app.call = call;
  await shown.start();
  assert.deepEqual(texts(work), ["Plan"]);
});

// Catches the local web app reserving a second thread when it repeats an unconfirmed text.
test("a repeated start keeps its reserved thread on a local home", async t => {
  const { tet, space } = importedHome(t, { isolated: true });
  const { app } = workHost(t);
  app.setHome(tet);
  await app.refresh();
  const prepare = async repeat => {
    const id = randomUUID(), operationId = randomUUID();
    await app.open({ id, environmentId: "laptop", spaceId: space });
    return app.call(id, "prepareSend", { operationId, method: "send", repeat });
  };
  const first = await prepare(), again = await prepare(first), other = await prepare();
  assert.deepEqual([again.ref, again.commandId, again.messageId, again.create], [first.ref, first.commandId, first.messageId, true]);
  assert.notEqual(other.ref.threadId, first.ref.threadId);
  await assert.rejects(prepare({ ...first, ref: { ...first.ref, environmentId: "studio" } }), { status: 409 });
});

// The desktop's own code for the text of a Space, over the real client. Every window is one tab on that Space.
async function desktopSpace(t) {
  const { tet, space } = importedHome(t, { isolated: true });
  const work = workHost(t, (action, data) => chrome.native({ ...data, action }));
  const chromeSource = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const names = "key|persist|loadTetDraft|draft|publicDraft|saveDraft|native|keepStart|fieldPending|fieldState|showField|saveField|offScreen|startThread|recoverField";
  const code = [...chromeSource.matchAll(new RegExp(`^(?:async )?function (?:${names})\\([\\s\\S]*?^}|^const (?:sharedDraft|spaceField) = [\\s\\S]*?;$`, "gm"))].join("\n");
  const prefs = new Map(), sessions = new Map(), lose = { reply: false, outcome: false }, shown = [];
  const owner = { environmentId: "laptop", name: "Laptop", ready: true, threads: work.host.threads };
  const chrome = runInNewContext(code + "; ({ native, startThread, saveDraft, recoverField, fieldState, loadTetDraft, publicDraft })", {
    sessions, offScreenViews: new Map(), tempMoveViews: new Map(), sendingFields: new Map(), checkedFields: new Map(), protectLocal: JSON.stringify, readLocal: JSON.parse,
    Services: { prefs: { getStringPref: (name, value) => prefs.get(name) ?? value, setStringPref: (name, value) => prefs.set(name, value), clearUserPref: name => prefs.delete(name) } },
    valid: entry => sessions.has(entry?.view.id), push: (entry, event) => entry.events.push(event), remember() {}, discardFiles() {}, uuid: randomUUID, holder: id => id, listedSpace: id => ({ id }), unavailable() {},
    newThreadHost: () => owner, hostFor: () => owner, canDraft: host => host?.ready, projectFor() {}, modelPref: () => "", t: en => en,
    openThread: async (_, __, id) => { shown.push(id); if (lose.open) throw new Error("Cannot open"); },
    async broker(action, data) {
      if (action !== "call") return work.app[action](action === "close" ? data.id : data);
      if (data.method === "sendOutcome" && lose.outcome) throw Object.assign(new Error("Offline"), { status: 503 });
      return work.app.call(data.id, data.method, data.params);
    },
  });
  const { threads } = work.host.client, { create, readMessageContext } = threads;
  threads.create = async input => {
    await lose.gate;
    await create(input);
    if (lose.reply) throw new Error("Connection lost");
    if (!lose.unlisted) work.list();
  };
  threads.readMessageContext = async (...args) => { if (lose.outcome) throw new Error("Connection lost"); return readMessageContext(...args); };
  work.app.setHome(tet);
  await work.app.refresh();
  const window = () => {
    const view = { id: randomUUID(), mode: "space", account: "me", environmentId: "home", spaceId: space };
    chrome.loadTetDraft(view);
    const entry = { view, ready: true, events: [] }, tab = {};
    const win = { setTimeout, clearTimeout, closed: false, gBrowser: { selectedTab: tab } };
    sessions.set(view.id, entry);
    return { text: () => chrome.publicDraft(view).text, state: () => ({ ...chrome.fieldState(view) }), events: entry.events,
      target: () => chrome.publicDraft(view).spaceId, type: (text, spaceId) => chrome.saveDraft(entry, { text, spaceId }), start: (text, spaceId = space) => chrome.startThread(win, tab, view, text ?? chrome.publicDraft(view).text, spaceId),
      recover: () => chrome.recoverField(win, view), close: () => sessions.delete(view.id) };
  };
  return { work, lose, window, prefs, shown };
}

// Catches a text that another window typed being cleared by the confirmation of the first one, and a sent text that
// stays because its tab was closed.
test("windows on one Space keep each other's text", { timeout: 20_000 }, async t => {
  const { work, lose, window, prefs } = await desktopSpace(t);
  const first = window(), second = window();
  first.type("A", "other");
  // The Space chosen on the page of all of them stays with the text.
  assert.deepEqual([second.text(), second.target()], ["A", "other"]);
  let gate = Promise.withResolvers();
  lose.gate = gate.promise;
  let started = first.start();
  await delay(20);
  assert.deepEqual(first.state(), { sending: true, unconfirmed: false });
  await assert.rejects(second.start(), { status: 409 });
  second.type("B");
  assert.deepEqual(second.state(), { sending: false, unconfirmed: false });
  gate.resolve();
  await started;
  assert.deepEqual([first.text(), second.text(), second.state().sending], ["B", "B", false]);
  assert.deepEqual(texts(work), ["A"]);

  gate = Promise.withResolvers();
  lose.gate = gate.promise;
  started = first.start();
  await delay(20);
  first.close();
  gate.resolve();
  await started;
  assert.deepEqual([second.text(), window().text(), prefs.size], ["", "", 0]);
  assert.equal(second.events.at(-1).type, "field");
  assert.deepEqual(texts(work), ["A", "B"]);
});

// Catches a second thread for one text after a lost reply, by another press and after the browser starts again.
test("the desktop starts one thread for one text", { timeout: 20_000 }, async t => {
  const { work, lose, window, prefs } = await desktopSpace(t);
  let page = window();
  page.type("Plan");
  Object.assign(lose, { reply: true, outcome: true });
  await assert.rejects(page.start(), /No confirmation/);
  assert.deepEqual([page.text(), page.state()], ["Plan", { sending: false, unconfirmed: true }]);
  await assert.rejects(page.start());
  assert.deepEqual(texts(work), ["Plan"]);
  page.close();
  page = window();
  assert.deepEqual([page.text(), page.state()], ["Plan", { sending: false, unconfirmed: true }]);
  Object.assign(lose, { reply: false, outcome: false });
  work.list();
  // The page of all Spaces can offer another Space by now. The text still goes where it was sent first.
  const { spaceId } = JSON.parse(JSON.parse([...prefs.values()][0]).sealedPending);
  await page.start(undefined, "personal");
  assert.notEqual(spaceId, "personal");
  assert.deepEqual(texts(work), ["Plan"]);
  assert.deepEqual([page.text(), prefs.size], ["", 0]);

  // Without another press the browser asks once the computer lists the thread.
  page.type("Next");
  Object.assign(lose, { reply: true, outcome: true });
  await assert.rejects(page.start(), /No confirmation/);
  Object.assign(lose, { reply: false, outcome: false });
  work.list();
  await page.recover();
  assert.deepEqual([page.text(), page.state()], ["", { sending: false, unconfirmed: false }]);
  assert.deepEqual(texts(work), ["Plan", "Next"]);
});

// Catches a refused text left as if it were on its way, and an opened thread that decides whether the text was sent.
test("the desktop gives back only a text that did not leave", { timeout: 20_000 }, async t => {
  const { work, lose, window } = await desktopSpace(t);
  const page = window();
  page.type("Plan");
  const { host: { config } } = work, { providers } = config;
  config.providers = [];
  await assert.rejects(page.start());
  assert.deepEqual([page.text(), page.state()], ["Plan", { sending: false, unconfirmed: false }]);
  config.providers = providers;
  lose.open = true;
  await page.start();
  assert.deepEqual([page.text(), page.state()], ["", { sending: false, unconfirmed: false }]);
  assert.deepEqual(texts(work), ["Plan"]);
});

// Catches a chat that nobody can answer again because its home still points at a deleted thread.
test("a reply after the continuation was deleted starts a new thread with the history", { timeout: 20_000 }, async t => {
  const { tet, live } = importedHome(t);
  const work = workHost(t, async () => {});
  work.app.setHome(homeGrant(tet));
  await work.app.refresh();
  const reply = async (id, text) => {
    await work.app.open({ id, environmentId: "laptop", originRef: archive });
    await work.app.call(id, "send", { text });
    work.list();
  };
  await reply("first", "Pierwsza");
  const old = live().threadId;
  work.app.close("first");
  work.remove(old);
  await reply("second", "Druga");
  assert.equal(work.created.length, 2);
  assert.notEqual(work.created[1].threadId, old);
  assert.equal(live().threadId, work.created[1].threadId);
  assert.match(JSON.stringify(work.created[1].initialMessage.context), /Wpis 13/);
  assert.deepEqual(work.created[1].initialMessage.attachments.map(f => f.name), ["zdjecie-12.png"]);
});

test("a web reply after the continuation was deleted starts a new thread with the history", { timeout: 20_000 }, async t => {
  const { tet, live, lib } = importedHome(t);
  const work = workHost(t);
  const page = tab(await openPortal(t, { tet, work }));
  await page.show(chat());
  page.type("Pierwsza");
  await page.send();
  work.list();
  // A thread that came from another computer has an ID of another form.
  const old = "thread:import:" + "a".repeat(32);
  lib.moveContinuation(live(), { environmentId: "laptop", threadId: old });
  await work.host.client.threads.create({ threadId: old, commandId: "moved", initialMessage: { messageId: "moved", text: "Przeniesiona" } });
  work.remove(old);
  await page.show(chat());
  page.type("Druga");
  await page.send();
  assert.deepEqual(texts(work), ["Pierwsza", "Przeniesiona", "Druga"]);
  assert.notEqual(work.created[2].threadId, old);
  assert.equal(live().threadId, work.created[2].threadId);
  assert.equal(work.created[2].title, "Pomidory");
});

test("an imported chat follows its thread to another computer", async t => {
  const { home, lib, space, live } = importedHome(t, { isolated: true });
  const from = { environmentId: "laptop", threadId: "one" };
  lib.linkContinuation(archive, { source: "seszat", ...from });
  const { handoffId, ...to } = await home.call("reserve", space, { environmentId: "desk", handoffFrom: from }, t.signal, true);
  await home.call("finishHandoff", "personal", { ...to, handoffId, handoffFrom: from, arrived: true }, t.signal, true);
  assert.deepEqual([live().environmentId, live().threadId], ["desk", to.threadId]);
  // Without a reservation the home sees the move in the thread list.
  assert.equal(lib.moveContinuation(to, { environmentId: "laptop", threadId: "three" }), true);
  assert.equal(live().threadId, "three");
  assert.equal(lib.spaceOf({ source: "seszat", environmentId: "laptop", threadId: "three" }), space);
  assert.equal(lib.moveContinuation(from, to), false);
});

// Catches a synced tab, or one that opened before the home learned about a move, without the older messages.
test("a tab that names only the thread shows the older messages of its imported chat", { timeout: 20_000 }, async t => {
  const { tet, lib } = importedHome(t);
  const work = workHost(t, async () => {});
  work.host.threads.set("one", { id: "one" });
  lib.linkContinuation(archive, { source: "seszat", environmentId: "laptop", threadId: "one" });
  work.app.setHome(homeGrant(tet));
  await work.app.refresh();
  await work.app.open({ id: "synced", environmentId: "laptop", threadId: "one" });
  while (work.latest.get("synced")?.messages.length !== 14) await delay(5);
  assert.equal(work.latest.get("synced").threadId, "one");
  // The tab it was moved away from keeps its own thread.
  lib.moveContinuation({ environmentId: "laptop", threadId: "one" }, { environmentId: "desk", threadId: "two" });
  const left = await work.app.open({ id: "left", environmentId: "laptop", threadId: "one", originRef: archive });
  assert.equal(left.threadId, "one");
});

// Catches a reply sent to the home's own computer after the thread had moved away from it.
test("a chat that moved away from the home's computer is answered where it is now", { timeout: 20_000 }, async t => {
  const { tet, lib } = importedHome(t);
  const work = workHost(t, async () => {});
  work.host.threads.set("one", { id: "one" });
  lib.linkContinuation(archive, { source: "seszat", environmentId: "laptop", threadId: "one" });
  // A home that also runs threads, on the same computer as the browser.
  const { request } = tet;
  work.app.setHome({ ...homeGrant({ ...tet, async request(input, signal) {
    const answer = await request(input, signal);
    if (input.method === "catalog") answer.data.value.tetOnly = false;
    return answer;
  } }), remote: false });
  await work.app.refresh();
  await work.app.open({ id: "desktop", environmentId: "laptop", originRef: archive });
  while (!work.latest.get("desktop")?.currentModel) await delay(5);
  await work.app.call("desktop", "send", { text: "Halo?" });
  assert.deepEqual(work.sent.map(([id]) => id), ["one"]);
});

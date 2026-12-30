// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import * as exchanges from "../build/seszat/web/page/exchange.js";
import { joinParts, readHosts, refusals } from "../build/seszat/shared/transport.mjs";
import { serveDevice } from "../build/seszat/web/channel.mjs";

// A portal page over fake channels. `reply(host, action, data)` is what each computer answers.
function portalPage(t, { routes, names = new Map(), status = {}, reply, browserTabs, opened: asked, fleet }) {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const document = Object.assign(new EventTarget(), { hidden: false });
  const page = { channels: [], gates: [], controls: [], resets: 0, checks: 0, view: null, attach: Promise.resolve(),
    show(visible) { document.hidden = !visible; document.dispatchEvent(new Event("visibilitychange")); } };
  const { channels } = page;
  const client = { id: "browser", unlocked: true, attach() {}, routes: async () => routes.map(route => ({ ...route })),
    async status() { page.checks++; return status; }, ...fleet };
  function connectRoute({ host }, options) {
    const channel = { host, binary: true, active: true, relayOnly() {}, recordUse() {},
      stop(code) {
        if (!channel.active) return;
        channel.active = false;
        channel.onclose?.(code);
        options.onclose(code, "offline");
      },
      close: () => channel.stop(4000),
      async send({ request, action, data }) {
        await delay(1);
        try {
          channel.onmessage({ request, status: 200, value: await reply(host, action, data) });
        } catch (error) {
          channel.onmessage({ request, status: error.status || 500, error: error.message });
        }
      } };
    channels.push(channel);
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  async function attachControl(origin, info, { onlost }) {
    await page.attach;
    const control = { close() { for (const c of channels) c.stop(4000); }, subscribe() {},
      lose(code) { control.close(); onlost(code, control); } };
    page.controls.push(control);
    return control;
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function")
    .replace('import("./browser.js")', "Promise.resolve({ browserTabs })") + "\nconnectPortal", { ...exchanges, browserTabs, connectRoute, joinParts, readHosts, refusals, attachControl, document, window, crypto, AbortController, AbortSignal,
    BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem() {} }, forgetDevice() {}, async saveDevice() {}, t: en => en, button() {},
    device: async () => ({ client, names }) });
  const opened = Promise.withResolvers();
  const portal = page.portal = connectPortal({ gate: title => page.gates.push(title),
    resetView() { page.resets++; page.view = null; }, renderNav() {},
    guidanceChanged() {}, forget() {}, pause() {}, active: () => page.view, restore: () => ({}),
    async open(route) {
      asked?.push({ ...route });
      // This page has only one thread to show.
      const { operator, contact, grant, ...rest } = route;
      const next = { ...rest, environmentId: "env", threadId: "thread", mode: "thread" };
      portal.target(next);
      const { value } = await portal.post("open", next);
      page.view = { route: next, id: value.id };
      opened.resolve();
    } });
  page.start = async () => { await portal.start(); await opened.promise; };
  return page;
}

const hostRoute = host => ({ id: "grant-" + host, host, service: "host", web: true, mode: "control" });

// Detects a tab switch or a dropped control socket tearing down the open conversation,
// and a withdrawal that no longer reaches a hidden tab.
test("an open conversation survives hiding the tab and losing control, but not a withdrawal", { timeout: 10_000 }, async t => {
  const page = portalPage(t, { routes: [hostRoute("mac")], reply: (_, action) => action === "navigation" ?
    { environments: [{ environmentId: "env", ready: true }], threads: [] } :
    { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread" } } });
  const { channels, controls, gates, portal, show } = page;
  await page.start();
  assert.deepEqual([...new Set(gates)], ["Connecting…"]);

  const before = { resets: page.resets, channels: channels.length, checks: page.checks };
  show(false);
  show(true);
  await delay(20);
  assert.deepEqual({ resets: page.resets, channels: channels.length }, { resets: before.resets, channels: before.channels });
  assert.equal(channels.at(-1).active, true);
  assert.ok(page.checks > before.checks, "coming back checks the grants");

  // Requests made while the control socket is away wait for the next one.
  const back = Promise.withResolvers();
  page.attach = back.promise;
  controls.at(-1).lose(4000);
  await assert.rejects(portal.post("poll", { id: page.view.id }), { status: 410 });
  const reopened = portal.post("open", { ...page.view.route });
  await delay(20);
  assert.equal(page.resets, before.resets);
  back.resolve();
  page.view = { route: page.view.route, id: (await reopened).value.id };
  assert.equal(controls.length, 2);
  assert.equal(page.resets, before.resets);

  show(false);
  controls.at(-1).lose(4003);
  assert.equal(page.view, null);
  assert.equal(gates.at(-1), "Access ended");
});

// The first moved computer used to open Tet over the code, and the second one got no answer.
test("a new Fleet keeps its move code open until the person is done", { timeout: 10_000 }, async t => {
  const routes = [], hosts = [], opened = [], waiting = ["mac", "server"];
  const page = portalPage(t, { routes, opened, status: { newFleet: 1 },
    fleet: { webProfile: () => ({ hosts }), hideMoveCode() {},
      async checkMoves() {
        const id = waiting.shift();
        hosts.push({ id, name: id, services: ["host"] });
        routes.push(hostRoute(id));
        return { code: "482913", moved: [{ id, name: id }] };
      } },
    reply: (_, action) => action === "navigation" ? { environments: [{ environmentId: "env", ready: true }], threads: [] } :
      { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread" } } });
  const { portal } = page;
  await portal.start();
  await delay(20);
  assert.equal(page.gates.at(-1), "Move your computers");

  const release = portal.fleet.hold(), { signal } = new AbortController();
  for (const id of ["mac", "server"]) {
    const { code, moved } = await portal.fleet.checkMoves(signal);
    assert.deepEqual([code, moved[0].id], ["482913", id]);
    while (!page.channels.some(c => c.active) || page.channels.length < hosts.length) await delay(10);
    await delay(100);
    assert.equal(page.view, null);
    assert.equal(opened.length, 0);
  }
  release();
  while (!opened.length) await delay(10);
});

// Catches kept sign-ins offered to a session without Browser access, or hidden without a word how to get it.
test("only a session with Browser access can use kept sign-ins", { timeout: 10_000 }, async t => {
  const browser = { id: "grant-browser", host: "browser", service: "browser", web: true, mode: "offline" };
  const offered = async (routes, status) => {
    const page = portalPage(t, { routes: [hostRoute("mac"), ...routes], status, reply: (_, action) => action === "navigation" ?
      { environments: [{ environmentId: "env", ready: true }], threads: [] } :
      { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread" } } });
    await page.start();
    return page.portal.signIns();
  };
  assert.equal(await offered([], {}), undefined);
  const none = await offered([], { browserSessions: 1 });
  assert.equal(none.browsers.length, 0);
  await assert.rejects(none.call("browser", "signOutAll"), { status: 403 });
  const { browsers, call } = await offered([browser], { browserSessions: 1 });
  assert.deepEqual(Array.from(browsers, row => row.id), ["browser"]);
  await assert.rejects(call("browser", "signIns"), { status: 503 });
});

// A notification can be clicked while the page has no computer yet, or lost the one it had.
test("a clicked notification leads to its request once its computer is back", { timeout: 10_000 }, async t => {
  const tet = { id: "grant-home", host: "home", service: "tet", web: true, mode: "control" }, opened = [];
  let home = { home: true, homeId: "home-env", environments: [], threads: [], spaces: [{ id: "personal" }] };
  const wait = Promise.withResolvers();
  const page = portalPage(t, { routes: [tet, hostRoute("mac")], opened,
    async reply(host, action) {
      if (action !== "navigation") return { id: "view", version: 1, state: { environmentId: "env", threadId: "thread" } };
      if (host !== "home") return { environments: [{ environmentId: "env", ready: true }], threads: [] };
      await wait.promise;
      return home;
    } });
  const { portal } = page, route = { mode: "tet", spaceId: "personal", follow: "page:1" };
  const last = () => (({ mode, follow, environmentId, grant }) => ({ mode, follow, environmentId, grant }))(opened.at(-1));
  // Before the first connection. Tet's home answers last, and nothing else opens in its place.
  const started = page.start();
  portal.lead(route);
  await delay(50);
  assert.equal(opened.length, 0);
  wait.resolve();
  await started;
  assert.deepEqual(last(), { mode: "tet", follow: "page:1", environmentId: "home-env", grant: "grant-home" });
  // A later reconnection shows the conversation without leading there again.
  portal.unavailable(page.view);
  while (opened.length < 2) await delay(5);
  assert.equal(last().follow, undefined);
  // The view is gone when the person clicks, and it is about a thread.
  page.view = null;
  portal.lead({ environmentId: "env", threadId: "thread", follow: "page:2", operator: "gone", grant: "old" });
  while (opened.length < 3) await delay(5);
  assert.deepEqual(last(), { mode: undefined, follow: "page:2", environmentId: "env", grant: "grant-mac" });
});

// Seszat looks at Browser when it is asked for the thread's tabs. Otherwise the agent waits up to 15 seconds for its page.
test("a hand-back that answers a request lets the work host look at once", { timeout: 10_000 }, async t => {
  const asked = [], tab = { kind: "preview", tabId: "page", remoteBrowser: { browser: "browser", tab: "page", peer: "mac" } };
  let changed = true;
  const page = portalPage(t, { status: { browserSessions: 1 },
    routes: [hostRoute("mac"), { id: "grant-browser", host: "browser", service: "browser", web: true, mode: "control" }],
    browserTabs: () => ({ shows: id => id === "viewer" ? "page" : undefined, open: async () => ({ id: "viewer" }), call: async () => ({ changed }), leave() {}, close() {} }),
    reply(_, action, data) {
      if (action === "navigation") return { environments: [{ environmentId: "env", ready: true }], threads: [] };
      if (action !== "call") return { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread", threadTabs: [tab] } };
      asked.push([data.method, JSON.parse(JSON.stringify(data.params))]);
      throw new Error("Offline");
    } });
  await page.start();
  const call = (method, params) => page.portal.post("call", { id: page.view.id, method, params });
  const { value: { id } } = await call("threadMediaOpen", { threadId: "thread", tab });
  const change = async (change, moved = true) => {
    changed = moved;
    assert.deepEqual((await call("threadMediaControl", { id, change })).value, { changed: moved });
    await delay(20);
    return asked.splice(0);
  };
  const named = { kind: "preview", tabId: "page" };
  // The answer does not matter, and here it is an error.
  assert.deepEqual(await change({ take: false, request: "page:1" }), [["threadTabOpened", { tab: named, tabId: "page" }]]);
  assert.deepEqual(await change({ take: false, request: "page:1" }, false), []);
  assert.deepEqual(await change({ take: false }), []);
  assert.deepEqual(await change({ take: true }), []);
});

// The thread and the library can be on different computers. Files must never go before their thread, or without a choice.
test("deleting a thread asks its computer first and the home about the reviewed files after", { timeout: 10_000 }, async t => {
  const tet = { id: "grant-home", host: "home", service: "tet", web: true, mode: "control" }, asked = [];
  let keeps = 1, busy = false;
  const page = portalPage(t, { routes: [tet, hostRoute("mac")],
    reply(host, action, data) {
      if (action === "navigation") return host === "home" ? { home: true, homeId: "home-env", fileDeliveryVersion: keeps, environments: [], threads: [], spaces: [{ id: "personal" }] } :
        { environments: [{ environmentId: "env", ready: true }], threads: [] };
      if (action !== "call" && action !== "threadFiles" && action !== "deleteThreadFiles") return { id: "view", version: 1, state: { environmentId: "env", threadId: "thread" } };
      asked.push([host, data.method ?? action]);
      if (busy) throw new Error("Busy.");
      return action === "threadFiles" ? { files: [{ id: "f" }], pending: [], kept: 2 } : action === "deleteThreadFiles" ? { deleted: 1, kept: 0 } : { deleted: 0, kept: 0 };
    } });
  await page.start();
  while (!page.portal.navigation().home) await delay(5);
  const call = async (method, params = {}) => (await page.portal.post("call", { id: page.view.id, method, params })).value;
  assert.equal((await call("threadFiles")).kept, 2);
  await call("deleteThread", { files: [], pending: [] });
  assert.deepEqual(asked.splice(0), [["home", "threadFiles"], ["mac", "deleteThread"]]);
  assert.equal((await call("deleteThread", { files: [{ id: "f" }], pending: [] })).deleted, 1);
  assert.deepEqual(asked.splice(0), [["mac", "deleteThread"], ["home", "deleteThreadFiles"]]);
  busy = true;
  await assert.rejects(call("deleteThread", { files: [{ id: "f" }], pending: [] }));
  assert.deepEqual(asked.splice(0), [["mac", "deleteThread"]]);
});

// Catches a computer that the portal calls by the name from its pairing instead of the one in Fleet.
test("the portal calls every computer by its Fleet name", { timeout: 10_000 }, async t => {
  const machines = () => [{ environmentId: "nas-env", label: "Athena-Seszat" }, { environmentId: "stranger", label: "Zeus" }];
  const page = portalPage(t, { routes: [hostRoute("mac"), hostRoute("nas")],
    names: new Map([["mac", "Hephaistos"], ["nas", "Athena"]]),
    reply(host, action) {
      if (action === "navigation") return { threads: [], environments: [host === "mac" ?
        { environmentId: "env", name: "Hephaistos-Seszat", ready: true } : { environmentId: "nas-env", name: "Athena-Seszat", ready: true }] };
      if (action === "call") return { kind: "handoff", machines: machines() };
      return { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread", host: "Hephaistos-Seszat",
        handoff: { state: "departed", ...machines()[0] }, requests: [{ id: "move", machines: machines() }, { id: "question" },
          // An older host gives the address of a secret the name that now means a page of the remote Browser.
          { id: "secret", kind: "secret", page: { url: "https://dash.example/", host: "dash.example" } }, { id: "asks", kind: "question", page: { tabId: "tab" } }],
        matters: [{ id: "m", thread: { environmentId: "nas-env" }, adopted: { agent: "Codex", host: "Athena-Seszat" } }] } };
    } });
  const { portal } = page;
  await page.start();
  while (portal.navigation().environments.length < 2) await delay(5);
  assert.deepEqual(Array.from(portal.navigation().environments, row => row.name).sort(), ["Athena", "Hephaistos"]);
  const { value } = await portal.post("open", { ...page.view.route });
  const { host, handoff, requests, matters } = value.state;
  assert.deepEqual([host, handoff.label, matters[0].adopted.host], ["Hephaistos", "Athena", "Athena"]);
  // A computer outside this browser's grants keeps the name it was given.
  assert.deepEqual(Array.from(requests[0].machines, row => row.label), ["Athena", "Zeus"]);
  assert.deepEqual(JSON.parse(JSON.stringify(Array.from(requests).slice(2))),
    [{ id: "secret", kind: "secret", site: { url: "https://dash.example/", host: "dash.example" } }, { id: "asks", kind: "question", page: { tabId: "tab" } }]);
  const options = await portal.post("call", { id: value.id, method: "handoffOptions", params: {} });
  assert.deepEqual(Array.from(options.value.machines, row => row.label), ["Athena", "Zeus"]);
});

// A computer with one thread in Personal and in each kind of Space, and the Tet home that placed them.
async function placedPage(t, { ids = ["thread", "open", "hidden", "closed"], mode = "control", home = () => {}, move = null, edit = () => {} } = {}) {
  const sent = [], moved = [];
  const tet = { id: "grant-home", host: "home", service: "tet", web: true, mode, expires: Date.now() + 60_000 };
  const mac = hostRoute("mac"), routes = [mac, tet];
  const space = (id, seesOthers, visibleToOthers) => ({ id, name: id, open: seesOthers && visibleToOthers, seesOthers, visibleToOthers });
  const nav = { home: true, homeId: "home-env", environments: [], threads: [],
    spaces: [space("personal", true, true), space("open", true, true), space("hidden", true, false), space("closed", false, true),
      space("secret", false, false)],
    history: [{ ref: { source: "chatgpt", environmentId: "home-env", threadId: "chat" }, spaceId: "hidden", live: { environmentId: "env", threadId: "hidden" } }],
    assignments: ["open", "hidden", "closed"].map(id => ({ ref: { environmentId: "env", threadId: id }, spaceId: id })) };
  edit(nav);
  const page = portalPage(t, { routes, async reply(host, action, data) {
    if (action === "navigation") return host === "mac" ? { environments: [{ environmentId: "env", ready: true }],
      threads: ids.map(threadId => ({ environmentId: "env", threadId, title: "Title " + threadId })) } : await home(host) ?? nav;
    if (host === "home" && ["previewMove", "move"].includes(action)) {
      moved.push({ action, data });
      if (move) return move(action, data);
      return { readers: [], unavailable: [], preview: "preview-" + data.to };
    }
    if (action === "search") return { hits: host === "mac" ? ids.map(threadId =>
      ({ ref: { source: "seszat", environmentId: "env", threadId }, title: "Title " + threadId, text: "Words" })) : [] };
    if (action === "reserve") {
      page.reserved = [...page.reserved ?? [], data.spaceId];
      return { source: "seszat", environmentId: data.environmentId, threadId: "reserved" };
    }
    if (action === "peekThreads") return data.threadIds.map(threadId => ({ threadId, line: "Said" }));
    if (action === "call") {
      sent.push([data.method, data.id, data.params.excludePersonalGuidance === true]);
      return { ref: { environmentId: "env", threadId: "started" } };
    }
    return { id: data.threadId ?? "draft", version: 1, state: { environmentId: "env", threadId: data.threadId } };
  } });
  const { portal, show } = page;
  await page.start();
  const open = async (threadId, parentThreadId, archive) => {
    const route = { mode: "thread", environmentId: "env", threadId, parentThreadId, archive };
    portal.target(route);
    const { value } = await portal.post("open", route);
    page.view = { route, id: value.id };
    return value.id;
  };
  return { page, portal, routes, tet, mac, sent, moved, nav, open,
    call: (id, method = "send") => portal.post("call", { id, method, params: { text: "Hello" } }),
    // The page rereads its grants when it comes back.
    refresh() { show(false); show(true); },
    async known(is) { while (portal.navigation().home !== is) await delay(5); } };
}

// Catches the hosted page refusing a message because of the thread's Space once the Tet home goes offline.
test("without the Tet home threads in every Space take messages, and only Personal ones fork", { timeout: 10_000 }, async t => {
  const { tet, sent, open, call, refresh, known } = await placedPage(t);
  await known(true);
  const views = {};
  for (const id of ["thread", "open", "hidden", "closed"]) views[id] = await open(id);
  const child = await open("agent", "hidden");
  const continued = await open("hidden", undefined, { source: "chatgpt", environmentId: "home-env", threadId: "chat" });
  await call(views.closed);
  assert.deepEqual(sent.splice(0), [["send", "closed", false]]);
  tet.mode = "offline";
  refresh();
  await known(false);
  for (const method of ["send", "askMemory", "retryMessage"]) {
    for (const id of [...Object.values(views), child, continued]) await call(id, method);
    assert.deepEqual(sent.splice(0), ["thread", "open", "hidden", "closed", "agent", "hidden"].map(id => [method, id, false]));
  }
  // A fork copies the whole history, and only the home can put the copy in a Space.
  for (const id of ["open", "hidden"]) await assert.rejects(call(await open(id), "forkThread"), { status: 503, message: /^Tet must be online/ });
  await call(await open("thread"), "forkThread");
  assert.deepEqual(sent, [["forkThread", "thread", false]]);
});

// Catches the owner's Rules & Skills in a thread whose Space the page does not know, and a continued chat held back there.
test("a thread in an unknown Space takes messages without Rules & Skills", { timeout: 10_000 }, async t => {
  const { tet, sent, open, call, refresh, known } = await placedPage(t, { edit(nav) {
    nav.assignments.find(row => row.ref.threadId === "closed").spaceId = "gone";
    nav.history = [];
  } });
  await known(true);
  const chat = { source: "chatgpt", environmentId: "home-env", threadId: "chat" };
  const views = [await open("closed"), await open("closed", undefined, chat)];
  for (const away of [false, true]) {
    if (away) {
      tet.mode = "offline";
      refresh();
      await known(false);
    }
    for (const id of views) await call(id);
    assert.deepEqual(sent.splice(0), [["send", "closed", true], ["send", "closed", true]]);
  }
});

// Catches a message that overtakes a connecting home, before anything says whether its Space may take it.
test("a message waits for a home that has not yet placed its thread", { timeout: 10_000 }, async t => {
  const answer = Promise.withResolvers();
  const { sent, open, call, known } = await placedPage(t, { home: () => answer.promise });
  const id = await open("closed");
  const sending = call(id);
  await delay(150);
  assert.deepEqual(sent, []);
  answer.resolve();
  await sending;
  assert.deepEqual(sent, [["send", "closed", false]]);
  await known(true);
});

// Catches a message held back because the computer was away when the home spoke, nobody placed the thread, or this page started it.
test("an offline home holds back no message, whatever it said about the thread", { timeout: 10_000 }, async t => {
  const ids = ["thread"];
  const { page, tet, sent, open, call, refresh, known, portal } = await placedPage(t, { ids });
  await known(true);
  tet.mode = "offline";
  refresh();
  await known(false);
  const listed = await open("open"), hidden = await open("hidden"), unseen = await open("unseen");
  for (const id of [listed, hidden, unseen]) await call(id);
  assert.deepEqual(sent.splice(0), [["send", "open", false], ["send", "hidden", false], ["send", "unseen", false]]);
  const draft = await open(undefined);
  await call(draft, "prepareSend");
  page.view = null;
  await call(await open("started"));
  assert.deepEqual(sent.map(([method, id]) => [method, id]), [["prepareSend", "draft"], ["send", "started"]]);
});

// Catches the word of one home deciding for another that took its place.
test("a new Tet grant starts without the placements of the previous one", { timeout: 10_000 }, async t => {
  const { routes, tet, sent, open, call, refresh, known } = await placedPage(t);
  await known(true);
  const id = await open("open");
  routes.splice(routes.indexOf(tet), 1, { ...tet, id: "grant-other", host: "other", mode: "offline" });
  refresh();
  await known(false);
  await assert.rejects(call(id, "forkThread"), { status: 503 });
  await call(id);
  assert.deepEqual(sent.splice(0), [["send", "open", false]]);
  // Without any Tet home there is nothing to wait for.
  routes.pop();
  refresh();
  await delay(50);
  await call(await open("open"));
  assert.deepEqual(sent, [["send", "open", false]]);
});

// Catches Rules & Skills missing where threads follow them whatever the Space's switches say, also in an archived one.
test("the portal offers Rules & Skills for threads in every Space", { timeout: 10_000 }, async t => {
  const { portal, nav, open, known } = await placedPage(t);
  nav.spaces.push({ id: "archived", name: "archived", open: false, seesOthers: true, visibleToOthers: true, archived: true });
  nav.assignments.push({ ref: { environmentId: "env", threadId: "old" }, spaceId: "archived" });
  await known(true);
  const access = {};
  for (const threadId of ["open", "hidden", "closed", "old"]) {
    await open(threadId);
    access[threadId] = portal.guidanceAccess({ mode: "thread", environmentId: "env", threadId })?.spaceId;
  }
  assert.deepEqual(access, { open: "personal", hidden: "personal", closed: "personal", old: "personal" });
});

// Catches a portal move not reaching the home, losing the preview digest, or leaving an open thread treated as Personal after moving into a hidden Space.
test("moving a live thread on the portal updates hidden-Space rules immediately, including in an open view", { timeout: 10_000 }, async t => {
  let holdNav = null;
  const { portal, routes, tet, sent, moved, open, call, refresh, known } = await placedPage(t, {
    home: () => holdNav?.promise,
  });
  await known(true);
  const viewId = await open("open");
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").title, "Title open");
  assert.equal(portal.guidanceAccess({ mode: "thread", environmentId: "env", threadId: "open" })?.spaceId, "personal");

  // Hold background navigation refresh to prove the page updates immediately on move without waiting for a poll.
  holdNav = Promise.withResolvers();
  const preview = await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "secret" } });
  assert.equal(preview.value.preview, "preview-secret");
  await portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } });
  assert.deepEqual(JSON.parse(JSON.stringify(moved)), [
    { action: "previewMove", data: { spaceId: "open", ref: { source: "seszat", environmentId: "env", threadId: "open" }, to: "secret" } },
    { action: "move", data: { spaceId: "open", ref: { source: "seszat", environmentId: "env", threadId: "open" }, to: "secret", preview: "preview-secret" } },
  ]);

  // The list has it in its new Space at once and still names it. The owner's Rules & Skills go along into the hidden Space.
  const row = portal.navigation().threads.find(r => r.threadId === "open");
  assert.equal(row.spaceId, "secret");
  assert.equal(row.title, "Title open");
  assert.equal(portal.guidanceAccess({ mode: "thread", environmentId: "env", threadId: "open" })?.spaceId, "personal");
  await call(viewId);
  assert.deepEqual(sent.splice(0), [["send", "open", false]]);

  // When access to the home then ends, the already-open view refuses sends because it remembers the hidden Space.
  routes.splice(routes.indexOf(tet), 1);
  refresh();
  await known(false);
  await assert.rejects(call(viewId), { status: 503 });
  assert.deepEqual(sent, []);
});

// Catches an offline home, an older home, or a working thread producing a raw error instead of a clear message.
test("portal move reports clear errors for an offline home, an older home, and a working thread", { timeout: 10_000 }, async t => {
  let replyError = null;
  const { portal, tet, open, refresh, known } = await placedPage(t, {
    move() { if (replyError) throw replyError; return { readers: [], unavailable: [], preview: "p" }; },
  });
  await known(true);
  const viewId = await open("thread");

  // Older home without web/channel.mjs forwarding returns 410.
  replyError = Object.assign(new Error("Reopen this thread."), { status: 410 });
  await assert.rejects(portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "open" } }),
    { status: 426, message: "Update Nostreka AI on Tet’s computer to move threads." });

  // Older home whose homeGrant refuses live threads returns 403.
  replyError = Object.assign(new Error("Unavailable through the Tet home."), { status: 403 });
  await assert.rejects(portal.previewMove({ environmentId: "env", threadId: "thread" }, "open"),
    { status: 426, message: "Update Nostreka AI on Tet’s computer to move threads." });

  // Working thread returns 409 with the standard working note.
  replyError = Object.assign(new Error("Wait for the conversation to finish before moving it."), { status: 409 });
  await assert.rejects(portal.previewMove({ environmentId: "env", threadId: "thread" }, "open"),
    { status: 409, message: "Wait for the thread to finish before moving it." });

  // Offline home returns 503 with the standard Tet offline note.
  replyError = null;
  tet.mode = "offline";
  refresh();
  await known(false);
  await assert.rejects(portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "open" } }),
    { status: 503, message: "Tet must be online to move a thread." });
  await assert.rejects(portal.previewMove({ environmentId: "env", threadId: "thread" }, "open"),
    { status: 503, message: "Tet must be online to move a thread." });
});

// Catches a navigation read that started before the move restoring the old assignment and title.
test("a pending navigation read does not restore the old Space after a move", { timeout: 10_000 }, async t => {
  const pendingNavs = [];
  let holdNav = false;
  const { portal, sent, moved, nav, open, call, known } = await placedPage(t, {
    async home() {
      if (!holdNav) return nav;
      const p = Promise.withResolvers();
      pendingNavs.push(p);
      return p.promise;
    },
  });
  await known(true);
  const viewId = await open("open");
  const oldCatalog = structuredClone(nav);

  // Move #1 starts a readNavigation that stays pending across move #2.
  holdNav = true;
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "closed" } });
  await portal.post("call", { id: viewId, method: "move", params: { spaceId: "closed" } });
  while (pendingNavs.length < 1) await delay(5);

  // Move #2 commits to "secret" while navigation read #1 is still in flight.
  // Like Undo, it brings the plan along instead of asking for one, and starts where move #1 left the thread.
  await portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret", preview: "back" } });
  assert.deepEqual(JSON.parse(JSON.stringify(moved.at(-1))), { action: "move", data: { spaceId: "closed",
    ref: { source: "seszat", environmentId: "env", threadId: "open" }, to: "secret", preview: "back" } });

  // Stale navigation read #1 finishes with the old "open" assignment while read #2 is still pending.
  pendingNavs[0].resolve(oldCatalog);
  while (pendingNavs.length < 2) await delay(5);

  // The stale read must NOT restore the old "open" assignment.
  const row = portal.navigation().threads.find(r => r.threadId === "open");
  assert.equal(row.spaceId, "secret");
  await call(viewId);
  assert.deepEqual(sent.splice(0), [["send", "open", false]]);

  // Now post-move navigation read #2 resolves with a later move from another device ("personal") and clears the entry.
  pendingNavs[1].resolve({
    ...oldCatalog,
    assignments: oldCatalog.assignments.map(a => a.ref.threadId === "open" ? { ...a, spaceId: "personal" } : a),
  });
  await delay(20);
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "personal");
});

// Catches a thread started from the page of a Space that lands in Personal, or loses the owner's Rules & Skills in a closed Space.
test("a thread started off screen is reserved in its own Space", { timeout: 10_000 }, async t => {
  const { page, portal, sent, open, known } = await placedPage(t);
  await known(true);
  await open("open");
  const start = async (spaceId, starts = true) => {
    const route = { environmentId: "env", spaceId };
    portal.target(route);
    const { value } = await portal.post("open", { ...route, starts });
    for (const method of ["prepareSend", "send"]) await portal.post("call", { id: value.id, method, params: { text: "Hello" } });
  };
  await start("closed");
  await start("open");
  assert.deepEqual(page.reserved, ["closed", "open"]);
  assert.deepEqual(sent.filter(([method]) => method === "send").map(([, , excluded]) => excluded), [false, false]);
});

// A retry after losing the first response must use the same reservation, even in the visible composer.
test("a split portal reuses the first reservation in the selected Space", { timeout: 10_000 }, async t => {
  const { page, portal, known } = await placedPage(t);
  await known(true);
  const route = { environmentId: "env", spaceId: "closed" };
  portal.target(route);
  const { value: { id } } = await portal.post("open", route);
  page.view = { route, id };
  const prepare = repeat => portal.post("call", { id, method: "prepareSend", params: { repeat } });
  await prepare();
  await prepare({ create: true, ref: { environmentId: "env", threadId: "reserved" } });
  assert.deepEqual(page.reserved, ["closed"]);
});

// Catches private text that starts a thread in Personal once the grant to Tet ends.
// The composer and the page of a Space share this path.
test("a new thread for another Space needs that Space until its message leaves", { timeout: 10_000 }, async t => {
  for (const starts of [true, false]) for (const prepared of [false, true]) {
    const { page, portal, routes, tet, sent, refresh, known } = await placedPage(t);
    await known(true);
    const route = { mode: "thread", environmentId: "env", spaceId: "secret" };
    portal.target(route);
    const { value: { id } } = await portal.post("open", { ...route, starts });
    page.view = starts ? { route: { mode: "space" }, id: "page" } : { route, id };
    const call = method => portal.post("call", { id, method, params: { text: "Private" } });
    if (prepared) await call("prepareSend");
    routes.splice(routes.indexOf(tet), 1);
    refresh();
    await known(false);
    for (const method of prepared ? ["send"] : ["prepareSend", "send"])
      await assert.rejects(call(method), error => /Tet must be online/.test(error.message) && error.status !== 502, `${method}, starts ${starts}`);
    assert.deepEqual(sent.filter(([method]) => method === "send"), []);
  }
});

// Catches the same for a thread that is already in such a Space, also once it is opened again, and a page without Tet
// that waits for a home it never had.
test("a thread in a closed Space takes no message once the grant to Tet ends", { timeout: 10_000 }, async t => {
  let holdNav = false;
  const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, { ids: ["thread", "open", "closed", "lost"],
    home: () => holdNav ? new Promise(() => {}) : undefined, move() { throw Object.assign(new Error("This source is unavailable here."), { status: 404 }); } });
  await known(true);
  const lost = await open("lost");
  // The home did not find this one and has not said yet where it is.
  holdNav = true;
  await assert.rejects(portal.post("call", { id: lost, method: "previewMove", params: { spaceId: "open" } }), { status: 404 });
  const first = await open("closed");
  const grant = async is => {
    if (is) routes.push(tet);
    else routes.splice(routes.indexOf(tet), 1);
    refresh();
    await known(is);
  };
  await grant(false);
  await assert.rejects(call(first), { status: 503 });
  await portal.post("close", { id: first });
  for (const id of ["closed", "lost"]) for (const method of ["prepareSend", "send", "forkThread"])
    await assert.rejects(call(await open(id), method), { status: 503 }, `${id} ${method}`);
  await call(await open("open"));
  await call(await open("unknown"));
  assert.deepEqual(sent.splice(0), [["send", "open", false], ["send", "unknown", false]]);
  holdNav = false;
  // The home is back and has moved the thread, so its new word counts, also after its next departure.
  nav.assignments = nav.assignments.map(row => row.ref.threadId === "closed" ? { ...row, spaceId: "open" } : row);
  await grant(true);
  await call(await open("closed"));
  await grant(false);
  await call(await open("closed"));
  assert.deepEqual(sent, [["send", "closed", false], ["send", "closed", false]]);
});

// Catches a home that never placed the thread hiding what another one said about it.
test("a closed Space counts whichever of two homes loses its grant last", { timeout: 10_000 }, async t => {
  for (const order of [[0, 1], [1, 0]]) {
    const other = Promise.withResolvers();
    const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, { home(host) {
      if (host !== "other") return;
      other.resolve();
      return { ...nav, assignments: [] };
    } });
    await known(true);
    const homes = [tet, { ...tet, id: "grant-other", host: "other" }];
    routes.push(homes[1]);
    refresh();
    await other.promise;
    await delay(20);
    await call(await open("closed"));
    assert.deepEqual(sent.splice(0), [["send", "closed", false]]);
    for (const at of order) {
      routes.splice(routes.indexOf(homes[at]), 1);
      refresh();
      await delay(20);
    }
    for (const method of ["prepareSend", "send"]) await assert.rejects(call(await open("closed"), method), { status: 503 }, `${order} ${method}`);
    await call(await open("open"));
    assert.deepEqual(sent, [["send", "open", false]]);
    assert.equal(portal.navigation().home, false);
  }
});

// Catches an older home's move into an open Space outliving what a later home said.
test("a closed Space counts although an earlier home had moved the thread to an open one", { timeout: 10_000 }, async t => {
  let holdNav = false;
  const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, { home: host => host === "other" ?
    { ...nav, assignments: [{ ref: { environmentId: "env", threadId: "thread" }, spaceId: "closed" }] } : holdNav ? new Promise(() => {}) : undefined });
  await known(true);
  const id = await open("thread");
  // The grant ends before the home lists its own move.
  holdNav = true;
  for (const method of ["previewMove", "move"]) await portal.post("call", { id, method, params: { spaceId: "open" } });
  const grant = async (home, is) => {
    if (is) routes.push(home);
    else routes.splice(routes.indexOf(home), 1);
    refresh();
    await known(is);
  };
  const other = { ...tet, id: "grant-other", host: "other" };
  await grant(tet, false);
  await grant(other, true);
  await call(await open("thread"));
  assert.deepEqual(sent, [["send", "thread", false]]);
  await grant(other, false);
  for (const method of ["prepareSend", "send"]) await assert.rejects(call(await open("thread"), method), { status: 503 }, method);
});

test("a page that never had Tet sends and forks", { timeout: 10_000 }, async t => {
  const page = portalPage(t, { routes: [hostRoute("mac")], reply: (_, action, data) => action === "navigation" ?
    { environments: [{ environmentId: "env", ready: true }], threads: [{ environmentId: "env", threadId: "thread" }] } :
    { id: "view", version: 1, state: { environmentId: "env", threadId: data.threadId } } });
  await page.start();
  for (const method of ["prepareSend", "send", "forkThread"]) await page.portal.post("call", { id: page.view.id, method, params: {} });
});

// A page reads a computer it does not show only once, so a partial first list would hide old threads for good.
test("a partial first list is followed by the whole one", { timeout: 10_000 }, async t => {
  const asked = [];
  const current = { environmentId: "env", threadId: "current" }, old = { environmentId: "env", threadId: "old" };
  const page = portalPage(t, { routes: [hostRoute("mac")], reply(_, action, data) {
    if (action !== "navigation") return { id: "view", version: 1, state: { environmentId: "env", threadId: data.threadId } };
    asked.push(data.partial);
    return { environments: [{ environmentId: "env", ready: true }], ...(data.partial ? { threads: [current], partial: true } : { threads: [current, old] }) };
  } });
  await page.start();
  while (page.portal.navigation().threads.length < 2) await delay(5);
  assert.deepEqual(asked, [true, false]);
});

// Catches an uncertain move (lost reply / 5xx) or a closed view aborting move and keeping the old placement.
test("an uncertain or view-aborted move keeps stricter Space rules and does not abort in-flight move", { timeout: 10_000 }, async t => {
  let moveHandler = null, holdNav = false;
  const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, {
    home: () => holdNav ? new Promise(() => {}) : nav,
    move(action, data) { return moveHandler ? moveHandler(action, data) : { readers: [], unavailable: [], preview: "p-" + data.to }; },
  });
  await known(true);
  const viewId = await open("open");

  // 1) Clear 4xx refusal removes the in-flight entry and keeps "open".
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "secret" } });
  moveHandler = () => { throw Object.assign(new Error("Access changed."), { status: 409 }); };
  await assert.rejects(portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } }), { status: 409 });
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "open");
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").title, "Title open");

  // 2) Lost reply (503 / 5xx): treated as the stricter of "open" and "secret".
  holdNav = true;
  moveHandler = (action, data) => {
    if (action === "move") throw Object.assign(new Error("Gateway error"), { status: 502 });
    return { readers: [], unavailable: [], preview: "p-" + data.to };
  };
  await assert.rejects(portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } }), { status: 502 });
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "secret");
  await call(viewId);
  assert.deepEqual(sent.splice(0), [["send", "open", false]]);
  routes.splice(routes.indexOf(tet), 1);
  refresh();
  await known(false);
  await assert.rejects(call(viewId), { status: 503 });
  assert.deepEqual(sent, []);

  // Give access to Tet back; fresh navigation clears the uncertain entry.
  holdNav = false;
  routes.push(tet);
  refresh();
  await known(true);

  // 3) Closing the view while move is in flight must not abort the move on the home.
  const viewId2 = await open("open");
  await portal.post("call", { id: viewId2, method: "previewMove", params: { spaceId: "secret" } });
  const gate = Promise.withResolvers();
  let moveCompleted = false;
  moveHandler = async (action, data) => {
    if (action === "move") {
      await gate.promise;
      moveCompleted = true;
    }
    return { readers: [], unavailable: [], preview: "p-" + data.to };
  };
  const viewAbort = new AbortController();
  const moving = portal.post("call", { id: viewId2, method: "move", params: { spaceId: "secret" } }, viewAbort.signal);
  await delay(10);
  viewAbort.abort();
  await portal.post("close", { id: viewId2 });
  gate.resolve();
  await assert.rejects(moving, { status: 410 });
  assert.equal(moveCompleted, true, "closing the view must not abort an already-sent move");
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "secret");
});

// Catches a refused retry erasing what an earlier move already changed, so the page trusts the old Space again.
test("a refused retry keeps the outcome of the earlier move", { timeout: 10_000 }, async t => {
  let answer = null, holdNav = false;
  const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, {
    home: () => holdNav ? new Promise(() => {}) : nav,
    move(action, data) {
      if (action === "move" && answer) throw Object.assign(new Error("Refused"), { status: answer });
      return { readers: [], unavailable: [], preview: "p-" + data.to };
    },
  });
  await known(true);
  holdNav = true;
  const viewId = await open("thread");
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "secret" } });
  await portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } });
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "open" } });
  answer = 409;
  await assert.rejects(portal.post("call", { id: viewId, method: "move", params: { spaceId: "open" } }), { status: 409 });
  assert.equal(portal.navigation().threads.find(r => r.threadId === "thread").spaceId, "secret");
  routes.splice(routes.indexOf(tet), 1);
  refresh();
  await known(false);
  await assert.rejects(call(viewId), { status: 503 });
  assert.deepEqual(sent, []);
});

// Catches the page trusting its old Space after the home said the thread is no longer there.
test("a thread the home does not find where the page expects it stays closed until the home says where it is", { timeout: 10_000 }, async t => {
  for (const refusedAction of ["previewMove", "move"]) {
    let holdNav = false;
    const { portal, routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t, {
      home: () => holdNav ? new Promise(() => {}) : nav,
      move(action, data) {
        if (action === refusedAction) throw Object.assign(new Error("This source is unavailable here."), { status: 404 });
        return { readers: [], unavailable: [], preview: "p-" + data.to };
      },
    });
    await known(true);
    const viewId = await open("open");
    const row = () => portal.navigation().threads.find(r => r.threadId === "open");
    const found = async () => (await portal.post("search", { id: viewId, query: "words", spaceId: "personal" })).value.hits
      .some(hit => hit.ref.threadId === "open");
    const guidance = () => portal.guidanceAccess({ mode: "thread", environmentId: "env", threadId: "open" })?.spaceId;
    assert.equal(await found(), true);
    assert.equal(guidance(), "personal");
    const peek = () => portal.post("call", { id: viewId, method: "peekThreads", params: { environmentId: "env", threadIds: ["open"] } });
    assert.deepEqual((await peek()).value, [{ threadId: "open", line: "Said" }]);
    // Another device moved it into a hidden Space. This page still believes in "open" and moves it on.
    holdNav = true;
    if (refusedAction === "move") await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "personal" } });
    await assert.rejects(portal.post("call", { id: viewId, method: refusedAction, params: { spaceId: "personal" } }),
      { status: 404, message: "This thread is no longer in that Space. The list will show where it is now." });
    assert.equal(row().title, undefined);
    assert.equal(await found(), false);
    assert.equal(guidance(), undefined);
    await assert.rejects(peek(), { status: 410 });
    await call(viewId);
    assert.deepEqual(sent.splice(0), [["send", "open", true]]);
    routes.splice(routes.indexOf(tet), 1);
    refresh();
    await known(false);
    await assert.rejects(call(viewId), { status: 503 });
    assert.deepEqual(sent, []);

    nav.assignments = nav.assignments.map(a => a.ref.threadId === "open" ? { ...a, spaceId: "closed" } : a);
    holdNav = false;
    routes.push(tet);
    refresh();
    await known(true);
    assert.equal(row().spaceId, "closed");
    assert.equal(row().title, "Title open");
  }
});

// Catches the late failure of one move hiding the result of a newer move of the same thread.
test("a newer move of a thread wins over an older one that fails later", { timeout: 10_000 }, async t => {
  const first = Promise.withResolvers();
  let moving = false;
  const { portal, nav, open, known } = await placedPage(t, {
    home: () => moving ? new Promise(() => {}) : nav,
    move(action, data) {
      if (action === "move" && data.to === "closed") return first.promise;
      return { readers: [], unavailable: [], preview: "p-" + data.to };
    },
  });
  await known(true);
  moving = true;
  const one = await open("open"), two = await open("open");
  const older = portal.post("call", { id: one, method: "move", params: { spaceId: "closed", preview: "p" } });
  await delay(5);
  await portal.post("call", { id: two, method: "move", params: { spaceId: "secret", preview: "p" } });
  first.reject(Object.assign(new Error("Gateway error"), { status: 502 }));
  await assert.rejects(older, { status: 502 });
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "secret");
});

// Catches a failed move leaving the thread restricted although the home is online and can say where it is.
test("after a failed move the page asks the home where the thread is", { timeout: 10_000 }, async t => {
  const { portal, open, known } = await placedPage(t, {
    move(action, data) {
      if (action === "move") throw Object.assign(new Error("Gateway error"), { status: 502 });
      return { readers: [], unavailable: [], preview: "p-" + data.to };
    },
  });
  await known(true);
  const viewId = await open("open");
  const place = () => portal.navigation().threads.find(r => r.threadId === "open").spaceId;
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "secret" } });
  await assert.rejects(portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } }), { status: 502 });
  assert.equal(place(), "secret");
  while (place() !== "open") await delay(5);
});

// Catches a second Tet grant appearing during a move stopping known from updating and letting the old assignment win.
test("a second Tet grant appearing during a move does not let the old known assignment win", { timeout: 10_000 }, async t => {
  const gate = Promise.withResolvers(), reads = [];
  let holdNav = false;
  const { portal, routes, nav, sent, open, call, refresh, known } = await placedPage(t, {
    home() {
      if (!holdNav) return nav;
      reads.push(Promise.withResolvers());
      return reads.at(-1).promise;
    },
    async move(action, data) {
      if (action === "move") await gate.promise;
      return { readers: [], unavailable: [], preview: "p-" + data.to };
    },
  });
  await known(true);
  const viewId = await open("open");
  await portal.post("call", { id: viewId, method: "previewMove", params: { spaceId: "secret" } });
  const moving = portal.post("call", { id: viewId, method: "move", params: { spaceId: "secret" } });
  await delay(10);
  // A second Tet grant appears while move is in flight.
  holdNav = true;
  routes.push({ id: "grant-home-2", host: "home2", service: "tet", web: true, mode: "offline", expires: Date.now() + 60_000 });
  refresh();
  await delay(10);
  gate.resolve();
  await moving.catch(() => {});
  // The home confirms the move. Its answer must replace the old assignment although two homes are never listed together.
  while (!reads.length) await delay(5);
  nav.assignments = nav.assignments.map(a => a.ref.threadId === "open" ? { ...a, spaceId: "secret" } : a);
  for (const read of reads) read.resolve(nav);
  await delay(20);
  // Once access to both ends, the move into "secret" must block sends.
  for (const last of [false, true]) {
    routes.splice(1, 1);
    refresh();
    await delay(20);
    assert.equal(routes.length === 1, last);
  }
  await assert.rejects(call(viewId), { status: 503 });
  assert.deepEqual(sent, []);
});

// Catches a continued imported chat whose live assignment moved to a hidden Space on another device keeping the rules of the old one.
test("a continued import moved to a hidden Space on another device takes no message once access to the home ends", { timeout: 10_000 }, async t => {
  const { routes, tet, nav, sent, open, call, refresh, known } = await placedPage(t);
  await known(true);
  // Simulate history still saying "open" while the live assignment moved to "secret".
  nav.history.push({ ref: { source: "chatgpt", environmentId: "home-env", threadId: "chat2" }, spaceId: "open", live: { environmentId: "env", threadId: "closed" } });
  nav.assignments = nav.assignments.map(a => a.ref.threadId === "closed" ? { ...a, spaceId: "secret" } : a);
  const viewId = await open("closed", undefined, { source: "chatgpt", environmentId: "home-env", threadId: "chat2" });
  await call(viewId);
  assert.deepEqual(sent.splice(0), [["send", "closed", false]]);
  routes.splice(routes.indexOf(tet), 1);
  refresh();
  await known(false);
  await assert.rejects(call(viewId), { status: 503 });
  assert.deepEqual(sent, []);
});

// Catches a disconnect and reconnect during an in-flight move reading the pre-move Space, then sending once access to Tet ended (nostreka#c4az).
test("reconnecting during an in-flight move waits for the move before answering navigation", { timeout: 10_000 }, async t => {
  const gate = Promise.withResolvers(), moveStarted = Promise.withResolvers();
  const sent = [];
  const space = (id, seesOthers, visibleToOthers) => ({ id, name: id, open: seesOthers && visibleToOthers, seesOthers, visibleToOthers });
  let spaceOfOpen = "open", catalogReads = 0;
  const tetHome = {
    homeEnvironmentId: "home-env",
    async request({ method, params }, signal) {
      if (method === "changes") return new Promise(() => {});
      if (method === "panel") return { status: 200, data: { value: { notifications: [] } } };
      if (method === "catalog") {
        catalogReads++;
        return { status: 200, data: { value: {
          homeEnvironmentId: "home-env",
          spaces: [space("personal", true, true), space("open", true, true), space("secret", false, false)],
          assignments: [{ ref: { source: "seszat", environmentId: "env", threadId: "open" }, spaceId: spaceOfOpen }],
          history: [],
        } } };
      }
      if (method === "previewMove") return { status: 200, data: { value: { readers: [], unavailable: [], preview: "p-" + params.to } } };
      if (method === "move") {
        moveStarted.resolve();
        // Simulate a home that commits even if the original channel closed while checking whether the thread is busy.
        assert.equal(signal?.aborted, false, "move request must not abort on channel close");
        await gate.promise;
        spaceOfOpen = params.to;
        return { status: 200, data: { value: { readers: [], unavailable: [], preview: "p-" + params.to } } };
      }
      throw new Error("unexpected tet method: " + method);
    },
  };
  const tet = { id: "grant-home", host: "home", service: "tet", web: true, mode: "control", expires: Date.now() + 60_000 };
  const mac = hostRoute("mac"), routes = [mac, tet];
  const homeServers = [];
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const channels = [];
  t.after(() => {
    window.dispatchEvent(new Event("pagehide"));
    for (const c of channels) c.stop(4000);
  });
  const client = { id: "browser", unlocked: true, attach() {}, routes: async () => routes.map(r => ({ ...r })), async status() { return {}; } };
  function connectRoute({ host }, options) {
    if (host === "home") {
      let active = true;
      const server = { binary: true, close() { channel.stop(4000); }, async send(msg) { if (active) channel.onmessage?.(JSON.parse(JSON.stringify(msg))); } };
      serveDevice(server, "browser", { tet: tetHome, web: true }, () => active);
      homeServers.push(server);
      const channel = { binary: true, host, get active() { return active; }, relayOnly() {}, recordUse() {},
        stop(code) {
          if (!active) return;
          active = false;
          channel.onclose?.(code);
          server.onclose?.(code);
          options.onclose(code, "offline");
        },
        close: () => channel.stop(4000),
        async send(msg) { if (active) server.onmessage?.(JSON.parse(JSON.stringify(msg))); } };
      channels.push(channel);
      setTimeout(() => options.onopen(channel), 1);
      return channel;
    }
    const channel = { binary: true, host, active: true, relayOnly() {}, recordUse() {},
      stop(code) { if (!channel.active) return; channel.active = false; channel.onclose?.(code); options.onclose(code, "offline"); },
      close: () => channel.stop(4000),
      async send({ request, action, data }) {
        await delay(1);
        let value;
        if (action === "navigation") value = { environments: [{ environmentId: "env", ready: true }], threads: [{ environmentId: "env", threadId: "open", title: "Title open" }] };
        else if (action === "call") { sent.push([data.method, data.id, data.params.excludePersonalGuidance === true]); value = { ref: { environmentId: "env", threadId: "open" } }; }
        else value = { id: data.threadId ?? "open", version: 1, state: { environmentId: "env", threadId: data.threadId ?? "open" } };
        channel.onmessage({ request, status: 200, value });
      } };
    channels.push(channel);
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  async function attachControl(origin, info, { onlost }) {
    return { close() { for (const c of channels) c.stop(4000); }, subscribe() {}, lose(code) { this.close(); onlost(code, this); } };
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function")
    .replace('import("./browser.js")', "Promise.resolve({})") + "\nconnectPortal", { ...exchanges, connectRoute, joinParts, readHosts, refusals, attachControl, document, window, crypto, AbortController, AbortSignal,
    BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem() {} }, forgetDevice() {}, t: en => en, button() {},
    device: async () => ({ client, names: new Map() }) });
  const opened = Promise.withResolvers();
  let view = null;
  const portal = connectPortal({ gate() {}, resetView() { view = null; }, renderNav() {}, guidanceChanged() {},
    forget() {}, pause() {}, active: () => view, restore: () => ({}),
    async open(route) {
      const next = { ...route, environmentId: "env", threadId: "open", mode: "thread" };
      portal.target(next);
      const { value } = await portal.post("open", next);
      view = { route: next, id: value.id };
      opened.resolve();
    } });
  await portal.start();
  await opened.promise;
  const known = async is => { while (portal.navigation().home !== is) await delay(5); };
  const refresh = () => { document.hidden = true; document.dispatchEvent(new Event("visibilitychange")); document.hidden = false; document.dispatchEvent(new Event("visibilitychange")); };
  await known(true);

  // 1. Move the thread into a hidden Space; the home is still checking before committing.
  await portal.post("call", { id: view.id, method: "previewMove", params: { spaceId: "secret" } });
  const moveCall = portal.post("call", { id: view.id, method: "move", params: { spaceId: "secret" } });
  moveCall.catch(() => {});
  await moveStarted.promise;

  // 2. The home channel drops and reconnects before the move commits.
  const readsBefore = catalogReads;
  const firstHome = channels.findLast(c => c.host === "home");
  firstHome.stop(4000);
  while (channels.filter(c => c.host === "home").length < 2) await delay(5);

  // 3. The reconnected channel must wait for the in-flight move rather than returning the pre-move Space.
  await delay(20);
  assert.equal(catalogReads, readsBefore, "reconnected navigation must wait for the in-flight move");
  gate.resolve();
  await assert.rejects(moveCall);
  while (catalogReads <= readsBefore) await delay(5);
  await delay(20);
  assert.equal(portal.navigation().threads.find(r => r.threadId === "open").spaceId, "secret");

  // 4. Access to Tet ends before any separate push arrives; the page must hold back sends.
  routes.splice(routes.indexOf(tet), 1);
  refresh();
  await known(false);
  await assert.rejects(portal.post("call", { id: view.id, method: "send", params: { text: "Hello" } }), { status: 503 });
  assert.deepEqual(sent, []);
});

// Web portal Rules & Skills harness: exercises remembered and "Don't remember" sessions, two Spaces,
// offline/reconnect, lock without network, device removal, expiry, and older-home fallback.
async function guidancePortal(t, { trusted = true, directHome = true, expires } = {}) {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const document = Object.assign(new EventTarget(), { hidden: false });
  const routes = [{ id: "tet-1", host: "home", service: "tet", web: true, mode: "control", ...(expires !== undefined && { expires }) }];
  const spaces = [
    { id: "personal", name: "Personal", open: true },
    { id: "work", name: "Work", open: false },
  ];
  const entries = new Map([["personal", { revision: 1, entries: [] }], ["work", { revision: 1, entries: [] }]]);
  const state = {
    directHome,
    useCount: 0,
    allowTabCalled: 0,
    leftDevice: 0,
    holdLeave: null,
    holdEdit: null,
    holdNav: null,
    view: null,
    controls: [],
    channels: [],
    gates: [],
    forgotten: 0,
  };
  const client = {
    id: "web-browser",
    unlocked: true,
    attach() {},
    routes: async () => routes.map(r => ({ ...r })),
    async status() { return { version: 1 }; },
    lock() { client.unlocked = false; },
    async allowTabGuidance() { state.allowTabCalled++; },
    async revoke() {},
  };
  function connectRoute({ host }, options) {
    const channel = {
      binary: true,
      active: true,
      relayOnly() {},
      recordUse() { state.useCount++; },
      stop(code) {
        if (!channel.active) return;
        channel.active = false;
        channel.onclose?.(code);
        options.onclose(code, "offline");
      },
      close: () => channel.stop(4000),
      async send({ request, action, data }) {
        await delay(1);
        try {
          let value;
          if (action === "navigation") {
            if (state.holdNav) await state.holdNav.promise;
            value = {
              environments: [], threads: [], home: true, homeId: "home-env",
              contact: { environmentId: "home-env", threadId: "tet-thread" },
              spaces, assignments: [], history: [],
              ...(state.directHome && { guidance: true }),
            };
          } else if (action === "open") {
            value = {
              id: "tet-view-" + (data.spaceId || "personal"), version: 1, revision: 1,
              state: { mode: "tet", contactOnly: true, environmentId: "home-env", spaceId: data.spaceId || "personal" },
            };
          } else if (action === "guidance") {
            if (!state.directHome) throw Object.assign(new Error("Guidance access unavailable."), { status: 403 });
            const { method, spaceId, params } = data;
            const bucket = entries.get(spaceId);
            if (!bucket) throw Object.assign(new Error("Unknown Space."), { status: 404 });
            if (method === "getGuidance") {
              value = { revision: bucket.revision, entries: [...bucket.entries] };
            } else if (method === "editGuidance") {
              if (state.holdEdit) await state.holdEdit.promise;
              if (!channel.active) return;
              if (params.baseRevision !== bucket.revision) throw Object.assign(new Error("Stale revision."), { status: 409 });
              bucket.revision++;
              bucket.entries.push({ name: params.name, instructions: params.instructions });
              value = { revision: bucket.revision, entries: [...bucket.entries] };
            } else {
              throw Object.assign(new Error("Forbidden."), { status: 403 });
            }
          } else {
            value = {};
          }
          if (!channel.active) return;
          channel.onmessage({ request, status: 200, value });
        } catch (error) {
          if (!channel.active) return;
          channel.onmessage({ request, status: error.status || 500, error: error.message });
        }
      },
    };
    state.channels.push(channel);
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  async function attachControl(origin, info, { onchange, onlost }) {
    const control = {
      version: 1,
      close() { for (const c of state.channels) c.stop(4000); },
      subscribe() {},
      refresh() { onchange(control); },
      lose(code) { control.close(); onlost(code, control); },
    };
    state.controls.push(control);
    return control;
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function")
    .replace('import("./browser.js")', "Promise.resolve({})") + "\nconnectPortal", {
    ...exchanges, connectRoute, joinParts, readHosts, refusals, attachControl, document, window, crypto, AbortController, AbortSignal,
    BroadcastChannel: class { close() {} }, isSecureContext: true, location: { replace() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => trusted ? "web-browser" : null },
    sessionStorage: { getItem: () => trusted ? null : "web-browser" },
    browserSlot: "nostreka.browser", signInSlot: "nostreka.sign-in",
    forgetDevice() {},
    leaveDevice: async () => {
      state.leftDevice++;
      if (state.holdLeave) await state.holdLeave.promise;
    },
    t: en => en, button() {},
    device: async () => ({ client, trusted, names: new Map([["home", "Athena"]]) }),
  });
  const ready = Promise.withResolvers();
  const portal = connectPortal({
    gate: title => state.gates.push(title),
    resetView() { state.view = null; },
    renderNav() {},
    guidanceChanged() {},
    forget() { state.forgotten++; },
    pause() {},
    active: () => state.view,
    restore: () => ({}),
    async open(route) {
      const next = { mode: "tet", spaceId: route.spaceId || "personal", environmentId: "home-env" };
      portal.target(next);
      const { value } = await portal.post("open", next);
      state.view = { route: next, id: value.id, controller: new AbortController() };
      ready.resolve();
    },
  });
  await portal.start();
  await ready.promise;
  async function openSpace(spaceId) {
    const next = { mode: "tet", spaceId, environmentId: "home-env" };
    portal.target(next);
    const { value } = await portal.post("open", next);
    state.view = { route: next, id: value.id, controller: new AbortController() };
    const viewState = { ...value.state, guidanceAccess: undefined };
    viewState.guidanceAccess = portal.guidanceAccess(viewState);
    return viewState;
  }
  return { portal, client, routes, state, entries, openSpace, document };
}

test("web portal edits Rules & Skills across two Spaces in both remembered and Don't remember modes without a 30-minute limit", { timeout: 10_000 }, async t => {
  for (const trusted of [true, false]) {
    const { portal, state, entries, openSpace, document } = await guidancePortal(t, { trusted });
    assert.equal(portal.trusted(), trusted);
    // Edit in two Spaces directly without any per-Space permission or passphrase.
    for (const spaceId of ["personal", "work"]) {
      const viewState = await openSpace(spaceId);
      const access = viewState.guidanceAccess;
      assert.equal(access?.direct, true);
      assert.equal(access?.grant, "tet-1");
      assert.equal(access?.ready, true);
      assert.equal(access?.offline, false);
      // Switching to another browser tab keeps direct editing open (no lost form draft or false save error).
      document.hidden = true;
      assert.equal(portal.guidanceAccess(viewState)?.direct, true);
      document.hidden = false;
      // Attempting legacy allow/revoke flow is refused when direct access is active.
      await assert.rejects(portal.changeGuidance(state.view, viewState, "pass"), { status: 410 });
      assert.equal(state.allowTabCalled, 0);
      const useBefore = state.useCount;
      const before = await portal.guidance(state.view, viewState, "getGuidance", { environmentId: "home-env", spaceId });
      await portal.guidance(state.view, viewState, "editGuidance", {
        environmentId: "home-env", spaceId, action: "save", kind: "instruction",
        name: `rule-${spaceId}`, instructions: "Be direct.", baseRevision: before.revision,
      });
      assert.ok(state.useCount > useBefore, "guidance edits record active session use");
      assert.deepEqual(entries.get(spaceId).entries.map(e => e.name), [`rule-${spaceId}`]);
    }
    // Read-only view never receives guidance editing access.
    const roState = { mode: "tet", contactOnly: true, environmentId: "home-env", spaceId: "personal", readOnly: true };
    assert.equal(portal.guidanceAccess(roState), undefined);
  }

  // Older Tet home (without `guidance: true` on navigation) still falls back to per-Space grants.
  const older = await guidancePortal(t, { trusted: true, directHome: false });
  const oldState = await older.openSpace("personal");
  assert.equal(oldState.guidanceAccess?.direct, undefined);
  assert.equal(oldState.guidanceAccess?.grant, undefined);
  assert.equal(oldState.guidanceAccess?.ready, false);
});

test("web portal ends guidance editing immediately on offline, lock without network, removal, and expiry", { timeout: 10_000 }, async t => {
  // 1. Offline -> reconnect re-checks access before resuming.
  const { portal, routes, state, entries, openSpace } = await guidancePortal(t, { trusted: true });
  const viewState = await openSpace("personal");
  assert.equal(viewState.guidanceAccess?.direct, true);
  routes[0].mode = "offline";
  state.controls.at(-1).refresh();
  await delay(60);
  const offlineAccess = portal.guidanceAccess(viewState);
  assert.equal(offlineAccess?.offline, true);
  assert.equal(offlineAccess?.direct, true);
  await assert.rejects(portal.guidance(state.view, viewState, "editGuidance", {
    environmentId: "home-env", spaceId: "personal", name: "offline-rule", instructions: "x", baseRevision: 1,
  }), { status: 503 });

  // Reconnect: stays offline while fresh navigation is still loading, then resumes once confirmed.
  state.holdNav = Promise.withResolvers();
  routes[0].mode = "control";
  state.controls.at(-1).refresh();
  await delay(60);
  assert.equal(portal.guidanceAccess(viewState)?.offline, true);
  state.holdNav.resolve();
  state.holdNav = null;
  await delay(60);
  assert.equal(portal.guidanceAccess(viewState)?.offline, false);
  await portal.guidance(state.view, viewState, "editGuidance", {
    environmentId: "home-env", spaceId: "personal", name: "after-reconnect", instructions: "ok", baseRevision: 1,
  });
  assert.deepEqual(entries.get("personal").entries.map(e => e.name), ["after-reconnect"]);

  // 2. Local lock ends access immediately even when network leaveDevice never replies.
  state.holdLeave = Promise.withResolvers();
  const leaving = portal.leave();
  assert.equal(portal.guidanceAccess(viewState), undefined);
  await assert.rejects(portal.guidance(state.view, viewState, "editGuidance", {
    environmentId: "home-env", spaceId: "personal", name: "after-lock", instructions: "no", baseRevision: 2,
  }), { status: 403 });
  assert.equal(state.forgotten, 1);
  state.holdLeave.resolve();
  await leaving;

  // 3. Remote device removal (control 4003) aborts in-flight edit and prevents saving.
  const removed = await guidancePortal(t, { trusted: false });
  const remState = await removed.openSpace("personal");
  removed.state.holdEdit = Promise.withResolvers();
  const inflight = assert.rejects(removed.portal.guidance(removed.state.view, remState, "editGuidance", {
    environmentId: "home-env", spaceId: "personal", name: "stale", instructions: "no", baseRevision: 1,
  }));
  await delay(10);
  removed.state.controls.at(-1).lose(4003);
  removed.state.holdEdit.resolve();
  await inflight;
  assert.equal(removed.portal.guidanceAccess(remState), undefined);
  assert.deepEqual(removed.entries.get("personal").entries, []);

  // 4. Expired session route ends access for both reading and editing.
  const expiring = await guidancePortal(t, { trusted: true, expires: Date.now() + 60_000 });
  const expState = await expiring.openSpace("personal");
  assert.equal(expState.guidanceAccess?.direct, true);
  expiring.routes[0].expires = Date.now() - 1;
  expiring.state.controls.at(-1).refresh();
  await delay(60);
  assert.equal(expiring.portal.guidanceAccess(expState), undefined);
  await assert.rejects(expiring.portal.guidance(expiring.state.view, expState, "editGuidance", {
    environmentId: "home-env", spaceId: "personal", name: "expired", instructions: "no", baseRevision: 1,
  }), { status: 403 });
});

// A work computer has no library. Its confirmed files must open while it is off, and a deleted one must not come back from it.
test("the portal opens a confirmed file from the home, also without its computer", { timeout: 10_000 }, async t => {
  // Browsers have it. This Node may not.
  Uint8Array.prototype.toBase64 ??= function () { return Buffer.from(this).toString("base64"); };
  const calls = [];
  let answer = () => ({ name: "offer.pdf", size: 0 });
  const page = portalPage(t, { routes: [hostRoute("mac"), { ...hostRoute("home"), service: "tet" }], reply(host, action, data) {
    if (action === "navigation") return host === "mac" ? { environments: [{ environmentId: "env", ready: true }],
      threads: [{ environmentId: "env", threadId: "thread" }] } : { home: true, homeId: "home-env", environments: [], threads: [],
      spaces: [{ id: "personal" }, { id: "work", name: "Work" }],
      assignments: [{ ref: { environmentId: "env", threadId: "thread" }, spaceId: "work" }] };
    if (action === "open") return { id: host + "-view", version: 1, state: host === "mac" ? { environmentId: "env", threadId: "thread" } : {} };
    if (action !== "call") return {};
    calls.push([host, data.method, data.params.id ?? data.params.ref?.fileId]);
    return host === "home" ? answer() : { name: "copy.pdf", size: 0 };
  } });
  await page.start();
  while (!page.portal.libraryOnline() || !page.portal.navigation().home) await delay(5);
  const saved = { spaceId: "work", id: "item", versionId: "r1" };
  const preview = async (extra = { saved }) => {
    calls.length = 0;
    const { value } = await page.portal.post("call", { id: page.view.id, method: "previewFile", params: { ref: { fileId: "file" }, ...extra } });
    return value.name;
  };
  assert.equal(await preview(), "offer.pdf");
  assert.deepEqual(calls, [["home", "openSaved", "item"]]);
  await page.portal.post("call", { id: page.view.id, method: "savedChunk", params: { ...saved, offset: 1024 } });
  assert.deepEqual(calls.at(-1), ["home", "savedChunk", "item"]);
  assert.equal(await preview({}), "copy.pdf");
  // A file that belongs to another Space than its thread is not asked for there.
  assert.equal(await preview({ saved: { ...saved, spaceId: "personal" } }), "copy.pdf");
  const refuse = status => () => { throw Object.assign(new Error("Refused"), { status }); };
  answer = refuse(503);
  assert.equal(await preview(), "copy.pdf");
  for (const status of [403, 404, 410]) {
    answer = refuse(status);
    await assert.rejects(preview(), { status });
    // An outage after that must not bring the message's copy back. Only the library can.
    answer = refuse(503);
    await assert.rejects(preview(), { status });
    assert.deepEqual(calls, [["home", "openSaved", "item"]]);
    answer = () => ({ name: "offer.pdf", size: 0 });
    assert.equal(await preview(), "offer.pdf");
  }
  answer = refuse(503);
  assert.equal(await preview(), "copy.pdf");
  answer = () => ({ name: "offer.pdf", size: 0 });
  // The app names no mode in the route of a thread.
  delete page.view.route.mode;
  page.channels.find(channel => channel.host === "mac").stop(4000);
  assert.equal(await preview(), "offer.pdf");
  await assert.rejects(preview({}), { status: 503 });
});

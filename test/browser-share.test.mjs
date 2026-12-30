// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

// What the shared page script answers for one document with a single button.
const page = ({ op }, { base }) => ({ rev: 1, y: 0, ...(op === "map" && {
  text: "Unsaved changes", controls: [{ id: base + 1, x: 5, v: 5, name: "Save" }], frames: [], covered: [] }) });

// Run the chrome handlers with a personal tab and optional agent tabs in a mocked Gecko window.
function windowWithTab(remote, broker = async () => true) {
  function node() {
    const attrs = new Map(), children = [];
    return {
      children, append: child => children.push(child), remove() {}, removeEventListener() {},
      addEventListener(type, handler) { this[type] = handler; },
      getAttribute: key => attrs.get(key),
      setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key),
      toggleAttribute: (key, on) => on ? attrs.set(key, true) : attrs.delete(key), hasAttribute: key => attrs.has(key),
      querySelector: () => children[0], querySelectorAll: () => children.slice(1), get lastChild() { return children.at(-1); },
    };
  }
  const threadId = "thread", runId = "run", environmentId = remote ? "remote" : "local";
  const thread = { id: threadId, activeRunId: runId, title: "Work" };
  const owner = { environmentId, name: environmentId, ready: true, threads: new Map([[threadId, thread]]) };
  const host = remote ? { ready: false, environmentId: "local", threads: new Map() } : owner;
  const win = node();
  const ownerDocument = win.document = { defaultView: win, createElementNS: node, createXULElement: node, getElementById: node };
  const parent = { ...node(), ownerDocument, isConnected: true, classList: { contains: () => true },
    getBoundingClientRect: () => ({ top: 0, height: 20 }) };
  const uri = { scheme: "https", prePath: "https://example.org", filePath: "/private",
    spec: "https://example.org/private?query=hidden#fragment", equals(other) { return this.spec === other.spec; } };
  const actor = { manager: { isCurrentGlobal: true }, async sendQuery(name, data) {
    if (name === "Grant") this.grant = data;
    if (name === "Stop" && this.grant?.id === data.id) delete this.grant;
    if (name === "Run") return page(data.request, this.grant);
    return true;
  } };
  const document = { documentURI: uri, getActor: () => actor,
    documentPrincipal: { isContentPrincipal: true, originNoSuffix: uri.prePath, originAttributes: { userContextId: 0 } } };
  let bar;
  const browser = { ...node(), ownerDocument, blur() {}, browsingContext: { currentWindowGlobal: document }, currentURI: uri, webProgress: {},
    style: { setProperty() {}, removeProperty() {} },
    parentNode: { before(value) { bar = value; } }, getBoundingClientRect: () => ({ width: 800, height: 600 }) };
  const tab = { ...node(), ownerDocument, isConnected: true, linkedPanel: true, linkedBrowser: browser, userContextId: 0,
    classList: parent.classList };
  const gb = win.gBrowser = { tabContainer: node(), getTabForBrowser: b => win.gZenWorkspaces.allStoredTabs.find(t => t.linkedBrowser === b),
    addTab(_, { userContextId }) {
      const child = { ...tab, ...node(), userContextId, linkedBrowser: { ...browser, ...node() } };
      win.gZenWorkspaces.allStoredTabs.push(child);
      return child;
    },
    moveTabAfter() {},
    addTabsProgressListener(value) { this.progress = value; } };
  win.gZenWorkspaces = { allStoredTabs: [parent, tab] };
  const frame = { environmentId, ...(remote && { browserId: "browser" }) };
  const prefs = new Map(), subscriptions = [];
  const fleet = { owner: "owner", recipient: "desktop" };
  const sync = { fleet, phraseNeeds: [], desktopHost: id => id === "attested" ? "computer" : undefined };
  const opened = [];
  const sandbox = {
    openSettings: (_, section) => opened.push(section),
    sync, browserClaimedAt: tab => tab.claimedAt ?? 0,
    host, hostFor: id => id === environmentId ? owner : undefined, allHosts: () => [owner],
    activeBrowserRun: () => true, sharedReference: row => row === parent ? { threadId, environmentId } : null,
    PrivateBrowsingUtils: { isWindowPrivate: () => false }, BrowserWindowTracker: { orderedWindows: [win] },
    ContextualIdentityService: { create: () => ({ userContextId: 1 }), getPublicIdentityFromId: () => true },
    pl: false, Services: { prefs: {
      getBoolPref: (key, fallback) => prefs.get(key) ?? fallback,
      setBoolPref: (key, value) => prefs.set(key, value), getStringPref: () => "", setStringPref() {} },
      io: { newURI: spec => ({ ...uri, spec }) },
      scriptSecurityManager: { createNullPrincipal: () => ({}) },
      uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" } },
    Ci: { nsIWebProgressListener: { LOCATION_CHANGE_SAME_DOCUMENT: 1 },
      nsIWebNavigation: { LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL: 1 } },
    ChromeUtils: { registerWindowActor() {} }, JSWindowActorParent: class {}, Date, setTimeout, clearTimeout,
    isDevServerURI: () => false, releaseDevServer() {}, PromptParent: class {},
    holdPickers() {}, pagePicker() {}, cancelPicker() {}, forgetFiles() {}, watchDownloads: async () => {}, finishedDownloads: () => [],
    async broker(method, args) {
      if (method === "prepareBrowserTabs") {
        if (sync.refuses) throw new Error("Browser access requires a permanent host connection.");
        const grant = { ...args, browserId: crypto.randomUUID() };
        subscriptions.push(grant);
        return grant;
      }
      if (method !== "startBrowserTabs") return broker(method, args);
      const { threadId, runId, access, personalTab, browserId } = subscriptions.find(s => s.browserId === args.browserId);
      const binding = { environmentId, browserId, scope: { threadId, runId, access }, personalTab };
      if (!api.startingBrowsers.get(browserId)?.(binding) || !api.browserStarted(binding)) throw Error("Cancelled");
      frame.browserId = browserId;
    },
  };
  const source = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const start = source("").match(/async function startBrowserAccess[\s\S]*?const startingBrowsers = new Map\(\);/)[0];
  const api = runInNewContext(start + source("Diagnostics") + source("Prompts") + source("Browser") +
    "\n({ initBrowser, startingBrowsers, offerAgentTabs, setAgentTabsAllowed, agentTabsAllowed, browserRequest, browserStarted, browserStopped, browserAccess, browserActions, endBrowserAccess, updateBrowserAccess, browserConnected, browserParent, NostrekaPageParent })", sandbox);
  const receive = runInNewContext(source("Host").match(/^function receive\([\s\S]*?^}/m)[0] + "\nreceive",
    { ...sandbox, callbacks: api, notify() {} });
  api.initBrowser(win);
  function drop(clientY = 1) {
    gb.tabContainer.drop({ isTrusted: true, clientY, composedPath: () => [parent],
      dataTransfer: { mozItemCount: 1, mozTypesAt: () => ["application/x-moz-tabbrowser-tab"], mozGetDataAt: () => tab },
      preventDefault() {}, stopImmediatePropagation() {} });
  }
  async function choose(label, isTrusted = true) {
    const button = bar.children.find(node => node.textContent === label);
    assert.ok(button && !button.disabled, label);
    button.click({ isTrusted });
    await setImmediate();
  }
  const request = (operation, input = {}, options) => api.browserRequest({
    threadId, agentSessionId: "caller", operation, input, timeoutMs: 2000, ...options,
  }, frame);
  let save;
  async function look(options) {
    const { meta } = await request("command", { op: "inspect" }, options);
    save = meta.controls[0].id;
    return meta;
  }
  // The browser refuses an action for a page the agent has not read.
  async function click(options, input) {
    const { meta } = await request("command", { op: "point", rev: 1, id: save, x: 5, v: 5, y: 0, ...input }, options);
    if (meta.refused) throw new Error(meta.refused);
    return meta;
  }
  async function turn(id) {
    thread.activeRunId = id;
    api.updateBrowserAccess(threadId, owner);
    await setImmediate();
  }
  return { api, opened, sync, fleet, subscriptions, turn, drop, choose, request, look, click, receive, parent, frame, tab, actor, thread, win, browser, owner };
}

for (const remote of [false, true]) {
  const route = remote ? "Fleet" : "launcher";

  // Idle sharing used to be impossible, and a new run or site discarded the live form.
  test(route + " keeps the owner's tab across turns, sites, takeover and detach", async () => {
    const { api, turn, drop, request, look, click, choose, tab, actor, parent, browser, win, frame } = windowWithTab(remote);
    const original = win.gZenWorkspaces.allStoredTabs.slice();
    await turn(null);
    drop(19);
    assert.equal(api.browserParent(tab), parent);
    assert.equal(tab.getAttribute("nostreka-access"), "watch");
    assert.equal(actor.grant, undefined);
    await turn("one");
    const first = await request("status");
    assert.equal(first.url, "https://example.org/private");
    assert.equal(first.tabs[0].browserAccess, "watch");
    assert.equal((await look()).text, "Unsaved changes");
    await assert.rejects(click());
    await choose("Give control", false);
    await assert.rejects(click());
    await choose("Give control");
    const controlled = await look();
    assert.equal(controlled.browserAccess, "control");
    assert.equal(actor.grant.isolated, false);
    const again = await request("open", { profileId: "shared", url: first.url });
    assert.equal(again.tabId, controlled.tabId);
    assert.equal(again.tabs.length, 1);
    await click();
    for (const op of ["evaluate", "close"]) await assert.rejects(request(op));
    const previous = { ...frame };
    await turn(null);
    assert.equal(api.browserParent(tab), parent);
    assert.equal(actor.grant, undefined);
    await turn("two");
    await assert.rejects(click({ runId: "one", tabId: controlled.tabId }));
    if (remote) await assert.rejects(api.browserRequest({ threadId: "thread", agentSessionId: "caller", operation: "status", input: {} }, previous));
    const second = await look();
    assert.notEqual(second.tabId, controlled.tabId);
    assert.equal(second.browserAccess, "control");
    await assert.rejects(look({ agentSessionId: "unrelated" }));
    await click();
    // A site that updates its address while scrolling should not invalidate every click.
    win.gBrowser.progress.onLocationChange(browser, { isTopLevel: true }, null, browser.currentURI, 1);
    await click();
    const uri = { ...browser.currentURI, prePath: "https://other.example" };
    browser.currentURI = uri;
    const doc = browser.browsingContext.currentWindowGlobal;
    doc.documentURI = uri;
    doc.documentPrincipal.originNoSuffix = uri.prePath;
    win.gBrowser.progress.onLocationChange(browser, { isTopLevel: true }, null, uri);
    await assert.rejects(click());
    assert.equal((await look()).url, "https://other.example/private");
    await click();
    await choose("Take over");
    await assert.rejects(click({ tabId: second.tabId }));
    assert.equal((await look()).browserAccess, "watch");
    await assert.rejects(click());
    await choose("Detach");
    assert.equal(api.browserParent(tab), undefined);
    assert.equal(tab.hasAttribute("nostreka-access"), false);
    assert.equal(tab.linkedBrowser, browser);
    assert.deepEqual(win.gZenWorkspaces.allStoredTabs, original);
    await assert.rejects(look());
  });

  // Only the requested top-level fragment change can finish a navigation without a new document.
  test(route + " allows a fresh snapshot after navigating within a page", async () => {
    const { drop, choose, request, look, click, browser, win } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    const { tabId } = await look();
    const location = (uri, isTopLevel = true) =>
      win.gBrowser.progress.onLocationChange(browser, { isTopLevel }, null, uri, 1);
    let target;
    browser.loadURI = uri => { target = uri; };
    const url = browser.currentURI.spec.replace("#fragment", "#next");
    const navigation = request("navigate", { url });
    location(browser.currentURI);
    location(target, false);
    browser.currentURI = browser.browsingContext.currentWindowGlobal.documentURI = target;
    location(target);
    assert.equal((await request("status")).loading, false);
    const result = await navigation;
    assert.equal(result.loading, false);
    assert.equal(result.tabId, tabId);
    await assert.rejects(click());
    assert.equal((await look()).url, "https://example.org/private");
    await click();

    browser.webProgress.isLoadingDocument = true;
    assert.equal((await request("navigate", { url: url + "2", readiness: "none" })).loading, true);
    // Reading waits for the new address, not for every last image.
    const early = look();
    browser.currentURI = browser.browsingContext.currentWindowGlobal.documentURI = target;
    location(target);
    assert.equal((await early).loading, true);
    await choose("Take over");
    assert.equal((await look()).browserAccess, "watch");
  });

  // A missing location event or a rejected load must not strand the tab across permission changes.
  test(route + " recovers a stalled navigation without reusing the old document grant", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { drop, choose, request, look, click, browser, actor, turn } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    await look();
    const url = browser.currentURI.spec + "2";
    browser.loadURI = () => {};
    const navigation = request("navigate", { url });
    t.mock.timers.tick(2000);
    assert.equal((await navigation).loading, false);
    await assert.rejects(click());
    await look();
    browser.loadURI = () => { throw new Error("load rejected"); };
    await assert.rejects(request("navigate", { url }), /load rejected/);
    assert.equal((await request("status")).loading, false);
    await look();
    browser.loadURI = () => {};
    await request("navigate", { url, readiness: "none" });
    await turn("next");
    await choose("Take over");
    assert.equal((await request("status")).loading, true);
    t.mock.timers.tick(2000);
    assert.equal((await request("status")).loading, false);
    const principal = browser.browsingContext.currentWindowGlobal.documentPrincipal;
    principal.originAttributes.privateBrowsingId = 1;
    await assert.rejects(look());
    principal.originAttributes.privateBrowsingId = 0;
    assert.equal((await look()).browserAccess, "watch");
    assert.equal(actor.grant.control, false);
    await assert.rejects(click());
  });

  // An in-flight result cannot escape an explicit privacy pause or revive old input on reconnect.
  test(route + " isolates private input and drops stale replies through a reconnect", async () => {
    const { api, drop, choose, request, look, click, owner, frame, actor, turn, tab, parent } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    const { tabId } = await look();
    const pending = Promise.withResolvers();
    const send = actor.sendQuery;
    actor.sendQuery = (name, data) => data.request?.op === "map" ? pending.promise : send.call(actor, name, data);
    const read = look();
    await setImmediate();
    await choose("Private");
    pending.resolve({ ...page({ op: "map" }, { base: 0 }), text: "late" });
    await assert.rejects(read);
    actor.sendQuery = send;
    api.browserStopped(frame);
    await turn("new");
    assert.equal(api.browserParent(tab), parent);
    assert.equal((await request("status")).tabs.length, 0);
    await assert.rejects(look());
    await choose("Resume");
    await assert.rejects(click({ tabId }));
    await assert.rejects(click());
    await look();
    await click();
    owner.ready = false;
    api.browserStopped(frame);
    assert.equal(actor.grant, undefined);
    owner.ready = true;
    api.browserConnected(owner);
    await setImmediate();
    assert.equal((await look()).browserAccess, "control");
    owner.account = "different";
    api.browserConnected(owner);
    assert.equal(api.browserParent(tab), undefined);
  });

  // Personal sharing must not displace a thread's own isolated tab or end both on detach.
  test(route + " keeps independent tabs in the same conversation", async () => {
    const { api, drop, request, look, click, choose, turn, frame, win, tab, parent } = windowWithTab(remote);
    if (remote) assert.ok(api.browserStarted({ ...frame, scope: { threadId: "thread", runId: "run", access: "control" } }));
    let agent = await request("open");
    const child = win.gZenWorkspaces.allStoredTabs.at(-1);
    // An agent must not send a page away that the person has taken over.
    win.gBrowser.progress.onLocationChange(child.linkedBrowser, { isTopLevel: true }, null, child.linkedBrowser.currentURI);
    await choose("Take over");
    await assert.rejects(request("open", { url: "https://elsewhere.example" }), { detail: "humanControl" });
    await choose("Give control");
    agent = await request("status");
    drop();
    await setImmediate();
    const { tabs } = await request("status");
    assert.equal(tabs.length, 2);
    const personal = tabs.find(row => row.tabId !== agent.tabId);
    await look({ tabId: personal.tabId });
    await assert.rejects(click({ tabId: personal.tabId }));
    await turn("next");
    assert.equal((await request("status")).tabs.length, 2);
    assert.equal(api.browserParent(tab), parent);
    assert.equal(api.browserParent(child), parent);
    win.dragstart({ isTrusted: true, composedPath: () => [tab] });
    win.TabMove({ target: tab });
    win.dragend();
    assert.equal(api.browserParent(tab), undefined);
    assert.equal(api.browserParent(child), parent);
    assert.equal((await request("status")).tabs.length, 1);
    api.browserAccess(frame.environmentId, "thread").end();
    assert.equal(api.browserParent(child), undefined);
  });
}

// A local checkpoint acknowledged after detachment must never create a new binding.
test("a late control checkpoint cannot change a newly shared read-only tab", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const replies = [first, second];
  const { drop, choose, request, look, click, actor } = windowWithTab(false, () => replies.shift().promise);
  drop();
  await choose("Give control");
  await choose("Detach");
  drop();
  first.resolve(true);
  await setImmediate();
  assert.equal(actor.grant, undefined);
  second.resolve(true);
  await setImmediate();
  assert.equal(actor.grant.control, false);
  await look();
  await assert.rejects(click());
});

// An app inside a frame used to look like an empty page, and one permission has to cover every process.
test("an action that closes its own tab is reported as one that may have worked", async () => {
  const { drop, choose, look, click, actor, tab } = windowWithTab();
  drop();
  await setImmediate();
  await choose("Give control");
  await look();
  const answer = actor.sendQuery;
  actor.sendQuery = async (name, data) => {
    if (data.request?.op === "point") tab.closing = true;
    return answer.call(actor, name, data);
  };
  await assert.rejects(click(), /may have worked/);
});

test("a shared tab reads and controls visible frames under one revocable permission", async () => {
  const { api, drop, choose, look, click, request, browser, actor: top } = windowWithTab(false);
  const document = browser.browsingContext.currentWindowGlobal;
  const base = 2 ** 32;
  const context = { children: [] };
  Object.assign(document, { isCurrentGlobal: true, innerWindowId: 1, browsingContext: context });
  const actions = [];
  let covered = false, silent = false;
  // Each document reports the frame below it. Positions add up on the way to the top.
  function frameBelow(parent, id, origin, inner = []) {
    const uri = { scheme: "https", prePath: origin, filePath: "/", spec: origin + "/" };
    const win = { innerWindowId: id * 10, isCurrentGlobal: true, isInProcess: false, documentURI: uri, parentWindowContext: parent,
      browsingContext: { children: [] },
      documentPrincipal: { isContentPrincipal: true, originNoSuffix: origin, originAttributes: { userContextId: 0 } } };
    parent.browsingContext.children.push({ id, currentWindowGlobal: win });
    const actor = Object.assign(new api.NostrekaPageParent(), { manager: win, async sendQuery(name, data) {
      if (name === "Grant") actor.grant = data;
      if (name === "Stop") delete actor.grant;
      if (name === "Frame") return data.enter ? !covered : data.points.map(() => true);
      if (name !== "Run") return true;
      const { op, x, v } = data.request;
      if (op !== "map") actions.push([id, op, x, v]);
      if (silent && op === "map") return new Promise(() => {});
      const control = actor.grant.base + 1;
      return { rev: win.innerWindowId, y: 0, base: actor.grant.base, ...(op === "hover" && { hit: { id: control } }),
        ...(op === "map" && { controls: [{ id: control, x: 5, v: 5, name: "Open " + id }], text: [{ x: 5, v: 1, text: "Text " + id }], frames: inner, covered: [] }) };
    } });
    win.getActor = () => actor;
    return { win, actor };
  }
  const place = (id, rev, x, v) => ({ id, rev, y: 0, x, v, sx: 1, sy: 1, clip: [0, 0, 100, 100] });
  const app = frameBelow(document, 2, "https://photos.example", [place(3, 20, 10, 20)]);
  const nested = frameBelow(app.win, 3, "https://cdn.example");
  const own = frameBelow(document, 4, "https://ai.example");
  const answer = top.sendQuery;
  Object.assign(top, { manager: document, async sendQuery(name, data) {
    if (name === "Frame") return data.enter ? true : data.points.map(() => true);
    const result = await answer.call(top, name, data);
    return data.request?.op === "map" ? { ...result, frames: [place(2, 1, 100, 200), place(4, 1, 0, 300)] } : result;
  } });
  // Nostreka's own pages stay out of reach.
  own.win.documentURI = { ...own.win.documentURI, scheme: "chrome" };
  drop();
  await setImmediate();

  const watched = await look();
  assert.equal(watched.text, "Unsaved changes Text 2 Text 3");
  assert.deepEqual(watched.controls.map(({ name, x, v }) => [name, x, v]), [["Save", 5, 5], ["Open 2", 105, 205], ["Open 3", 115, 225]]);
  assert.equal(own.actor.grant, undefined);
  const openNested = state => ({ id: state.controls.at(-1).id, x: 115, v: 225 });
  await assert.rejects(click({}, openNested(watched)), { detail: "humanControl" });

  await choose("Give control");
  await assert.rejects(click({}, openNested(watched)), /changed/);
  let state = await look();
  await click({}, openNested(state));
  // The way to the button is checked again after the pointer has moved there.
  assert.deepEqual(actions, [[3, "hover", 5, 5], [3, "point", 5, 5]]);
  covered = true;
  await assert.rejects(click({}, openNested(state)), /moved/);
  covered = false;

  // A bare point goes to whatever is there, in a frame or in the page itself.
  actions.length = 0;
  for (const [x, v] of [[115, 225], [105, 205], [5, 5]])
    await request("command", { op: "hover", rev: state.rev, y: 0, x, v });
  assert.deepEqual(actions, [[3, "hover", 5, 5], [2, "hover", 5, 5]]);

  // A replaced document in between ends the way to everything below it, and to nothing else.
  app.win.isCurrentGlobal = false;
  assert.equal((await request("command", { op: "hover", rev: state.rev, y: 0, x: 5, v: 5 })).meta.refused, undefined);
  await assert.rejects(click({}, openNested(state)), /changed/);
  app.win.isCurrentGlobal = true;

  // A frame that never answers is left out, and a person's input in any frame ends control in all of them.
  silent = true;
  state = await look({ timeoutMs: 1000 });
  assert.equal(state.text, "Unsaved changes");
  assert.equal(app.actor.grant, undefined);
  silent = false;
  state = await look();
  assert.ok(state.controls.at(-1).id > base);
  // The page that gets the input has ended its own part before it tells the browser.
  delete nested.actor.grant;
  nested.actor.receiveMessage({ name: "TakeBack", data: { id: state.tabId } });
  await setImmediate();
  assert.equal(app.actor.grant, undefined);
  await assert.rejects(click({}, openNested(state)));
  assert.equal((await look()).browserAccess, "watch");
  await choose("Private");
  for (const actor of [top, app.actor, nested.actor]) assert.equal(actor.grant, undefined);
  await assert.rejects(request("command", { op: "inspect" }), { detail: "humanControl" });
});

test("a shared tab refused for want of the passphrase says so and opens Fleet", async () => {
  const { api, sync, owner, drop, choose, opened, turn } = windowWithTab(true);
  owner.routeId = "old";
  sync.phraseNeeds = ["tabs"];
  sync.refuses = true;
  drop();
  await setImmediate();
  assert.equal(api.browserAccess("remote", "thread").failed, true);
  await assert.rejects(choose("Reconnect"));
  await choose("Enter passphrase");
  assert.deepEqual(opened, ["fleet"]);
  // The upgraded route connects the same tab by itself.
  sync.phraseNeeds = [];
  sync.refuses = false;
  owner.routeId = "attested";
  await turn("run");
  assert.equal(api.browserAccess("remote", "thread").failed, false);
});

test("standing access needs this Fleet, a capable host, an attested desktop and a live run", async () => {
  const { api, sync, fleet, owner, subscriptions, request, parent, thread, turn } = windowWithTab(true);
  owner.routeId = "attested";
  assert.equal(api.agentTabsAllowed(fleet), false);
  api.setAgentTabsAllowed(fleet, true);
  assert.equal(api.agentTabsAllowed({ ...fleet, recipient: "another" }), false);
  assert.equal(subscriptions.length, 0);
  owner.standingBrowserTabs = true;
  owner.routeId = "phone";
  api.offerAgentTabs(owner);
  assert.equal(subscriptions.length, 0);
  owner.routeId = "attested";
  for (const flag of ["nested", "recipient", "readOnly", "fenced"]) {
    thread[flag] = true;
    api.offerAgentTabs(owner);
    delete thread[flag];
  }
  assert.equal(subscriptions.length, 0);
  api.offerAgentTabs(owner);
  api.offerAgentTabs(owner);
  await setImmediate();
  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0].standing.claimedAt, 0);
  parent.claimedAt = 123;
  api.offerAgentTabs(owner, [thread], parent);
  await setImmediate();
  assert.equal(subscriptions[1].standing.claimedAt, 123);
  await request("open");
  await turn(null);
  await turn("next");
  assert.equal(subscriptions[2].runId, "next");
  assert.equal((await request("status")).tabs.length, 1);
  sync.fleet = null;
  await assert.rejects(request("status"));
});

test("excluding a host drops only isolated tabs and keeps personal viewing on a fresh channel", async () => {
  const { api, owner, request, look, click, subscriptions, win, parent, tab, drop, fleet, frame } = windowWithTab(true);
  Object.assign(owner, { routeId: "attested", standingBrowserTabs: true });
  api.setAgentTabsAllowed(fleet, true);
  await setImmediate();
  await request("open");
  const child = win.gZenWorkspaces.allStoredTabs.at(-1);
  drop();
  await setImmediate();
  assert.equal((await request("status")).tabs.length, 2);
  api.setAgentTabsAllowed(fleet, false, "other");
  assert.equal(api.browserParent(child), parent);
  const old = frame.browserId;
  api.setAgentTabsAllowed(fleet, false, "computer");
  assert.equal(api.browserParent(child), undefined);
  assert.ok(child.isConnected && !child.closing);
  assert.equal(api.browserParent(tab), parent);
  await setImmediate();
  assert.notEqual(frame.browserId, old);
  assert.equal(subscriptions.at(-1).standing, undefined);
  assert.equal(subscriptions.at(-1).access, "watch");
  assert.equal((await look()).browserAccess, "watch");
  await assert.rejects(click());
  await assert.rejects(request("open"));
  api.setAgentTabsAllowed(fleet, false);
  api.setAgentTabsAllowed(fleet, true);
  assert.equal(api.agentTabsAllowed(fleet, "computer"), false);
  assert.equal((await look()).browserAccess, "watch");
});

test("revoking a standing connection while it starts cannot restore access", async () => {
  const { api, owner, request, fleet, frame } = windowWithTab(true);
  Object.assign(owner, { routeId: "attested", standingBrowserTabs: true });
  api.setAgentTabsAllowed(fleet, true);
  api.setAgentTabsAllowed(fleet, false);
  await setImmediate();
  assert.equal(api.browserAccess(frame.environmentId, "thread"), null);
  await assert.rejects(request("open"));
});

test("global revocation keeps a separately controlled personal tab and rejects the previous channel", async () => {
  const { api, drop, owner, fleet, frame, look, click, choose, request, tab, parent } = windowWithTab(true);
  Object.assign(owner, { routeId: "attested", standingBrowserTabs: true });
  drop();
  await setImmediate();
  await choose("Give control");
  api.setAgentTabsAllowed(fleet, true);
  await setImmediate();
  await request("open");
  const old = { ...frame };
  api.setAgentTabsAllowed(fleet, false);
  await setImmediate();
  assert.equal(api.browserParent(tab), parent);
  assert.equal((await look()).browserAccess, "control");
  await click();
  await assert.rejects(api.browserRequest({ threadId: "thread", agentSessionId: "caller",
    operation: "status", input: {} }, old));
  await assert.rejects(request("open"));
});

test("ending standing access lasts through updates of this run", async () => {
  const { api, owner, request, fleet, frame, turn } = windowWithTab(true);
  Object.assign(owner, { routeId: "attested", standingBrowserTabs: true });
  api.setAgentTabsAllowed(fleet, true);
  await setImmediate();
  api.browserAccess(frame.environmentId, "thread").end();
  api.offerAgentTabs(owner);
  await setImmediate();
  await assert.rejects(request("open"));
  await turn("next");
  api.offerAgentTabs(owner);
  await setImmediate();
  await request("open");
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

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
  const thread = { activeRunId: runId, title: "Work" };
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
    if (name === "snapshot") return { page: { visibleText: "Unsaved changes" }, frames: [] };
    return true;
  } };
  const document = { documentURI: uri, getActor: () => actor,
    documentPrincipal: { isContentPrincipal: true, originNoSuffix: uri.prePath, originAttributes: { userContextId: 0 } } };
  let bar;
  const browser = { ...node(), blur() {}, browsingContext: { currentWindowGlobal: document }, currentURI: uri, webProgress: {},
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
  const sandbox = {
    host, hostFor: id => id === environmentId ? owner : undefined, allHosts: () => [owner],
    activeBrowserRun: () => true, browserThread: row => row === parent ? { threadId, environmentId } : null,
    PrivateBrowsingUtils: { isWindowPrivate: () => false }, BrowserWindowTracker: { orderedWindows: [win] },
    ContextualIdentityService: { create: () => ({ userContextId: 1 }), getPublicIdentityFromId: () => true },
    Services: { locale: { regionalPrefsLocales: ["en-US"] }, prefs: { getStringPref: () => "", setStringPref() {} },
      io: { newURI: spec => ({ ...uri, spec }) },
      scriptSecurityManager: { createNullPrincipal: () => ({}) },
      uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" } },
    Ci: { nsIWebProgressListener: { LOCATION_CHANGE_SAME_DOCUMENT: 1 },
      nsIWebNavigation: { LOAD_FLAGS_DISALLOW_INHERIT_PRINCIPAL: 1 } },
    ChromeUtils: { registerWindowActor() {} }, JSWindowActorParent: class {}, Date, setTimeout, clearTimeout,
    isDevServerURI: () => false, releaseDevServer() {}, broker,
    async startBrowserAccess(target, threadId, runId, access, prepare, personalTab) {
      assert.equal(target, owner);
      frame.browserId = crypto.randomUUID();
      assert.equal(await prepare(frame.browserId), true);
      return api.browserStarted({ ...frame, scope: { threadId, runId, access }, personalTab });
    },
  };
  const source = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const api = runInNewContext(source("Diagnostics") + source("Browser") +
    "\n({ initBrowser, browserRequest, browserStarted, browserStopped, browserAccess, browserActions, endBrowserAccess, updateBrowserAccess, browserConnected, browserParent, NostrekaPageParent })", sandbox);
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
  async function turn(id) {
    thread.activeRunId = id;
    api.updateBrowserAccess(threadId, owner);
    await setImmediate();
  }
  return { api, turn, drop, choose, request, receive, parent, frame, tab, actor, thread, win, browser, owner };
}

for (const remote of [false, true]) {
  const route = remote ? "Fleet" : "launcher";

  // Idle sharing used to be impossible, and a new run or site discarded the live form.
  test(route + " keeps the owner's tab across turns, sites, takeover and detach", async () => {
    const { api, turn, drop, request, choose, tab, actor, parent, browser, win, frame } = windowWithTab(remote);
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
    assert.equal((await request("snapshot")).visibleText, "Unsaved changes");
    await assert.rejects(request("click"));
    await choose("Give control", false);
    await assert.rejects(request("click"));
    await choose("Give control");
    const controlled = await request("snapshot");
    assert.equal(controlled.browserAccess, "control");
    assert.equal(actor.grant.isolated, false);
    const again = await request("open", { profileId: "shared", url: first.url });
    assert.equal(again.tabId, controlled.tabId);
    assert.equal(again.tabs.length, 1);
    await request("click");
    for (const op of ["evaluate", "close"]) await assert.rejects(request(op));
    const previous = { ...frame };
    await turn(null);
    assert.equal(api.browserParent(tab), parent);
    assert.equal(actor.grant, undefined);
    await turn("two");
    await assert.rejects(request("click", {}, { runId: "one", tabId: controlled.tabId }));
    if (remote) await assert.rejects(api.browserRequest({ threadId: "thread", agentSessionId: "caller", operation: "status", input: {} }, previous));
    const second = await request("snapshot");
    assert.notEqual(second.tabId, controlled.tabId);
    assert.equal(second.browserAccess, "control");
    await assert.rejects(request("snapshot", {}, { agentSessionId: "unrelated" }));
    await request("click");
    // A site that updates its address while scrolling should not invalidate every click.
    win.gBrowser.progress.onLocationChange(browser, { isTopLevel: true }, null, browser.currentURI, 1);
    await request("click");
    const uri = { ...browser.currentURI, prePath: "https://other.example" };
    browser.currentURI = uri;
    const doc = browser.browsingContext.currentWindowGlobal;
    doc.documentURI = uri;
    doc.documentPrincipal.originNoSuffix = uri.prePath;
    win.gBrowser.progress.onLocationChange(browser, { isTopLevel: true }, null, uri);
    await assert.rejects(request("click"));
    assert.equal((await request("snapshot")).url, "https://other.example/private");
    await request("click");
    await choose("Take over");
    await assert.rejects(request("click", {}, { tabId: second.tabId }));
    assert.equal((await request("snapshot")).browserAccess, "watch");
    await assert.rejects(request("click"));
    await choose("Detach");
    assert.equal(api.browserParent(tab), undefined);
    assert.equal(tab.hasAttribute("nostreka-access"), false);
    assert.equal(tab.linkedBrowser, browser);
    assert.deepEqual(win.gZenWorkspaces.allStoredTabs, original);
    await assert.rejects(request("snapshot"));
  });

  // Only the requested top-level fragment change can finish a navigation without a new document.
  test(route + " allows a fresh snapshot after navigating within a page", async () => {
    const { drop, choose, request, browser, win } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    const { tabId } = await request("snapshot");
    const location = (uri, isTopLevel = true) =>
      win.gBrowser.progress.onLocationChange(browser, { isTopLevel }, null, uri, 1);
    let target;
    browser.loadURI = uri => { target = uri; };
    const url = browser.currentURI.spec.replace("#fragment", "#next");
    const navigation = request("navigate", { url });
    location(browser.currentURI);
    location(target, false);
    await assert.rejects(request("snapshot"));
    browser.currentURI = browser.browsingContext.currentWindowGlobal.documentURI = target;
    location(target);
    assert.equal((await request("status")).loading, false);
    const result = await navigation;
    assert.equal(result.loading, false);
    assert.equal(result.tabId, tabId);
    await assert.rejects(request("click"));
    assert.equal((await request("snapshot")).url, "https://example.org/private");
    await request("click");

    browser.webProgress.isLoadingDocument = true;
    assert.equal((await request("navigate", { url: url + "2", readiness: "none" })).loading, true);
    browser.currentURI = browser.browsingContext.currentWindowGlobal.documentURI = target;
    location(target);
    assert.equal((await request("snapshot")).loading, true);
    await choose("Take over");
    assert.equal((await request("snapshot")).browserAccess, "watch");
  });

  // A missing location event or a rejected load must not strand the tab across permission changes.
  test(route + " recovers a stalled navigation without reusing the old document grant", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { drop, choose, request, browser, actor, turn } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    await request("snapshot");
    const url = browser.currentURI.spec + "2";
    browser.loadURI = () => {};
    const navigation = request("navigate", { url });
    t.mock.timers.tick(2000);
    assert.equal((await navigation).loading, false);
    await assert.rejects(request("click"));
    await request("snapshot");
    browser.loadURI = () => { throw new Error("load rejected"); };
    await assert.rejects(request("navigate", { url }), /load rejected/);
    assert.equal((await request("status")).loading, false);
    await request("snapshot");
    browser.loadURI = () => {};
    await request("navigate", { url, readiness: "none" });
    await turn("next");
    await choose("Take over");
    assert.equal((await request("status")).loading, true);
    t.mock.timers.tick(2000);
    assert.equal((await request("status")).loading, false);
    const principal = browser.browsingContext.currentWindowGlobal.documentPrincipal;
    principal.originAttributes.privateBrowsingId = 1;
    await assert.rejects(request("snapshot"));
    principal.originAttributes.privateBrowsingId = 0;
    assert.equal((await request("snapshot")).browserAccess, "watch");
    assert.equal(actor.grant.control, false);
    await assert.rejects(request("click"));
  });

  // An in-flight result cannot escape an explicit privacy pause or revive old input on reconnect.
  test(route + " isolates private input and drops stale replies through a reconnect", async () => {
    const { api, drop, choose, request, owner, frame, actor, turn, tab, parent } = windowWithTab(remote);
    drop();
    await setImmediate();
    await choose("Give control");
    const { tabId } = await request("snapshot");
    const pending = Promise.withResolvers();
    const send = actor.sendQuery;
    actor.sendQuery = (name, data) => name === "snapshot" ? pending.promise : send.call(actor, name, data);
    const read = request("snapshot");
    await setImmediate();
    await choose("Private");
    pending.resolve({ page: { visibleText: "late" }, frames: [] });
    await assert.rejects(read);
    actor.sendQuery = send;
    api.browserStopped(frame);
    await turn("new");
    assert.equal(api.browserParent(tab), parent);
    assert.equal((await request("status")).tabs.length, 0);
    await assert.rejects(request("snapshot"));
    await choose("Resume");
    await assert.rejects(request("click", {}, { tabId }));
    await assert.rejects(request("click"));
    await request("snapshot");
    await request("click");
    owner.ready = false;
    api.browserStopped(frame);
    assert.equal(actor.grant, undefined);
    owner.ready = true;
    api.browserConnected(owner);
    await setImmediate();
    assert.equal((await request("snapshot")).browserAccess, "control");
    owner.account = "different";
    api.browserConnected(owner);
    assert.equal(api.browserParent(tab), undefined);
  });

  // Personal sharing must not displace a thread's own isolated tab or end both on detach.
  test(route + " keeps independent tabs in the same conversation", async () => {
    const { api, drop, request, choose, turn, frame, win, tab, parent } = windowWithTab(remote);
    if (remote) assert.ok(api.browserStarted({ ...frame, scope: { threadId: "thread", runId: "run", access: "control" } }));
    const agent = await request("open");
    const child = win.gZenWorkspaces.allStoredTabs.at(-1);
    drop();
    await setImmediate();
    const { tabs } = await request("status");
    assert.equal(tabs.length, 2);
    const personal = tabs.find(row => row.tabId !== agent.tabId);
    await request("snapshot", {}, { tabId: personal.tabId });
    await assert.rejects(request("click", {}, { tabId: personal.tabId }));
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
  const { drop, choose, request, actor } = windowWithTab(false, () => replies.shift().promise);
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
  await request("snapshot");
  await assert.rejects(request("click"));
});

function pageActor() {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaPageChild.sys.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const actor = runInNewContext(source + "\nnew NostrekaPageChild()", {
    JSWindowActorChild: class {}, pageErrors: () => [], supportsDiagnostic: () => false, stopDiagnostics() {},
  });
  actor.browsingContext = { children: [] };
  return actor;
}
const room = { controls: 150, options: 20000, text: 20000 };

// Old message buttons used to crowd out the composer, and the actor's own Enter took control back.
test("a shared tab can edit and submit the visible composer after a long history", async () => {
  const actor = pageActor();
  const events = [];
  actor.manager = { isCurrentGlobal: true, innerWindowId: 7 };
  actor.sendQuery = async () => true;
  actor.sendAsyncMessage = name => events.push(name);
  actor.contentWindow = {
    innerWidth: 800, innerHeight: 600, addEventListener() {}, removeEventListener() {},
    KeyboardEvent: class { constructor(type, { key }) { Object.assign(this, { type, key, isTrusted: true }); } },
  };
  const control = {
    localName: "button", isConnected: true, closest: () => null, matches: () => false,
    checkVisibility: () => true, getClientRects: () => [{}], scrollIntoView() {},
    getBoundingClientRect: () => ({ top: -50, bottom: -30, left: 10, right: 200 }),
    getAttribute: name => name === "aria-label" ? "Copy" : null,
  };
  const doc = actor.document = {
    querySelectorAll: () => [...Array(160).fill(control), editor],
    getSelection: () => ({ selectAllChildren: node => assert.equal(node, editor) }),
    execCommand(name, _, text) { events.push([name, text]); return true; },
  };
  const editor = {
    ...control, localName: "div", isContentEditable: true, ownerDocument: doc, textContent: "",
    getAttribute: name => name === "aria-label" ? "Message" : null,
    getBoundingClientRect: () => ({ top: 500, bottom: 540, left: 10, right: 200 }),
    focus() { doc.activeElement = this; },
    dispatchEvent(event) {
      if (event.type === "keydown") actor.handleEvent(event);
      events.push(event.type + ":" + event.key);
      return true;
    },
  };
  const send = (name, input) => actor.receiveMessage({ name, data: { id: "page", control: true, room, input } });
  await send("Grant");
  const { accessibilityTree } = (await send("snapshot")).page;
  assert.equal(accessibilityTree.split("\n").length, 150);
  const ref = accessibilityTree.match(/textbox "Message" \[ref=([^\]]+)\]/)[1];
  await send("type", { locator: "aria-ref=" + ref, text: "Hello", clear: true });
  await send("press", { key: "Enter" });
  assert.deepEqual(events, [["insertText", "Hello"], "keydown:Enter", "keyup:Enter"]);
  actor.handleEvent({ isTrusted: true, type: "keydown" });
  assert.equal(events.at(-1), "TakeBack");
  assert.equal(await send("press", { key: "Enter" }), null);
});

// Selecting by value alone left agents guessing, and duplicate values could pick a disabled or wrong option.
test("a shared tab lists dropdown options and selects them by value or label", async () => {
  const actor = pageActor();
  const events = [];
  actor.manager = { isCurrentGlobal: true, innerWindowId: 7 };
  actor.sendQuery = async () => true;
  const doc = actor.document = {};
  actor.contentWindow = doc.defaultView = {
    innerWidth: 800, innerHeight: 600, addEventListener() {}, removeEventListener() {},
    getComputedStyle: el => ({ display: el.hidden ? "none" : "block" }),
    Event: class { constructor(type) { this.type = type; } },
  };
  const dropdown = (name, multiple, items) => {
    const select = {
      localName: "select", type: "select", multiple, isConnected: true, closest: () => null, matches: () => false,
      checkVisibility: () => true, getClientRects: () => [{}], scrollIntoView() {},
      getBoundingClientRect: () => ({ top: 10, bottom: 30, left: 10, right: 200 }),
      getAttribute: attribute => attribute === "aria-label" ? name : null,
      dispatchEvent: event => events.push(event.type),
      get selectedOptions() { return this.options.filter(option => option.selected); },
      set selectedIndex(index) { this.options.forEach((o, i) => { o.selected = i === index; }); },
    };
    select.options = items.map(([value, label, { group, ...state } = {}]) => ({
      value, label, selected: false, ownerDocument: doc, ...state,
      closest: () => group && { ownerDocument: doc, ...group },
      matches: selector => selector === ":disabled" && (state.disabled || group?.disabled),
    }));
    return select;
  };
  const single = dropdown("Size", false, [
    ["s", "Small", { selected: true }],
    ["m", "Medium"],
    ["m", "Medium tall"],
    ["m", "Medium sold out", { disabled: true }],
    ["Small", "Tricky"],
    ["x", "Grouped", { group: { disabled: true } }],
    ["h", "Secret", { hidden: true }],
  ]);
  const multiple = dropdown("Extras", true, [["a", "Apple", { selected: true }], ["b", "Banana"], ["c", "Cherry"]]);
  const long = dropdown("Long", false, Array.from({ length: 300 }, (_, i) => [String(i), `Item ${i}`, { selected: i === 299 }]));
  doc.querySelectorAll = () => [single, multiple, long];
  const send = (name, input) => actor.receiveMessage({ name, data: { id: "page", control: true, room, input } });
  await send("Grant");
  const lines = (await send("snapshot")).page.accessibilityTree.split("\n");
  assert.ok(lines[0].endsWith('value="Small" options=["Small" selected, "Medium", "Medium tall", ' +
    '"Medium sold out" disabled, "Tricky", "Grouped" disabled]'));
  assert.ok(lines[2].includes('value="Item 299"') && lines[2].endsWith('"Item 249", …]'));
  const refs = lines.map(line => line.match(/\[ref=([^\]]+)\]/)[1]);
  const pick = async (index, ...values) => {
    events.length = 0;
    const result = await send("select", { locator: "aria-ref=" + refs[index], values });
    const { options } = [single, multiple][index];
    return [result && [...result.selected], options.flatMap((option, i) => option.selected ? [i] : []), [...events]];
  };
  const sent = ["input", "change"];
  assert.deepEqual(await pick(0, "s"), [["s"], [0], []]);
  assert.deepEqual(await pick(0, "m"), [["m"], [1], sent]);
  assert.deepEqual(await pick(0, "Medium tall"), [["m"], [2], sent]);
  assert.deepEqual(await pick(0, "m"), [["m"], [2], []]);
  assert.deepEqual(await pick(0, "Small"), [["Small"], [4], sent]);
  for (const values of [["Medium sold out"], ["x"], ["Grouped"], ["Secret"], ["missing"], ["s", "m"]])
    assert.deepEqual(await pick(0, ...values), [null, [4], []]);
  assert.deepEqual(await pick(0), [[], [], sent]);
  assert.deepEqual(await pick(0), [[], [], []]);
  assert.deepEqual(await pick(1, "Banana", "c"), [["b", "c"], [1, 2], sent]);
  assert.deepEqual(await pick(1, "c", "b"), [["b", "c"], [1, 2], []]);
  assert.deepEqual(await pick(1), [[], [], sent]);
  await send("snapshot");
  assert.deepEqual(await pick(0, "s"), [null, [], []]);
});

// Build a document with a field, a button and a scrolling list, and connect its real actors.
function pageDocument(api, id, origin, { spec = origin + "/app", isNullPrincipal = false } = {}) {
  const log = [], listeners = new Map();
  const uri = { scheme: spec.split(":")[0], prePath: origin, filePath: "/app", spec };
  const context = { id, children: [] };
  const win = context.currentWindowGlobal = {
    innerWindowId: id * 10, isCurrentGlobal: true, isInProcess: false, browsingContext: context, documentURI: uri,
    documentPrincipal: { isContentPrincipal: !isNullPrincipal, isNullPrincipal, originNoSuffix: origin,
      originAttributes: { userContextId: 0 } },
    getActor: () => parent,
  };
  const box = (localName, name, extra) => ({
    localName, isConnected: true, closest: () => null, matches: () => false, checkVisibility: () => true,
    getClientRects: () => [{}], scrollIntoView() {}, getAttribute: key => key === "aria-label" ? name : null,
    getBoundingClientRect: () => ({ top: 10, bottom: 300, left: 10, right: 400, width: 390, height: 290 }),
    focus() { doc.activeElement = this; }, click() { log.push("click"); }, dispatchEvent(event) {
      if (event.type === "keydown") child.handleEvent(event);
      log.push(event.type);
      return true;
    }, ...extra,
  });
  const list = box("div", "List", { scrollTop: 0, scrollBy({ top }) { this.scrollTop += top; } });
  const field = box("input", "Search " + id, { type: "text", value: "" });
  const button = box("button", "Open " + id, { textContent: "", childElementCount: 0, parentElement: list });
  const doc = { activeElement: null, querySelectorAll: () => [field, button] };
  doc.body = box("body", "", { ownerDocument: null, textContent: "Text " + id, childElementCount: 0 });
  doc.body.ownerDocument = { body: null };
  const child = pageActor(), parent = new api.NostrekaPageParent();
  const deliver = (to, name, data) => {
    if (!parent.manager) throw new Error("Actor destroyed");
    return to.receiveMessage({ name, data: structuredClone(data) });
  };
  Object.assign(parent, { manager: win, sendQuery: async (name, data) => deliver(child, name, data) });
  Object.assign(child, {
    manager: win, document: doc, browsingContext: context,
    sendQuery: async (name, data) => deliver(parent, name, data),
    sendAsyncMessage: (name, data) => deliver(parent, name, data),
    contentWindow: {
      innerWidth: 800, innerHeight: 600, scrollBy() { log.push("window scroll"); },
      getComputedStyle: el => ({ overflowY: el === list ? "auto" : "visible" }),
      addEventListener: type => listeners.set(type, true), removeEventListener: type => listeners.delete(type),
      Event: class { constructor(type) { this.type = type; } },
      KeyboardEvent: class { constructor(type, init) { Object.assign(this, init, { type, isTrusted: true }); } },
    },
  });
  const embed = (page, name, extra) => {
    const element = box("iframe", name, extra);
    context.children.push(Object.assign(page.context, { embedderElement: element }));
    page.win.parentWindowContext = win;
    return element;
  };
  // Replacing the document destroys its actors but keeps the browsing context.
  const replace = page => {
    win.isCurrentGlobal = false;
    context.currentWindowGlobal = Object.assign(page.win, { browsingContext: context, parentWindowContext: win.parentWindowContext });
    page.parent.manager.browsingContext = page.child.browsingContext = context;
    parent.manager = null;
  };
  return { win, context, child, parent, doc, field, list, log, listeners, embed, replace };
}

// An app inside a frame used to look like an empty page, and one permission has to cover every process.
test("a shared tab reads and controls visible frames under one revocable permission", async () => {
  const { api, drop, choose, request, browser, owner } = windowWithTab(false);
  const top = pageDocument(api, 1, "https://example.org");
  const app = pageDocument(api, 2, "https://photos.example");
  const nested = pageDocument(api, 3, "https://cdn.example");
  const sandboxed = pageDocument(api, 4, "null", { spec: "about:srcdoc", isNullPrincipal: true });
  const hidden = pageDocument(api, 5, "https://hidden.example");
  const tiny = pageDocument(api, 6, "https://tiny.example");
  const nostreka = pageDocument(api, 7, "https://ai.example");
  owner.origin = "https://ai.example";
  const pages = [top, app, nested, sandboxed];
  top.embed(hidden, "Hidden", { checkVisibility: () => false });
  top.embed(tiny, "Tiny", { getBoundingClientRect: () => ({ top: 0, bottom: 1, left: 0, right: 1, width: 1, height: 1 }) });
  top.embed(nostreka, "Nostreka");
  const appElement = top.embed(app, "Photos");
  top.embed(sandboxed, "Note", { getBoundingClientRect: () => ({ top: 0, bottom: 9, left: 0, right: 9, width: 9, height: 9 }) });
  const nestedElement = app.embed(nested, "Viewer");
  browser.browsingContext = top.context;
  drop();
  await setImmediate();

  const watched = await request("snapshot");
  assert.equal(watched.visibleText, ["Text 1", '[frame "Photos" https://photos.example]\nText 2',
    '[frame "Viewer" https://cdn.example]\nText 3', '[frame "Note" sandboxed]\nText 4'].join("\n\n"));
  assert.equal("frames" in watched || "room" in watched, false);
  for (const page of [hidden, tiny, nostreka]) assert.equal(page.listeners.size, 0);
  const ref = (snapshot, name) => "aria-ref=" + snapshot.accessibilityTree.match(new RegExp(name + '" \\[ref=([^\\]]+)'))[1];
  await assert.rejects(request("click", { locator: ref(watched, "Open 3") }));

  await choose("Give control");
  await assert.rejects(request("click", { locator: ref(watched, "Open 3") }));
  let state = await request("snapshot");
  await request("click", { locator: ref(state, "Open 3") });
  assert.deepEqual(pages.map(page => page.log), [[], [], ["click"], []]);
  await request("scroll", { locator: ref(state, "Open 2"), deltaY: 80 });
  assert.equal(app.list.scrollTop, 80);
  await request("scroll", { deltaY: 80 });
  assert.deepEqual(top.log, ["window scroll"]);
  await request("type", { locator: ref(state, "Search 3"), text: "Lake" });
  assert.equal(nested.field.value, "Lake");
  // Gecko makes the frame element the focused one in every document above.
  top.doc.activeElement = appElement;
  app.doc.activeElement = nestedElement;
  await request("press", { key: "Enter" });
  assert.deepEqual(nested.log, ["click", "input", "change", "keydown", "keyup"]);
  assert.equal((await request("status")).tabs[0].browserAccess, "control");

  // Only the replaced frame loses its references.
  const next = pageDocument(api, 8, "https://photos.example");
  app.replace(next);
  for (const name of ["Open 2", "Open 3"])
    await assert.rejects(request("click", { locator: ref(state, name) }), { tag: "PreviewAutomationInvalidSelectorError" });
  await request("click", { locator: ref(state, "Open 4") });
  state = await request("snapshot");
  assert.ok(state.visibleText.includes("Text 8") && !state.visibleText.includes("Text 3"));
  assert.equal(nested.listeners.size, 0);
  await request("click", { locator: ref(state, "Open 8") });

  // A frame that never answers is left out, and a person's input in any frame ends control in all of them.
  const answer = sandboxed.child.receiveMessage;
  sandboxed.child.receiveMessage = message => message.name === "snapshot" ? new Promise(() => {}) : answer.call(sandboxed.child, message);
  state = await request("snapshot", {}, { timeoutMs: 400 });
  assert.ok(state.visibleText.includes("Text 8") && !state.visibleText.includes("Text 4"));
  assert.equal(sandboxed.listeners.size, 0);
  next.child.handleEvent({ isTrusted: true, type: "pointerdown" });
  await assert.rejects(request("click", { locator: ref(state, "Open 1") }));
  await setImmediate();
  assert.equal(next.listeners.size, 0);
  assert.equal(await top.child.receiveMessage({ name: "click", data: { id: state.tabId, input: { locator: ref(state, "Open 1") } } }), null);
  assert.equal((await request("snapshot")).browserAccess, "watch");
  await choose("Private");
  for (const page of [top, next, sandboxed]) assert.equal(page.listeners.size, 0);
});

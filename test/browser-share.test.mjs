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
    if (name === "snapshot") return { visibleText: "Unsaved changes" };
    return true;
  } };
  const document = { documentURI: uri, getActor: () => actor,
    documentPrincipal: { isContentPrincipal: true, originNoSuffix: uri.prePath, originAttributes: { userContextId: 0 } } };
  let bar;
  const browser = { ...node(), blur() {}, browsingContext: { currentWindowGlobal: document }, currentURI: uri, webProgress: {},
    parentNode: { before(value) { bar = value; } }, getBoundingClientRect: () => ({ width: 800, height: 600 }) };
  const tab = { ...node(), ownerDocument, isConnected: true, linkedPanel: true, linkedBrowser: browser, userContextId: 0,
    classList: parent.classList };
  const gb = win.gBrowser = { tabContainer: node(), getTabForBrowser: () => tab,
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
    activeBrowserRun: () => true, sharedReference: row => row === parent ? { threadId, environmentId } : null,
    PrivateBrowsingUtils: { isWindowPrivate: () => false }, BrowserWindowTracker: { orderedWindows: [win] },
    ContextualIdentityService: { create: () => ({ userContextId: 1 }), getPublicIdentityFromId: () => true },
    Services: { locale: { regionalPrefsLocales: ["en-US"] }, prefs: { getStringPref: () => "", setStringPref() {} },
      scriptSecurityManager: { createNullPrincipal: () => ({}) },
      uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" } },
    ChromeUtils: { registerWindowActor() {} }, JSWindowActorParent: class {}, setTimeout, clearTimeout,
    isDevServerURI: () => false, releaseDevServer() {}, broker,
    async startBrowserAccess(target, threadId, runId, access, url, prepare, personalTab) {
      assert.equal(target, owner);
      assert.equal(url, undefined);
      assert.equal(personalTab, true);
      assert.equal(await prepare(frame.browserId), true);
      return api.browserStarted({ ...frame, scope: { threadId, runId, access }, personalTab });
    },
  };
  const source = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const api = runInNewContext(source("Diagnostics") + source("Browser") +
    "\n({ initBrowser, browserRequest, browserStarted, browserStopped, browserAccess, browserActions, endBrowserAccess, browserParent })", sandbox);
  const receive = runInNewContext(source("Host").match(/^function receive\([\s\S]*?^}/m)[0] + "\nreceive",
    { ...sandbox, callbacks: api, notify() {} });
  api.initBrowser(win);
  function drop() {
    gb.tabContainer.drop({ isTrusted: true, clientY: 10, composedPath: () => [parent],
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
  return { api, drop, choose, request, receive, parent, frame, tab, actor, thread, win, browser, owner };
}

// End access must revoke launcher shares even when they are outside the agent's isolated group.
for (const isolated of [false, true]) {
  test("end access revokes a personal tab " + (isolated ? "alongside agent tabs" : "shared on its own"), async () => {
    const { api, request, drop, choose, tab, actor } = windowWithTab(false);
    if (isolated) await request("open");
    drop();
    await choose("Give control");
    const tabId = actor.grant.id;
    assert.equal((await request("status")).tabs.length, isolated ? 2 : 1);
    await request("snapshot", { pixelsRequired: false }, { tabId });
    const access = api.browserAccess("local", "thread");
    assert.ok(access);
    access.end();
    assert.equal((await request("status")).tabs.length, 0);
    await assert.rejects(request("snapshot", { pixelsRequired: false }, { tabId }));
    assert.equal(tab.hasAttribute("nostreka-access"), false);
    assert.equal(api.browserAccess("local", "thread"), null);
    assert.equal(access.personal, true);
    assert.equal(access.isolated, isolated);
  });
}

// A late launcher checkpoint must not restore a personal share revoked after approval.
for (const reason of ["end access", "takeover", "turn change", "disconnect"]) {
  test("pending personal share cannot outlive " + reason, async () => {
    const resume = Promise.withResolvers();
    let pending = false;
    const { api, request, drop, choose, tab, parent, win, owner, actor, thread } = windowWithTab(false, method => {
      pending = method === "resumeBrowserTabs";
      return resume.promise;
    });
    await request("open");
    drop();
    await choose("Give control");
    assert.ok(pending);
    win.gBrowser.selectedTab = parent;
    if (reason === "end access") api.browserAccess("local", "thread").end();
    if (reason === "takeover") api.browserActions(parent).takeOver[1]();
    if (reason === "turn change") {
      thread.activeRunId = "next";
      api.endBrowserAccess("thread", false, owner, "next");
    }
    if (reason === "disconnect") api.browserStopped({ environmentId: "local", direct: true });
    win.gBrowser.selectedTab = tab;
    resume.resolve(true);
    await setImmediate();
    await assert.rejects(request("snapshot", { pixelsRequired: false }));
    assert.equal(actor.grant, undefined);
    assert.equal(tab.hasAttribute("nostreka-access"), false);
    assert.equal((await request("status")).tabs.length, 0);
  });
}

// Revocation must free the tab immediately and an old reply cannot upgrade fresh watch-only consent.
test("a fresh share in the same run ignores a revoked checkpoint", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const replies = [first, second];
  const { api, request, drop, choose, actor, owner } = windowWithTab(false, () => replies.shift().promise);
  await request("open");
  drop();
  await choose("Give control");
  api.browserAccess("local", "thread").end();
  drop();
  await choose("Let agent watch");
  assert.equal(replies.length, 0);
  api.endBrowserAccess("thread", false, owner, "run");
  api.browserStopped({ environmentId: "other" });
  first.resolve(true);
  await setImmediate();
  assert.equal(actor.grant, undefined);
  second.resolve(true);
  await setImmediate();
  assert.equal(actor.grant.control, false);
  assert.equal((await request("snapshot", { pixelsRequired: false })).visibleText, "Unsaved changes");
  await assert.rejects(request("click"));
});

// The stopped channel cannot report a later route change while the owner signs in.
test("replacing the local route during sign-in keeps the page and allows a fresh grant", async () => {
  const { api, receive, request, frame, choose, win } = windowWithTab(false);
  const route = browserRouteId => receive({ event: "localBrowser", environmentId: "local", browserRouteId });
  const start = browserId => {
    frame.browserId = browserId;
    return api.browserStarted({ ...frame, scope: { threadId: "thread", runId: "run", access: "control" } });
  };
  route("first");
  assert.ok(start("old"));
  await request("open");
  const child = win.gZenWorkspaces.allStoredTabs.at(-1);
  await choose("Sign in");
  assert.ok(api.browserAccess("local", "thread").paused);
  route("second");
  assert.ok(start("new"));
  assert.equal(child.hasAttribute("nostreka-access"), false);
  assert.ok(child.isConnected);
  assert.equal((await request("status")).tabs.length, 0);
});

// A remote approval must not create an isolated cookie jar, survive take-over or gain wider browser privileges.
test("remote control binds only the approved live tab and requires manual release after sign-in", async () => {
  const { drop, request, choose, api, tab, parent, actor, browser, owner } = windowWithTab(true);
  drop();
  await choose("Give control", false);
  await assert.rejects(request("status"));
  await choose("Give control");
  assert.equal(api.browserParent(tab), parent);
  assert.equal(actor.grant.isolated, false);
  const { tabId, url, tabs } = await request("status");
  assert.equal(tabs.length, 1);
  assert.equal(url, "https://example.org/private");
  for (const operation of ["open", "navigate", "close", "evaluate", "snapshot"])
    await assert.rejects(request(operation));
  await assert.rejects(request("waitFor", { selector: "input[type=hidden]" }));
  assert.equal((await request("snapshot", { pixelsRequired: false })).visibleText, "Unsaved changes");
  const pending = Promise.withResolvers();
  const send = actor.sendQuery;
  actor.sendQuery = (name, data) => name === "snapshot" ? pending.promise : send.call(actor, name, data);
  const result = request("snapshot", { pixelsRequired: false });
  await setImmediate();
  await choose("Sign in");
  pending.resolve({ visibleText: "Private" });
  await assert.rejects(result);
  actor.sendQuery = send;
  await assert.rejects(request("status"));
  await assert.rejects(request("snapshot", { pixelsRequired: false }));
  await choose("Give tab back");
  await assert.rejects(request("click", {}, { tabId }));
  await assert.rejects(request("click"));
  assert.notEqual((await request("status")).tabId, tabId);
  await request("snapshot", { pixelsRequired: false });
  await request("click");
  api.endBrowserAccess("thread", true, owner);
  await assert.rejects(request("status"));
  assert.equal(tab.linkedBrowser, browser);
  assert.equal(tab.hasAttribute("nostreka-child"), false);
});

// Neither a stale choice, a new origin, a replacement session nor a different turn may inherit personal access.
test("watch grants survive neither a redirected page nor a change of caller or run", async () => {
  for (const remote of [false, true]) {
    const { api, drop, request, choose, tab, browser, win, thread, owner, frame } = windowWithTab(remote);
    drop();
    browser.browsingContext.currentWindowGlobal = { ...browser.browsingContext.currentWindowGlobal };
    await choose("Let agent watch");
    assert.equal(tab.hasAttribute("nostreka-access"), false);
    for (const reason of ["redirect", "session", "disconnect", "revoke", "drag", "turn"]) {
      drop();
      await choose("Let agent watch");
      await request("snapshot", { pixelsRequired: false });
      await assert.rejects(request("click"));
      if (reason === "redirect") {
        const original = browser.currentURI;
        browser.currentURI = { ...original, prePath: "https://other.example" };
        await assert.rejects(request("snapshot", { pixelsRequired: false }));
        win.gBrowser.progress.onLocationChange(browser, { isTopLevel: true }, null, browser.currentURI);
        browser.currentURI = original;
      } else if (reason === "session") {
        await assert.rejects(request("snapshot", { pixelsRequired: false }, { agentSessionId: "replacement" }));
      } else if (reason === "disconnect") api.browserStopped(frame);
      else if (reason === "revoke") await choose("Stop sharing");
      else if (reason === "drag") {
        win.dragstart({ isTrusted: true, composedPath: () => [tab] });
        win.TabMove({ target: tab });
        win.dragend();
        assert.equal(tab.linkedBrowser, browser);
      } else {
        thread.activeRunId = "next";
        api.endBrowserAccess("thread", false, owner, "next");
      }
      assert.equal(tab.hasAttribute("nostreka-access"), false);
      await assert.rejects(request("snapshot", { pixelsRequired: false }));
    }
  }
});

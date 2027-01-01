// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { groupOpenThreads, pageRequestOf, sees, spaceLabel, tetOfflineMoveNote } from "../client/view/integration.js";
import { setImmediate } from "node:timers/promises";
import { backgroundCommands, controlCommand } from "../client/background-commands.mjs";
import { threadStates } from "../build/seszat/client/hosts.mjs";
import { threadTabs } from "../build/seszat/client/thread-tabs.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { connectedServices } from "../build/seszat/client/routes.mjs";
import { connectHome } from "../build/seszat/client/home.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { routes } from "../shared/routes.mjs";
import { routes as connectedRoutes } from "../build/seszat/shared/routes.mjs";

const chrome = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/^export \{.*$/gm, "").replace(/^export /gm, "");

function sidebar(restored = new Promise(() => {})) {
  const ref = { environmentId: "host", threadId: "parent" };
  const key = JSON.stringify([ref.environmentId, ref.threadId]);
  const agent = { kind: "agent", childId: "child", live: false };
  const owner = { name: "Hephaistos", environmentId: "host", routeId: "route", account: "user", ready: true,
    projects: new Map(), threads: new Map([["parent", { id: "parent", title: "Work", tabs: [agent] }],
      ["child", { id: "child", parentId: "parent", title: "Review", live: false }]]) };
  const remotes = new Map([["host", owner]]);
  const catalog = { account: "home", threadSpaces: { [key]: "personal" }, assignments: [],
    spaces: [{ id: "personal", name: "Personal", visibleToOthers: true }] };
  const prefs = new Map();
  // This computer's own local AI, which is not set up here.
  const context = { host: { environmentId: "" }, catalog, catalogPending: false, homeOffline: false, sees, spaceLabel, tetOfflineMoveNote, hostFor: id => remotes.get(id), hostRoutes: new Set(["route"]),
    viewOrigin: "local", sync: { computerNames: {}, keptOperators: [] }, updateNotifications() {}, browserStopped() {}, browserParent() {}, detachBrowserTabs() {}, locale: "en", pl: false, t: en => en,
    Services: { locale: { acceptLanguages: "en-US, en" }, obs: { addObserver() {}, notifyObservers() {} }, prefs: { getStringPref: (name, otherwise) => prefs.get(name) ?? otherwise,
      setStringPref: (name, value) => prefs.set(name, value), deleteBranch(name) { for (const key of prefs.keys()) if (key.startsWith(name)) prefs.delete(key); } } }, PathUtils: { join() {} },
    settingsURL: "about:preferences", isSettings: () => false, isScreen: () => false, wantsTab: () => false, hideScreen() {},
    catalogTopic: "", hostsTopic: "", statusTopic: "", guidanceRevokedTopic: "", SessionStore: { promiseAllWindowsRestored: restored,
      setCustomTabValue(tab, key, value) { tab.saved = value; }, getCustomTabValue: tab => tab.saved,
      deleteCustomTabValue(tab) { delete tab.saved; } } };
  context.allHosts = () => [...remotes.values()];
  context.createTetBrowser = runInNewContext(chrome("Tet") + "\ncreateTetBrowser", { pl: false });
  const api = runInNewContext(chrome("") + "\n({ windows, remember, restore, forget, claimBrowser, browserClaimedAt, viewFor, mark, tabSpaceId, topLevelSpaces, moveTabToSpace, browserReason, status, activeBrowserRun, threadParent, closeThreadTabs," +
    " tabLabelChanged, disconnected, registered, endAccess, homeRemoved, adoptThread, keepVisible, holdClose, canStopOnSettle, canClearThread, clearThread, closeSettled, showWork, connected, changed, refreshWork, tetView, persist, sessions," +
    " handle, bound, page, release, hostLabel, threadTabDescriptor, decorateState, receive, openNotice, openWaitingThread, listen(next) { bridge = next; }," +
    " sharedReference, sharedDestination, bindReference, canAutoOpenThread, remoteTabsFor, publicAddress, pickInvite, newRemoteTab })", context);
  const host = { ...context, setTimeout, clearTimeout, remotes, managed: false, documents: () => ({}), notify() {},
    callbacks: { signedOut: () => !!context.signedOut, keptOperators: () => context.sync.keptOperators, ...api, connected: layout, refreshAvailability: layout, catalog() { context.hostRoutes = host.hostRoutes; layout(); } },
    loaded: true, usingConnect: false, verified: null, selectedHome: null, broker() {} };
  const { receive, connectRoutes, finishReturn } = runInNewContext(chrome("Host").match(/^async function connectRoutes\([\s\S]*?^function receive\([\s\S]*?^}/m)[0] +
    "\n({ receive, connectRoutes, finishReturn })", host);
  context.finishReturn = finishReturn;
  const { threadRows, updateOffline } = runInNewContext(chrome("Conversations") + "\n({ threadRows, updateOffline })", { groupOpenThreads });
  const tabs = [];
  const win = { gZenWorkspaces: { allStoredTabs: tabs }, gBrowser: { _setTabLabel(tab, label) { tab.label = label; },
    selectedBrowser: { ownerDocument: {} }, removeTab(tab) { tab.closing = true; } }, CustomEvent: class {}, dispatchEvent() {},
    gURLBar: { inputField: { parentElement: node() } } };
  api.windows.add(win);
  win.document = { getElementById: id => tabs.find(tab => !tab.closing && tab.id === id) };
  const strip = { querySelectorAll: selector => tabs.filter(tab => !tab.closing &&
    (!selector.includes("[nostreka-offline-host]") || tab.hasAttribute("nostreka-offline-host"))) };
  function node() {
    const attrs = new Map();
    return { setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: k => attrs.get(k),
      hasAttribute: k => attrs.has(k), removeAttribute: k => attrs.delete(k),
      toggleAttribute: (k, on) => on ? attrs.set(k, "") : attrs.delete(k) };
  }
  function add(view, restored) {
    const tab = { ...node(), isConnected: true, ownerDocument: { defaultView: win }, parentElement: strip,
      linkedBrowser: node(), closest: () => null, querySelector: () => null };
    tab.ownerDocument.createElementNS = () => ({ style: { setProperty() {} }, remove() { delete tab.marker; } });
    tab.querySelector = sel => sel === ".nostreka-space" ? tab.marker :
      sel === ".tab-content" ? { querySelector: selector => selector === ".nostreka-space" ? tab.marker :
        { after(marker) { tab.marker = marker; } } } : null;
    tabs.push(tab);
    if (restored) api.restore(Object.assign(tab, { saved: restored.saved, label: restored.label }));
    else if (view) api.remember(tab, { environmentId: ref.environmentId, ...view });
    return tab;
  }
  const parent = add(ref), child = add({ parentThreadId: ref.threadId, threadTab: agent });
  const toggle = node();
  const parentOf = tab => api.viewFor(tab).separateThreadTab ? null : api.threadParent(win, api.viewFor(tab));
  function layout() {
    tabs.filter(tab => !tab.closing).forEach(api.mark);
    updateOffline(toggle, strip, "Threads");
    const { pinned, groups, singles, unbound } = threadRows(strip, parentOf, () => {});
    return [...[...pinned, ...groups.flatMap(group => group.rows), ...singles].flatMap(({ row, rows, ended }) => [row, ...rows, ...ended]), ...unbound];
  }
  function restart() {
    tabs.length = 0;
    remotes.clear();
    context.hostRoutes = undefined;
    context.catalog = undefined;
    delete catalog.threadSpaces[key];
  }
  const event = (event, denied) => receive({ event, denied, environmentId: "host", routeId: "route",
    projects: [...owner.projects.values()], threads: [...owner.threads.values()] });
  return { api, callbacks: host.callbacks, owner, catalog, context, prefs, receive, key, ref, parent, child, add, layout, parentOf, toggle, restart, event, connectRoutes, node };
}

test("the sidebar opens just the named subagent page and rejects an old worker or missing route", async () => {
  const { api, context, owner, parent, catalog, key, add } = sidebar();
  const tabs = api.remoteTabsFor(parent.ownerDocument.defaultView);
  const remote = { browser: "firefox", worker: "boot", peer: "computer", thread: "child", tab: "page" };
  const page = { remote, environmentId: "host", title: "Timetable", controller: "agent" };
  const item = { kind: "preview", tabId: "page", remoteBrowser: remote };
  const thread = owner.threads.get("parent");
  thread.tabs = [{ kind: "preview", tabId: "local" }, item];
  const route = { id: "owner", service: "browser", device: "me", host: "firefox" };
  let live = page;
  Object.assign(context.sync, { services: [route, { ...route, device: "other" }, { ...route, pending: true }],
    fleet: { recipient: "me" }, async browserAdmin(fleet, host, action) {
      assert.equal(host, "firefox");
      assert.equal(action, "catalog");
      return [live];
    } });
  assert.equal(tabs.routes().length, 1);
  assert.equal(tabs.describe(page).title, "Timetable");
  assert.match(tabs.describe(page).detail, /Work/);
  catalog.spaces[0].visibleToOthers = false;
  assert.equal(tabs.describe(page).title, "Timetable");
  // Tet can no longer say where the thread is.
  catalog.threadSpaces[key] = null;
  assert.equal(tabs.describe(page).locked, true);
  assert.doesNotMatch(JSON.stringify(tabs.describe(page)), /Timetable|Work/);
  catalog.threadSpaces[key] = "personal";
  catalog.spaces[0].visibleToOthers = true;
  assert.doesNotMatch(JSON.stringify(tabs.describe({ ...page, private: true })), /Timetable|Work/);
  const opened = [];
  const win = parent.ownerDocument.defaultView;
  context.ensureClient = () => {};
  win.gBrowser.addTrustedTab = () => {
    const tab = add();
    tab.linkedBrowser.focus = () => {};
    opened.push(tab);
    return tab;
  };
  await tabs.open(page);
  const shown = api.viewFor(opened[0]);
  assert.equal(shown.mode, "browser");
  assert.equal(shown.routeId, route.id);
  assert.equal(shown.threadTab.remoteBrowser, remote);
  assert.equal(api.threadTabDescriptor(shown).title, "Timetable");
  assert.equal(opened[0].label, "Timetable");
  assert.doesNotMatch(opened[0].saved, /Timetable|Work/);
  thread.notices = [{ tag: JSON.stringify(["page", "host", "page"]) }];
  assert.equal(tabs.describe(page).waiting, true);
  live = { ...page, remote: { ...remote, worker: "replacement" } };
  await assert.rejects(tabs.open(page), /unavailable/);
  live = page;
  item.remoteBrowserState = "expired";
  await tabs.open(page); // The Browser still has the page.
  owner.ready = false;
  await tabs.open(page);
  assert.equal(api.threadTabDescriptor(shown).remoteBrowser, remote);
  // With no hidden Space, an offline computer still shows the page name (matching web).
  assert.equal(tabs.describe(page).title, "Timetable");
  assert.equal(tabs.describe(page).locked, false);
  assert.doesNotMatch(tabs.describe(page).detail, /Work/);
  assert.match(tabs.describe(page).detail, /offline/);
  // With a hidden Space, an offline subagent whose parent Space is known in Tet still shows its name,
  // while an unknown offline thread stays masked.
  catalog.spaces.push({ id: "secret", name: "Secret", visibleToOthers: false });
  assert.equal(tabs.describe(page).title, "Timetable");
  assert.equal(tabs.describe(page).locked, false);
  const unknownOffline = { ...page, remote: { ...remote, thread: "other-subagent" } };
  assert.equal(tabs.describe(unknownOffline).title, "Remote tab");
  assert.equal(tabs.describe(unknownOffline).locked, true);
  assert.doesNotMatch(JSON.stringify(tabs.describe(unknownOffline)), /Timetable|Work/);
  // When placement is null and a hidden Space exists, the page is masked both online and offline.
  catalog.threadSpaces[key] = null;
  assert.equal(tabs.describe(page).title, "Remote tab");
  assert.equal(tabs.describe(page).locked, true);
  assert.equal(api.threadTabDescriptor(shown).title, "Remote tab");
  // When placement is null and no hidden Space exists, the page name is shown (matching web).
  catalog.spaces.pop();
  assert.equal(tabs.describe(page).title, "Timetable");
  assert.equal(tabs.describe(page).locked, false);
  catalog.threadSpaces[key] = "personal";
  // Reconcile updates open remote tab titles in the Tabs section, respects generation order, and masks private sign-in.
  tabs.reconcile([{ ...page, title: "Departures", generation: 2 }]);
  assert.equal(api.threadTabDescriptor(shown).title, "Departures");
  assert.equal(opened[0].label, "Departures");
  tabs.reconcile([{ ...page, title: "Bank", private: true, generation: 3 }]);
  assert.equal(api.threadTabDescriptor(shown).title, "Private tab");
  assert.equal(opened[0].label, "Private tab");
  // An older-generation catalog row must not undo the private mask.
  tabs.reconcile([{ ...page, title: "Departures", private: false, generation: 2 }]);
  assert.equal(api.threadTabDescriptor(shown).title, "Private tab");
  assert.equal(opened[0].label, "Private tab");
  assert.doesNotMatch(opened[0].saved, /Departures|Bank/);
  context.sync.services = [];
  assert.equal(api.threadTabDescriptor(shown), undefined);
  await assert.rejects(tabs.open(page), /unavailable/);
  assert.equal(opened.length, 1);
});

test("new remote tabs use only the default Browser, retry once with the same ID and stay personal", async () => {
  const { api, context, parent, add } = sidebar();
  const win = parent.ownerDocument.defaultView;
  context.URL = URL;
  for (const address of ["https://localhost/", "https://127.1/", "https://10.1.1.1/", "https://[::1]/",
    "https://site.test:8443/", "https://a@site.test", "file:///sample", "http://site.test", "javascript:void(0)"])
    assert.equal(api.publicAddress(address), undefined);
  const url = "https://site.test/path?example=yes";
  const remote = { browser: "main", worker: "one", peer: "@personal", thread: "mine", tab: "p" };
  const page = { remote, environmentId: "personal", title: "Timetable", personal: true, controller: "you", generation: 1 };
  const routes = ["secondary", "main"].map(host => ({ id: host + "-owner", host, service: "browser", device: "me" }));
  const refs = [];
  Object.assign(context.sync, { services: routes, fleet: { recipient: "me", hosts: [
    { id: "secondary", services: ["browser"], placement: "existing-only" },
    { id: "main", services: ["browser"], placement: "open" },
  ] }, async browserAdmin(fleet, id, action, params) {
    assert.equal(id, "main");
    assert.equal(action, "personal");
    assert.equal(params.url, url);
    refs.push(params.ref);
    if (refs.length === 1) throw new Error("Lost reply");
    return page;
  } });
  context.ensureClient = () => {};
  context.Services.prompt = { confirm: () => refs.length === 1 };
  win.crypto = crypto;
  win.gBrowser.addTrustedTab = () => add();
  await api.newRemoteTab(win, url);
  assert.equal(refs.length, 2);
  assert.equal(refs[0], refs[1]);
  assert.equal(api.viewFor(win.gBrowser.selectedTab).threadTab.remoteBrowser, remote);
  assert.doesNotMatch(win.gBrowser.selectedTab.saved, /site.test|example|Timetable/);
  const tabs = api.remoteTabsFor(win);
  assert.equal(tabs.describe(page).title, "Timetable");
  const invited = { ...page, generation: 2, environmentId: "work", remote: { ...remote, peer: "agent", thread: "work" } };
  tabs.reconcile([invited]);
  tabs.reconcile([page]); // A catalog read begun before the invitation arrived later.
  tabs.reconcile([{ ...page, generation: 3, remote: { ...remote, worker: "other" } }]);
  assert.equal(api.viewFor(win.gBrowser.selectedTab).threadTab.remoteBrowser, invited.remote);
  tabs.reconcile([{ ...page, generation: 3 }]);
  assert.equal(api.viewFor(win.gBrowser.selectedTab).threadTab.remoteBrowser, remote);
});

test("opened remote tabs keep distinct labels in the Tabs section and address bar without saving them", async () => {
  const { api, context, parent, add } = sidebar();
  const win = parent.ownerDocument.defaultView;
  const route = { id: "owner", service: "browser", device: "me", host: "firefox" };
  const first = { remote: { browser: "firefox", worker: "boot", peer: "@personal", thread: "mine", tab: "a" },
    environmentId: "personal", title: "Timetable", origin: "https://rail.example", personal: true, controller: "you", generation: 1 };
  const second = { remote: { browser: "firefox", worker: "boot", peer: "@personal", thread: "mine", tab: "b" },
    environmentId: "personal", title: "", origin: "https://billing.example/invoices", personal: true, controller: "you", generation: 1 };
  const pages = [first, second];
  Object.assign(context.sync, { services: [route], fleet: { recipient: "me" },
    browserAdmin: async () => pages });
  context.ensureClient = () => {};
  const opened = [];
  win.gBrowser.addTrustedTab = () => {
    const tab = add();
    tab.linkedBrowser.focus = () => {};
    opened.push(tab);
    return tab;
  };
  const tabs = api.remoteTabsFor(win);
  await tabs.open(first);
  await tabs.open(second);
  assert.deepEqual(opened.map(tab => tab.label), ["Timetable", "billing.example"]);
  assert.deepEqual(opened.map(tab => api.threadTabDescriptor(api.viewFor(tab)).title), ["Timetable", "billing.example"]);
  win.gBrowser.getTabForBrowser = browser => opened.find(tab => tab.linkedBrowser === browser);
  for (const [tab, expected] of [[opened[0], "Timetable"], [opened[1], "billing.example"]]) {
    const view = api.viewFor(tab);
    view.id = "view-" + expected;
    const spec = api.page(view);
    const uri = { spec, specIgnoringRef: spec, equals: other => other.spec === spec };
    const principal = { originNoSuffix: "local", originAttributes: { privateBrowsingId: 0 }, equals: other => other === principal };
    const browsingContext = { embedderElement: tab.linkedBrowser, currentWindowGlobal: { documentURI: uri, documentPrincipal: principal } };
    browsingContext.top = browsingContext;
    tab.linkedBrowser.ownerDocument = { defaultView: win };
    tab.linkedBrowser.browsingContext = browsingContext;
    assert.equal(api.hostLabel(tab.linkedBrowser, uri), expected);
    assert.doesNotMatch(tab.saved, /Timetable|billing\.example|rail\.example/);
    // Client state keeps generic labels so document.title never leaks into Firefox session history.
    const state = {};
    api.decorateState({ view }, state);
    assert.equal(state.threadTab.title, "Remote tab");
    assert.equal(state.host, "Personal tab");
  }
  // Catalog pending masks both tab label and address bar for non-personal tabs, and threadMediaRead
  // private control updates the mask and advances generation immediately.
  const agentPage = { remote: { browser: "firefox", worker: "boot", peer: "computer", thread: "parent", tab: "c" },
    environmentId: "host", title: "Portal", origin: "https://portal.example", controller: "agent", generation: 1 };
  pages.push(agentPage);
  await tabs.open(agentPage);
  const agentTab = opened[2];
  const agentView = api.viewFor(agentTab);
  agentView.id = "view-agent";
  const agentSpec = api.page(agentView);
  const agentUri = { spec: agentSpec, specIgnoringRef: agentSpec, equals: other => other.spec === agentSpec };
  const agentPrincipal = { originNoSuffix: "local", originAttributes: { privateBrowsingId: 0 }, equals: other => other === agentPrincipal };
  const agentContext = { embedderElement: agentTab.linkedBrowser, currentWindowGlobal: { documentURI: agentUri, documentPrincipal: agentPrincipal } };
  agentContext.top = agentContext;
  agentTab.linkedBrowser.ownerDocument = { defaultView: win };
  agentTab.linkedBrowser.browsingContext = agentContext;
  agentTab.linkedBrowser.currentURI = agentUri;
  win.gBrowser.selectedTab = agentTab;
  win.gBrowser.selectedBrowser = agentTab.linkedBrowser;
  assert.equal(agentTab.label, "Portal");
  assert.equal(api.hostLabel(agentTab.linkedBrowser, agentUri), "Portal");
  const agentState = {};
  api.decorateState({ view: agentView }, agentState);
  assert.equal(agentState.threadTab.title, "Remote tab");
  assert.equal(agentState.host, "Remote tab");
  // Catalog pending masks label and address bar.
  context.catalogPending = true;
  api.mark(agentTab);
  assert.equal(agentTab.label, "Remote tab");
  assert.equal(api.hostLabel(agentTab.linkedBrowser, agentUri), "Remote tab");
  context.catalogPending = false;
  api.mark(agentTab);
  assert.equal(agentTab.label, "Portal");
  // Private control message via threadMediaRead masks immediately and advances generation.
  context.broker = async () => ({ message: { type: "control", private: true, generation: 2 } });
  await api.handle({ win, tab: agentTab, view: agentView }, "threadMediaRead", {}, () => true);
  assert.equal(agentTab.label, "Private tab");
  assert.equal(win.gURLBar.inputField.parentElement.getAttribute("nostreka-address"), "Private tab");
  assert.equal(agentView.generation, 2);
  // Stale generation-1 catalog row must not unmask it.
  tabs.reconcile([agentPage]);
  assert.equal(agentTab.label, "Private tab");
});

test("remote tab setup distinguishes locked Fleet, missing Browser, revoked access and ready routes", () => {
  const { api, context, parent } = sidebar();
  const tabs = api.remoteTabsFor(parent.ownerDocument.defaultView);
  Object.assign(context.sync, { connected: false, fleet: null, services: [] });
  assert.deepEqual([tabs.connected(), !!tabs.configured(), tabs.routes().length], [false, false, 0]);
  // Signed in to Connect with Fleet still locked must ask to unlock Fleet rather than to add a Browser.
  context.sync.connected = true;
  assert.deepEqual([tabs.connected(), !!tabs.configured(), tabs.routes().length], [false, false, 0]);
  context.sync.fleet = { recipient: "me", hosts: [{ id: "work", services: ["host"] }] };
  assert.deepEqual([tabs.connected(), !!tabs.configured(), tabs.routes().length], [true, false, 0]);
  context.sync.fleet = { recipient: "me", hosts: [{ id: "firefox", services: ["browser"] }] };
  assert.deepEqual([tabs.connected(), !!tabs.configured(), tabs.routes().length], [true, true, 0]);
  context.sync.services = [{ id: "route", service: "browser", device: "me", host: "firefox" }];
  assert.deepEqual([tabs.connected(), !!tabs.configured(), tabs.routes().length], [true, true, 1]);
});

test("the invite picker filters unverified threads and unauthorized peers and offers a personal tab first", () => {
  const { api, context, parent, owner, ref, catalog, key } = sidebar();
  const win = parent.ownerDocument.defaultView;
  owner.threadMenu = { operate: true };
  Object.assign(context.sync, { services: [{ id: "route", device: "me", host: "computer", service: "host" }],
    fleet: { recipient: "me", devices: { computer: {} } } });
  let choices, pick = 0;
  context.Services.prompt = { select(win, title, help, labels, index) {
    choices = Array.from(labels);
    index.value = pick;
    return true;
  } };
  assert.equal(api.pickInvite(win, ref), null);
  assert.deepEqual(choices, ["Personal · Only you", "Work · Hephaistos", "New thread · Hephaistos"]);
  pick = 1;
  assert.deepEqual({ ...api.pickInvite(win, ref) }, { ...ref, routeId: "route", peer: "computer" });
  pick = 0;
  catalog.spaces[0].visibleToOthers = false;
  assert.equal(api.pickInvite(win).create, true);
  assert.deepEqual(choices, ["New thread · Hephaistos", "Work · Hephaistos"]);
  // A thread of an archived Space follows the others and says where it is.
  const second = JSON.stringify([ref.environmentId, "second"]);
  owner.threads.set("second", { id: "second", title: "Everyday" });
  catalog.spaces.push({ id: "old", name: "Flat", archived: true });
  Object.assign(catalog.threadSpaces, { [key]: "old", [second]: "personal" });
  api.pickInvite(win);
  assert.deepEqual(choices, ["New thread · Hephaistos", "Everyday · Hephaistos", "Work · Flat · Archived · Hephaistos"]);
  owner.threads.delete("second");
  catalog.threadSpaces[key] = null;
  assert.equal(api.pickInvite(win).create, true);
  assert.deepEqual(choices, ["New thread · Hephaistos"]);
  context.sync.fleet.devices.computer.household = true;
  assert.equal(api.pickInvite(win, ref), null);
  assert.equal(choices.length, 1);
  context.sync.fleet.devices.computer.browserAccess = true;
  assert.equal(api.pickInvite(win, ref), null);
  assert.equal(choices.length, 2);
  context.sync.services[0].pending = true;
  assert.equal(api.pickInvite(win, ref), null);
  assert.equal(choices.length, 1);
});

test("a standalone native view needs only the matching Browser grant and exact page, never a conversation", async t => {
  const app = workspace({ hosts: new Map(), native: true, emit() {} });
  t.after(() => app.dispose());
  const remote = { browser: "browser", worker: "boot", peer: "peer", thread: "child", tab: "t" };
  const spec = { mode: "browser", id: "view", page: { environmentId: "offline", remote }, routeId: "grant" };
  const calls = [];
  const record = { ...remote, environment: "offline", generation: 1, controller: "executor", private: false };
  const service = { route: { id: "grant", device: "me", browser: {} }, channel: { path: "direct" },
    info: { browser: "browser", worker: "boot", scope: "owner" }, client: { subscribe() { return () => {}; }, async call(body) {
      calls.push(body);
      if (body.op === "catalog") return { meta: { settings: {}, tabs: [record, { ...record, tab: "popup", opener: "t" }] } };
      if (body.op === "reopen") return { meta: { record: { tab: "fresh" } } };
      if (body.op === "close") return { meta: { closed: true } };
      throw new Error(body.op);
    } } };
  app.setBrowserHost("browser", service);
  const call = (method, params) => app.call(spec.id, method, params);
  const state = await app.open(spec);
  const media = { tab: state.threadTab, threadId: state.threadId };
  assert.ok(state.inspectable && state.nativeTabs && state.directBrowser);
  await assert.rejects(call("send", { text: "hello" }), { status: 403 });
  await assert.rejects(call("threadMediaOpen", { ...media, tab: { ...state.threadTab, remoteBrowser: { ...remote, peer: "other" } } }), { status: 409 });
  const session = await call("threadMediaOpen", media);
  assert.equal((await call("threadMediaRead", session)).message.controller, "agent");
  assert.equal((await call("threadTabOpened", { ...session, tabId: "popup" })).tab.tabId, "popup");
  assert.deepEqual(await call("threadTabOpened", { ...session, tabId: "t" }), {});
  app.close("view");
  assert.ok(calls.every(call => call.op === "catalog"));
  await app.open({ ...spec, routeId: "other" });
  await assert.rejects(call("threadMediaOpen", media), { status: 403 });
  await app.open(spec);
  const live = await call("threadMediaOpen", media);
  app.setBrowserHost("browser", null, "grant", true);
  assert.equal((await call("threadMediaRead", live)).message.code, 4003);
  service.info.worker = "restarted";
  app.setBrowserHost("browser", service);
  await assert.rejects(call("threadMediaOpen", media), { status: 410 });
  assert.equal((await call("threadSessionReopen", media)).tab.tabId, "fresh");
  service.info.worker = "boot";
  await call("threadSessionClose", media);
  assert.deepEqual(calls.at(-1), { op: "close", tab: "t", worker: "boot", generation: 1 });
  await assert.rejects(workspace({ hosts: new Map() }).open(spec), { status: 403 });
});

test("an invite checks both routes, never starts a turn, and can be detached after the executor goes offline", async t => {
  const created = [], changes = [];
  const executor = { environmentId: "work", routeId: "host", ready: true, operate: true, browserOperator: "agent",
    threads: new Map([["one", { id: "one" }], ["two", { id: "two", readOnly: true }]]),
    client: { threads: { async create(body) { created.push(body); return body; } }, rpc() {} } };
  const app = workspace({ hosts: new Map([["work", executor]]), native: true, emit() {} });
  t.after(() => app.dispose());
  const record = { browser: "browser", worker: "boot", peer: "@personal", thread: "own", tab: "page",
    environment: "personal", generation: 1, controller: "owner", owner: "me", personal: true };
  const info = { browser: "browser", worker: "boot", scope: "owner", personalTabs: true };
  app.setBrowserHost("browser", { info, route: { id: "route", device: "me" }, client: { async call(body, ref) {
    if (body.op === "catalog") return { meta: { tabs: [record] } };
    if (body.op === "command") return { meta: { url: "https://example.test/draft" } };
    if (body.op === "invite") {
      changes.push({ ...body, ref });
      Object.assign(record, body.target ?? { peer: "@personal", environment: "personal", thread: "own" });
      record.generation++;
    }
    return { meta: { record } };
  } } });
  const route = { host: "browser", routeId: "route", ref: crypto.randomUUID() };
  const page = await app.browserAdmin("browserPersonal", { ...route, url: "https://example.test/" });
  assert.equal(await app.browserAdmin("browserAddress", { ...route, page }), "https://example.test/draft");
  const target = { environmentId: "work", routeId: "host", peer: "agent", threadId: "one" };
  const invite = (page, target) => app.browserAdmin("browserInvite", { ...route, page, target, ref: crypto.randomUUID() });
  await assert.rejects(invite(page, { ...target, routeId: "other" }), { status: 403 });
  await assert.rejects(invite(page, { ...target, peer: "other" }), { status: 403 });
  await assert.rejects(invite(page, { ...target, threadId: "two" }), { status: 403 });
  record.private = true;
  await assert.rejects(invite(page, target), { status: 409 });
  record.private = false;
  const joined = await invite(page, target);
  assert.deepEqual(changes[0].target, { peer: "agent", environment: "work", thread: "one" });
  await assert.rejects(invite(page, null), { status: 409 });
  executor.ready = false;
  const detached = await invite(joined, null);
  assert.equal(detached.remote.peer, "@personal");
  executor.ready = true;
  await invite(detached, { ...target, create: true, title: "New thread" });
  assert.equal(created.length, 1);
  assert.equal(created[0].initialMessage, undefined);
  assert.equal(changes.at(-1).target.thread, created[0].threadId);
  info.personalTabs = false;
  await assert.rejects(app.browserAdmin("browserPersonal", { ...route, url: "https://example.test/" }), { status: 426 });
});

// A work-host reconnect must not cover an attached Browser page or grant its descriptor to a restored tab.
test("native Browser page remains usable while the work host reconnects", async () => {
  const { api, context, owner, add } = sidebar();
  const row = owner.threads.get("parent");
  const page = { kind: "preview", tabId: "page", remoteBrowser: { tab: "page", worker: "boot" } };
  row.tabs = [page];
  const tab = add({ id: "open", parentThreadId: row.id, threadTab: { kind: "preview", tabId: page.tabId } });
  const view = api.viewFor(tab);
  const entry = { view, tab, win: tab.ownerDocument.defaultView };
  api.sessions.set(view.id, entry);
  context.broker = async () => ({ id: "viewer" });
  await api.handle(entry, "threadMediaOpen", { tab: page }, () => true);
  owner.ready = false;
  assert.equal(api.threadTabDescriptor(view), page);
  assert.equal(api.threadTabDescriptor({ ...view, id: "restored" }), undefined);
  assert.equal(api.threadTabDescriptor({ ...view }), undefined);
  const route = owner.routeId;
  owner.routeId = "another-route";
  assert.equal(api.threadTabDescriptor(view), undefined);
  owner.routeId = route;
  owner.threads.set("other", { id: "other" });
  view.parentThreadId = "other";
  assert.equal(api.threadTabDescriptor(view), undefined);
  view.parentThreadId = row.id;
  await api.handle(entry, "threadMediaRead", { id: "viewer" }, () => true);
  owner.ready = true;
  row.tabs = undefined;
  assert.equal(api.threadTabDescriptor(view), page);
  owner.denied = true;
  assert.equal(api.threadTabDescriptor(view), undefined);
  owner.denied = false;
  api.decorateState(entry, { threadTabs: [{ ...page, remoteBrowserState: "expired" }] });
  assert.equal(api.threadTabDescriptor(view), undefined);
  row.tabs = [page];
  await api.handle(entry, "threadMediaOpen", { tab: page }, () => true);
  row.tabs = undefined;
  api.decorateState(entry, { threadTabs: [] });
  assert.equal(api.threadTabDescriptor(view), undefined);
});

// Full conversation must keep Tet mounted and a helper's draft separate, even when a legacy tab exists.
test("Tet opens a helper in place and returns without adding or selecting a tab", async () => {
  const { api, context, owner, parent, catalog, key, ref, add, node } = sidebar();
  const win = parent.ownerDocument.defaultView;
  const prefs = new Map();
  context.Services.prefs = { getStringPref: (key, fallback) => prefs.get(key) ?? fallback,
    getBoolPref: (key, fallback) => prefs.get(key) ?? fallback, setBoolPref: (key, value) => prefs.set(key, value),
    setStringPref: (key, value) => prefs.set(key, value), clearUserPref: key => prefs.delete(key) };
  let nextId = 0;
  context.Services.uuid = { generateUUID: () => "{" + ++nextId + "}" };
  context.Services.io = { newURI: url => url };
  context.Services.scriptSecurityManager = { getSystemPrincipal() {} };
  context.readLocal = JSON.parse;
  context.protectLocal = JSON.stringify;
  context.guidanceAccess = () => null;
  context.ensureClient = () => {};
  catalog.homeEnvironmentId = owner.environmentId;
  catalog.history = [];
  catalog.hiddenHelpers = { [key]: true };
  const tab = add(api.tetView(owner));
  parent.closing = true;
  parent.linkedBrowser.focus = () => assert.fail("focused a legacy helper tab");
  win.gBrowser.selectedTab = tab;
  win.gBrowser.getTabForBrowser = browser => [tab, parent].find(t => t.linkedBrowser === browser);
  win.gBrowser.addTrustedTab = () => assert.fail("opened a browser tab");
  const stack = { children: [], append(child) { this.children.push(child); }, get child() { return this.children.at(-1); } };
  win.document.createXULElement = () => ({ ...node(), isConnected: true, ownerDocument: win.document, focus() {},
    parentNode: stack, remove() { assert.equal(stack.children.pop(), this); }, loadURI(url) { this.url = url; } });
  function connect(browser, view) {
    const principal = { originNoSuffix: "local", originAttributes: {}, equals: other => other === principal };
    const document = { documentPrincipal: principal, documentURI: { specIgnoringRef: api.page(view) } };
    const browsingContext = { currentWindowGlobal: document, embedderElement: browser };
    browsingContext.top = browsingContext;
    Object.assign(browser, { ownerDocument: win.document, browsingContext });
    const entry = { ...api.bound(browser), context: { browsingContext, principal }, document };
    api.sessions.set(view.id, entry);
    return entry;
  }
  win.document.defaultView = win;
  Object.assign(tab.linkedBrowser, { parentNode: stack, focus() {} });
  const tet = connect(tab.linkedBrowser, Object.assign(api.viewFor(tab), { id: "tet" }));
  context.broker = async (method, data) => {
    if (method === "open") return data.mode === "tet" ? { mode: "tet", matters: [{ thread: ref }] } :
      { mode: "thread", threadId: data.threadId, parentThreadId: data.parentThreadId, nativeTabs: true };
    if (method === "close") return;
    assert.equal(data.method, "reference");
    return { ref: data.params.ref };
  };
  await api.handle(tet, "ready", {});
  await api.handle(tet, "draft", { text: "for Tet" });
  const open = async () => {
    await api.handle(tet, "openRef", { ref: { ...ref, source: "seszat" } });
    assert.equal(win.gBrowser.selectedTab, tab);
    assert.ok(stack.child);
    const helper = connect(stack.child, api.bound(stack.child).view);
    const state = await api.handle(helper, "ready", {});
    assert.equal(state.threadId, ref.threadId);
    assert.equal(state.backToTet, true);
    assert.equal(state.nativeTabs, false);
    return { helper, state };
  };
  const { helper, state } = await open();
  assert.equal(state.draft.text, "");
  // A new child inherits Pro, but changing it to Chat must not reset the parent.
  assert.equal(state.timelineDetails, false);
  await api.handle(helper, "timelineDetails", { details: true });
  await api.handle(helper, "draft", { text: "for helper" });
  await api.handle(helper, "openThreadTab", { tab: { kind: "agent", childId: "child" } });
  const agent = connect(stack.child, api.bound(stack.child).view);
  const nested = await api.handle(agent, "ready", {});
  assert.equal(nested.parentThreadId, ref.threadId);
  assert.equal(nested.backToTet, false);
  assert.equal(nested.timelineDetails, true);
  await api.handle(agent, "timelineDetails", { details: false });
  await api.handle(agent, "openThreadTab", { tab: null });
  assert.equal(stack.child, helper.browser);
  await api.handle(helper, "openTet", {});
  assert.equal(stack.child, undefined);
  assert.equal(api.sessions.size, 1);
  assert.equal(api.viewFor(tab), tet.view);
  assert.equal(JSON.parse(tet.view.sealedDraft).text, "for Tet");
  parent.closing = false;
  delete catalog.hiddenHelpers[key];
  const reopened = await open();
  assert.equal(reopened.state.draft.text, "for helper");
  assert.equal(reopened.state.timelineDetails, true);
  catalog.hiddenHelpers[key] = true;
  const previous = structuredClone(catalog);
  catalog.hiddenHelpers[key] = false;
  catalog.assignments.push({ ref, spaceId: "personal", helper: { added: true } });
  api.refreshWork(previous);
  assert.equal(stack.child, undefined);
  parent.linkedBrowser.focus = () => {};
  await api.handle(tet, "openRef", { ref: { ...ref, source: "seszat" } });
  assert.equal(win.gBrowser.selectedTab, parent);
  const chat = connect(parent.linkedBrowser, Object.assign(api.viewFor(parent), { id: "chat" }));
  const added = await api.handle(chat, "ready", {});
  assert.equal(added.draft.text, "for helper");
  assert.equal(added.backToTet, undefined);
  assert.equal(JSON.parse(parent.saved).sealedDraft, chat.view.sealedDraft);
  assert.deepEqual([...prefs.keys()], ["nostreka.tetDraft.user.host.personal", "nostreka.timelineDetails.user",
    "nostreka.timelineDetails.user.host.parent", "nostreka.timelineDetails.user.host.child"]);
  api.release(chat.view);
  api.release(tet.view);
  assert.equal(stack.child, undefined);
  assert.equal(api.sessions.size, 0);
  assert.equal(parent.closing, false);
});

// A restored or duplicated Tet tab must not revive an old draft or lose the popover’s pending send.
test("Tet tabs restore the one home draft without storing a copy in SessionStore", () => {
  const { api, context, owner, catalog, add } = sidebar();
  catalog.homeEnvironmentId = owner.environmentId;
  const prefs = new Map();
  context.Services.prefs = { getStringPref: (key, fallback) => prefs.get(key) ?? fallback,
    setStringPref: (key, value) => prefs.set(key, value), clearUserPref: key => prefs.delete(key) };
  context.readLocal = JSON.parse;
  const popover = api.tetView(owner);
  popover.sealedDraft = JSON.stringify({ text: "first" });
  api.persist({ view: popover });
  const tab = add(api.tetView(owner));
  const view = api.viewFor(tab);
  assert.equal(view.sealedDraft, popover.sealedDraft);
  assert.equal(tab.label, "Tet");
  assert.ok(add(null, tab).closing);
  api.sessions.set("popover", { view: popover });
  view.sealedDraft = JSON.stringify({ text: "edited" });
  view.sealedPending = "checkpoint";
  api.persist({ tab, view });
  api.remember(tab, view);
  assert.equal(popover.sealedDraft, view.sealedDraft);
  assert.equal(popover.sealedPending, "checkpoint");
  assert.doesNotMatch(tab.saved, /sealedDraft|sealedPending/);
  tab.closing = true;
  const restored = api.viewFor(add(null, tab));
  assert.equal(restored.sealedDraft, view.sealedDraft);
  assert.equal(restored.sealedPending, "checkpoint");
  assert.deepEqual([...prefs.keys()], ["nostreka.tetDraft.user.host.personal"]);
});

// A passive wait must not spin, and a sign-in must not get lost among running threads.
test("thread activity separates work, background waits and requests for a person", () => {
  const active = { activeRunId: "run" };
  const blocked = { ...active, blockedOnThreadWait: true };
  const task = (kind, flags) => ({ pendingBackgroundTasks: [{ kind, ...flags }] });
  for (const [row, expected, child] of [
    [{}, ""], [active, "running"], [blocked, "background"],
    [{ ...active, pendingRuntimeRequest: {} }, "waiting"],
    [{ ...active, ...task("command", { needsUserAction: true }) }, "waiting"],
    [task("command"), ""], [task("monitor"), ""], [task("background_task"), "background"],
    [task("monitor", { taskId: "pull-request-watch:ci", awaited: true }), "background"],
    [task("command", { awaited: true }), "background"], [task("subagent"), "running"],
    [{ pendingBackgroundTasks: [true] }, "running"], [{ runningSubagentCount: 1 }, "running"],
    [{ runningSubagentCount: 1 }, "background", blocked],
    [{ ...blocked, runningSubagentCount: 1 }, "running", active],
    [{ runningSubagentCount: 2 }, "running", blocked],
    [task("subagent", { childThreadId: "child" }), "background", blocked],
    [task("subagent"), "background", blocked],
    [{ activityRunStatus: "running" }, "running"],
    [active, "waiting", task("monitor", { needsUserAction: true })],
    [{}, "background", { status: "waiting" }], [active, "running", { status: "waiting" }],
    [{}, "waiting", { status: "waiting", pendingRuntimeRequest: {} }],
  ]) {
    const rows = [{ ...row, id: "parent" }];
    if (child) rows.push({ id: "child", status: "running", pendingRuntimeRequest: null,
      lineage: { relationshipToParent: "subagent", parentThreadId: "parent" }, ...child });
    assert.equal(threadStates(rows).get("parent"), expected);
  }
});

// A running badge for delegated work cannot authorize the parent or hide the reason its tabs are unavailable.
test("agent tab availability follows the parent run, current host and Fleet authorization", () => {
  const { context, owner, api } = sidebar();
  const thread = owner.threads.get("parent");
  const reason = () => api.browserReason(owner, thread.id);
  assert.equal(reason(), "idle");
  thread.runningSubagentCount = 1;
  assert.equal(api.status(thread), "running");
  assert.equal(reason(), "subagents");
  thread.runningSubagentCount = 0;
  thread.pendingBackgroundTasks = [true];
  assert.equal(api.status(thread), "running");
  assert.equal(reason(), "background");
  thread.activeRunId = "run";
  assert.equal(reason(), "no-route");
  context.sync.fleet = { recipient: "device" };
  context.sync.services = [{ id: owner.routeId, service: "host", device: "device" }];
  assert.ok(api.activeBrowserRun(owner, thread.id, "run"));
  assert.equal(api.activeBrowserRun(owner, thread.id, "earlier"), false);
  owner.routeId = undefined;
  owner.browserRouteId = "local";
  context.sync.hasLocalHost = id => id === "local";
  assert.ok(api.activeBrowserRun(owner, thread.id, "run"));
  owner.browserRouteId = "expired";
  assert.equal(reason(), "stale");
  owner.ready = false;
  assert.equal(reason(), "offline");
});

// Sync may replace the tab ID before the host confirms the person, then a live update can arrive before reconnect.
test("sync adopts a pending thread reference without granting access or opening another tab", () => {
  const { api, ref, owner, parent, add } = sidebar();
  api.viewFor(parent).account = "another";
  owner.ready = false;
  const pending = add({ ...ref, shared: true, account: undefined });
  pending.id = "old";
  api.adoptThread("incoming", ref);
  assert.equal(pending.id, "incoming");
  assert.equal(api.viewFor(pending).shared, true);
  assert.equal(api.viewFor(pending).account, undefined);
  owner.ready = true;
  api.showWork(owner, owner.threads.get(ref.threadId));
  assert.equal(api.viewFor(pending).account, owner.account);
  assert.equal(api.viewFor(parent).account, "another");
});

// A browser without Tet can publish a running helper as an ordinary tab before this device gets its catalog.
test("sidebar sync waits for Tet and does not import background helpers as browser tabs", async () => {
  const sender = sidebar();
  const { api, context, owner, parent, catalog, add, layout } = sidebar();
  const win = parent.ownerDocument.defaultView;
  const incoming = {};
  sender.context.catalog = undefined;
  sender.context.selectedHome = null;
  sender.parent.ownerDocument.defaultView.gBrowser.addTrustedTab = () => sender.add(null);
  for (const id of ["helper", "ordinary"]) {
    const thread = { id, title: id, createdBy: "user", activeRunId: "run" };
    sender.owner.threads.set(id, thread);
    sender.api.showWork(sender.owner, thread);
    const tab = sender.parent.ownerDocument.defaultView.gZenWorkspaces.allStoredTabs.at(-1);
    incoming[id] = { kind: "tab", data: { thread: sender.api.sharedReference(tab) } };
    owner.threads.set(id, { ...thread, activeRunId: null });
  }
  const opened = [];
  win.Nostreka = api;
  win.gBrowser.isTab = tab => !!tab;
  win.gZenWorkspaces.getWorkspaces = () => [];
  const apply = runInNewContext(chrome("Sidebar") + "\ncollect = async () => ({}); apply", {
    ZenSessionStore: { getSidebarData: () => ({}) }, ZenWindowSync: { firstSyncedWindow: win },
    canonicalJSON: JSON.stringify,
    ZenSpacesSyncApplier: { async applyBatch(records) {
      for (const { id } of records) {
        opened.push(id);
        add(null).id = id;
      }
      return [];
    } },
  });
  context.sync.tetRouteId = "home";
  context.selectedHome = null;
  context.catalog = undefined;
  const deferred = [];
  await apply(incoming, {}, false, deferred);
  assert.deepEqual(opened, []);
  assert.deepEqual(deferred.map(ref => ref.threadId), ["helper", "ordinary"]);
  context.catalog = catalog;
  await apply(incoming, {});
  assert.deepEqual(opened, []);
  const key = id => JSON.stringify([owner.environmentId, id]);
  catalog.hiddenHelpers = { [key("helper")]: true };
  for (const id of Object.keys(incoming)) catalog.threadSpaces[key(id)] = "personal";
  assert.deepEqual(deferred.filter(api.canAutoOpenThread).map(ref => ref.threadId), ["ordinary"]);
  await apply(incoming, {});
  assert.deepEqual(opened, ["ordinary"]);
  assert.equal(api.viewFor(win.document.getElementById("ordinary")).threadId, "ordinary");
  assert.ok(layout().includes(win.document.getElementById("ordinary")));
  catalog.hiddenHelpers[key("helper")] = false;
  await apply(incoming, { ordinary: incoming.ordinary });
  assert.deepEqual(opened, ["ordinary", "helper"]);
});

// The worker can broadcast a running thread before its start acknowledgement reaches Tet.
test("a helper never creates a browser tab while the work host is confirming its launch", async t => {
  const { api, context, owner, parent, add } = sidebar();
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home", tetOnly: true,
    hosts: [{ name: "Home", environmentId: "home", url: "http://127.0.0.1:1",
      auth: { type: "bearer", token: crypto.randomUUID() } }] });
  t.after(() => home.close());
  const matters = createMatters(home.db, { home: { ready: true }, changed() {}, allowed: () => true,
    jobInSpace: () => true, updateWake: () => new Date(Date.now() + 60_000).toISOString() });
  const opened = [];
  parent.ownerDocument.defaultView.gBrowser.addTrustedTab = () => {
    const tab = add({});
    opened.push(tab);
    return tab;
  };
  const { environmentId } = owner;
  const app = workspace({ hosts: new Map([[environmentId, owner]]), emit(type, frame) {
    if (type !== "catalog") return;
    const previous = context.catalog;
    context.catalog = frame.catalog;
    api.refreshWork(previous);
  } });
  t.after(() => app.dispose());
  app.setHome({ remote: true, async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const commandId = crypto.randomUUID();
  const ref = { source: "seszat", environmentId, threadId: "review" };
  home.workHosts.call = async (_, action) => {
    if (action === "start") {
      owner.threads.set(ref.threadId, { id: ref.threadId, createdBy: "user", title: "Review", activeRunId: "run" });
      await app.refresh();
      assert.equal(matters.contactWork(() => true).matters.length, 0);
    }
    return { ref, messageId: "brief" };
  };
  await matters.launch("personal", {}, { commandId, environmentId, title: "Review" }, t.signal,
    onReserved => home.call("startWork", "personal", { commandId, targetEnvironmentId: environmentId,
      text: "Review", requireResult: true, onReserved }, t.signal));
  await app.refresh();
  assert.equal(matters.contactWork(() => true).matters[0].thread.threadId, ref.threadId);
  assert.deepEqual(opened.map(tab => api.viewFor(tab).threadId), []);
});

// Passing the preferences of an earlier run restarts the browser without its tabs.
function scheduledThread(saved = [], account = "user") {
  const { owner, parent, catalog, receive, add, context, prefs, callbacks, api, event } = sidebar();
  for (const [name, value] of saved) prefs.set(name, value);
  owner.account = account;
  Object.assign(context, { updateBrowserAccess() {}, endBrowserAccess() {}, browserConnected() {}, retryPromptLinks() {} });
  Object.assign(owner, { files: [], byFile: new Map(), byVersion: new Map() });
  callbacks.connected = api.connected;
  const opened = [];
  parent.ownerDocument.defaultView.gBrowser.addTrustedTab = () => {
    const tab = add({});
    opened.push(tab);
    return tab;
  };
  const place = () => { catalog.threadSpaces[JSON.stringify([owner.environmentId, "check"])] = "personal"; };
  const send = (event, row) => receive({ event, environmentId: owner.environmentId, projects: [],
    removed: row ? [] : ["check"], threads: row ? [{ id: "check", title: "Check", ...row }] : [] });
  return { api, add, context, event, opened, place, prefs, send };
}

test("a scheduled thread opens when its agent brings it back even at the end of a run", () => {
  const { opened, place, send } = scheduledThread();
  place();
  send("delta", { scheduledInBackground: true });
  assert.equal(opened.length, 0);
  send("delta", { scheduledInBackground: false });
  assert.equal(opened.length, 1);
});

test("closing a manually opened job before placement consumes its pending return", () => {
  const { api, add, opened, place, send } = scheduledThread();
  send("delta", { scheduledInBackground: true });
  send("delta", { scheduledInBackground: false });
  add({ threadId: "check" }).closing = true;
  place();
  api.refreshWork();
  assert.equal(opened.length, 0);
});

for (const source of ["delta", "snapshot", "saved"]) {
  test(`a finished job returned via ${source} opens once when its Space arrives`, () => {
    const { api, context, event, opened, place, send } = scheduledThread();
    if (source === "saved") event("disconnected");
    send(source === "saved" ? "saved" : "delta", { scheduledInBackground: true });
    if (source === "snapshot") event("disconnected");
    context.catalogPending = true;
    send(source === "delta" ? "delta" : "snapshot", { scheduledInBackground: false });
    context.catalogPending = false;
    api.refreshWork();
    assert.equal(opened.length, 0);
    place();
    api.refreshWork();
    assert.deepEqual(opened.map(tab => api.viewFor(tab).threadId), ["check"]);
    opened[0].closing = true;
    api.refreshWork();
    event("snapshot");
    assert.equal(opened.length, 1);
  });
}

test("a snapshot opens a returned job immediately and consumes the return for an existing tab", () => {
  const { api, event, opened, place, send } = scheduledThread();
  place();
  send("delta", { scheduledInBackground: true });
  event("disconnected");
  send("snapshot", { scheduledInBackground: false });
  assert.equal(opened.length, 1);
  send("delta", { scheduledInBackground: true });
  send("delta", { scheduledInBackground: false });
  opened[0].closing = true;
  api.refreshWork();
  assert.equal(opened.length, 1);
});

test("a pending return expires when the job ends, disappears or goes back into the background", () => {
  for (const row of [{ settledAt: 1 }, { archivedAt: 1 }, undefined, { scheduledInBackground: true }]) {
    const { api, opened, place, send } = scheduledThread();
    send("delta", { scheduledInBackground: true });
    send("delta", { scheduledInBackground: false });
    send("delta", row);
    send("snapshot", {});
    place();
    api.refreshWork();
    assert.equal(opened.length, 0);
  }
});

for (const [name, saved] of [["missing", undefined], ["settled", { scheduledInBackground: false, settledAt: 1 }]]) {
  test(`a return missed while the saved job was ${name} opens once, also after a restart`, () => {
    const returned = { scheduledInBackground: false, backgroundReturnId: "first" };
    const { api, event, opened, place, prefs, send } = scheduledThread();
    event("disconnected");
    send("saved", saved);
    send("snapshot", returned);
    assert.equal(opened.length, 0);
    // Nothing was shown yet, so a restart before the placement keeps the return.
    const early = scheduledThread(prefs);
    early.place();
    early.send("snapshot", returned);
    assert.equal(early.opened.length, 1);

    place();
    api.refreshWork();
    assert.deepEqual(opened.map(tab => api.viewFor(tab).threadId), ["check"]);
    opened[0].closing = true;
    event("disconnected");
    send("snapshot", returned);
    send("delta", { ...returned, title: "Renamed" });
    assert.equal(opened.length, 1);

    const restarted = scheduledThread(prefs);
    restarted.place();
    restarted.event("disconnected");
    restarted.send("saved", saved);
    restarted.send("snapshot", returned);
    restarted.api.refreshWork();
    assert.equal(restarted.opened.length, 0);
    restarted.send("snapshot", { ...returned, backgroundReturnId: "second" });
    assert.equal(restarted.opened.length, 1);

    const other = scheduledThread(prefs, "other");
    other.place();
    other.send("snapshot", returned);
    assert.equal(other.opened.length, 1);
  });
}

test("an ordinary, settled or background job without a return stays closed in a new snapshot", () => {
  for (const row of [{ scheduledInBackground: false }, { scheduledInBackground: false, settledAt: 1 },
    { scheduledInBackground: false, archivedAt: 1 }, { scheduledInBackground: true }]) {
    const { opened, place, send } = scheduledThread();
    place();
    send("snapshot", row);
    assert.equal(opened.length, 0);
  }
});

test("a tab that is already open handles the return for later restarts", () => {
  const returned = { scheduledInBackground: false, backgroundReturnId: "first" };
  const { add, opened, place, prefs, send } = scheduledThread();
  place();
  add({ threadId: "check" });
  send("snapshot", returned);
  assert.equal(opened.length, 0);
  const restarted = scheduledThread(prefs);
  restarted.place();
  restarted.send("snapshot", returned);
  assert.equal(restarted.opened.length, 0);
});

test("a later live return opens again, and settling or removal drops one that was never shown", () => {
  const { opened, place, send } = scheduledThread();
  place();
  for (const [index, backgroundReturnId] of ["first", "second"].entries()) {
    send("delta", { scheduledInBackground: true });
    send("delta", { scheduledInBackground: false, backgroundReturnId });
    assert.equal(opened.length, index + 1);
    opened[index].closing = true;
  }
  for (const row of [{ settledAt: 1 }, { archivedAt: 1 }, undefined, { scheduledInBackground: true }, { scheduledInBackground: false }]) {
    const { api, opened, place, send } = scheduledThread();
    send("snapshot", { scheduledInBackground: false, backgroundReturnId: "first" });
    send("delta", row);
    place();
    api.refreshWork();
    assert.equal(opened.length, 0);
  }
});

// The worker can report an ordinary-looking running thread before Tet identifies it as a hidden helper.
test("background work waits for placement and only opens a helper after Add to Chats", () => {
  const { api, context, owner, parent, catalog, add, layout } = sidebar();
  const win = parent.ownerDocument.defaultView;
  const opened = [];
  win.gBrowser.addTrustedTab = () => {
    const tab = add({});
    opened.push(tab);
    return tab;
  };
  const job = { id: "review", createdBy: "user", title: "Open tasks", activeRunId: "run" };
  owner.threads.set(job.id, job);
  const key = JSON.stringify([owner.environmentId, job.id]);
  context.selectedHome = "home";
  context.catalog = undefined;
  api.showWork(owner, job);
  assert.equal(opened.length, 0);
  context.catalog = catalog;
  api.showWork(owner, job);
  assert.equal(opened.length, 0);
  catalog.threadSpaces[key] = null;
  api.showWork(owner, job);
  assert.equal(opened.length, 0);
  catalog.threadSpaces[key] = "personal";
  job.scheduledInBackground = true;
  api.showWork(owner, job);
  assert.equal(opened.length, 0);
  job.scheduledInBackground = false;
  catalog.hiddenHelpers = { [key]: true };
  api.showWork(owner, job);
  assert.equal(opened.length, 0);
  const other = { ...job, id: "ordinary" };
  owner.threads.set(other.id, other);
  context.catalogPending = true;
  catalog.threadSpaces[JSON.stringify([owner.environmentId, other.id])] = "personal";
  api.showWork(owner, other);
  assert.equal(opened.length, 0);
  context.catalogPending = false;
  api.refreshWork();
  assert.deepEqual(opened.map(tab => api.viewFor(tab).threadId), ["ordinary"]);
  delete job.activeRunId;
  const previous = structuredClone(catalog);
  catalog.hiddenHelpers[key] = false;
  catalog.assignments.push({ ref: { environmentId: owner.environmentId, threadId: job.id }, helper: { added: true } });
  api.refreshWork(previous);
  api.refreshWork(catalog);
  assert.deepEqual(opened.map(tab => api.viewFor(tab).threadId), ["ordinary", "review"]);
  assert.ok(layout().includes(opened[1]));
});

// Closing, including bulk Clear, must never interrupt a sibling command or lose Undo after both exit.
test("a completed thread keeps its own commands through close, disconnect and individual stop", async () => {
  const { api, context, owner, parent, node } = sidebar();
  const thread = owner.threads.get("parent");
  const win = parent.ownerDocument.defaultView;
  const task = taskId => ({ kind: "command", runId: "done", taskId, description: "node --private argument" });
  const other = { id: "other", backgroundCommands: [task("c")] };
  owner.threads.set(other.id, other);
  const calls = [];
  owner.config = { environment: { capabilities: { backgroundCommand: true } } };
  owner.client = { rpc(method, params) {
    calls.push({ method, ...params });
    return { status: "stopped" };
  } };
  const query = parent.querySelector;
  let badge;
  parent.querySelector = selector => selector === ".nostreka-commands" ? badge :
    selector === ".tab-label-container" ? { after(button) { badge = button; } } : query(selector);
  parent.ownerDocument.createElementNS = () => ({ remove() { badge = undefined; } });
  const update = tasks => {
    thread.pendingBackgroundTasks = tasks;
    thread.holdsCompletion = false;
    thread.workState = "";
    thread.backgroundCommands = backgroundCommands(thread);
    api.mark(parent);
  };
  update([task("a"), task("b"), { kind: "monitor", taskId: "pull-request-watch:ci" },
    { ...task("c"), sourceThreadId: "other" }]);
  assert.equal(badge.textContent, "2 in background");
  assert.doesNotMatch(JSON.stringify(thread.backgroundCommands), /private|argument/);
  badge.onclick({ stopPropagation() {} });
  assert.equal(api.viewFor(parent).showCommands, true);
  assert.equal(api.canClearThread(parent), false);
  assert.equal(api.holdClose(parent, {}), true);
  thread.pendingRuntimeRequest = true;
  assert.equal(api.holdClose(parent, {}), true);
  thread.pendingRuntimeRequest = false;
  assert.ok(api.canStopOnSettle(thread), "the menu can still settle unsupported commands");
  parent.closeButton = node();
  for (const [object, key, value] of [[owner, "ready", false], [thread, "readOnly", true], [thread, "recipient", true]]) {
    const previous = object[key];
    api.mark(parent);
    object[key] = value;
    api.mark(parent);
    assert.equal(api.holdClose(parent, {}), false, key);
    assert.equal(parent.closeButton.hasAttribute("aria-disabled"), false);
    assert.equal(badge.textContent, "2 in background");
    object[key] = previous;
  }
  const stop = taskId => controlCommand(owner, thread, { action: "stop", runId: "done", taskId, pid: 3 });
  assert.equal((await stop("c")).status, "finished");
  assert.equal((await stop("a")).status, "stopped");
  update([task("b")]);
  assert.equal(badge.textContent, "1 in background");
  assert.equal((await stop("a")).status, "finished");
  assert.deepEqual(calls, [{ method: "orchestration.backgroundCommand", action: "stop",
    threadId: "parent", runId: "done", taskId: "a" }]);
  update([]);
  assert.equal(badge, undefined);
  assert.equal(other.backgroundCommands.length, 1);
  thread.runningSubagentCount = 1;
  api.mark(parent);
  assert.equal(api.holdClose(parent, {}), true);
  assert.equal(parent.closeButton.getAttribute("tooltiptext"), "Agents are still working");
  thread.runningSubagentCount = 0;
  api.mark(parent);
  win.gBrowser.selectedTab = {};
  parent.id = "parent-tab";
  let undo, restored;
  const actions = [];
  context.endBrowserAccess = () => {};
  context.dispatch = async (_, command) => { actions.push(command.type); };
  context.showUndo = (_, action) => { undo = action; };
  Object.assign(context.SessionStore, { getTabState: () => "{}",
    getClosedTabDataForWindow: () => [{ state: { zenSyncId: parent.id }, closedId: 1 }],
    undoCloseById(id) { restored = id; return true; } });
  api.clearThread(win, parent);
  assert.deepEqual(actions, ["thread.settle"]);
  thread.settledAt = "now";
  api.closeSettled(owner, thread);
  await undo();
  assert.equal(restored, 1);
  assert.deepEqual(actions, ["thread.settle", "thread.unsettle"]);
});

// An opened helper used to sit under Tabs. It belongs in Threads with Tet's mark, but closing it must not settle Tet's work.
test("an open helper stays in Threads as Tet's until the person takes it over", () => {
  const { api, catalog, key, parent, child, layout } = sidebar();
  api.viewFor(parent).sealedDraft = "draft";
  catalog.hiddenHelpers = { [key]: true };
  assert.deepEqual(layout(), [parent, child]);
  assert.equal(parent.getAttribute("aria-label"), "Tet’s helper: Work");
  assert.equal(api.keepVisible(parent), false);
  assert.equal(api.canClearThread(parent), false);
  assert.equal(api.holdClose(parent, {}), false);
  assert.equal(parent.closing, undefined);
  assert.equal(api.viewFor(parent).sealedDraft, "draft");
  catalog.hiddenHelpers[key] = false;
  assert.deepEqual(layout(), [parent, child]);
  assert.equal(parent.hasAttribute("aria-label"), false);
  assert.equal(api.keepVisible(parent), true);
  assert.equal(api.viewFor(parent).sealedDraft, "draft");
});

// Old sessions can hold several tabs for one conversation. Removing a spare must never settle work or lose edits.
test("restoring duplicate thread tabs keeps drafts, pending sends, children and other accounts", async () => {
  const { api, ref, parent, child, owner, add, parentOf } = sidebar(Promise.resolve());
  const win = parent.ownerDocument.defaultView;
  const removed = [];
  win.gBrowser.removeTab = (tab, options) => {
    removed.push([tab, api.keepVisible(tab), options.skipSessionStore]);
    tab.closing = true;
    api.closeThreadTabs(tab, api.viewFor(tab));
  };
  const saved = values => ({ saved: JSON.stringify({ ...ref, account: owner.account, ...values }) });
  const spare = add(null, saved({ shared: true, account: undefined }));
  const draft = add(null, saved({ sealedDraft: "draft" }));
  const pending = add(null, saved({ sealedPending: "pending" }));
  const other = add(null, saved({ account: "another" }));
  owner.threads.set("active", { id: "active", title: "Active", activeRunId: "run" });
  const first = add(null, saved({ threadId: "active" }));
  const selected = add(null, saved({ threadId: "active" }));
  selected.selected = true;
  await setImmediate();
  assert.deepEqual(removed.map(([tab]) => tab), [parent, spare, first]);
  assert.ok(removed.every(([, visible, skip]) => !visible && skip));
  assert.equal(parentOf(child), draft);
  assert.equal(api.viewFor(draft).sealedDraft, "draft");
  assert.equal(api.viewFor(pending).sealedPending, "pending");
  assert.ok(!other.closing && !child.closing && !selected.closing);
});

// Restoring the child first must not expose titles before verification or lose implicitly Personal threads and ended agents.
test("offline SessionStore restore waits for the matching host grant and home", () => {
  const s = sidebar();
  s.restart();
  const child = s.add(null, s.child);
  assert.deepEqual(s.layout(), [child]);
  const parent = s.add(null, s.parent);
  assert.deepEqual(s.layout(), [parent, child]);
  assert.deepEqual([parent.label, child.label], ["Unavailable", "Unavailable"]);
  s.context.catalog = s.catalog;
  s.layout();
  assert.equal(parent.marker, undefined);
  s.context.hostRoutes = new Set(["route"]);
  const other = JSON.parse(s.parent.saved);
  other.account = "another";
  const wrongAccount = s.add(null, { saved: JSON.stringify(other), label: "Private" });
  s.layout();
  assert.equal(wrongAccount.label, "Unavailable");
  assert.deepEqual([parent.label, child.label, parent.marker?.textContent], ["Work", "Review", "Personal"]);
  assert.ok(child.hasAttribute("nostreka-ended") && child.hasAttribute("nostreka-fold-hidden"));
  parent.removeAttribute("nostreka-folded");
  s.layout();
  assert.ok(child.hasAttribute("nostreka-fold-hidden"));
  parent.setAttribute("nostreka-show-ended", "true");
  s.layout();
  assert.ok(!child.hasAttribute("nostreka-fold-hidden"));
  s.context.catalogPending = true;
  s.layout();
  assert.deepEqual([parent.label, child.label], ["Unavailable", "Unavailable"]);
  s.context.catalogPending = false;
  s.context.hostRoutes.clear();
  s.layout();
  assert.equal(JSON.parse(parent.saved).lastPlacement, undefined);
  s.context.hostRoutes.add("route");
  s.catalog.account = "another";
  const wrongHome = s.add(null, s.child);
  assert.equal(wrongHome.label, "Unavailable");
  assert.equal(JSON.parse(wrongHome.saved).lastPlacement, undefined);
});

// Losing Tet must not reveal private titles from an online host or revive an explicitly unverified thread.
test("a hidden Space keeps its titles for the owner, while an unverified placement clears labels and the saved placement", () => {
  const { context, catalog, ref, key, api, parent, child, layout } = sidebar();
  catalog.assignments = [{ ref, spaceId: "private" }];
  catalog.spaces = [...catalog.spaces, { id: "private", name: "Case", visibleToOthers: false }];
  // The home could not verify the thread, or its Space is gone.
  for (const id of [null, "removed"]) {
    catalog.threadSpaces[key] = "private";
    layout();
    assert.deepEqual([parent.label, child.label, parent.marker.textContent], ["Work", "Review", "Case"]);
    assert.equal(JSON.parse(parent.saved).lastPlacement.spaceId, "private");
    catalog.threadSpaces[key] = id;
    layout();
    assert.deepEqual([parent.label, child.label, parent.marker], ["Finished", "Unavailable", undefined]);
    assert.equal(JSON.parse(parent.saved).lastPlacement, undefined);
  }
  catalog.threadSpaces[key] = "private";
  layout();
  context.catalog = null;
  api.homeRemoved(catalog);
  layout();
  assert.deepEqual([parent.label, child.label], ["Finished", "Unavailable"]);
});

// A restarted broker cannot emit removed for a host known only to the browser's previous process.
test("a confirmed empty directory masks the retained host and clears its saved placement", async () => {
  const { context, parent, child, event, toggle, connectRoutes, api } = sidebar();
  api.viewFor(child).sealedDraft = "saved";
  api.registered("host", { ...context.hostFor("host"), operator: "operator" });
  event("disconnected", false);
  await connectRoutes({ directory: {}, routes: [] });
  assert.equal(context.hostFor("host"), undefined);
  assert.equal(JSON.parse(child.saved).sealedDraft, undefined);
  assert.deepEqual([parent.label, child.label, parent.marker], ["Unavailable", "Unavailable", undefined]);
  assert.equal(toggle.getAttribute("aria-label"), "Threads");
  assert.equal(JSON.parse(parent.saved).lastPlacement, undefined);
});

// A public parent must not keep an offline Tasks row once Tet stops sharing the linked Space or its titles.
test("offline cross-Space Tasks rows count open tasks and follow the current catalog", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { catalog, parent, add, event, layout, api } = sidebar();
  catalog.spaces[0].seesOthers = true;
  const work = { id: "work", name: "Team", visibleToOthers: true };
  catalog.spaces.push(work);
  const task = { spaceId: "work", issue: 10, title: "Review scope", threadIds: ["parent"] };
  catalog.taskLinks = [task, { spaceId: "work", issue: 11, title: "Ship", threadIds: ["parent"], closed: true }];
  const tab = add({ parentThreadId: "parent", threadTab: { kind: "tasks", spaceId: "work" } });
  event("disconnected", false);
  assert.equal(tab.label, "Tasks · Team · 1");
  work.visibleToOthers = false;
  layout();
  assert.equal(tab.label, "Unavailable");
  assert.equal(api.viewFor(tab).offlineLabel, undefined);
  work.visibleToOthers = true;
  task.closed = true;
  layout();
  assert.equal(tab.label, "Tasks · Team");
  for (const link of catalog.taskLinks) delete link.title;
  layout();
  assert.equal(tab.label, "Unavailable");
  assert.equal(parent.label, "Work");
});

// A snapshot can precede Tet’s catalog update and disconnect again before the placement lookup finishes.
test("a missing lookup masks briefly without invalidating the last verified offline labels", async () => {
  const s = sidebar();
  s.catalog.taskLinks = [{ spaceId: "personal", issue: 10, title: "Review", threadIds: ["parent"] }];
  const original = s.add({ parentThreadId: "parent", threadTab: { kind: "tasks", spaceId: "personal" } });
  s.restart();
  s.context.hostRoutes = new Set(["route"]);
  s.context.catalog = s.catalog;
  const parent = s.add(null, s.parent), child = s.add(null, s.child);
  const task = s.add(null, original);
  s.context.SessionStore.promiseAllWindowsRestored = Promise.resolve();
  s.context.hostFor = id => id === "host" ? s.owner : undefined;
  s.layout();
  await setImmediate();
  assert.ok(!task.closing);
  assert.deepEqual([parent.label, child.label, parent.marker], ["Finished", "Unavailable", undefined]);
  s.owner.ready = false;
  s.layout();
  assert.equal(task.label, "Tasks · 1");
  assert.deepEqual([parent.label, child.label, parent.marker?.textContent], ["Work", "Review", "Personal"]);
  s.catalog.threadSpaces[s.key] = null;
  s.layout();
  assert.equal(JSON.parse(parent.saved).lastPlacement, undefined);
  assert.deepEqual([parent.label, child.label], ["Unavailable", "Unavailable"]);
});

// A ticket or control outage must suspend existing grants while still applying a real directory removal.
test("Connect retries transient attachment failures without discarding the approved routes", async () => {
  const method = chrome("Sync").match(/^  async #endpoint\([\s\S]*?^  }/m)[0];
  const client = { id: "device", origin: "https://example.com", attach: async () => ({ instance: "test" }) };
  const sync = runInNewContext("new class { #client = client; #ticket; fleet = true; " + method.replace("#endpoint", "endpoint") + " }", { client });
  let lost;
  const changes = [];
  const connect = runInNewContext("(" + connectedServices + ")", {
    routes: open => routes(open, (_, removed) => changes.push(removed)),
    async attachControl(origin, info, { onlost }) {
      if (lost) throw new Error("Cannot attach to Connect.");
      const control = { active: true, subscribe() {} };
      lost = () => onlost(4000, control);
      return control;
    },
  })({ hosts: new Map() }, {}, () => false, () => {});
  const list = [{ id: "route", side: "device", service: "host", mode: "offline" }];
  const apply = async rows => connect(rows, null, null, await sync.endpoint({ instance: "test" }, false));
  assert.equal(await apply(list), true);
  lost();
  assert.equal(await apply(list), false);
  client.attach = async () => { throw { status: 503 }; };
  assert.equal(await apply(list), false);
  assert.deepEqual(changes, [false]);
  assert.equal(await apply([]), false);
  assert.deepEqual(changes, [false, true]);
  client.attach = async () => { throw { status: 403 }; };
  await assert.rejects(apply(list), { status: 403 });
});

// An idle Connect subscription used to hit the 35-second request deadline and mark a healthy Tet offline.
test("a quiet Tet stays online and still wakes on the next Connect hint", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", ms => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(), ms);
    return timeout.signal;
  });
  const route = { id: "tet", service: "tet", side: "device", mode: "control" };
  const states = [];
  let opening, hint, home;
  const connect = runInNewContext("(" + connectedServices + ")", {
    setTimeout, clearTimeout, identity: () => "tet", remote: async () => ({ tet: {} }),
    routes(open) {
      const update = ([target]) => { if (target) opening = open(target, {}, () => true); };
      return Object.assign(update, { prune() {}, canPark: () => true, park() {} });
    },
    async attachControl(origin, info, { onhint }) {
      const control = { active: true, subscribe() {} };
      hint = () => onhint(route.id, control);
      return control;
    },
  })({ hosts: new Map() }, {
    setHome(spec) { home = connectHome(spec, status => states.push(status.ready)); },
  }, () => false, () => {});
  await connect([route], null, null, { info: {} });
  await opening;
  t.after(() => home.close());
  await setImmediate();
  for (let elapsed = 0; elapsed < 120_000; elapsed += 5000) {
    t.mock.timers.tick(5000);
    await setImmediate();
  }
  assert.deepEqual(states, [true]);
  hint();
  await setImmediate();
  assert.deepEqual(states, [true, true]);
});

// A click during a host restart used to fail at once. It has to wait for the host and run exactly once.
test("an action waits for a restarting host but not for one that has been away", { timeout: 5000 }, async () => {
  const route = { id: "route", side: "device", service: "host", mode: "control" };
  const host = { environmentId: "env" };
  const pool = { hosts: new Map(), suspend() {}, park() {},
    register(spec) { this.hosts.set("env", { ...spec, ready: true }); spec.onReady(true); spec.onSnapshot(); } };
  let dial, lose, online = true, now = Date.now(), tries = 0;
  const connect = runInNewContext("(" + connectedServices + ")", {
    setTimeout: (run, ms) => ms === 500 ? setTimeout(run, 1) : setTimeout(run, ms).unref(), clearTimeout, Date: { now: () => now },
    identity: () => "person", remote: async () => ({ host }),
    routes(open, down) {
      dial = () => open(route, {}, () => true);
      lose = () => down(route, false);
      return Object.assign(() => {}, { prune() {}, park() {}, async acquire() {
        tries++;
        if (!online) throw new Error("Service offline.");
      } });
    },
  })(pool, {}, () => false, () => {});
  await dial();
  let runs = 0;
  const act = () => connect.command("call", { environmentId: "env" }, async () => ++runs);
  online = false;
  lose();
  const waiting = act();
  while (tries < 3) await setImmediate();
  assert.equal(runs, 0);
  online = true;
  assert.equal(await waiting, 1);
  online = false;
  now += 60_000;
  await assert.rejects(act(), { message: "Service offline." });
  assert.equal(runs, 1);
});

// Connect can list a computer as offline while its direct channel works. Its conversation used to refuse every action
// then, and an idle one lost its client although the channel could not open again.
test("a kept direct channel stays usable until Connect reaches the computer again", { timeout: 10_000 }, async t => {
  const route = { id: "route", side: "device", service: "host", mode: "control", origin: "https://example.com" };
  const events = [], opened = [];
  const pool = { hosts: new Map(), suspend: () => events.push("suspend"), detach() {},
    park() { events.push("park"); return true; },
    register(spec) { events.push("register"); this.hosts.set("env", { ...spec, ready: true }); spec.onReady(true); spec.onSnapshot(); } };
  let lose;
  const connect = runInNewContext("(" + connectedServices + ")", {
    setTimeout, clearTimeout, identity: () => "person", remote: async () => ({ host: { environmentId: "env" } }), routes: connectedRoutes,
    async attachControl(origin, info, { onlost }) {
      const control = { active: true, subscribe() {}, close() {}, open(_, { onopen }) {
        const channel = { active: true, independent: true, close() { this.active = this.independent = false; } };
        opened.push(channel);
        queueMicrotask(() => onopen(channel));
        return channel;
      } };
      lose = () => { control.active = false; onlost(4000, control); };
      return control;
    },
  })(pool, {}, () => false, () => {}, { idleMs: 300 });
  t.after(() => connect([]));
  const apply = mode => connect([{ ...route, mode }], null, null, { origin: route.origin, info: {} });
  const act = () => connect.command("call", { environmentId: "env" }, async () => "done");
  const idle = () => new Promise(resolve => setTimeout(resolve, 700));
  await apply("control");
  await t.waitFor(() => assert.deepEqual(events, ["register"]));
  assert.equal(await act(), "done");
  lose();
  assert.equal(await act(), "done");
  await apply("offline");
  assert.equal(await act(), "done");
  await idle();
  assert.deepEqual([events, opened.length, opened[0].active], [["register"], 1, true]);
  await apply("control");
  await t.waitFor(() => assert.deepEqual(events, ["register", "park"]));
  assert.equal(opened[0].active, false);
  assert.equal(await act(), "done");
  assert.equal(opened.length, 2);
});

// Switching transports must never signal removal (which deletes drafts), even when a local probe fails.
test("a local host takes over from Connect only when ready and hands back on failure", async () => {
  const route = { side: "device", service: "host", id: "route", mode: "offline" };
  const host = { environmentId: "env", person: { subject: "person" } };
  const events = [];
  const pool = {
    hosts: new Map(),
    register(spec) { this.hosts.set("env", { ...spec, ready: true }); events.push(spec.loopback ? "local" : "remote"); },
    suspend(id) { this.hosts.get(id).suspended = true; events.push("suspend"); },
    detach(id) { this.hosts.delete(id); events.push("remove"); },
  };
  let dial, available = false, verified = false;
  const connect = runInNewContext("(" + connectedServices + ")", {
    AbortController, AbortSignal, setTimeout, clearTimeout, fetch, remoteOrigin: "https://remote.invalid",
    draftAccount: ({ url }) => url, identity: () => "person", remote: async () => ({ host }),
    routes(open, down) {
      dial = () => open(route, {}, () => true);
      return routes(open, down);
    },
    localRoute: async () => available && ({ ...host, id: route.id, authorized: () => true,
      online: () => available, open: async () => ({ ...host, release() {} }) }),
    verify: async () => { if (!verified) throw new Error("Offline"); },
  })(pool, {}, () => false, () => {});
  const refresh = async () => {
    await connect([route], null, null, null, route, "/local");
    await setImmediate();
  };
  await refresh();
  await dial();
  available = true;
  await refresh();
  assert.deepEqual(events, ["remote"]);
  verified = true;
  await refresh();
  assert.equal(pool.hosts.get("env").draftAccount, "https://remote.invalid");
  available = false;
  await refresh();
  await dial();
  assert.deepEqual(events, ["remote", "suspend", "local", "suspend", "remote"]);
  await connect([]);
  assert.equal(events.at(-1), "remove");
});

// A brief outage must not flash an offline badge or let an old timer shorten the next grace period.
test("a fresh snapshot cancels the previous offline notice", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { event, parent, owner } = sidebar();
  event("disconnected");
  assert.equal(owner.ready, false);
  t.mock.timers.tick(14_000);
  event("snapshot");
  assert.equal(owner.ready, true);
  event("disconnected");
  t.mock.timers.tick(44_999);
  assert.equal(parent.hasAttribute("nostreka-status"), false);
  t.mock.timers.tick(1);
  assert.equal(parent.getAttribute("nostreka-status"), "offline");
});

// A suspended route retains public labels and drafts, but a removed or denied grant must stay masked after catalog refresh.
test("disconnect and revocation have distinct sidebar lifetimes", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const revoke of ["removed", "disconnected"]) {
    const { parent, child, layout, event, api, catalog, key, toggle } = sidebar();
    api.viewFor(child).sealedDraft = "saved";
    event("disconnected", false);
    delete catalog.threadSpaces[key];
    layout();
    assert.deepEqual([parent.label, child.label, parent.marker?.textContent], ["Work", "Review", "Personal"]);
    assert.equal(child.getAttribute("aria-description"), undefined);
    assert.equal(parent.hasAttribute("nostreka-offline-host"), false);
    if (revoke === "removed") {
      t.mock.timers.tick(40_000);
      event("disconnected", false);
      t.mock.timers.tick(5_000);
      assert.match(child.getAttribute("aria-description"), /Hephaistos.*Offline/);
      assert.equal(parent.getAttribute("nostreka-offline-host"), "Hephaistos");
    }
    assert.equal(parent.getAttribute("nostreka-finished-count"), "1");
    assert.ok(parent.hasAttribute("nostreka-has-tabs") && child.hasAttribute("nostreka-ended"));
    assert.equal(api.viewFor(child).sealedDraft, "saved");
    event(revoke, true);
    catalog.threadSpaces[key] = "personal";
    layout();
    assert.deepEqual([parent.label, child.label, parent.marker], ["Unavailable", "Unavailable", undefined]);
    assert.equal(toggle.getAttribute("aria-label"), "Threads");
    // The computer can be gone only from here, as when Fleet is locked. Only a refusal ends the draft.
    assert.equal(JSON.parse(child.saved).sealedDraft, revoke === "removed" ? "saved" : undefined);
  }
});

// Locking Fleet once deleted every unsent text. It has to wait for the unlock, and still go with the grant or the person.
test("a draft waits out a locked Fleet and goes only with the access to its computer", async () => {
  const thread = [{ side: "device", service: "host", host: "operator", id: "route" }], home = [{ ...thread[0], service: "tet", host: "tet-operator" }];
  // The person's own computer has no account.
  for (const account of ["user", undefined]) for (const [end, kept] of [
    [s => s.connectRoutes({ directory: {}, routes: [...thread, ...home] }), [true, true]],
    [s => s.connectRoutes({ directory: {}, routes: home }), [false, true]],
    [s => s.connectRoutes({ directory: {}, routes: thread }), [true, false]],
    [s => s.connectRoutes({ routes: [] }), [true, true]],
    [s => { s.context.signedOut = true; return s.connectRoutes({ routes: [] }); }, [false, false]],
    // Another Connect server knows nothing about these computers.
    [s => { s.context.signedOut = true; s.context.sync.keptOperators = ["operator", "tet-operator"]; return s.connectRoutes({ routes: [] }); }, [true, true]],
    [s => { s.context.sync.keptOperators = ["operator", "tet-operator"]; return s.connectRoutes({ directory: {}, routes: [] }); }, [true, true]],
    [s => s.receive({ event: "registered", environmentId: "host", routeId: "route", account: "another", operator: "operator" }), [false, true]],
    [s => s.api.homeRemoved(null, "home-host"), [true, false]],
  ]) {
    const s = sidebar(), { api, context, prefs, catalog, add } = s, tetDraft = "nostreka.tetDraft.home.home-host.personal";
    s.owner.account = account;
    const draft = add({ threadId: "parent", account, sealedDraft: "saved" });
    s.receive({ event: "registered", environmentId: "host", routeId: "route", account, operator: "operator" });
    api.registered("tet", { environmentId: "home-host", account: "home", operator: "tet-operator" });
    prefs.set(tetDraft, "{}");
    context.catalog = null;
    api.homeRemoved(catalog);
    await s.connectRoutes({ routes: [] });
    s.event("removed");
    assert.equal(context.hostFor("host"), undefined);
    assert.equal(draft.label, "Unavailable");
    assert.deepEqual([JSON.parse(draft.saved).sealedDraft, prefs.has(tetDraft)], ["saved", true]);
    await end(s);
    assert.deepEqual([!!JSON.parse(draft.saved).sealedDraft, prefs.has(tetDraft)], kept);
  }
});

// After an unlock the computer can answer before Tet, and its subagent tabs have nothing to show yet.
test("a subagent tab with a draft stays when its computer comes back before Tet", async () => {
  const { api, context, catalog, child, key, ref, layout } = sidebar(Promise.resolve());
  catalog.assignments = [{ ref, spaceId: "garden" }];
  Object.assign(api.viewFor(child), { sealedDraft: "saved", spaceId: "garden", id: "open" });
  context.catalog = null;
  layout();
  await setImmediate();
  assert.equal(child.closing, undefined);
  assert.equal(JSON.parse(child.saved).sealedDraft, "saved");
});

// Closing a folded parent must leave the saved child reachable without attaching it to a different account or host.
test("offline orphan drafts stay in Threads and separate previews stay in Tabs", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { parent, child, api, event, add, layout, parentOf } = sidebar();
  api.viewFor(child).sealedDraft = "saved";
  event("disconnected", false);
  const other = add({ parentThreadId: "parent", account: "other", threadTab: { kind: "agent" } });
  const remote = add({ parentThreadId: "parent", environmentId: "other", threadTab: { kind: "agent" } });
  add({ parentThreadId: "parent", threadTab: { kind: "preview" }, separateThreadTab: true });
  assert.deepEqual(layout(), [parent, child, other, remote]);
  assert.equal(parentOf(child), parent);
  assert.equal(parentOf(other), undefined);
  assert.equal(parentOf(remote), undefined);
  assert.ok(child.hasAttribute("nostreka-fold-hidden"));
  parent.closing = true;
  api.closeThreadTabs(parent, api.viewFor(parent));
  assert.ok(layout().includes(child));
  assert.ok(!child.hasAttribute("nostreka-fold-hidden"));
});

// Placeholder titles arriving before the real session label must not stick or overwrite a localized draft.
test("only actual thread labels survive subsequent document title changes", () => {
  for (const initial of ["", "Conversation", "Nostreka", "about:blank"]) {
    const s = sidebar();
    s.restart();
    const parent = s.add(null, { saved: s.parent.saved, label: initial });
    s.context.catalog = s.catalog;
    s.context.hostRoutes = new Set(["route"]);
    const change = (target, label) => {
      target.label = label;
      s.api.tabLabelChanged({ target, detail: { changed: ["label"] } });
    };
    change(parent, "Restored");
    change(parent, "Nostreka");
    assert.equal(parent.label, "Restored");
    const draft = s.add({ sealedDraft: "saved" });
    change(draft, "Nowy wątek");
    assert.equal(draft.label, "Nowy wątek");
  }
});

// A host with many open tabs must appear once in the header and disappear on reconnect.
test("Threads shows one accessible offline indicator for the current hosts", () => {
  const { owner, toggle, layout, add } = sidebar();
  owner.ready = false;
  const extra = add({ environmentId: "other", hostName: "Draugr" });
  layout();
  assert.ok(toggle.hasAttribute("data-offline"));
  assert.equal(toggle.getAttribute("aria-label"), "Threads · Offline · Hephaistos, Draugr");
  assert.equal(toggle.getAttribute("tooltiptext"), toggle.getAttribute("aria-label"));
  owner.ready = true;
  layout();
  assert.equal(toggle.getAttribute("tooltiptext"), "Threads · Offline · Draugr");
  extra.closing = true;
  layout();
  assert.equal(toggle.getAttribute("aria-label"), "Threads");
  assert.ok(!toggle.hasAttribute("data-offline"));
});

// A delayed snapshot must not lose a reveal, expose hidden research or resurrect a closed page.
test("host updates only the owning thread and reconciles events arriving during preview.list", async t => {
  const parent = { id: "parent" };
  const host = { controller: new AbortController(), config: { environment: { capabilities: { serverBrowser: true } } },
    threads: new Map([[parent.id, parent], ["other", { id: "other" }],
      ["child", { id: "child", parentId: parent.id, nested: true, live: true }]]) };
  t.after(() => host.controller.abort());
  const snapshot = Promise.withResolvers(), feeds = new Map(), changed = [];
  host.client = {
    subscribe(method) { return new ReadableStream({ start(c) { feeds.set(method, c); } }); },
    rpc() { return snapshot.promise; },
  };
  const tabs = threadTabs(host, rows => changed.push(...rows));
  const events = feeds.get("subscribePreviewEvents");
  const hidden = { threadId: parent.id, tabId: "page", runtime: "server", reveal: false,
    navStatus: { url: "https://example.com/login?code=private" } };
  const event = { serverEpoch: "A", threadId: parent.id, tabId: hidden.tabId };
  events.enqueue({ ...event, type: "navigated", revision: 3, snapshot: { ...hidden, reveal: true } });
  snapshot.resolve({ serverEpoch: "A", revision: 2, sessions: [hidden,
    { ...hidden, tabId: "popup", openerTabId: "background" }, { ...hidden, tabId: "background" }] });
  await setImmediate();
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["preview", "agent"]);
  assert.equal(parent.tabs[0].title, "https://example.com");
  assert.doesNotMatch(JSON.stringify(parent), /private/);
  const stable = parent.tabs;
  tabs.refresh([]);
  assert.equal(parent.tabs, stable);
  events.enqueue({ ...event, type: "closed", revision: 4 });
  events.enqueue({ ...event, type: "opened", revision: 3, snapshot: { ...hidden, reveal: true } });
  const device = { hostId: "mac", id: "phone", platform: "ios" };
  feeds.get("subscribeDeviceState").enqueue({ hosts: [{ id: "mac", kind: "ssh" }],
    devices: [device], sessions: [{ threadId: "child", hostId: "mac", deviceId: "phone" }] });
  await setImmediate();
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["device", "agent"]);
  assert.equal(parent.tabs[0].sessionThreadId, "child");
  assert.equal(parent.tabs[0].serveSim, undefined);
  feeds.get("subscribeDeviceState").enqueue({ hosts: [{ id: "pool", kind: "simlock" }],
    devices: [{ hostId: "pool", id: "emulator-5554", platform: "android" }],
    sessions: [{ threadId: parent.id, hostId: "pool", deviceId: "emulator-5554", platform: "android" }] });
  await setImmediate();
  assert.equal(parent.tabs[0].platform, "android");
  assert.equal(parent.tabs[0].serveSim, true);
  // Settling the parent must leave the child's tab reachable without keeping the device open.
  parent.settledAt = new Date().toISOString();
  tabs.refresh([]);
  assert.deepEqual(parent.tabs.map(tab => tab.kind), ["agent"]);
  assert.ok(changed.every(row => row === parent));
});

// A child page must stay on the session that owns it, without publishing its full address to the sidebar.
test("subagent previews use the original thread for watch, navigation, zoom and close", async t => {
  const parent = { id: "parent" }, child = { id: "child", title: "Review", nested: true, parentId: parent.id };
  const page = { threadId: child.id, tabId: "page", runtime: "server", reveal: false, automationOwner: "child-agent",
    navStatus: { url: "https://example.com/doc?id=123", title: "Document" }, canGoBack: true, canGoForward: false };
  const calls = [], sockets = [], events = new Map();
  const host = { environmentId: "host", ready: true, generation: 1, controller: new AbortController(), projects: [],
    config: { environment: { capabilities: { serverBrowser: true } }, providers: [], settings: {} },
    threads: new Map([[parent.id, parent], [child.id, child], ["denied", { ...child, id: "denied", recipient: true }]]),
    client: {
      subscribe(method) { return new ReadableStream({ start(c) { events.set(method, c); } }); },
      rpc(method, input) {
        if (method === "preview.list") return { serverEpoch: "A", revision: 1, sessions: [
          page, { ...page, tabId: "denied", threadId: "denied" },
          { ...page, tabId: "shared", threadId: parent.id, automationOwner: "server-thread:host\0child" },
        ] };
        calls.push([method, input]);
      },
    },
    openMedia(input) {
      const ws = Object.assign(new EventTarget(), { readyState: 1, send() {}, close() {} });
      sockets.push({ input, ws });
      return ws;
    } };
  t.after(() => host.controller.abort());
  host.threadTabs = threadTabs(host, () => {});
  await setImmediate();
  const [tab, shared] = parent.tabs;
  assert.deepEqual(parent.tabs.map(row => row.kind), ["preview", "preview", "agent", "agent"]);
  assert.equal(tab.title, "Review · Document");
  assert.equal(shared.title, tab.title);
  assert.equal(shared.sessionThreadId, undefined);
  assert.doesNotMatch(JSON.stringify(parent), /doc\?id/);
  assert.equal(sockets.length, 0);

  const app = workspace({ hosts: new Map([[host.environmentId, host]]), native: true, emit() {},
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => ({ thread: parent }) }) });
  t.after(() => app.dispose());
  const threadId = parent.id;
  await app.open({ id: "view", environmentId: host.environmentId, threadId, threadTab: tab });
  const request = { threadId, tab: { ...tab, sessionThreadId: "denied" } };
  const viewer = await app.call("view", "threadMediaOpen", request);
  const read = () => app.call("view", "threadMediaRead", { id: viewer.id });
  assert.equal((await read()).url, page.navStatus.url);
  const control = controller => sockets.at(-1).ws.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "control", controller, canOperate: controller === "you", private: false }),
  }));
  control("agent");
  await read();
  const send = data => app.call("view", "threadMediaSend", { id: viewer.id, data });
  await assert.rejects(send({ type: "zoom", step: 1 }));
  await send({ type: "takeControl" });
  assert.deepEqual(sockets.map(s => s.input), [false, true].map(interactive =>
    ({ threadId: child.id, tabId: page.tabId, interactive })));
  control("you");
  await read();
  await send({ type: "zoom", step: 1 });
  events.get("subscribePreviewEvents").enqueue({ type: "navigated", serverEpoch: "A", revision: 2,
    tabId: page.tabId, threadId: child.id, snapshot: { ...page, navStatus: { url: "https://example.com/next" } } });
  assert.equal((await read()).url, "https://example.com/next");
  await app.call("view", "threadSessionClose", request);
  assert.deepEqual(calls, [
    ["preview.adjust", { threadId: child.id, tabId: page.tabId, zoomFactor: 1.1 }],
    ["preview.close", { threadId: child.id, tabId: page.tabId, source: "tab-button" }],
  ]);
});

// A Simlock lease that outlives its tab blocks the pool, and nothing here lists it any more.
test("closing a device's tab returns a leased one to its pool and leaves the person's own running", async t => {
  const parent = { id: "parent" }, calls = [];
  const device = hostId => ({ threadId: parent.id, hostId, deviceId: "phone", platform: "android" });
  const state = { hosts: [{ id: "pool", kind: "simlock" }, { id: "mac", kind: "ssh" }],
    devices: ["pool", "mac"].map(hostId => ({ hostId, id: "phone", platform: "android" })), sessions: ["pool", "mac"].map(device) };
  const host = { environmentId: "host", ready: true, generation: 1, controller: new AbortController(), projects: [],
    config: { environment: { capabilities: { serverBrowser: true } }, providers: [], settings: {} },
    threads: new Map([[parent.id, parent]]),
    client: {
      subscribe: method => new ReadableStream({ start(c) { if (method === "subscribeDeviceState") c.enqueue(state); } }),
      async rpc(method, input) {
        if (method === "preview.list") return { serverEpoch: "A", revision: 1, sessions: [] };
        calls.push([method, input]);
      },
    } };
  t.after(() => host.controller.abort());
  host.threadTabs = threadTabs(host, () => {});
  await setImmediate();
  const app = workspace({ hosts: new Map([[host.environmentId, host]]), native: true, emit() {},
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => ({ thread: parent }) }) });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: host.environmentId, threadId: parent.id });
  for (const tab of parent.tabs) await app.call("view", "threadSessionClose", { threadId: parent.id, tab });
  const closed = { threadId: parent.id, deviceId: "phone" };
  assert.deepEqual(calls, [["device.close", { ...closed, hostId: "pool", shutdown: true }], ["device.close", { ...closed, hostId: "mac" }]]);
});

// A sign-in window that never comes to the front, or a view left on a closed one, strands the person.
test("the web panel follows a window and returns, whichever of list and view changes first", async () => {
  const { followTab } = await import("../client/view/details.js");
  const row = (tabId, more) => ({ kind: "preview", tabId, ...more });
  const job = { environmentId: "work", threadId: "job" };
  const page = row("page", { job }), popup = row("popup", { job }), other = row("other");
  const waiting = { ...page, next: "popup" };
  assert.equal(followTab(waiting, [page]), waiting);
  const shown = followTab(waiting, [page, popup]);
  assert.deepEqual(shown, { ...popup, opener: "page" });
  assert.equal(followTab(shown, [page, popup]), shown);
  assert.equal(followTab({ ...shown, next: "page" }, [page, popup]).tabId, "page");
  assert.equal(followTab(shown, [other, page]), page);
  assert.equal(followTab(shown, [other]), shown);
  assert.equal(followTab({ ...page, next: "again" }, [other, row("again")]).tabId, "again");
});

// A thread can have several pages, and taking control of the wrong one would interrupt an agent.
test("following a page request opens only its own tab", async t => {
  Object.assign(globalThis, { document: { documentElement: { dataset: {} } }, window: new EventTarget() });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { askedRequest, firstFocus, followPage, keyOf, look, showPage } = await import("../client/view/pages.js");
  const remote = tab => ({ browser: "browser", worker: "boot", peer: "work", thread: "thread", tab });
  const row = tabId => ({ kind: "preview", tabId, remoteBrowser: remote(tabId) });
  const tabs = [row("other"), row("page")];
  const page = { tabId: "page", remoteBrowser: remote("page"), step: "code", field: "field", private: true };
  const asked = askedRequest({ id: "page:1", createdAt: "2026-12-24T00:00:00.000Z", page, questions: [{ question: "Enter the code" }] });
  const opened = [];
  const open = (tab, options) => { opened.push([tab, options]); return "opened"; };
  for (const list of [undefined, [tabs[0]], [{ ...tabs[1], remoteBrowser: { ...remote("page"), worker: "restarted" } }]])
    assert.throws(() => followPage(asked, { tabs: list, open }));
  assert.deepEqual([opened.length, look(keyOf(tabs[1])).request], [0, null]);
  assert.equal(followPage(asked, { tabs, open }), "opened");
  const [[tab, { beside, help }]] = opened;
  assert.deepEqual([tab, beside, help.asked.page, help.asked.instruction], [tabs[1], true, page, "Enter the code"]);
  // Only the page it is about gets the focus and the request.
  assert.deepEqual(tabs.map(firstFocus), [false, true]);
  assert.equal(look(keyOf(tabs[0])).request, null);

  // An older question names no page and no mode, so its tab opens without asking for control.
  showPage(tabs[0], "Enter the code", open);
  assert.deepEqual(opened[1], [tabs[0], { beside: true, help: { note: { tabId: "other", instruction: "Enter the code" } } }]);
  assert.equal(look(keyOf(tabs[0])).request, null);
});

// The window hands a request to the page's own view, but a restored tab must not take control by itself.
test("the desktop tells only the requested page about a request and never saves it", async () => {
  const { api, owner, parent, add } = sidebar();
  const row = owner.threads.get("parent");
  row.tabs = ["page", "other"].map(tabId => ({ kind: "preview", tabId, remoteBrowser: { tab: tabId, worker: "boot" } }));
  const win = parent.ownerDocument.defaultView;
  const [tab, other] = row.tabs.map(({ tabId }) =>
    add({ id: tabId, parentThreadId: row.id, threadTab: { kind: "preview", tabId } }));
  for (const item of [parent, tab, other]) item.linkedBrowser.focus = () => {};
  const entry = { win, tab: parent, view: api.viewFor(parent) };
  const help = { asked: { id: "request", instruction: "Enter the code", page: { tabId: "page", private: true } }, taken: true, private: true };
  await api.handle(entry, "openThreadTab", { tab: row.tabs[1], help }, () => true);
  assert.equal(api.viewFor(other).pendingHelp, undefined);
  await api.handle(entry, "openThreadTab", { tab: row.tabs[0], help }, () => true);
  assert.equal(win.gBrowser.selectedTab, tab);
  assert.deepEqual(JSON.parse(JSON.stringify(api.viewFor(tab).pendingHelp)), { type: "pageHelp", help });
  api.remember(tab, api.viewFor(tab));
  assert.ok(tab.saved);
  assert.ok(!tab.saved.includes("Enter the code"));
});

// A page's view may be loading, open already or reloaded. Each request must arrive exactly once.
test("an open desktop page hears of a request at once and a reloaded one does not hear it again", async () => {
  const { api, context, owner, parent, add } = sidebar();
  const row = owner.threads.get("parent"), remoteBrowser = { tab: "page", worker: "boot" };
  row.tabs = [{ kind: "preview", tabId: "page", remoteBrowser }];
  const win = parent.ownerDocument.defaultView;
  win.document.defaultView = win;
  const tab = add({ id: "page", parentThreadId: row.id, threadTab: { kind: "preview", tabId: "page" } });
  win.gBrowser.getTabForBrowser = browser => [parent, tab].find(t => t.linkedBrowser === browser);
  for (const item of [parent, tab]) Object.assign(item.linkedBrowser, { focus() {}, ownerDocument: win.document });
  const sent = [];
  api.listen({ send: message => sent.push(JSON.parse(JSON.stringify(message))) });
  context.broker = async method => method === "open" ? { mode: "thread", threadId: row.id, threadTabs: row.tabs } : undefined;
  async function load() {
    const principal = { originNoSuffix: "local", originAttributes: {}, equals: other => other === principal };
    const browsingContext = { embedderElement: tab.linkedBrowser,
      currentWindowGlobal: { documentPrincipal: principal, documentURI: { specIgnoringRef: api.page(api.viewFor(tab)) } } };
    browsingContext.top = browsingContext;
    tab.linkedBrowser.browsingContext = browsingContext;
    sent.length = 0;
    api.receive(null, { requestId: "ready", method: "ready", params: {} }, { browsingContext, principal });
    for (let i = 0; i < 10 && !sent.length; i++) await setImmediate();
    assert.equal(sent[0]?.value?.threadTab?.tabId, "page", JSON.stringify(sent));
  }
  const helps = () => sent.filter(({ event }) => event?.type === "pageHelp").map(({ event }) => event.help.asked.id);
  const follow = id => api.handle({ win, tab: parent, view: api.viewFor(parent) }, "openThreadTab",
    { tab: row.tabs[0], help: { asked: { id, instruction: "Enter the code", page: { tabId: "page" } } } }, () => true);
  await follow("before it loaded");
  await load();
  assert.deepEqual(helps(), ["before it loaded"]);
  await follow("while open");
  assert.deepEqual(helps(), ["before it loaded", "while open"]);
  await load();
  assert.deepEqual(helps(), []);
});

// A notification can be hours old. Its click must reach the conversation once, which then asks what still waits.
test("a notification about a page leads its conversation to the request, open or not yet loaded", async () => {
  const { api, context, owner, parent, ref } = sidebar();
  const win = parent.ownerDocument.defaultView;
  Object.assign(win, { focus() {}, windowState: 1, STATE_MINIMIZED: 2 });
  context.BrowserWindowTracker = { orderedWindows: [win] };
  context.Services.prefs = { getStringPref: (_, fallback) => fallback, getBoolPref: (_, fallback) => fallback };
  context.guidanceAccess = () => null;
  context.catalog.history = [];
  context.pageRequestOf = pageRequestOf;
  win.document.defaultView = win;
  win.gBrowser.getTabForBrowser = browser => parent.linkedBrowser === browser ? parent : undefined;
  Object.assign(parent.linkedBrowser, { focus() {}, ownerDocument: win.document });
  const view = Object.assign(api.viewFor(parent), { id: "view" }), notice = { ...ref, requestId: "request", tag: "page" };
  await api.openNotice(notice);
  assert.equal(win.gBrowser.selectedTab, parent);
  assert.deepEqual(JSON.parse(JSON.stringify(view.pendingRequest)), { type: "followRequest", requestId: "request" });
  const sent = [];
  api.listen({ send: message => sent.push(JSON.parse(JSON.stringify(message))) });
  context.broker = async method => method === "open" ? { mode: "thread", threadId: ref.threadId, threadTabs: [] } : undefined;
  const principal = { originNoSuffix: "local", originAttributes: {}, equals: other => other === principal };
  const browsingContext = { embedderElement: parent.linkedBrowser,
    currentWindowGlobal: { documentPrincipal: principal, documentURI: { specIgnoringRef: api.page(view) } } };
  browsingContext.top = parent.linkedBrowser.browsingContext = browsingContext;
  api.receive(null, { requestId: "ready", method: "ready", params: {} }, { browsingContext, principal });
  const follows = () => sent.filter(({ event }) => event?.type === "followRequest").length;
  for (let i = 0; i < 20 && !follows(); i++) await setImmediate();
  assert.equal(follows(), 1);
  await api.openNotice(notice);
  assert.equal(follows(), 2);
  // A row of the list leads only to the question, which may have been answered since the list was drawn.
  const thread = owner.threads.get(ref.threadId);
  await api.openWaitingThread(win, owner, thread);
  assert.equal(follows(), 2);
  Object.assign(thread, { workState: "waiting", notices: [{ kind: "question", tag: "page", requestId: "request" }] });
  await api.openWaitingThread(win, owner, thread);
  assert.deepEqual(sent.at(-1).event, { type: "followRequest", requestId: "request", show: true });
  assert.equal(follows(), 3);
  // Any other notification opens the thread as before.
  await api.openNotice({ ...ref, requestId: "request" });
  assert.equal(follows(), 3);
  owner.threads.delete(ref.threadId);
  await assert.rejects(async () => api.openNotice(notice), /unavailable/);
});

function mediaStream(overrides) {
  const source = readFileSync(new URL("../client/view/thread-media-stream.js", import.meta.url), "utf8");
  return runInNewContext(source.replace(/^import .*$/gm, "").replace("export ", "") + "\nstream", {
    t: text => text, window: Object.assign(new EventTarget(), { devicePixelRatio: 1 }),
    ResizeObserver: class { observe() {} disconnect() {} }, clearTimeout, Blob, navigator: { languages: ["pl"] },
    call: async () => ({ id: "viewer", pipelined: true }),
    ...overrides,
  });
}

// A release that overtook the last keystrokes would lose them, and closing the view must not cut it off.
test("a hand-back follows the last input and outlives its view", async () => {
  const calls = [], replies = [];
  const hold = method => { calls.push(method); const reply = Promise.withResolvers(); replies.push(reply); return reply.promise; };
  const stream = mediaStream({
    call: method => method === "threadMediaOpen" ? Promise.resolve({ id: "viewer", pipelined: true }) : hold(method),
    request: (method, params) => method === "threadMediaRead" ? new Promise(() => {}) : hold(method),
  });
  const view = stream("thread", { kind: "preview", remoteBrowser: {} }, {}, { stage: {} });
  await setImmediate();
  view.send({ type: "gecko", command: { op: "key" } });
  const back = view.change({ take: false, epoch: 2 });
  await setImmediate();
  assert.deepEqual(calls, ["threadMediaSend"]);
  replies[0].resolve();
  await setImmediate();
  view.close();
  assert.deepEqual(calls, ["threadMediaSend", "threadMediaControl"]);
  replies[1].resolve({ changed: true });
  assert.deepEqual(await back, { changed: true });
  await setImmediate();
  assert.deepEqual(calls, ["threadMediaSend", "threadMediaControl", "threadMediaClose"]);
});

// An agent that gets a half-filled page back goes on as if the person had filled it in.
test("a page goes back only when its viewer says that everything arrived", async () => {
  function open() {
    const calls = [], settled = [];
    const stream = mediaStream({ request: () => new Promise(() => {}), async call(method) {
      calls.push(method);
      return method === "threadMediaOpen" ? { id: "viewer" } : { changed: true };
    } });
    const view = stream("thread", { kind: "preview", remoteBrowser: {} }, {}, { stage: {}, viewer: () => ({
      settled() { settled.push(Promise.withResolvers()); return settled.at(-1).promise; },
      detach() { settled.at(-1)?.resolve(false); },
    }) });
    return { calls, settled, view };
  }
  const plain = value => JSON.parse(JSON.stringify(value));
  // Closing or reloading the view takes away what it still held.
  const closed = open();
  await setImmediate();
  const lost = closed.view.settle();
  closed.view.close();
  assert.equal(await lost, false);
  assert.deepEqual(plain(await closed.view.change({ take: false })), { changed: false, unsent: true });
  await setImmediate();
  assert.deepEqual(closed.calls, ["threadMediaOpen", "threadMediaClose"]);

  const { calls, settled, view } = open();
  await setImmediate();
  const refused = view.settle();
  settled[0].resolve(false);
  assert.equal(await refused, false);
  // The person was told and tries again.
  const again = view.settle();
  settled[1].resolve(true);
  assert.equal(await again, true);
  assert.deepEqual(calls, ["threadMediaOpen"]);
  assert.deepEqual(plain(await view.change({ take: false })), { changed: true });
  assert.deepEqual(calls, ["threadMediaOpen", "threadMediaControl"]);
});

test("closing a view cancels a takeover that was not sent yet", async () => {
  const calls = [], sending = Promise.withResolvers();
  const stream = mediaStream({ request: () => new Promise(() => {}), call(method) {
    calls.push(method);
    return method === "threadMediaOpen" ? Promise.resolve({ id: "viewer" }) : method === "threadMediaSend" ? sending.promise : Promise.resolve();
  } });
  const view = stream("thread", { kind: "preview", remoteBrowser: {} }, {}, { stage: {} });
  await setImmediate();
  view.send({ type: "gecko", command: { op: "sync" } });
  const take = view.change({ take: true, epoch: 1 });
  view.close();
  sending.resolve();
  assert.deepEqual({ ...await take }, { changed: false, unsent: true });
  await setImmediate();
  assert.deepEqual(calls, ["threadMediaOpen", "threadMediaSend", "threadMediaClose"]);
});

// Losing Firefox or closing the page on another device must retire the view without offering a retry.
test("remote tab expiry before and after the first read is terminal", async () => {
  const events = [];
  const open = stream => stream("thread", { kind: "preview", remoteBrowser: {} }, {}, { stage: {},
    expired: () => events.push("expired"), error: () => events.push("error"), retry: () => events.push("retry") });
  open(mediaStream({ async call() { throw Object.assign(new Error(), { status: 410 }); } }));
  open(mediaStream({ async request() { return { sequence: 0, message: { type: "closed", code: 4404 } }; } }));
  await setImmediate();
  assert.deepEqual(events, ["expired", "expired"]);
});

// A privacy close must overtake both a decoding frame and a missing earlier reply.
test("preview discards pending pixels as soon as a later read reports closure", async () => {
  const reads = [], events = [], decode = Promise.withResolvers();
  const stream = mediaStream({
    request() { const read = Promise.withResolvers(); reads.push(read); return read.promise; },
    createImageBitmap: () => decode.promise,
  });
  const canvas = { parentElement: { style: { setProperty() {} } },
    getContext: () => ({ drawImage() { events.push("paint"); } }) };
  stream("thread", { kind: "preview" }, canvas, { stage: {}, ready() {},
    retry: () => events.push("retry"), error: () => events.push("error") });
  await setImmediate();
  const message = { type: "frame", bytes: Uint8Array.of(1) };
  reads[0].resolve({ sequence: 0, message });
  await setImmediate();
  reads[2].resolve({ sequence: 2, message: { type: "closed", code: 1012 } });
  await setImmediate();
  reads[1].resolve({ sequence: 1, message });
  decode.resolve({ width: 1, height: 1, close() { events.push("dispose"); } });
  await setImmediate();
  assert.deepEqual(events, ["retry", "dispose"]);
});

// A tab from another thread or a stale viewer must never receive pixels after access changes.
test("native preview tabs cannot send messages or keep a stream after the tab disappears", async t => {
  const tab = { kind: "preview", tabId: "page" }, row = { id: "thread", tabs: [tab] };
  const host = { environmentId: "host", ready: true, generation: 1, controller: new AbortController(),
    threads: new Map([[row.id, row]]), projects: [], config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  let closed = false;
  const socket = Object.assign(new EventTarget(), { readyState: 1, send() {}, close() { closed = true; } });
  host.openMedia = () => socket;
  const app = workspace({ hosts: new Map([[host.environmentId, host]]), native: true, emit() {},
    followThread(_, threadId) {
      return { threadId, stop() {}, promptSuggestion() {}, projection: () => ({ thread: row }) };
    } });
  t.after(() => app.dispose());
  const threadId = row.id;
  await app.open({ id: "view", environmentId: host.environmentId, threadId, threadTab: tab });
  await assert.rejects(app.call("view", "send", {}), { status: 403 });
  await assert.rejects(app.call("view", "threadMediaOpen", { threadId, tab: { ...tab, tabId: "sibling" } }), { status: 404 });
  const viewer = await app.call("view", "threadMediaOpen", { threadId, tab });
  await assert.rejects(app.call("view", "separateThreadTab", { ...viewer, separate: true }), { status: 403 });
  // Overlapping reads must preserve control before its pixels and keep the bytes outside JSON.
  const control = app.call("view", "threadMediaRead", viewer);
  let bytes;
  const frame = app.call("view", "threadMediaRead", viewer, { write(chunk) { bytes = chunk; } });
  socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "control", controller: "agent" }) }));
  socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.of(1, 2, 3).buffer }));
  assert.equal((await control).sequence, 0);
  assert.deepEqual(await frame, { sequence: 1, message: { type: "frame", start: true, more: false, size: 3 } });
  assert.deepEqual(bytes, Buffer.of(1, 2, 3));
  const reading = app.call("view", "threadMediaRead", viewer);
  const queued = app.call("view", "threadMediaRead", viewer);
  await assert.rejects(app.call("view", "threadMediaRead", viewer), { status: 409 });
  row.tabs = [];
  app.changed(host, [row]);
  await Promise.all([assert.rejects(reading), assert.rejects(queued)]);
  assert.ok(closed);
});

// Closing a split or detached viewer must remove its own tab even without a parent conversation.
test("closeThreadTab removes only the local child", async () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const handle = runInNewContext("(" + source.match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => null, panels: new WeakMap(), threadTabDescriptor: view => view.threadTab,
  });
  const removed = [];
  const win = { gBrowser: { removeTab: tab => removed.push(tab) } };
  for (const splitView of [true, false]) {
    const tab = { splitView };
    await handle({ win, tab, view: { threadTab: { kind: "preview" }, separateThreadTab: !splitView } }, "closeThreadTab");
    assert.equal(removed.pop(), tab);
  }
  assert.equal(removed.length, 0);
});

// A page in its own tab has a list of allowed actions. A button missing there fails on the desktop only, as Kept sign-ins did.
test("every button of a page works in its own tab", async () => {
  const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
  const opened = [], win = {}, view = { threadTab: { kind: "preview" } };
  const handle = runInNewContext("(" + read("overlay/src/zen/urlbar/Nostreka.sys.mjs").match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => ({}), panels: new WeakMap(), threadTabDescriptor: view => view.threadTab, broker: async () => {},
    openSettings: (_, section) => opened.push(section),
  });
  const methods = new Set(Array.from(read("client/view/thread-media.jsx").matchAll(/\brequest\("(\w+)"/g), match => match[1]));
  assert.ok(methods.has("openIntegrationSettings"));
  for (const method of methods) {
    // Most of them need the browser. Only a refusal by the list counts here.
    const error = await handle({ win, view }, method, {}, () => true).then(() => null, error => error);
    assert.notEqual(error?.message, "Read-only thread tab", method);
  }
  assert.deepEqual(opened, ["integrations-signins"]);
});

// A link to a child message must retain its target after the parent settles and has no visible tabs.
test("child links resolve through the host's parent even without a tab list", async t => {
  const parent = { id: "parent", settledAt: "2026-01-01T00:00:00Z" };
  const ref = { source: "seszat", environmentId: "host", threadId: "child", messageId: "msg" };
  const host = { environmentId: "host", ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([[parent.id, parent], [ref.threadId, { id: ref.threadId, nested: true, parentId: parent.id }]]) };
  const app = workspace({ hosts: new Map([[host.environmentId, host]]), emit() {},
    followThread: () => ({ threadId: parent.id, stop() {}, projection: () => ({ thread: parent }) }) });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: host.environmentId, threadId: parent.id });
  const target = { ref, parentThreadId: parent.id, spaceId: "personal" };
  assert.deepEqual(await app.call("view", "reference", { ref }), target);
  assert.deepEqual(await app.resolve(ref), target);
  parent.nested = true;
  await assert.rejects(app.resolve(ref), { status: 404 });
  host.threads.delete(parent.id);
  await assert.rejects(app.call("view", "reference", { ref }), { status: 404 });
});

// A child link must not bypass Tet's refusal to open its parent from another Space.
test("Space A cannot follow a link to the child of a private thread in Space B", async t => {
  const environmentId = "host", parent = { source: "seszat", environmentId, threadId: "B" };
  const ref = { ...parent, threadId: "child", messageId: "msg" };
  const host = { environmentId, ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([["A", { id: "A" }], ["B", { id: "B" }], ["child", { id: "child", nested: true, parentId: "B" }]]) };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit() {},
    followThread: (_, threadId) => ({ threadId, stop() {}, projection: () => ({ thread: host.threads.get(threadId) }) }) });
  t.after(() => app.dispose());
  app.setHome({ async request({ method, spaceId, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "catalog") return ok({ spaces: [{ id: "A" }, { id: "B" }], assignments: [{ ref: parent, spaceId: "B" }] });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "reference") {
      assert.deepEqual(params.ref, parent);
      return spaceId === "A" ? { status: 404, data: {} } : ok({ ref: parent, spaceId: "B" });
    }
    return new Promise(() => {});
  } });
  await app.open({ id: "spaces", environmentId, mode: "spaces", spaceId: "A" });
  await app.open({ id: "view", environmentId, threadId: "A", spaceId: "A" });
  await assert.rejects(app.call("view", "reference", { ref: parent }), { status: 404 });
  await assert.rejects(app.call("view", "reference", { ref }), { status: 404 });
  await assert.rejects(app.resolveConversation({ ref: { ...parent, messageId: "msg" }, spaceId: "A" }), { status: 404 });
  assert.deepEqual(await app.resolveConversation({ ref, spaceId: "B" }), { ref, parentThreadId: "B", spaceId: "B" });
});

// A version kept in the library must open without its computer, and a deleted one must not come back from the message.
test("a confirmed version opens from the library and stays deleted", { timeout: 3000 }, async t => {
  const environmentId = "host", threadId = "thread";
  const file = (id, delivery) => ({ type: "file", id, name: id + ".pdf", mimeType: "application/pdf", sizeBytes: 1, fileRef: { version: 1,
    spaceId: "personal", itemId: "item-" + id, revisionId: "r1", currentRevisionId: "r2", origin: "saved", delivery } });
  const message = { id: "m", threadId, role: "user", createdBy: "user", text: "Files", createdAt: "2026-01-01T00:00:00Z", streaming: false,
    attachments: [file("kept", "confirmed"), file("waiting", "pending"),
      { ...file("retry", "failed"), delivery: { operationId: "operation-3", state: "failed", reason: "access" } },
      { ...file("conflict", "failed"), delivery: { operationId: "operation-4", state: "failed", reason: "conflict" } }] };
  const item = { id: "item", type: "user_message", threadId, messageId: "m", status: "completed", updatedAt: message.createdAt };
  const projection = { thread: { id: threadId, modelSelection: { model: "test", instanceId: "codex" } }, messages: [message], runs: [],
    subagents: [], runtimeRequests: [], turnItems: [item],
    visibleTurnItems: [{ sourceThreadId: threadId, sourceItemId: item.id, visibility: "local", item }] };
  const host = { environmentId, ready: true, projects: [], config: { providers: [], settings: {}, environment: { capabilities: {} } },
    threads: new Map([[threadId, { id: threadId }]]), client: {
      async *subscribe(method, input, { signal }) {
        yield { kind: "snapshot", snapshotSequence: 1, projection };
        yield { kind: "synchronized" };
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
      } } };
  const shown = Promise.withResolvers(), opened = [];
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit(type, data) {
    if (type === "view" && data.update.state?.messages?.length) shown.resolve(data.update.state);
  } });
  t.after(() => app.dispose());
  let answer = { status: 200, data: { value: { base64: "YQ==" } } };
  app.setHome({ async request({ method, spaceId, params }) {
    if (method === "catalog") return { status: 200, data: { value: { spaces: [{ id: "personal" }], assignments: [] } } };
    if (method === "panel") return { status: 200, data: { value: { notifications: [] } } };
    if (method === "openSaved") { opened.push([spaceId, params]); return answer; }
    if (method === "reference") return { status: 200, data: { value: { ref: params.ref, spaceId } } };
    return new Promise(() => {});
  } });
  // Opening Spaces waits for the catalog.
  await app.open({ id: "spaces", environmentId, mode: "spaces", spaceId: "personal" });
  await app.open({ id: "view", environmentId, threadId, spaceId: "personal" });
  const { messages: [{ files: [kept, waiting, failed, conflict] }] } = await shown.promise;
  const retry = (file, operationId = "operation-3") => app.call("view", "retryFileDelivery", { ref: file.ref, operationId });
  assert.equal(failed.canRetryDelivery, false);
  await assert.rejects(retry(failed), { status: 409 });
  host.operate = true;
  host.config.environment.capabilities.fileDeliveryRetryVersion = 1;
  const retries = [];
  host.client.rpc = async (method, input) => { retries.push([method, input]); return { ok: true }; };
  for (const other of [kept, waiting, conflict]) await assert.rejects(retry(other, "operation-4"), { status: 409 });
  await assert.rejects(retry(failed, "operation-4"), { status: 409 });
  assert.deepEqual(await retry(failed), { ok: true });
  assert.deepEqual(retries, [["attachments.retryDelivery", { threadId, operationId: "operation-3" }]]);
  const preview = ({ ref }) => app.call("view", "previewFile", { ref });
  host.ready = false;
  assert.equal((await preview(kept)).base64, "YQ==");
  assert.deepEqual(opened, [["personal", { id: "item-kept", versionId: "r1" }]]);
  // An unreachable library says nothing about the file, so its message is asked. That computer is off here.
  const found = answer, away = { status: 503, data: { error: "Offline" } };
  answer = away;
  await assert.rejects(preview(kept), /is offline/);
  for (const status of [403, 404, 410]) {
    answer = { status, data: { error: "Refused" } };
    await assert.rejects(preview(kept), { status });
    // After a refusal only the library itself can bring the file back.
    answer = away;
    await assert.rejects(preview(kept), { status });
    answer = found;
    assert.equal((await preview(kept)).base64, "YQ==");
  }
  opened.length = 0;
  await assert.rejects(preview(waiting), /is offline/);
  assert.deepEqual(opened, []);
});

// Sending a large image, PDF or archive as an RPC result would bring back the 1 MiB limit and block the conversation.
test("host files arrive as streamed bytes up to 50 MiB", { timeout: 3000 }, async t => {
  const threadId = "thread", environmentId = "host", bytes = Buffer.alloc(3 * 1024 * 1024, 7);
  const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" } };
  const client = { httpBaseUrl: "http://127.0.0.1:1", async *subscribe(method, input, { signal }) {
    yield { kind: "snapshot", snapshotSequence: 1, projection: { thread, messages: [], runs: [], subagents: [],
      visibleTurnItems: [], turnItems: [], runtimeRequests: [] } };
    yield { kind: "synchronized" };
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
  } };
  let sizeBytes = bytes.length;
  const relativeUrl = "/api/assets/claims.signature/report.pdf", fetched = [];
  const host = { environmentId, client, ready: true, url: "http://127.0.0.1:1", local: true, projects: [],
    config: { providers: [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, models: [] }],
      settings: {}, environment: { capabilities: {} } },
    async fetch(url) { fetched.push(url); return new Response(bytes); },
    threadReadSignal: new AbortController().signal,
    readThreadResource: async input => ({ kind: "download", path: input.path, relativeUrl, sizeBytes }),
    threads: new Map([[threadId, { id: threadId }]]) };
  const ready = Promise.withResolvers();
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit(type, data) {
    if (type === "view" && data.update.state?.readRevision) ready.resolve(data.update.state);
  } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId, threadId });
  const { readRevision: revision } = await ready.promise;
  const read = transfer => app.call("view", "readThreadResource", { kind: "download", threadId, revision, path: "report.pdf" }, transfer);
  assert.deepEqual(Buffer.from((await read()).base64, "base64"), bytes);
  let streamed = 0;
  const { size, base64 } = await read({ write(chunk) { streamed += chunk.length; } });
  assert.deepEqual([size, streamed, base64], [bytes.length, bytes.length, undefined]);
  sizeBytes = 50 * 1024 * 1024 + 1;
  assert.deepEqual(await read(), { kind: "unavailable", reason: "too-large" });
  assert.deepEqual(fetched, [host.url + relativeUrl, host.url + relativeUrl]);
});

// A child must show live work, open its own files and answer its own requests only while the host confirms its parent.
test("agent conversations require matching lineage and keep provider children read-only", { timeout: 3000 }, async t => {
  const parentThreadId = "parent", threadId = "child", environmentId = "host";
  const spec = { id: "view", environmentId, threadId, parentThreadId };
  const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" }, creationSource: "mcp",
    lineage: { relationshipToParent: "subagent", parentThreadId } };
  const item = { id: "tool", threadId, type: "command_execution", input: "pwd", status: "completed", updatedAt: "2026-01-01T00:00:00Z" };
  const projection = { thread, messages: [], runs: [], subagents: [],
    visibleTurnItems: [{ sourceThreadId: threadId, sourceItemId: item.id, visibility: "local", item }],
    turnItems: [item, { type: "user_input_request", threadId, requestId: "q", questions: [{ id: "color" }] }],
    runtimeRequests: [{ id: "q", status: "pending", kind: "user_input", responseCapability: { type: "live" } }] };
  let answer, update;
  const client = { threads: { respondToRequest(id, params) { answer = [id, params.answers]; } },
    async *subscribe(method, input, { signal }) {
      assert.equal(input.threadId, threadId);
      yield { kind: "snapshot", snapshotSequence: 1, projection };
      yield { kind: "synchronized" };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    } };
  const providers = [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, models: [] }];
  const host = { environmentId, client, ready: true, projects: [], config: { providers, settings: {}, environment: { capabilities: {} } },
    threadReadSignal: new AbortController().signal, readThreadResource: async input => ({ kind: "file", path: input.path }),
    threads: new Map([[parentThreadId, { id: parentThreadId }], [threadId, { id: threadId, parentId: parentThreadId, nested: true }]]) };
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit(type, data) {
    if (type === "view") update.resolve(data.update);
  } });
  t.after(() => app.dispose());
  async function open() {
    update = Promise.withResolvers();
    await app.open(spec);
    return update.promise;
  }
  await assert.rejects(app.open({ ...spec, parentThreadId: undefined }), { status: 404 });
  await assert.rejects(app.open({ ...spec, threadId: "task" }), { status: 404 });
  const { state } = await open();
  assert.equal(state.workLog[0].entries[0].label, "pwd");
  assert.equal(state.modelLocked, true);
  assert.equal(state.readOnly, false);
  const shot = { kind: "file", threadId, revision: state.readRevision, path: "shots/dark.png" };
  assert.deepEqual(await app.call(spec.id, "readThreadResource", shot), { kind: "file", path: shot.path });
  await assert.rejects(app.call(spec.id, "chooseModel", { id: "" }), { status: 409 });
  // A sibling's attachment must be as inaccessible to send as it is to preview.
  host.threads.set("sibling", { id: "sibling", parentId: parentThreadId, nested: true });
  const ref = { source: "seszat", environmentId, threadId: "sibling", messageId: "m", fileId: "attachment" };
  await assert.rejects(app.call(spec.id, "previewFile", { ref }), { status: 404 });
  await assert.rejects(app.call(spec.id, "send", { files: [{ ref }] }), { status: 404 });
  const reply = { threadId, requestId: state.requests[0].id, answers: { color: "Blue" } };
  await app.call(spec.id, "respond", reply);
  assert.deepEqual(answer, [threadId, reply.answers]);
  thread.creationSource = "provider";
  const provider = await open();
  assert.equal(provider.state.readOnly, true);
  assert.equal(provider.state.readRevision, undefined);
  assert.deepEqual(provider.state.workLog, state.workLog);
  await assert.rejects(app.call(spec.id, "send", { text: "Hello" }), { status: 409 });
  thread.lineage.parentThreadId = "another";
  assert.equal((await open()).type, "clear");
});

// A subagent must not wait unseen for the person: its approval shows in the parent, and the answer reaches the subagent.
test("a parent shows and answers its subagents' approvals", { timeout: 3000 }, async t => {
  const environmentId = "host", answers = [];
  const projection = { thread: { id: "child" },
    turnItems: [{ type: "approval_request", threadId: "child", requestId: "a", requestKind: "command", prompt: "rm -r repos/app" },
      { type: "user_input_request", threadId: "child", requestId: "q", questions: [] }],
    runtimeRequests: [{ id: "a", status: "pending", kind: "command", responseCapability: { type: "live" } },
      { id: "q", status: "pending", kind: "user_input", responseCapability: { type: "live" } }] };
  const child = { id: "child", title: "Review", parentId: "parent", nested: true };
  const host = { environmentId, ready: true, generation: 1, projects: [],
    config: { providers: [], settings: {}, environment: { capabilities: {} } },
    client: { threads: { getSnapshot: async id => (assert.equal(id, "child"), { projection }),
      respondToRequest: async (id, { decision }) => { answers.push([id, decision]); } } },
    threads: new Map([["parent", { id: "parent" }], ["child", child], ["other", { id: "other", waits: "x", parentId: "another" }]]) };
  let update;
  const app = workspace({ hosts: new Map([[environmentId, host]]),
    emit(type, data) { if (type === "view") update?.resolve(data.update.state.requests); },
    followThread: (_, threadId) => ({ threadId, stop() {}, promptSuggestion() {}, projection() {} }) });
  t.after(() => app.dispose());
  assert.deepEqual((await app.open({ id: "view", environmentId, threadId: "parent" })).requests, []);
  const change = waits => {
    const row = { ...child, waits };
    host.threads.set("child", row);
    update = Promise.withResolvers();
    app.changed(host, [row]);
    return update.promise;
  };
  const requests = await change("a:1");
  assert.deepEqual(requests.map(r => [r.id, r.job, r.prompt]), [["a", "Review", "rm -r repos/app"]]);
  await app.call("view", "respond", { threadId: "parent", requestId: "a", decision: "accept" });
  assert.deepEqual(answers, [["child", "accept"]]);
  projection.runtimeRequests[0].status = "resolved";
  assert.deepEqual(await change(undefined), []);
});

// Bulk settlement must leave protected conversations and the selected agent's parent open.
test("Threads Clear only takes idle, read threads without a pending draft", () => {
  const { api, owner, parent, child } = sidebar();
  const thread = owner.threads.get("parent");
  const browser = parent.ownerDocument.defaultView.gBrowser;
  browser.selectedTab = {};
  assert.equal(api.canClearThread(parent), true);
  browser.selectedTab = child;
  assert.equal(api.canClearThread(parent), false, "selected child");
  browser.selectedTab = {};
  for (const [object, key] of [[parent, "selected"], [thread, "pinned"], [thread, "unread"],
    [thread, "activeRunId"], [thread, "pendingRuntimeRequest"], [thread, "runningSubagentCount"],
    [api.viewFor(parent), "sealedDraft"], [api.viewFor(parent), "sealedPending"]]) {
    object[key] = true;
    assert.equal(api.canClearThread(parent), false, key);
    delete object[key];
  }
  Object.assign(thread, { pendingBackgroundTasks: [true], workState: "", holdsCompletion: false });
  assert.equal(api.canClearThread(parent), false, "an unawaited server still prevents bulk Clear");
  assert.equal(api.holdClose(parent, {}), true, "quick close cannot terminate a command");
  assert.ok(api.canStopOnSettle(thread), "explicit settlement can stop an unawaited server");
  for (const key of ["holdsCompletion", "activeRunId", "pendingRuntimeRequest", "runningSubagentCount"]) {
    thread[key] = true;
    assert.ok(!api.canStopOnSettle(thread), key);
    thread[key] = false;
  }
  delete thread.pendingBackgroundTasks;
  owner.ready = false;
  assert.equal(api.canClearThread(parent), false);
});

// Navigating a thread tab to a normal URL must leave no Space or tooltip attributes behind,
// and looking up Space placements must not re-filter the catalog on every tab.
test("forget removes Space and tooltip leftovers and Space lookup caches the catalog filter", () => {
  const { api, catalog, owner, add, parent } = sidebar();
  const spaces = [
    { id: "personal", name: "Personal", visibleToOthers: true },
    { id: "nostreka", name: "Nostreka", visibleToOthers: true },
    { id: "proj", name: "App", parentId: "nostreka", visibleToOthers: true },
  ];
  let filters = 0;
  const origFilter = spaces.filter.bind(spaces);
  spaces.filter = fn => { filters++; return origFilter(fn); };
  catalog.spaces = spaces;
  const key2 = JSON.stringify([owner.environmentId, "bg-thread"]);
  catalog.threadSpaces[key2] = "proj";
  owner.threads.set("bg-thread", { id: "bg-thread", title: "Monitor", background: true, backgroundDescription: "Watching CI" });
  const bgTab = add({ threadId: "bg-thread" });
  api.mark(parent);
  api.mark(bgTab);
  bgTab.setAttribute("nostreka-show-space", "");
  bgTab.setAttribute("nostreka-space-hidden", "");
  bgTab.setAttribute("tooltiptext", "Monitor · Nostreka · Watching CI");
  assert.equal(api.tabSpaceId(bgTab), "nostreka");
  assert.equal(api.topLevelSpaces().length, 2);
  assert.equal(filters, 1, "catalog.spaces should only be filtered once per catalog");

  api.forget(bgTab);
  for (const attr of ["nostreka-space-id", "nostreka-space-name", "nostreka-show-space", "nostreka-space-hidden", "nostreka-bg-tooltip", "tooltiptext"]) {
    assert.equal(bgTab.hasAttribute(attr), false, attr + " should be removed by forget()");
  }
  assert.equal(bgTab.marker, undefined, ".nostreka-space should be removed by forget()");
});

// Dropping a thread while Tet is offline must explain that Tet must be online without crashing on the boolean flag.
test("moveTabToSpace reports Tet offline when homeOffline is set", async () => {
  const { api, catalog, context, parent } = sidebar();
  catalog.spaces = [
    { id: "personal", name: "Personal", visibleToOthers: true },
    { id: "nostreka", name: "Nostreka", visibleToOthers: true },
  ];
  const notices = [];
  context.homeOffline = true;
  const moved = await api.moveTabToSpace(parent.ownerDocument.defaultView, parent, "nostreka", msg => notices.push(msg));
  assert.equal(moved, false);
  assert.deepEqual(notices, ["Tet must be online to move a thread."]);
});

test("late placement offers an active thread without claiming it until an explicit choice", () => {
  const { api, context, owner, catalog, parent, add } = sidebar();
  const thread = { id: "late", title: "Work", createdBy: "user", activeRunId: "run" };
  const win = parent.ownerDocument.defaultView;
  win.gBrowser.addTrustedTab = () => add(null);
  owner.standingBrowserTabs = true;
  owner.threads.set(thread.id, thread);
  const offers = [];
  context.offerAgentTabs = (source, threads, selected) => offers.push([source, ...threads, selected]);
  api.refreshWork();
  assert.equal(offers.length, 0);
  catalog.threadSpaces[JSON.stringify([owner.environmentId, thread.id])] = "personal";
  api.refreshWork();
  const tab = win.gZenWorkspaces.allStoredTabs.at(-1);
  assert.deepEqual(offers, [[owner, thread, undefined]]);
  assert.equal(api.browserClaimedAt(tab), 0);
  thread.activeRunId = null;
  api.claimBrowser(tab);
  assert.ok(api.browserClaimedAt(tab) > 0);
  assert.equal(JSON.parse(tab.saved).browserClaimedAt, api.browserClaimedAt(tab));
  assert.equal(offers.at(-1)[2], tab);
  api.claimBrowser(tab);
  assert.equal(offers.at(-1)[2], undefined);
  api.claimBrowser(tab, true);
  assert.equal(offers.at(-1)[2], tab);
});

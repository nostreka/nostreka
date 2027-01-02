// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import * as sharing from "../overlay/src/zen/urlbar/NostrekaSharing.sys.mjs";

const origin = "https://connect.example.org";
const side = "zen.tabs.vertical.right-side";
const key = "key:nostreka-tet";
const binding = { key: "M", modifiers: "accel,shift" };
const canonicalJSON = JSON.stringify;
const source = name => readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka" + name + ".sys.mjs", import.meta.url), "utf8")
  .replace(/^import [^;]*;/gm, "").replaceAll("export ", "");

// Restart the modules from the last persisted preferences, without firing the
// shutdown observer. The sync baseline lives separately in the profile store.
for (const language of ["pl", null]) {
  test(`an interrupted shutdown keeps the shared language ${language ?? "reset"}`, () => {
    const requested = "intl.locale.requested";
    let disk = new Map([[requested, "en-US"]]);
    function start() {
      const prefs = new Map(disk), observers = new Map();
      const Services = {
        locale: { get appLocaleAsBCP47() { return prefs.get(requested) || "en-US"; } },
        prefs: {
          getStringPref: (name, fallback) => prefs.get(name) ?? fallback,
          setStringPref: (name, value) => prefs.set(name, value),
          clearUserPref: name => prefs.delete(name),
          prefIsLocked: () => false, prefHasUserValue: name => prefs.has(name),
          savePrefFile: () => { disk = new Map(prefs); },
        },
        obs: { addObserver: (fn, topic) => observers.set(topic, fn), notifyObservers() {} },
      };
      const app = runInNewContext(source("Language") + "\n({ languageChoice, chooseLanguage, polish })", { Services });
      const sync = runInNewContext(source("SettingsSync") + "\n({ collectSettings, applySettings, mergeSettings })",
        { Services, canonicalJSON, ...app });
      return { ...app, ...sync, prefs, quit: () => observers.get("quit-application-granted")?.() };
    }
    const first = start();
    const shared = { language };
    first.applySettings(first.collectSettings([]), shared);
    const base = first.collectSettings([]);
    assert.equal(base.language, language);
    assert.equal(first.prefs.get(requested), "en-US", "the running UI keeps one language");
    const next = start();
    const merged = next.mergeSettings(base, next.collectSettings([]), shared);
    assert.equal(merged.language, language, "the old choice must not become a local edit");
    assert.equal(next.languageChoice(), language ?? "system");
    assert.equal(next.polish, language === "pl");
    next.chooseLanguage("en");
    next.quit();
    assert.equal(next.prefs.get(requested), "en-US");
  });
}

function directory(t, serve, format = () => 2) {
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    const path = new URL(url).pathname;
    const data = typeof body === "string" ? JSON.parse(body) : body;
    if (path === "/v1/link") return Response.json({
      id: createHash("sha256").update(data.publicKey).digest("base64url"), expires: Date.now() + 60000,
    });
    if (path === "/v1/status") return Response.json({
      status: "first", instance: "test", salt: origin, wire: 2, fleet: 1, sync: { format: format() },
    });
    return serve(path, data);
  });
  globalThis.ChromeUtils = {
    base64URLEncode: bytes => Buffer.from(bytes).toString("base64url"),
    base64URLDecode: value => Buffer.from(value, "base64url"),
  };
  t.after(() => delete globalThis.ChromeUtils);
}

// Run the desktop exchange with separate profile stores and clocks. Connect
// wraps and opens real collection keys. Only the outer sidebar store is local.
async function profile(client, devices, store, extra = {}) {
  const values = new Map(), observers = new Map();
  const prefs = {
    prefIsLocked: () => false, prefHasUserValue: name => values.has(name),
    getBoolPref: name => values.get(name),
    setBoolPref(name, value) { values.set(name, value); observers.get(name)?.(); },
    clearUserPref(name) { values.delete(name); observers.get(name)?.(); },
    addObserver: (name, fn) => observers.set(name, fn), removeObserver: name => observers.delete(name),
  };
  let local = { active: true, manager: true, sidebar: true, items: {}, joinPending: true, revision: 1, issued: {} };
  const credentials = { ...client.credentials(), owner: devices[0].id };
  client.credentials = () => credentials;
  client.status = () => ({ status: "connected", manager: true, sidebar: true, devices, instance: "test" });
  let reads = 0, presence;
  client.read = revision => {
    if (revision === store.revision) return null;
    reads++;
    return structuredClone(store);
  };
  client.attach = async () => ({});
  client.routes = async () => [];
  client.write = (revision, state) => {
    assert.equal(revision, store.revision);
    store.state = structuredClone(state);
    store.revision++;
  };
  let timer;
  const Services = { appinfo: {}, io: {}, prefs, obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} } };
  const settings = runInNewContext(source("SettingsSync") +
    "\n({ settingsCollector, mergeSettings, observeSettings, applySettings })", {
    canonicalJSON, Services, BrowserWindowTracker: { getTopWindow: () => ({}) },
    ZenKeyboardShortcuts: { getShortcuts: () => [] }, languageChoice: () => "system",
  });
  const sync = runInNewContext(source("Sync") + "\nsync", {
    ...sharing, ...settings, canonicalJSON, Services, AbortController, URL, managed: true, usingConnect: false,
    hasProtectedSidebar: () => false, checkSidebar() {}, allHosts: () => [], observePlaces: () => () => {},
    PathUtils: { join: (_, name) => name }, Connect: { restore: () => client },
    protectLocal: value => value, readLocal: value => value, setDesktopName() {},
    IOUtils: {
      getChildren: () => [], exists: () => true, readJSON: () => ({ value: { credentials, local } }),
      writeJSON: (_, { value }) => { local = structuredClone(value.local); }, setPermissions() {},
    },
    setTimeout: fn => { timer = fn; }, clearTimeout() {},
    Ci: {}, Cc: { "@mozilla.org/widget/useridleservice;1": { getService: () => ({
      addIdleObserver(observer, seconds) { assert.equal(seconds, 300); presence = observer; }, removeIdleObserver() { presence = null; } }) } },
    ...extra,
  });
  await sync.init({ addEventListener() {} });
  async function tick() {
    await timer();
    assert.equal(sync.status, "ready");
  }
  await tick();
  return { prefs, sync, tick, get reads() { return reads; }, present(here) { presence.observe(null, here ? "active" : "idle"); },
    async reconnect() {
    Services.io.offline = false;
    sync.changed();
    await tick();
  }, offline() { Services.io.offline = true; } };
}

async function pair(t, extra) {
  directory(t);
  const clients = await Promise.all(["A", "B"].map(name => Connect.begin(origin, name)));
  const devices = clients.map(c => ({ id: c.id, publicKey: c.credentials().publicKey, sidebar: true }));
  const store = { revision: 1, state: { items: {}, devices: Object.fromEntries(devices.map(d => [d.id, "Browser"])) } };
  const [a, b] = await Promise.all(clients.map(client => profile(client, devices, store, extra)));
  return { clients, devices, store, a, b };
}

test("a grant is not consent, and changes, pause, offline reset and rejoining do not echo", async t => {
  const { clients, devices, store, a, b } = await pair(t);
  a.prefs.setBoolPref(side, true);
  a.prefs.setBoolPref("permissions.default.shortcuts", true);
  assert.equal(a.sync.chosen, false);
  assert.equal(store.revision, 1);
  await a.sync.choose("settings", true);
  await a.tick();
  assert.equal(a.sync.tabs, false);
  assert.equal(JSON.stringify(store.state).includes(side), false);
  await assert.rejects(sharing.readCollection(clients[1], "settings", store.state.settings));
  await a.sync.setCollection("settings", devices[1].id, true);
  await b.tick();
  assert.equal(b.sync.chosen, false);
  assert.equal(b.prefs.prefHasUserValue(side), false);
  b.prefs.setBoolPref(side, false);
  await b.sync.choose("settings", true);
  await b.tick();
  assert.equal(b.prefs.getBoolPref(side), true);
  assert.equal(b.prefs.prefHasUserValue("permissions.default.shortcuts"), false);
  const shared = () => sharing.readCollection(clients[0], "settings", store.state.settings).then(record => record.data);
  assert.deepEqual(await shared(), { [side]: true });
  const revision = store.revision;
  await a.tick();
  await b.tick();
  assert.equal(store.revision, revision);

  await b.sync.pause();
  b.prefs.clearUserPref(side);
  await b.tick();
  assert.equal(store.revision, revision);
  await b.sync.resume();
  await b.tick();
  await a.tick();
  assert.equal(a.prefs.prefHasUserValue(side), false);
  assert.deepEqual(await shared(), { [side]: null });
  await a.sync.choose("settings", false);
  a.prefs.setBoolPref(side, true);
  await a.tick();
  assert.deepEqual(await shared(), { [side]: null });
  await a.sync.choose("settings", true);
  await a.tick();
  await b.tick();
  assert.equal(b.prefs.getBoolPref(side), true);
  assert.equal(store.revision, revision + 2);

  b.offline();
  b.prefs.clearUserPref(side);
  a.prefs.setBoolPref("browser.tabs.warnOnClose", true);
  await a.tick();
  await b.reconnect();
  await a.tick();
  assert.deepEqual(await shared(), { [side]: null, "browser.tabs.warnOnClose": true });
  assert.equal(b.prefs.getBoolPref("browser.tabs.warnOnClose"), true);
  assert.equal(a.prefs.prefHasUserValue(side), false);
  assert.equal(store.revision, revision + 4);

  // An older manager removed B without recognizing the settings grant.
  // Removing another reader must rotate without wrapping a key for B.
  const generation = store.state.settings.generation;
  delete store.state.devices[devices[1].id];
  await sharing.revokeCollection(clients[0], "settings", store.state, ["another"], [devices[0]]);
  assert.notEqual(store.state.settings.generation, generation);
  await assert.rejects(sharing.readCollection(clients[1], "settings", store.state.settings));
  assert.deepEqual(await shared(), { [side]: null, "browser.tabs.warnOnClose": true });
});

test("a joining profile takes the entire shared toolbar layout including defaults", async t => {
  const { clients, devices, store, a, b } = await pair(t);
  const single = "zen.view.use-single-toolbar", expanded = "zen.view.sidebar-expanded";
  a.prefs.setBoolPref(single, true);
  b.prefs.setBoolPref(expanded, false);
  await a.sync.choose("settings", true);
  await a.tick();
  const shared = async () => (await sharing.readCollection(clients[0], "settings", store.state.settings)).data;
  assert.deepEqual(await shared(), { [single]: true, [expanded]: null });
  await a.sync.setCollection("settings", devices[1].id, true);
  await b.tick();
  await b.sync.choose("settings", true);
  await b.tick();
  await a.tick();
  for (const { prefs } of [a, b]) {
    assert.equal(prefs.prefHasUserValue(expanded), false, "B must not collapse either sidebar");
    assert.equal(prefs.getBoolPref(single), true);
  }
  // B changes the layout while A resets the toolbar. The last writer owns both parts.
  b.prefs.setBoolPref(expanded, false);
  a.prefs.clearUserPref(single);
  await b.tick();
  await a.tick();
  await b.tick();
  assert.deepEqual(await shared(), { [single]: null, [expanded]: null });
  assert.equal(b.prefs.prefHasUserValue(expanded), false);
});

// The Connect codec is shared with the previous release. An old writer knows
// only items, bookmarks and history blocks. It must carry settings unchanged.
test("an older tab writer round-trips the settings box through snapshot and incremental sync", async t => {
  let head, format = 1, client;
  const blocks = new Map();
  directory(t, (path, data) => {
    switch (path) {
      case "/v1/start":
        head = { revision: 1, epoch: 1, box: data.box, key: { sender: client.credentials().publicKey, box: data.key } };
        break;
      case "/v1/read":
      case "/v2/sync/head":
        return Response.json(head);
      case "/v1/write":
        head.box = Buffer.from(data).toString("base64url");
        head.revision++;
        break;
      case "/v2/sync/stage":
        blocks.set(Buffer.from(data.slice(0, 43)).toString(), data.slice(43));
        break;
      case "/v2/sync/block":
        return new Response(blocks.get(data.id), { headers: { "content-type": "application/octet-stream" } });
      case "/v2/sync/commit":
        head.box = data.box;
        head.revision++;
        break;
      default: assert.fail(path);
    }
    return new Response(null, { status: 204 });
  }, () => format);
  client = await Connect.begin(origin, "Browser");
  await client.start({});
  const device = { id: client.id, publicKey: client.credentials().publicKey, sidebar: true };
  const { state } = await client.read(0);
  await sharing.grantCollection(client, "settings", state, device);
  const opened = await sharing.readCollection(client, "settings", state.settings);
  const settings = { [side]: true, [key]: binding };
  await sharing.writeCollection(client, "settings", state, [device], opened, settings);
  await client.write(1, state);
  for (format of [1, 2]) {
    const old = await Connect.restore(client.credentials());
    if (format === 2) {
      await client.status();
      await client.write(head.revision, state);
      assert.equal(blocks.size, 1, "only the sidebar gets a block");
    }
    const update = await old.read(0);
    assert.deepEqual(update.state.settings, state.settings);
    update.state.items.layout = { kind: "layout", data: { [side]: false } };
    await old.write(update.revision, update.state);
    const latest = (await client.read(0)).state;
    assert.equal(latest.items.layout.data[side], false);
    assert.deepEqual((await sharing.readCollection(client, "settings", latest.settings)).data, settings);
  }
});

test("older layout preferences survive tab edits without reading or applying the local choice", async () => {
  const id = "{12345678-1234-1234-1234-123456789012}";
  const layout = { kind: "layout", data: { spaces: [id], essentials: { default: [] } } };
  const space = { kind: "space", data: { uuid: id, name: "One" } };
  const { project, merge, apply, checkedItems } = runInNewContext(source("Sidebar") + "\n({ project, merge, apply, checkedItems })", {
    canonicalJSON, structuredClone, allHosts: () => [], ZenWindowSync: { firstSyncedWindow: { gZenWorkspaces: { getWorkspaces: () => [] } } },
    ZenSpacesSyncModel: { projectSidebar: () => new Map([["layout", layout], [id, space]]) },
    ZenSessionStore: { getSidebarData: () => null },
  });
  const local = project({ spaces: [space.data] }, {});
  assert.equal(Object.hasOwn(local.layout.data, side), false);
  const old = structuredClone(local);
  old.layout.data[side] = true;
  const remote = checkedItems(old);
  const before = structuredClone(local);
  before[id].data.name = "Two";
  const updated = merge(before, local, remote);
  assert.equal(updated.layout.data[side], true);
  assert.equal(updated[id].data.name, "One");
  assert.equal(await apply(updated, local), local);
});

// Nobody sits at two computers at once. The other one downloaded every page opened here, hundreds of megabytes a day.
test("an unattended computer reads another one's changes together, once somebody is back", async t => {
  const { devices, a, b, store } = await pair(t, { managed: false, connectRoutes: async () => true, localOperator: async () => null });
  await a.sync.choose("settings", true);
  await a.tick();
  await a.sync.setCollection("settings", devices[1].id, true);
  await b.tick();
  await b.sync.choose("settings", true);
  await b.tick();
  const start = b.reads;
  b.present(false);
  for (const value of [true, false, true]) {
    a.prefs.setBoolPref(side, value);
    await a.tick();
    b.sync.directoryChanged();
    await b.tick();
  }
  assert.equal(b.reads, start);
  assert.notEqual(b.prefs.getBoolPref(side), true);
  b.present(true);
  await b.tick();
  assert.equal(b.reads, start + 1);
  assert.equal(b.prefs.getBoolPref(side), true);

  // A change made on the unattended computer still leaves at once, with what it missed.
  b.present(false);
  a.prefs.setBoolPref(side, false);
  await a.tick();
  const { revision } = store;
  b.prefs.setBoolPref("zen.view.show-newtab-button-top", true);
  b.sync.changed("tabs"); // A sidebar notification must not mask a settings edit.
  await b.tick();
  assert.ok(store.revision > revision);
  assert.equal(b.prefs.getBoolPref(side), false);
});

test("unchanged sidebar notifications leave remote tabs pending until the user returns", async t => {
  directory(t);
  const clients = await Promise.all(["A", "B"].map(name => Connect.begin(origin, name)));
  const devices = clients.map(c => ({ id: c.id, publicKey: c.credentials().publicKey, sidebar: true }));
  const store = { revision: 1, state: { items: {}, devices: Object.fromEntries(devices.map(d => [d.id, "Browser"])) } };
  const space = "{12345678-1234-1234-1234-123456789012}";
  const sidebar = runInNewContext(source("Sidebar") + "\n({ merge, checkedItems, isEmpty })", {
    ...sharing, URL, canonicalJSON, structuredClone, allHosts: () => [],
  });
  async function desktop(client) {
    let items = sidebar.checkedItems({
      layout: { kind: "layout", data: { spaces: [space], essentialTabs: [] } },
      [space]: { kind: "space", data: { uuid: space, name: "One" } },
    });
    const p = await profile(client, devices, store, {
      ...sidebar, managed: false, connectRoutes: async () => true, localOperator: async () => null,
      collect: () => structuredClone(items), apply(value) { items = structuredClone(value); return value; },
    });
    await p.sync.choose("tabs", true);
    await p.tick();
    return Object.assign(p, {
      count: () => items[space].data.children.length,
      add(i) {
        const tabId = `1234567890-${i}`;
        items[space].data.children.push(tabId);
        items[tabId] = { kind: "tab", data: { tabId, workspaceUuid: space, url: `https://example.org/${i}` } };
        items = sidebar.checkedItems(items);
        p.sync.changed("tabs");
      },
    });
  }
  const a = await desktop(clients[0]), b = await desktop(clients[1]);
  await a.tick();
  const start = b.reads;
  b.present(false);
  for (let i = 1; i <= 6; i++) {
    a.add(i);
    await a.tick();
    b.sync.directoryChanged();
    b.sync.changed("tabs");
    await b.tick();
  }
  assert.equal(b.reads, start);
  assert.equal(b.count(), 0);
  b.present(true);
  await b.tick();
  assert.equal(b.reads, start + 1);
  assert.equal(b.count(), 6);
  b.present(false);
  b.add(7);
  await b.tick();
  a.sync.directoryChanged();
  await a.tick();
  assert.equal(a.count(), 7);
});

// Two computers sent megabytes of history back and forth over a page that renamed itself after loading.
test("a page title changed without a visit is sent once, not echoed between computers", async () => {
  function computer(pages) {
    const history = { insertMany: async added => {
      for (const { url, title, visits } of added) {
        const page = pages[url] ??= { visits: [] };
        page.title = title;
        page.visits.push(...visits.map(v => [v.date.getTime(), v.transition]));
      }
    } };
    const places = runInNewContext(source("Places") + "\n({ mergePlaces, applyPlaces })",
      { ...sharing, PlacesUtils: { bookmarks: {}, history } });
    let base = structuredClone(pages);
    return { pages, async sync(shared) {
      const current = structuredClone(pages);
      const merged = places.mergePlaces("history", base, current, shared.pages, new Set());
      if (JSON.stringify(merged) !== JSON.stringify(shared.pages)) {
        shared.pages = structuredClone(merged);
        shared.writes++;
      }
      base = await places.applyPlaces("history", current, merged);
    } };
  }
  const url = "https://example.org/";
  const start = { [url]: { title: "Inbox", visits: [[1000, 1]] } };
  const shared = { pages: structuredClone(start), writes: 0 };
  const a = computer(structuredClone(start)), b = computer(structuredClone(start));
  a.pages[url].title = "Inbox (1)";
  for (let i = 0; i < 4; i++) {
    await a.sync(shared);
    await b.sync(shared);
  }
  assert.equal(shared.writes, 1);
  assert.equal(shared.pages[url].title, "Inbox (1)");

  // The next visit brings the title along.
  a.pages[url].visits.push([2000, 1]);
  await a.sync(shared);
  await b.sync(shared);
  assert.deepEqual(b.pages, a.pages);
  assert.equal(shared.writes, 2);
});

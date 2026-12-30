// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Catches asking for a computer on every visit, including while the chosen one is still connecting.
test("the portal reopens the chosen computer, even when it connects last", async () => {
  const web = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const code = web.match(/^(async )?function (defaultHost|saveDefaultHost|modes|open)\([\s\S]*?^}|^const importedChat = .*$/gm).join("\n");
  let saved = null;
  function visit() {
    const environments = [{ environmentId: "fast", name: "Fast", ready: true }];
    const page = { opened: [] };
    let connecting = true;
    page.open = runInNewContext(code + "\nopen", {
      generation: 0, choosingHost: false, opening: {}, view: null, drafts: new Map(), slot: "tab",
      choices: { getItem: () => null, setItem() {} },
      draftKey: String, chatModesKey: String, autoTiersKey: String, leave() {}, t: text => text,
      button: (label, action) => ({ label, action }),
      gate(title, _, ...buttons) { Object.assign(page, { title, buttons }); },
      portal: { navigation: () => ({ environments, defaultEnvironmentId: null }), connecting: () => connecting,
        defaultHost: () => saved, saveDefaultHost: id => { saved = id; }, lockLabel: () => "Lock", target() {}, reconnect() {} },
      async post(_, { environmentId }) { page.opened.push(environmentId); throw new Error("opened"); },
    });
    page.connect = () => {
      connecting = false;
      environments.push({ environmentId: "slow", name: "Slow", ready: true });
    };
    return page;
  }
  const first = visit();
  first.connect();
  await first.open({});
  assert.equal(first.title, "Choose a computer");
  await assert.rejects(first.buttons.find(b => b.label === "Slow").action(), /opened/);
  const second = visit();
  await second.open({});
  assert.equal(second.title, "Waiting for your computer");
  second.connect();
  await assert.rejects(second.open({}), /opened/);
  assert.deepEqual([first.opened, second.opened], [["slow"], ["slow"]]);
});

// A saved web session never asks for the passphrase by itself, so only this notice says that an update needs it.
test("the web asks for the passphrase once per reason and takes the request back", async () => {
  const { phraseReason } = await import("../client/view/integration.js");
  const portal = readFileSync(new URL("../web/page/portal.js", import.meta.url), "utf8");
  const code = portal.match(/^  let phraseNeeds = [\s\S]*?^  }\n/m)[0];
  const store = new Map(), opened = [];
  let shown = null;
  const load = () => runInNewContext(code + "\nupdatePhraseNotice", {
    phraseReason, t: text => text, openFleet: step => opened.push(step),
    button: (label, action) => ({ label, action }),
    notice(text, action) { shown = { text, action, dismiss: null }; },
    withdraw(text) { if (shown?.text === text) shown = null; },
    document: { querySelector: () => ({ lastElementChild: { addEventListener(_, handler) { shown.dismiss = handler; } } }) },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value),
      removeItem: key => store.delete(key) },
  });
  let update = load();
  update(["access"]);
  assert.match(shown.text, /passphrase once/);
  shown.action.action();
  assert.deepEqual(opened, ["phrase"]);
  update([]);
  assert.equal(shown, null);

  update(["access"]);
  shown.dismiss();
  shown = null;
  update = load();
  update(["access"]);
  assert.equal(shown, null);
  update([]);
  update(["access"]);
  assert.ok(shown);
});

// Catches a filter that keeps hiding threads after its Space became a project, when the menu no longer lists it.
test("the web list lets go of a filter on a project that moved into a Space", () => {
  const web = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const selectedSpaces = new Set(["work", "app"]);
  const render = runInNewContext("let threadSignature, listSignature, search, nav; const portal = true, current = {};\n" +
    web.match(/^function renderNav\([\s\S]*?^}/m)[0] + "\nrenderNav", { selectedSpaces, selectedActions: new Set(), syncJobPages() {}, announce() {},
    waitingRows: () => [], connectionStatus() {}, refreshSelection() {} });
  const data = { environments: [], threads: [], spaces: [{ id: "personal" }, { id: "work" }, { id: "app" }] };
  render(data);
  assert.deepEqual([...selectedSpaces], ["work", "app"]);
  render({ ...data, spaces: [{ id: "personal" }, { id: "work" }, { id: "app", parentId: "work" }] });
  assert.deepEqual([...selectedSpaces], ["work"]);
});

// Exercise both stores with the real open and draft handlers. Only the server and rendered controls are stand-ins.
function composer(split) {
  const source = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const code = source.match(/^(async )?function (open|switchDraft|draftKey|draft|storeDraft|clearDraft|edit|sendKey|threadSpaceMove|threadPlacement|submit|settle|saveSend|modes|closeView|recordVisit)\([\s\S]*?^}|^const (filled|importedChat) = .*$/gm).join("\n");
  const storage = new Map(), opens = [], defaults = [];
  const nav = { home: true, homeId: "home", spaces: [{ id: "personal" }, { id: "work" }], environments: [] };
  const page = { generation: 0, opened: true, opening: {}, view: null, drafts: new Map(), slot: "tab", login: "test",
    choices: { getItem: () => null }, chatModesKey: String, autoTiersKey: String, nav, current: null,
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    portal: split ? { target(route) { route.environmentId ??= "home"; route.grant = "grant-" + route.environmentId; }, findVoices() {} } : null,
    saveDefaultHost: id => defaults.push(id), location: { hash: "" }, history: { state: null }, get: () => ({}), browse() {}, recover() {}, observe() {},
    publish() {}, update({ state }) { page.current = state; }, t: text => text, AbortController, crypto,
    continuing: () => false, continuationDeleted: "deleted", uncertain: () => new Error("Unconfirmed"), sealReply() {}, button: (label, action) => ({ label, action, focus() {} }),
    el: (_, __, ...items) => items, dialog(_, __, buttons) { page.buttons = buttons; return { close() {} }; },
    async post(action, route) {
      if (action === "close") return;
      opens.push(route);
      return { value: { id: opens.length, checkpoint: true, state: { mode: route.mode || "thread", environmentId: route.environmentId,
        spaceId: split && !route.mode ? "personal" : route.spaceId } } };
    },
  };
  return Object.assign(page, runInNewContext(code + "\n({ open, edit, draft, draftKey, switchDraft, threadSpaceMove, submit })", page), { opens, defaults });
}

test("the split portal offers confirmed versions from the draft's Space only", async () => {
  const p = composer(true);
  await p.open({ environmentId: "a", spaceId: "work" });
  const state = { ...p.current, deliveryHost: true };
  const available = (spaceId, delivery) => p.threadSpaceMove({
    ...p.nav, fileDeliveryVersion: 1, files: [{ spaceId, fileRef: { delivery } }],
  }, state).canAttachRevision;
  assert.equal(available("personal", "confirmed"), false);
  assert.equal(available("work", "pending"), false);
  assert.equal(available("work", "confirmed"), true);
});

for (const split of [false, true]) {
  const client = split ? "split portal" : "direct web";
  test(client + " keeps both drafts on collision and moves attachments only to an empty destination", async () => {
    const p = composer(split);
    const a = { environmentId: "a", spaceId: "personal" }, b = { ...a, spaceId: "work" };
    await p.open(b);
    const saved = p.view.draft;
    p.edit({ text: "saved" });
    await p.open(a);
    await p.switchDraft(b);
    assert.equal(p.draft().text, "saved");
    await p.open(a);
    const first = p.view.draft;
    const message = { text: "first", quote: "words", files: [{ id: "file", name: "test", file: new Blob(["abc"]) }] };
    p.edit(message);
    await p.switchDraft(b);
    await p.buttons[0].action();
    assert.equal(p.view.draft, first);
    await p.switchDraft(b);
    await p.buttons[1].action();
    assert.equal(p.draft().text, "saved");
    assert.equal(p.draft(first), message);
    p.edit({ text: "" });
    await p.open(a);
    await p.switchDraft(b);
    assert.equal(p.draft(), message);
    assert.equal(p.draft(first).text, "");
    await p.switchDraft({ environmentId: "two", spaceId: p.view.route.spaceId });
    assert.equal(p.draft(saved).text, "");
    assert.equal(p.draft(), message);
    assert.equal(p.opens.at(-1).spaceId, "work");
    if (split) assert.equal(p.threadSpaceMove(p.nav, p.current).spaceId, "work");
    assert.deepEqual(p.defaults, ["two"]);
  });

  test(client + " reopens Tet with the draft’s Space until the field is cleared", async () => {
    const p = composer(split);
    await p.open({ mode: "tet", spaceId: "work" });
    p.edit({ text: "unfinished" });
    await p.open({ environmentId: "a" });
    if (!split) p.drafts.clear(); // sessionStorage after reload
    await p.open({ mode: "tet", spaceId: "personal" });
    assert.equal(p.opens.at(-1).spaceId, "work");
    assert.equal(p.draft().text, "unfinished");
    p.edit({ text: "" });
    await p.open({ mode: "tet", spaceId: "personal" });
    assert.equal(p.opens.at(-1).spaceId, "personal");
  });

  test(client + " keeps an unconfirmed first send attached to its reservation", async () => {
    const p = composer(split);
    await p.open({ environmentId: "a", spaceId: "work" });
    p.edit({ text: "hello" });
    const checkpoint = { create: true, ref: { environmentId: "a", threadId: "reserved" }, commandId: "one", messageId: "two" };
    const call = async (method, params) => {
      if (method === "prepareSend") return { ...checkpoint, operationId: params.operationId };
      throw new Error("offline");
    };
    await assert.rejects(p.submit(p.view, "send", {}, call), /Unconfirmed/);
    await assert.rejects(p.switchDraft({ environmentId: "a", spaceId: "personal" }), /Unconfirmed/);
    await p.open(p.view.route);
    await p.submit(p.view, "send", {}, async (method, params) => {
      if (method === "sendOutcome") return null;
      if (method === "prepareSend") {
        assert.equal(params.repeat.commandId, "one");
        assert.equal(params.repeat.ref.threadId, "reserved");
        return call(method, params);
      }
      return checkpoint.ref;
    });
    assert.equal(p.view.pending, null);
  });
}

// The desktop popup and tab share one encrypted message, including the Space in which it was started.
test("a desktop Tet draft reopens in its original Space from another entry point", () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const code = source.match(/^function (key|persist|loadTetDraft|draft|spaceOf|saveDraft|tetView)\([\s\S]*?^}|^const sharedDraft = .*$/gm).join("\n");
  const prefs = new Map();
  const { tetView, saveDraft, draft } = runInNewContext(code + "\n({ tetView, saveDraft, draft })", {
    Services: { prefs: { getStringPref: (name, fallback) => prefs.get(name) ?? fallback,
      setStringPref: (name, value) => prefs.set(name, value), clearUserPref: name => prefs.delete(name) } },
    sessions: new Map(), catalog: null, protectLocal: JSON.stringify, readLocal: JSON.parse, discardFiles() {},
  });
  const home = { environmentId: "home" };
  const view = tetView(home, "work");
  saveDraft({ view }, { text: "unfinished" });
  const popup = tetView(home, "personal");
  assert.equal(popup.spaceId, "work");
  assert.equal(draft(popup).text, "unfinished");
  saveDraft({ view: popup }, { text: "" });
  assert.equal(tetView(home, "personal").spaceId, "personal");
});

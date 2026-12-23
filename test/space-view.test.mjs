// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as integration from "../client/view/integration.js";
import * as threadLines from "../client/view/thread-lines.js";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

// As much of a document as the page of a Space touches.
function fakePage() {
  const document = Object.assign(new EventTarget(), { hidden: false });
  class Node extends EventTarget {
    constructor(tag) {
      super();
      Object.assign(this, { tag, children: [], parentNode: null, dataset: {}, className: "", hidden: false, value: "", scrollTop: 0, attributes: {} });
      this.classList = { add: name => { this.className += " " + name; }, toggle: () => {} };
    }
    append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
    insertBefore(node, before) {
      if (!(node instanceof Node)) node = Object.assign(new Node("#text"), { data: String(node) });
      node.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
      node.parentNode = this;
    }
    remove() {
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
    replaceChildren(...nodes) { while (this.children.length) this.children[0].remove(); this.append(...nodes); }
    get firstChild() { return this.children[0] ?? null; }
    get lastChild() { return this.children.at(-1) ?? null; }
    get nextSibling() { return this.parentNode.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
    get isConnected() { return document.body.contains(this); }
    contains(node) { for (; node; node = node.parentNode) if (node === this) return true; return false; }
    get textContent() { return this.data ?? this.children.map(node => node.textContent).join(""); }
    set textContent(text) { this.replaceChildren(...(text ? [text] : [])); }
    setAttribute(name, value) { this.attributes[name] = value; }
    matches(selector) {
      if (selector === "[data-key]") return this.dataset.key !== undefined;
      return selector.startsWith(".") ? this.className.split(" ").includes(selector.slice(1)) : this.tag === selector;
    }
    closest(selector) { for (let node = this; node; node = node.parentNode) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return this.children.flatMap(node => [...node.matches(selector) ? [node] : [], ...node.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    focus() { if (!this.disabled) document.activeElement = this; }
    click() {
      this.focus();
      const event = Object.assign(new Event("click"), {});
      Object.defineProperty(event, "target", { value: this });
      for (let node = this; node; node = node.parentNode) node.dispatchEvent(Object.assign(new Event("click"), { from: this }));
      return this.onclick?.(event);
    }
  }
  // The page listens on itself and asks for the innermost target.
  const listen = Node.prototype.addEventListener;
  Node.prototype.addEventListener = function (type, run, ...rest) {
    listen.call(this, type, type === "click" ? event => run({ target: event.from }) : run, ...rest);
  };
  document.body = new Node("body");
  document.activeElement = document.body;
  document.querySelector = () => null;
  const el = (tag, className = "", ...children) => {
    const node = Object.assign(new Node(tag), { className });
    node.append(...children.filter(child => child != null && child !== false));
    return node;
  };
  const failures = [];
  const run = async (_, action) => { try { await action(); } catch (error) { failures.push(error.message); } };
  const button = (label, action, className = "") => Object.assign(el("button", className, label), { onclick() { return run(this, action); } });
  const tool = (label, _, action) => Object.assign(button("", action, "tool"), { ariaLabel: label });
  const bar = el("aside");
  document.body.append(bar);
  const notice = (message, ...actions) => bar.replaceChildren(...(message ? [message, ...actions] : []));
  return { document, Node, el, button, tool, run, notice, bar, failures };
}

const spaces = [{ id: "home", name: "Home" }, { id: "plan", parentId: "home", name: "plan", kataProject: "plan" },
  { id: "shop", parentId: "home", name: "shop", kataProject: "shop" }, { id: "other", name: "Other" }];
const task = (ref, more) => ({ ref, title: ref, ...more });
const project = (id, ref) => ({ id, name: id, open: 3, inProgress: [task(ref + "1")], ready: [task(ref + "2"), task(ref + "3")], closed: [], truncated: false });
const thread = (threadId, more) => ({ environmentId: "pc", threadId, title: threadId, status: "", unread: false, hidden: false, time: 1, closable: true, ...more });

function openPages(answers = {}) {
  const page = fakePage();
  const { document, el } = page;
  const asked = [], boxes = [];
  const replies = { spaceTasks: () => ({ projects: [project("plan", "p"), project("shop", "s")], partial: false }),
    spaceDocuments: () => ({ documents: [{ spaceId: "shop", name: "prices.md" }, { spaceId: "home", name: "lease.md" }] }), peekThreads: () => [], ...answers };
  const view = runInNewContext(source("client/view/space-page.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") +
    "\n({ spacePage, forgetSpacePages: typeof forgetSpacePages === 'undefined' ? undefined : forgetSpacePages })", {
    ...integration, ...threadLines, ...page, document, window: new EventTarget(), Intl, JSON, Map, Set, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    Option: class { constructor(label, value) { return Object.assign(el("option", "", label), { value }); } },
    locale: "en", t: en => en, icon: () => el("svg"), reset() {}, report: error => page.failures.push(error.message),
    submitOnEnter: event => event.key === "Enter", buildPendingUserInputAnswers() {}, togglePendingUserInputOptionSelection() {},
    storageView: () => ({ bar: el("div", "storage-bar"), refresh() {}, update() {}, dispose() {} }), spaceFiles: () => () => {},
    currentSpace: state => state.spaces.find(s => s.id === state.spaceId),
    async details({ ref }, current) {
      await tick();
      if (!current()) return;
      const box = Object.assign(el("dialog", "", ref), { close() { this.closed = true; this.dispatchEvent(new Event("close")); } });
      boxes.push(box);
      return box;
    },
    async request(method, params) {
      asked.push([method, params]);
      return replies[method]?.(params);
    },
  });
  const state = more => ({ mode: "space", spaceId: "home", accessRevision: 1, spaces, activeProjects: [], activity: { threads: [] }, ...more });
  function open(first) {
    const main = el("main");
    document.body.append(main);
    const shown = view.spacePage(main);
    shown.update(state(first));
    const find = (selector, text) => main.querySelectorAll(selector).find(node => node.textContent.includes(text));
    return { main, ...shown, find, set: more => shown.update(state(more)), input: main.querySelector("textarea"),
      rows: () => main.querySelectorAll("[data-key]").map(node => node.textContent),
      close() { shown.dispose(); main.remove(); } };
  }
  return { ...page, open, asked, boxes, forget: () => view.forgetSpacePages?.() };
}

// Catches titles of a project that moved to another Space staying on this page, in its filter or in an open dialog.
test("a project that left the Space takes its tasks and documents along", async () => {
  const pages = openPages(), page = pages.open();
  await tick();
  assert.ok(page.rows().includes("s1shop") && page.rows().includes("prices.mdshop"));
  const select = page.main.querySelector("select");
  select.value = "shop";
  select.onchange();
  page.find("button", "s1").click();
  await tick();
  await tick();
  assert.equal(pages.boxes.length, 1);
  pages.document.activeElement = pages.document.body;
  pages.boxes[0].dispatchEvent(new Event("close"));
  assert.equal(pages.document.activeElement.textContent, "s1");
  page.find("button", "s1").click();
  await tick();
  await tick();
  page.find("button", "s1").click();
  for (const gone of [spaces.map(s => s.id === "shop" ? { ...s, parentId: "other" } : s), spaces.map(s => s.id === "shop" ? { ...s, archived: true } : s)]) {
    page.set({ spaces: gone });
    assert.deepEqual(page.rows().filter(row => /^(s\d|prices)/.test(row)), []);
    assert.deepEqual(select.children.map(node => node.value), ["", "plan"]);
    assert.equal(select.value, "");
    assert.ok(page.rows().some(row => row.startsWith("p1")));
  }
  assert.equal(pages.boxes[1].closed, true);
  await tick();
  assert.equal(pages.boxes.length, 2, "a task that was still loading does not open");
});

// Catches the page starting over after a visit to a project, and one that shows remembered titles after access changed.
test("the page comes back to the place the person left", async () => {
  const pages = openPages();
  let page = pages.open();
  await tick();
  page.main.querySelector(".space-tabs").children[1].click();
  const select = page.main.querySelector("select");
  select.value = "shop";
  select.onchange();
  const scroll = page.main.querySelector(".scroll");
  scroll.scrollTop = 640;
  page.find("button", "s3").click();
  page.close();
  page = pages.open();
  // Before any answer arrives.
  assert.equal(pages.document.activeElement.textContent, "s3");
  assert.equal(page.main.querySelector(".scroll").scrollTop, 640);
  assert.equal(page.main.querySelector("select").value, "shop");
  assert.equal(page.main.querySelector(".space-tabs").children[1].ariaPressed, "true");
  page.close();
  page = pages.open({ accessRevision: 2 });
  assert.deepEqual(page.rows().filter(row => /^[sp]\d/.test(row)), []);
  page.close();
  pages.forget();
  page = pages.open();
  assert.equal(page.main.querySelector(".space-tabs").children[0].ariaPressed, "true");
});

// Catches text lost with the page, sent text left behind, and text that disappears when starting the thread fails.
test("the text of the field stays with the Space until the thread has started", async () => {
  let start = async () => { throw new Error("Studio is offline."); };
  const pages = openPages({ startThread: params => start(params) });
  const page = pages.open({ draft: { text: "Compare" } });
  assert.equal(page.input.value, "Compare");
  assert.equal(page.input.placeholder, "Start a thread in this Space");
  page.input.value = "Compare offers";
  page.input.oninput();
  page.flushDraft();
  const drafts = () => pages.asked.filter(([method]) => method === "draft").map(([, params]) => params.text);
  assert.deepEqual(drafts(), ["Compare offers"]);
  // An update of the open page never replaces what the person types.
  page.set({ draft: { text: "Old" } });
  assert.equal(page.input.value, "Compare offers");
  await page.main.querySelector(".primary").click();
  assert.deepEqual([page.input.value, pages.failures, page.input.readOnly], ["Compare offers", ["Studio is offline."], false]);
  start = async () => false;
  await page.main.querySelector(".primary").click();
  assert.equal(page.input.value, "Compare offers");
  start = async () => true;
  await page.main.querySelector(".primary").click();
  assert.equal(page.input.value, "");
  assert.equal(drafts().at(-1), "");
});

// Catches the focus lost after Undo, and an Undo that would reopen a thread somebody has closed again elsewhere.
test("Undo returns to its thread and goes away once the thread is active", async () => {
  const pages = openPages({ closeThread: () => ({ tab: "tab-1" }) });
  const list = ["a", "b"].map(id => thread(id)), activity = threads => ({ activity: { threads } });
  const page = pages.open(activity(list));
  await tick();
  const closeB = () => page.find("div", "b").parentNode.querySelectorAll("button").find(node => node.ariaLabel?.endsWith("b")).click();
  const undo = () => pages.bar.children.find(node => node.tag === "button");
  await closeB();
  assert.equal(pages.document.activeElement, undo());
  page.set(activity(list.slice(0, 1)));
  await undo().click();
  assert.deepEqual({ ...pages.asked.at(-1)[1] }, { environmentId: "pc", threadId: "b", settled: false, tab: "tab-1" });
  assert.equal(pages.document.activeElement, pages.document.body);
  page.set(activity(list));
  assert.equal(pages.document.activeElement.textContent, "b");
  await closeB();
  page.set(activity(list.slice(0, 1)));
  assert.ok(undo());
  page.set(activity([list[0], thread("b", { status: "running", closable: false })]));
  assert.equal(undo(), undefined);
});

// Catches a failed thread that gives only the agent's own message, in whatever language that is.
test("a failed thread says how it ended first", async () => {
  const pages = openPages({ peekThreads: ({ threadIds }) => threadIds.map(threadId => ({ threadId, line: "stream disconnected" })) });
  const page = pages.open({ activity: { threads: [thread("f", { status: "failed" }), thread("l", { status: "limit" }), thread("d")] } });
  await tick();
  await tick();
  assert.deepEqual(page.main.querySelectorAll(".space-line").map(node => node.textContent),
    ["Failed · stream disconnected", "Limit reached · stream disconnected", "stream disconnected"]);
});

const take = (text, ...names) => names.map(name => text.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0]).join("\n");

// Catches an older draft sent or overwritten by the page of a Space, and text lost when the computer refuses it.
test("the hosted and local page send exactly the text and keep the draft of a new thread", async () => {
  const web = source("web/page/web.js");
  const drafts = new Map([["space", { content: { text: "New text" } }], ["thread", { content: { text: "Older draft" } }]]);
  let refuse = true;
  const sent = [], opened = [];
  const from = { draft: "space", route: { mode: "space" } };
  const { startThread } = runInNewContext(`let view = from, current = {}, opened = false;
    ${take(web, "startThread", "openStarted", "loadedState", "submit", "saveSend", "sealReply", "clearDraft", "draft")}; ({ startThread })`, {
    from, portal: undefined, drafts, slot: "", sessionStorage: { getItem() {}, setItem() {}, removeItem() {} }, sendKey: () => "key", crypto, AbortSignal, DOMException,
    holder: id => id, continuing: () => false, modes: () => ({}), opening: { hidden: true }, pause: tick, uncertain: () => new Error("uncertain"), notSent: "not sent", noConfirmation: () => "unconfirmed",
    open: async route => { opened.push(route); return true; },
    async post(action, data) {
      if (action === "open") return { value: { id: "hidden", checkpoint: true, state: {} } };
      if (action === "close") return {};
      if (data.method === "prepareSend") return { value: { operationId: data.params.operationId } };
      if (data.method === "send") {
        if (refuse) throw Object.assign(new Error("No model is ready."), { status: 409 });
        sent.push(data.params.text);
        return { value: { environmentId: "pc", threadId: "new" } };
      }
      throw new Error(data.method);
    },
  });
  await assert.rejects(startThread("pc", "home", "New text"), { message: "No model is ready." });
  assert.deepEqual([...drafts.keys()], ["space", "thread"]);
  refuse = false;
  await startThread("pc", "home", "New text");
  assert.deepEqual(sent, ["New text"]);
  assert.deepEqual([...drafts].map(([key, { content }]) => [key, content.text]), [["thread", "Older draft"]]);
  assert.deepEqual(opened.map(route => ({ ...route })), [{ environmentId: "pc", threadId: "new", spaceId: "home" }]);
});

// Catches the same on the desktop, and a tab of an earlier close that comes back with a later Undo.
test("the desktop starts a thread off screen and undoes only its own close", async () => {
  const chrome = source("overlay/src/zen/urlbar/Nostreka.sys.mjs");
  const calls = [], restored = [], views = new Map();
  let refuse = true, tab = { id: "tab-1" };
  const owner = { environmentId: "pc", name: "Studio", ready: true, threads: new Map([["t", { id: "t" }]]) };
  const win = { setTimeout, clearTimeout, gBrowser: { selectedTab: "page" } };
  const { startThread, listedThread } = runInNewContext(take(chrome, "offScreen", "startThread", "listedThread") + "; ({ startThread, listedThread })", {
    offScreenViews: views, uuid: () => "view", newThreadHost: () => owner, canDraft: host => host.ready, projectFor() {}, modelPref: () => "",
    Services: { prefs: { getStringPref: (_, value) => value } }, canSettle: () => true, hasWork: () => false, openTabFor: () => tab,
    openThread: async (_, __, id) => { calls.push(["shown", id]); },
    SessionStore: { getClosedTabDataForWindow: () => [{ closedId: 7, state: { zenSyncId: "tab-0" } }, { closedId: 8, state: { zenSyncId: "tab-1" } }],
      undoCloseById(id) { restored.push(id); win.gBrowser.selectedTab = "restored"; } },
    async dispatch(_, command) { if (refuse) throw new Error("Busy"); calls.push([command.type]); },
    async broker(action, { method, params }) {
      if (action === "open") return {};
      if (method !== "send") return;
      if (refuse) throw new Error("Refused");
      calls.push([method, params.text]);
      views.get("view").ref = { threadId: "new" };
      owner.threads.set("new", {});
    },
  });
  await assert.rejects(startThread(win, "page", "home", "New text"), { message: "Refused" });
  const close = params => listedThread(win, owner, "t", "home", "closeThread", params);
  await assert.rejects(close({}), { message: "Busy" });
  assert.equal(views.size, 0);
  refuse = false;
  assert.equal(await startThread(win, "page", "home", "New text"), true);
  assert.deepEqual(calls.splice(0), [["send", "New text"], ["shown", "new"]]);
  const offer = await close({});
  assert.equal(offer.tab, "tab-1");
  tab = undefined;
  await close({ settled: false, tab: offer.tab });
  assert.deepEqual(restored, [8]);
  assert.equal(win.gBrowser.selectedTab, "page");
  // This time the thread had no tab, so there is none to bring back.
  await close({ settled: false, ...await close({}) });
  assert.deepEqual(restored, [8]);
});

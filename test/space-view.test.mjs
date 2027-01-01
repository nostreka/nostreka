// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as integration from "../client/view/integration.js";
import * as projectList from "../client/view/project-list.js";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

// As much of a document as the page of a Space touches.
function fakePage() {
  const document = Object.assign(new EventTarget(), { hidden: false });
  class Node extends EventTarget {
    constructor(tag) {
      super();
      Object.assign(this, { tag, children: [], parentNode: null, dataset: {}, className: "", hidden: false, value: "", scrollTop: 0, attributes: {} });
      this.classList = { add: name => { this.className += " " + name; }, remove() {}, toggle: () => {} };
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
    get nextElementSibling() { return this.nextSibling; }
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
    focus() {
      if (this.disabled || document.activeElement === this) return;
      document.activeElement = this;
      for (let node = this; node; node = node.parentNode) node.dispatchEvent(Object.assign(new Event("focusin"), { from: this }));
    }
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
    listen.call(this, type, ["click", "focusin"].includes(type) ? event => run({ target: event.from }) : run, ...rest);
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
  const notice = (message, ...actions) => bar.replaceChildren(...(message ? [message, ...actions, tool("Dismiss", "close", () => notice())] : []));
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
  const asked = [], boxes = [], places = [], flushed = [];
  let queued;
  const replies = { spaceTasks: () => ({ projects: [project("plan", "p"), project("shop", "s")], partial: false }),
    spaceDocuments: () => ({ documents: [{ spaceId: "shop", name: "prices.md" }, { spaceId: "home", name: "lease.md" }] }), peekThreads: () => [], ...answers };
  const view = runInNewContext(source("client/view/space-page.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") +
    "\n({ spacePage, forgetSpacePages: typeof forgetSpacePages === 'undefined' ? undefined : forgetSpacePages })", {
    ...integration, ...page, document, window: new EventTarget(), Intl, JSON, Map, Set, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    Option: class { constructor(label, value) { return Object.assign(el("option", "", label), { value }); } },
    locale: "en", noConfirmation: () => "No confirmation", t: en => en, icon: () => el("svg"), reset() {}, report: error => page.failures.push(error.message),
    submitOnEnter: event => event.key === "Enter",
    storageView: () => ({ bar: el("div", "storage-bar"), refresh() {}, update() {}, dispose() {} }), spaceFiles: () => ({ load() {}, close() {}, dispose() {} }),
    stageMark: ({ stage }) => el("span", "", stage),
    caretaker: () => ({ node: Object.assign(el("section"), { hidden: true }), on: false, load() {}, show() {}, place() {}, reset() {} }),
    clearReplyDrafts() {},
    forgetFilePlaces() {},
    unseenSpaces: () => [],
    spaceQueue: options => ({ node: Object.assign(el("section"), { hidden: true }), reset() {}, flush() { flushed.push(1); }, update: (...args) => { queued = { ...options, tasks: args[0], asked: args[2] }; } }),
    ...projectList, dialog: () => el("dialog"), projectHome: () => ({ ...Object.fromEntries(["state", "empty", "decisions", "documents", "closed"].map(name => [name, Object.assign(el("section"), { hidden: true })])), reset() {}, load() {}, update() {}, threads() {}, tasks() {} }),
    spaceLines: () => ({ node: el("section"), on: () => false, reset() {}, update() {}, load() {} }),
    spaceDelivery: () => ({ summary: el("div"), prs: el("div"), releases: el("div"), count: 0, reset() {}, update() {} }),
    spaceReports: options => runInNewContext(
      source("client/view/space-reports.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\nspaceReports",
      {
        ...page, document, Intl, JSON, Map, Set,
        t: en => en, icon: () => el("svg"), date: iso => iso ? "2026-12-28 14:32" : "",
        flash: msg => page.notice(msg),
        async request(method, params) {
          asked.push([method, params]);
          return replies[method]?.(params);
        },
      },
    )(options),
    currentSpace: state => state.spaces.find(s => s.id === state.spaceId),
    tellPlace: (...place) => places.push(place),
    async details({ ref }, current) {
      await tick();
      if (!current()) return;
      const box = Object.assign(el("dialog", "", ref), { ariaLabel: ref, close() { this.closed = true; this.dispatchEvent(new Event("close")); } });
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
  return { ...page, open, asked, boxes, places, flushed, queue: () => queued, forget: () => view.forgetSpacePages?.() };
}

// Catches titles of a project that moved to another Space staying on this page, in its filter or in an open dialog.
test("a project that left the Space takes its tasks and documents along", async () => {
  const pages = openPages(), page = pages.open();
  await tick();
  assert.ok(page.rows().includes("s1shop") && page.rows().includes("prices.mdshop"));
  const select = page.main.querySelectorAll("select").find(node => node.ariaLabel === "Project");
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
  // An archived project leaves the lists. Only one that moved away also closes its open task.
  for (const [gone, closed] of [[spaces.map(s => s.id === "shop" ? { ...s, archived: true } : s)], [spaces.map(s => s.id === "shop" ? { ...s, parentId: "other" } : s), true]]) {
    page.set({ spaces: gone });
    assert.deepEqual(page.rows().filter(row => /^(s\d|prices)/.test(row)), []);
    assert.deepEqual(select.children.map(node => node.value), ["", "plan"]);
    assert.equal(select.value, "");
    assert.ok(page.rows().some(row => row.startsWith("p1")));
    assert.equal(pages.boxes[1].closed, closed);
  }
  await tick();
  assert.equal(pages.boxes.length, 2, "a task that was still loading does not open");
});

// Catches an archived Space that hides its tasks or takes no new thread, and a decision in an archived project that does not open.
test("an archived Space keeps its page working", async () => {
  const filed = spaces.map(s => ["home", "plan", "shop"].includes(s.id) ? { ...s, archived: true } : s);
  const started = [];
  const pages = openPages({ startThread: params => { started.push(params); } }), page = pages.open({ spaces: filed });
  await tick();
  assert.match(page.main.textContent, /Archived\./);
  assert.ok(page.rows().includes("s1shop") && page.rows().includes("prices.mdshop"));
  page.input.value = "Update the estimate";
  page.input.oninput();
  page.input.onkeydown({ key: "Enter", preventDefault() {} });
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started)), [{ spaceId: "home", text: "Update the estimate" }]);
  page.close();
  // Only the project is archived. Its tasks leave the list, and what waits for the person stays.
  const other = pages.open({ spaces: spaces.map(s => s.id === "shop" ? { ...s, archived: true } : s),
    activity: { threads: [], decisions: [{ project: "shop", issue: "ab", title: "Choose", name: "shop", archived: true }] } });
  await tick();
  assert.ok(!other.rows().includes("s1shop"));
  const [choice] = pages.queue().asked;
  assert.match(choice.need, /Archived\. A task in the project shop/);
  choice.open();
  await tick();
  await tick();
  assert.deepEqual([pages.boxes.map(box => box.ariaLabel), pages.boxes[0].closed], [["ab"], undefined]);
});

// Catches an address that does not say where the person is, and Back that leaves the Space instead of its files or a task.
test("the page tells its path and goes back inside itself first", async () => {
  const pages = openPages(), page = pages.open();
  await tick();
  const [name] = pages.places.at(-1)[0];
  const at = () => JSON.parse(JSON.stringify(pages.places.at(-1)));
  assert.deepEqual(at(), [[name], name, false]);
  page.find("button", "All files").click();
  assert.deepEqual(at(), [[name, "Files"], "Files · " + name, true]);
  page.back();
  assert.deepEqual(at(), [[name], name, false]);
  page.find("button", "s1").click();
  await tick();
  await tick();
  assert.deepEqual(at(), [[name, "s1"], "s1", true]);
  page.back();
  assert.equal(pages.boxes[0].closed, true);
  assert.deepEqual(at(), [[name], name, false]);
});

// Catches the page starting over after a visit to a project, and one that shows remembered titles after access changed.
test("the page comes back to the place the person left", async () => {
  const pages = openPages();
  let page = pages.open();
  await tick();
  page.main.querySelector(".space-tabs").children[1].click();
  const select = page.main.querySelectorAll("select").find(node => node.ariaLabel === "Project");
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
  assert.equal(page.main.querySelectorAll("select").find(node => node.ariaLabel === "Project").value, "shop");
  assert.equal(page.main.querySelector(".space-tabs").children[1].ariaPressed, "true");
  page.close();
  page = pages.open({ accessRevision: 2 });
  assert.deepEqual(page.rows().filter(row => /^[sp]\d/.test(row)), []);
  page.close();
  pages.forget();
  page = pages.open();
  assert.equal(page.main.querySelector(".space-tabs").children[0].ariaPressed, "true");
});

// Catches text lost with the page, a second press while the first is on its way, and a page that decides on its own
// whether the text was sent. Only the shell, which keeps the draft, clears it.
test("the field shows what happens to its text", async () => {
  let gate = Promise.withResolvers();
  const pages = openPages({ startThread: () => gate.promise });
  const page = pages.open({ draft: { text: "Compare" } }), send = page.main.querySelector(".primary");
  const note = () => page.main.querySelector(".space-note").textContent;
  assert.equal(page.input.value, "Compare");
  assert.equal(page.input.placeholder, "Ask, decide or hand something over");
  page.input.value = "Compare offers";
  page.input.oninput();
  page.flushDraft();
  assert.deepEqual(pages.asked.filter(([method]) => method === "draft").map(([, params]) => params.text), ["Compare offers"]);
  // An update of the open page never replaces what the person types.
  page.set({ draft: { text: "Old" } });
  assert.equal(page.input.value, "Compare offers");
  const field = () => [page.input.value, page.input.readOnly, send.disabled, note()];
  let sent = send.click();
  assert.deepEqual(field(), ["Compare offers", true, true, "Sending…"]);
  send.click();
  page.input.onkeydown(Object.assign(new Event("keydown"), { key: "Enter" }));
  assert.equal(pages.asked.filter(([method]) => method === "startThread").length, 1);
  gate.reject(new Error("Studio is offline."));
  await sent;
  assert.deepEqual([field(), pages.failures], [["Compare offers", false, false, ""], ["Studio is offline."]]);
  // The reply was lost. The note says so, once.
  gate = Promise.withResolvers();
  sent = send.click();
  page.set({ unconfirmed: true });
  gate.reject(new Error("No confirmation"));
  await sent;
  assert.deepEqual([field(), pages.failures.length], [["Compare offers", false, false, "No confirmation"], 1]);
  // Back on the page while the text is still on its way.
  page.set({ sending: true });
  assert.deepEqual(field(), ["Compare offers", true, true, "Sending…"]);
  page.draft({ text: "" });
  assert.deepEqual(field(), ["", false, true, ""]);
});

// Catches a text written for one Space going out in Personal after another page, a reload or a change of access.
test("a text keeps the Space chosen for it", async () => {
  const own = [{ id: "personal", name: "Personal" }, { id: "other", name: "Other" }], all = { all: true, spaceId: "personal", spaces: own };
  const pages = openPages({ startThread: () => {} }), page = pages.open(all);
  const target = page.main.querySelector(".compose-space");
  assert.equal(target.value, "personal");
  target.value = "other";
  target.onchange();
  page.input.value = "Compare offers";
  page.input.oninput();
  page.set({ ...all, accessRevision: 2 });
  assert.equal(target.value, "other");
  page.close();
  const kept = pages.asked.filter(([method]) => method === "draft").at(-1)[1];
  assert.deepEqual([kept.text, kept.spaceId], ["Compare offers", "other"]);
  const again = pages.open({ ...all, draft: kept }), place = again.main.querySelector(".compose-space");
  assert.equal(place.value, "other");
  // The Space is gone. The person picks again before anything goes out.
  again.set({ ...all, spaces: own.slice(0, 1) });
  assert.deepEqual([place.value, again.main.querySelector(".primary").disabled], ["", true]);
  again.input.onkeydown(Object.assign(new Event("keydown"), { key: "Enter" }));
  await tick();
  assert.equal(pages.asked.filter(([method]) => method === "startThread").length, 0);
  place.value = "personal";
  place.onchange();
  await again.main.querySelector(".primary").click();
  assert.equal(pages.asked.find(([method]) => method === "startThread")[1].spaceId, "personal");
});

// Catches the ready question replacing what the person typed, asked twice, or lost when no computer takes it.
test("the question how things stand goes the way of a typed text", async () => {
  const gate = Promise.withResolvers();
  const pages = openPages({ startThread: () => gate.promise }), page = pages.open();
  const ask = page.main.querySelector(".space-ask");
  await tick();
  assert.equal(ask.hidden, false);
  page.input.value = "Compare offers";
  page.input.oninput();
  assert.equal(ask.hidden, true);
  page.input.value = "";
  page.input.oninput();
  const sent = ask.click();
  ask.click();
  assert.deepEqual([page.input.value, ask.hidden], ["How do things stand in the Space Home?", true]);
  gate.reject(new Error("Studio is offline."));
  await sent;
  assert.deepEqual([page.input.value, pages.failures], ["How do things stand in the Space Home?", ["Studio is offline."]]);
  assert.deepEqual(pages.asked.filter(([method]) => method === "startThread").map(([, params]) => params.text), ["How do things stand in the Space Home?"]);
  const quiet = pages.open({ spaces: spaces.filter(s => !s.parentId) });
  await tick();
  assert.equal(quiet.main.querySelector(".space-ask").hidden, true);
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
  assert.equal(pages.document.activeElement.textContent, "b");
});

// Catches an Undo offered for a thread that somebody reopened before the reply to closing came.
test("a thread that came back before the reply is not hidden and not offered for Undo", async () => {
  const gate = Promise.withResolvers();
  const pages = openPages({ closeThread: () => gate.promise });
  const list = ["a", "b"].map(id => thread(id)), activity = threads => ({ activity: { threads } });
  const page = pages.open(activity(list));
  await tick();
  const closing = page.find("div", "b").parentNode.querySelectorAll("button").find(node => node.ariaLabel?.endsWith("b")).click();
  page.set(activity(list.slice(0, 1)));
  page.set(activity(list));
  gate.resolve({});
  await closing;
  assert.deepEqual(pages.bar.children, []);
  assert.deepEqual(page.rows().slice(0, 2), ["a", "b"]);
});

// Catches the focus that ends up nowhere once the notice about a closed thread goes away.
test("the focus moves on to the next row when Undo is not used", async () => {
  const pages = openPages({ closeThread: () => ({}) });
  const list = ["a", "b", "c"].map(id => thread(id)), activity = threads => ({ activity: { threads } });
  const page = pages.open(activity(list));
  await tick();
  const close = id => page.find("div", id).parentNode.querySelectorAll("button").find(node => node.ariaLabel?.endsWith(id)).click();
  const dismiss = () => pages.bar.lastChild.click();
  await close("b");
  await dismiss();
  assert.equal(pages.document.activeElement.textContent, "c");
  await close("c");
  await dismiss();
  assert.equal(pages.document.activeElement.textContent, "a");
  await close("a");
  await dismiss();
  assert.equal(pages.document.activeElement.tag, "h2");
  assert.equal(pages.document.activeElement.parentNode.hidden, false);
});

// Catches a jump down to a project the person visited long before, after they left through the field.
test("the page returns to a row only when the person left through it", async () => {
  const pages = openPages();
  let page = pages.open();
  await tick();
  page.main.querySelector(".scroll").scrollTop = 900;
  page.find("button", "s1").click();
  page.close();
  page = pages.open();
  assert.equal(pages.document.activeElement.textContent, "s1shop");
  page.input.focus();
  page.close();
  pages.document.activeElement = pages.document.body;
  page = pages.open();
  assert.equal(pages.document.activeElement, pages.document.body);
  assert.equal(page.main.querySelector(".scroll").scrollTop, 0);
});

// Catches a failed thread that gives only the agent's own message, in whatever language that is.
test("a failed thread says how it ended first", async () => {
  const pages = openPages({ peekThreads: ({ threadIds }) => threadIds.map(threadId => ({ threadId, line: "stream disconnected" })) });
  const page = pages.open({ activity: { threads: [thread("f", { status: "failed" }), thread("l", { status: "limit" }), thread("d")] } });
  await tick();
  await tick();
  assert.deepEqual(page.main.querySelectorAll(".space-line-text").map(node => node.textContent),
    ["Failed · stream disconnected", "Limit reached · stream disconnected", "stream disconnected"]);
});

// Catches a question that cannot be answered from the queue, one shown as answerable although it needs a page or a
// decision only its thread offers, and an answer that waits while the person leaves.
test("what a thread asks goes to the queue", async () => {
  const question = { id: "r1", kind: "question", questions: [{ id: "v", question: "Which?", options: [{ label: "A" }] }] };
  const replies = { ask: { line: "I looked at both.", said: "All of it", question }, same: { line: "Which?", question: { ...question, id: "r2" } },
    page: { question: { ...question, id: "r3", page: { step: "sign-in", origin: "https://shop.example" } } }, may: { question: { id: "r4", kind: "approval", prompt: "Run it?" } } };
  const pages = openPages({ peekThreads: ({ threadIds }) => threadIds.map(threadId => ({ threadId, ...replies[threadId] })) });
  const page = pages.open({ activity: { threads: Object.keys(replies).map((id, i) => thread(id, { status: "waiting", closable: false, spaceId: "home", time: i + 1 })),
    waiting: [{ key: "action/1", spaceId: "home", title: "Mail" }] } });
  await tick();
  await tick();
  const { asked } = pages.queue();
  assert.deepEqual(JSON.parse(JSON.stringify(asked.map(row => [row.title, row.text ?? "-", row.need ?? "-", row.questions?.length ?? 0]))), [["ask", "I looked at both.", "-", 1], ["same", "-", "-", 1],
    ["page", "-", asked[2].need, 0], ["may", "-", "Run it?", 0], ["Mail", "-", "", 0]]);
  assert.match(asked[2].need, /shop\.example/);
  assert.deepEqual(JSON.parse(JSON.stringify(asked[0].message({ v: "A" }))),
    { method: "answerThread", params: { environmentId: "pc", threadId: "ask", requestId: "r1", answers: { v: "A" } } });
  asked[4].open();
  assert.deepEqual(JSON.parse(JSON.stringify(pages.asked.at(-1))), ["openWaiting", { key: "action/1", spaceId: "home" }]);
  page.flushDraft();
  assert.equal(pages.flushed.length, 1);
  const before = pages.flushed.length;
  pages.document.hidden = true;
  pages.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(pages.flushed.length, before + 1);
  page.close();
  assert.equal(pages.flushed.length, before + 2);
});

// Catches a number on the button that nothing on the page explains, and an answered task that comes back until the list catches up.
test("the queue has every decision once", async () => {
  const board = ["decide", "answered", "working"].map(stage => ({ project: "plan", ref: stage, title: stage, stage, updatedAt: "2026-01-01" }));
  const pages = openPages({ taskBoard: () => ({ tasks: board, projects: [{ id: "plan", name: "plan" }], partial: false }) });
  pages.open({ activity: { threads: [], decisions: [...board.map(task => task.ref), "gone"].map(issue => ({ project: "plan", spaceId: "home", issue, title: issue, name: "plan" })) } });
  await tick();
  await tick();
  const { tasks, asked } = pages.queue();
  assert.equal(tasks.length, 3);
  // An agent proposes to close the one at work. The other is on no board.
  assert.deepEqual(JSON.parse(JSON.stringify(asked.map(row => row.asked))), ["working", "gone"]);
});

// Catches another Space that opens at its start instead of where the person was looking, and a count that is not the one on the button.
test("the switcher keeps the part of the page", async () => {
  const pages = openPages(), page = pages.open({ all: true, spaceId: "home", show: { tab: "prs" }, activity: { threads: [], counts: { home: 2, other: 1 } } });
  await tick();
  const names = () => page.main.querySelector(".space-switch").children.map(node => node.textContent);
  assert.deepEqual(names(), ["All3", "Home2", "Other1"]);
  await page.find("button", "Other").click();
  assert.deepEqual(JSON.parse(JSON.stringify(pages.asked.at(-1))), ["openSpace", { spaceId: "other", show: { tab: "prs" } }]);
  page.set({ all: undefined, spaceId: "home", activity: { threads: [], counts: {} } });
  await page.find("button", "All").click();
  assert.equal(pages.asked.at(-1)[1].all, true);
  assert.deepEqual(names(), ["All", "Home", "Other"]);
});

// Catches the projects of Personal, which holds the page of all Spaces, passing for the projects of every Space.
test("the page of all Spaces lists no projects of a single one", async () => {
  const pages = openPages(), page = pages.open({ all: true });
  await tick();
  const projects = page.find("section", "Projects");
  assert.equal(projects.hidden, true);
  page.set({ all: undefined });
  await tick();
  assert.equal(projects.hidden, false);
});

// Catches an update of the page that takes the focus from the caretaker's settings in the line of a Space.
test("the lines of the Spaces stay where they are", () => {
  const page = fakePage(), { el } = page, controls = [];
  const { spaceLines } = runInNewContext(source("client/view/space-lines.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\n({ spaceLines })", {
    ...page, Intl, Map, locale: "en", t: en => en, request() {},
    caretaker() {
      const threads = el("select");
      controls.push(threads);
      return { head: el("div"), settings: el("div", "", threads), on: true, show() {}, async load() {} };
    } });
  // The fake element has no style, and the mark of a Space sets its color.
  page.Node.prototype.style = { setProperty() {} };
  const lines = spaceLines(() => {}), order = () => lines.node.querySelectorAll(".space-link").map(node => node.textContent);
  page.document.body.append(lines.node);
  lines.update(spaces, [], []);
  controls[1].focus();
  lines.update(spaces, [], [{ spaceId: "home", status: "running" }]);
  assert.equal(page.document.activeElement, controls[1]);
  // A Space that arrives between them still gets its place.
  lines.update([spaces[0], { id: "new", name: "New" }, ...spaces.slice(1)], [], []);
  assert.deepEqual(order(), ["Home", "New", "Other"]);
});

const take = (text, ...names) => names.map(name => text.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0]).join("\n");

// Catches a tab of an earlier close that comes back with a later Undo.
test("the desktop undoes only its own close", async () => {
  const chrome = source("overlay/src/zen/urlbar/Nostreka.sys.mjs");
  const restored = [];
  let refuse = true, tab = { id: "tab-1" };
  const owner = { threads: new Map([["t", { id: "t" }]]) }, win = { gBrowser: { selectedTab: "page" } };
  const { listedThread } = runInNewContext(take(chrome, "listedThread") + "; ({ listedThread })", {
    canSettle: () => true, hasWork: () => false, openTabFor: () => tab,
    SessionStore: { getClosedTabDataForWindow: () => [{ closedId: 7, state: { zenSyncId: "tab-0" } }, { closedId: 8, state: { zenSyncId: "tab-1" } }],
      undoCloseById(id) { restored.push(id); win.gBrowser.selectedTab = "restored"; } },
    async dispatch() { if (refuse) throw new Error("Busy"); },
  });
  const close = params => listedThread(win, owner, "t", "home", "closeThread", params);
  await assert.rejects(close({}), { message: "Busy" });
  refuse = false;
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

// Catches the page of all Spaces, which names no storage, failing each time the person comes back to its tab.
test("the storage bar asks nothing until it has a Space", async () => {
  const page = fakePage(), asked = [], failed = [];
  page.document.addEventListener = function (type, listener) {
    EventTarget.prototype.addEventListener.call(this, type, event => listener(event)?.catch(error => failed.push(error.message)));
  };
  const { storageView } = runInNewContext(source("client/view/storage.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\n({ storageView })", {
    ...integration, ...page, URL, Intl, JSON, Map, Set, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, locale: "en", t: en => en, icon: () => page.el("svg"),
    async request(method) { asked.push(method); return new Promise(() => {}); } });
  const view = storageView();
  page.document.dispatchEvent(new Event("visibilitychange"));
  await tick();
  assert.deepEqual([asked, failed], [[], []]);
  view.dispose();
});

// Catches settings that show a backup on the storage host as if OneDrive had it.
test("storage settings tell the storage host's point from the one in OneDrive", () => {
  const page = fakePage();
  const { settings } = runInNewContext(source("client/view/storage.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\n({ settings })", {
    ...integration, ...page, URL, Intl, JSON, Map, Set, Date, setTimeout, clearTimeout, locale: "en", t: en => en, icon: () => page.el("svg"), size: String, Option: function (text, value) { return Object.assign(page.el("option", "", text), { value }); } });
  const text = points => settings({ hostId: "home", hostName: "Home", roots: [], spaces: [], defaults: { storageHostId: "home", storageRootId: "spaces" },
    backup: { hosts: [], snapshotAt: 1, points } }, { canManageStorage: true, spaces: [], spaceId: "personal" }, () => {}, () => {}, () => {}).textContent;
  const at = Date.parse("2026-12-30T12:00:00Z"), shown = new Date(at).toLocaleString("en");
  assert.ok(text({ at, missing: 0, cloud: { at: null, missing: 3 } }).includes(`From the storage host${shown}From OneDrive aloneNever · Newest point still incomplete: 3`));
  assert.ok(text({ at, missing: 2, cloud: { at, missing: 0 } }).includes(`From the storage host${shown} · Files missing: 2From OneDrive alone${shown}`));
  assert.ok(!text({ at, missing: 0 }).includes("OneDrive"));
  assert.ok(!text(undefined).includes("restored in full"));
});

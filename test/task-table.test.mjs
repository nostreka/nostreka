// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { clearReplyDrafts, getReplyDraft, setReplyDraft } from "../client/view/task-drafts.js";

function node(tag) {
  const names = new Set();
  return { tag, children: [], style: {}, dataset: {}, classList: { toggle: (name, on) => { on ? names.add(name) : names.delete(name); }, add: name => names.add(name), contains: name => names.has(name) },
    prepend(...items) { for (const item of items.reverse()) this.insertBefore(item, this.children[0]); },
    insertBefore(item, before) {
      if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
      item.parentNode = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, item);
    },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, fn) { this["on" + type] = fn; },
    click() { if (!this.disabled) return this.onclick(); },
    focus() { document.activeElement = this; },
    closest() { return null; },
    append(...items) { for (const item of items) this.insertBefore(typeof item === "object" ? item : { data: String(item) }); },
    replaceChildren(...items) {
      for (const child of this.children) child.parentNode = undefined;
      this.children = [];
      this.append(...items);
    },
    get lastChild() { return this.children.at(-1); },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(selector.split(",").some(part => part[0] === "." ? child.className?.split(" ").includes(part.slice(1)) : part === child.tag) ? [child] : []), ...child.querySelectorAll?.(selector) ?? [],
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  };
}

globalThis.document = { documentElement: { dataset: { locale: "en" } }, createElement: node, createElementNS: (_, tag) => node(tag) };
globalThis.window = new EventTarget();
globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
// The page is bundled, so its imports leave out the extension of a TypeScript file.
registerHooks({ resolve: (name, context, next) => next(name.endsWith("/pendingUserInput") ? name + ".ts" : name, context) });
const { spaceQueue } = await import("../client/view/space-queue.js");
const { taskBoard, taskWork } = await import("../client/view/task-board.js");
const button = (parent, label) => parent.querySelectorAll("button").find(b => b.children.some(child => child.data === label));
const projects = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }];
const task = (ref, day, extra = {}) => ({ uid: ref, ref, project: "p1", title: ref, stage: "ready", updatedAt: `2026-01-0${day}T08:00:00Z`, ...extra });

function boardFor(tasks) {
  const list = node("div");
  let displayed, opened;
  const keyed = build => ({ list, sync(items) {
    displayed = items.map(item => item.task.ref);
    list.replaceChildren(...items.map(build));
  } });
  const board = taskBoard({ keyed, openTask: row => { opened = row; }, place: { tasks, projects } });
  return { ...board, list, displayed: () => displayed, opened: () => opened };
}

test("home filters replace the current search and scope by project ID, stage and tab", async () => {
  const tasks = [task("old", 1, { stage: "done" }), task("first", 2), task("other", 3, { project: "p2" }), task("ask", 4, { stage: "decide" })];
  const board = boardFor(tasks);
  const search = board.node.querySelector("input");
  search.value = "#other";
  search.oninput();
  assert.deepEqual(board.displayed(), ["other"]);
  board.filter({ project: "p1", stage: "decide" });
  assert.equal(search.value, "");
  assert.deepEqual(board.displayed(), ["ask"]);
  await board.list.querySelectorAll("button").find(b => b.className === "ticket-open").click();
  assert.equal(board.opened(), tasks[3]);
  board.filter({ tab: "done" });
  assert.deepEqual(board.displayed(), ["old"]);
  board.filter({ project: "p1", tab: "all" });
  assert.deepEqual(board.displayed(), ["ask", "first", "old"]);
  const change = board.node.querySelectorAll("button").find(b => b.ariaLabel?.startsWith("Sort by Updated"));
  await change.click();
  assert.deepEqual(board.displayed(), ["old", "first", "ask"]);
});

test("the caretaker shortcut limits closed tasks to the current day until the filter is cleared", async () => {
  const board = boardFor([task("old", 1, { stage: "done", closedAt: "2001-01-01" }),
    task("today", 2, { stage: "done", closedAt: new Date().toISOString() })]);
  board.filter({ tab: "done", today: true });
  assert.deepEqual(board.displayed(), ["today"]);
  await button(board.node, "Clear").click();
  assert.deepEqual(board.displayed(), ["today", "old"]);
});

// A queue on a page whose requests this test answers. The clock stands still until the test moves it.
function queueFor(t, rows, more = {}) {
  const bar = node("aside"), sent = [], held = [];
  let now = 1000, refuse;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  document.querySelector = () => bar;
  const serve = ({ detail }) => {
    const { requestId, method, params } = JSON.parse(detail).message;
    if (method === "holdAnswer") held.push(params.answer);
    else sent.push(params);
    const value = { ...rows.find(row => row.ref === params.ref), stage: params.action === "accept" ? "done" : "answered", asked: undefined, text: params.text };
    const error = method !== "holdAnswer" && refuse;
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: error ? { requestId, error } : { requestId, value } } }));
  };
  window.addEventListener("WebChannelMessageToChrome", serve);
  const queue = spaceQueue({ refresh: async () => {}, changed(result) {
    rows = rows.map(row => row.ref === result.ref ? result : row);
    queue.update(rows, projects, more.asked);
  } });
  t.after(() => {
    window.removeEventListener("WebChannelMessageToChrome", serve);
    delete document.querySelector;
    clearReplyDrafts();
  });
  queue.node.isConnected = true;
  queue.update(rows, projects, more.asked);
  const all = selector => queue.node.querySelectorAll(selector);
  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  return { queue, bar, sent, held, settle, all, refuse: error => { refuse = error; }, set: next => { rows = next; queue.update(rows, projects, more.asked); },
    input: () => all("textarea")[0], title: () => all("button").find(b => b.className === "queue-title").children[0].children[0].data,
    choices: () => all("button").filter(b => b.className === "reply-choice"),
    // Long enough for the person to have read the question.
    read: () => { now += 1000; }, press: b => { now += 1000; return b.click(); },
    async pass(ms) { t.mock.timers.tick(ms); await settle(); } };
}
const type = (input, value) => { input.value = value; input.oninput(); };

test("decisions and acceptance share the editor, without carrying a draft to a new question", async t => {
  const first = task("queue", 1, { stage: "decide", asked: "original" });
  const take = task("take", 2, { stage: "accept", asked: "check" });
  const other = task("next", 2, { stage: "decide", asked: "next" });
  const page = queueFor(t, [first, other, take]), { queue, input } = page;
  const tab = label => page.all("button").find(b => b.children[0]?.children?.[0]?.data === label);
  type(input(), "My reply");
  const kept = input();
  page.set(structuredClone([first, other, take]).reverse());
  assert.equal(input(), kept);
  assert.equal(page.all("button").find(b => b.className === "queue-select").title, first.title);
  await tab("To accept").click();
  assert.equal(input().value, "");
  type(input(), "Needs work");
  assert.equal(button(queue.node, "Accept").disabled, true);
  await tab("Decisions").click();
  assert.equal(input().value, "My reply");
  await button(queue.node, "Later").click();
  assert.equal(input().value, "");
  await button(page.bar, "Undo").click();
  assert.equal(input().value, "My reply");
  page.set([{ ...first, asked: "new" }, other, take]);
  assert.equal(input().value, "");
  assert.equal(getReplyDraft(first), "My reply");
  type(input(), "New reply");
  await page.press(button(queue.node, "Send"));
  await page.pass(8000);
  assert.deepEqual(page.sent, [{ ref: "queue", project: "p1", asked: "new", action: "answer", text: "New reply" }]);
  assert.equal(input().value, "");
  await tab("To accept").click();
  assert.equal(input().value, "Needs work");
  queue.update([], []);
  assert.equal(queue.node.hidden, true);
});

// Catches an answer that leaves before it can be taken back, one that never leaves, a double click that answers the next
// question too, and an answer lost because sending it failed.
test("one click answers, and Undo takes it back until it is out", async t => {
  const options = [{ label: "Yes, now", hint: "The tab closes." }, { label: "Later" }];
  const page = queueFor(t, [task("a", 1, { stage: "decide", asked: "a", options }), task("b", 2, { stage: "decide", asked: "b", options }), task("c", 3, { stage: "decide", asked: "c" })]);
  const undo = () => page.all("button").find(b => b.children.some(child => child.data === "Undo"));
  await page.press(page.choices()[0]);
  assert.deepEqual([page.sent.length, page.title()], [0, "b"]);
  assert.deepEqual(page.held.at(-1), { method: "answerTask", params: { project: "p1", ref: "a", asked: "a", action: "answer", text: "Yes, now" } });
  // The second click of a double click lands on the next question.
  await page.choices()[0].click();
  assert.equal(page.title(), "b");
  await undo().click();
  assert.deepEqual([page.title(), page.held.at(-1)], ["a", null]);
  await page.pass(9000);
  assert.equal(page.sent.length, 0);
  await page.press(page.choices()[0]);
  type(page.input(), "But not at night.");
  await page.press(page.choices()[1]);
  await page.settle();
  // The next answer does not wait for the one before it to run out.
  assert.deepEqual(page.sent.map(row => [row.ref, row.text]), [["a", "Yes, now"]]);
  assert.equal(page.title(), "c");
  page.refuse({ status: 503, message: "Offline" });
  await page.pass(8000);
  assert.deepEqual([page.sent.length, page.title(), page.input().value], [2, "b", "But not at night."]);
  assert.equal(page.sent[1].text, "Later\nBut not at night.");
  page.refuse();
  await page.press(page.choices()[1]);
  await page.queue.flush();
  assert.equal(page.title(), "c");
  // Without answers to choose from the person can still agree in one click.
  page.read();
  await button(page.queue.node, "I agree with the recommendation").click();
  await page.queue.flush();
  assert.deepEqual([page.sent.at(-1).ref, page.sent.at(-1).text], ["c", "I agree with your recommendation."]);
});

// Catches an answer that goes out by itself while the person sees no way to take it back.
test("Undo stays in reach beside a draft, over the list and in a folded queue", async t => {
  const page = queueFor(t, ["a", "b"].map((ref, i) => task(ref, i + 1, { stage: "decide", asked: ref, options: [{ label: "Yes" }, { label: "No" }] })));
  const undo = () => {
    const found = page.all("button").find(b => b.children.some(child => child.data === "Undo"));
    for (let at = found; at; at = at.parentNode) if (at.hidden || (at.className === "queue-question" && page.all(".queue-split")[0].classList.contains("show-list"))) return;
    return found;
  };
  await page.all("button").find(b => b.ariaLabel === "Next task").click();
  type(page.input(), "Draft of b");
  await page.all("button").find(b => b.ariaLabel === "Previous task").click();
  await page.press(page.choices()[0]);
  assert.deepEqual([page.title(), page.input().value, !!undo()], ["b", "Draft of b", true]);
  await button(page.queue.node, "Task list").click();
  assert.ok(undo());
  await button(page.queue.node, "Back to task").click();
  assert.ok(undo());
  const fold = page.all("button").find(b => b.className === "queue-fold");
  await fold.click();
  assert.ok(undo());
  await undo().click();
  assert.deepEqual([page.title(), page.sent.length], ["a", 0]);
  await page.pass(9000);
  assert.equal(page.sent.length, 0);
  await page.all("button").find(b => b.ariaLabel === "Next task").click();
  assert.equal(page.input().value, "Draft of b");
});

// Catches an answer in words of ours instead of the exact value the agent offered, and one sent with a question left open.
test("a thread gets the exact answers to its questions", async t => {
  const message = value => ({ method: "answerThread", params: { answers: value } });
  const ask = (ref, questions) => ({ uid: ref, ref, thread: true, stage: "decide", title: ref, asked: ref, questions, message });
  const page = queueFor(t, [], { asked: [
    ask("one", [{ id: "q", question: "Which?", options: [{ label: "The list (Recommended)" }, { label: "Tiles", value: "tiles" }] }]),
    ask("note", [{ id: "q", question: "Which?", options: [{ label: "The list (Recommended)" }] }]),
    ask("many", [{ id: "a", question: "Which?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }, { id: "b", question: "Why?", options: [] }]),
  ] });
  await page.press(page.choices()[0]);
  await page.queue.flush();
  type(page.input(), "Not on the phone.");
  await page.press(button(page.queue.node, "The list") ?? page.all("button").find(b => b.className === "primary"));
  await page.queue.flush();
  assert.deepEqual(page.sent.map(row => row.answers), [{ q: "The list (Recommended)" }, { q: "The list\nNot on the phone." }]);
  const send = () => page.all("button").find(b => b.children.some(child => child.data === "Send"));
  const boxes = page.all("input");
  boxes[1].checked = true;
  boxes[1].onchange();
  assert.equal(send().hidden, true);
  type(page.all("textarea").at(-1), "It fits.");
  assert.equal(send().hidden, false);
  await page.press(send());
  await page.queue.flush();
  assert.deepEqual(page.sent.at(-1).answers, { a: ["B"], b: "It fits." });
});

test("trees sort by the latest change in a branch and search exposes a folded match", async () => {
  const board = boardFor([task("plan", 1), task("unrelated", 3), task("child", 4, { parent: "plan" }), task("sibling", 2, { parent: "plan" })]);
  await button(board.node, "Tree").click();
  assert.deepEqual(board.displayed(), ["plan", "child", "sibling", "unrelated"]);
  await board.list.querySelectorAll("button").find(b => b.ariaExpanded === "true").click();
  assert.deepEqual(board.displayed(), ["plan", "unrelated"]);
  const search = board.node.querySelector("input");
  search.value = "#child";
  search.oninput();
  assert.deepEqual(board.displayed(), ["plan", "child"]);
});

// Every look at the clock is a second later, so nobody waits for a question to settle.
const hurry = t => { let now = 0; t.mock.method(performance, "now", () => now += 1000); };
test("feedback on a changed result stays readable and cannot be sent as an answer to the new result", async t => {
  hurry(t);
  const first = task("result", 1, { stage: "accept", asked: "original" });
  const next = { ...first, asked: "replacement" };
  const work = taskWork({ ...first }, { changed() {}, reread: async () => next });
  const input = work.querySelector("textarea");
  assert.equal(input.value, "");
  assert.equal(button(work, "Accept").disabled, false);
  input.value = "Needs another change";
  input.oninput();
  assert.equal(getReplyDraft(first), input.value);
  assert.equal(button(work, "Accept").disabled, true);
  let sent;
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    sent = JSON.parse(detail).message;
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka",
      message: { requestId: sent.requestId, error: "changed", status: 409 } } }));
  }, { once: true });
  await button(work, "Send back").click();
  assert.equal(sent.params.asked, first.asked);
  assert.equal(sent.params.text, input.value);
  const [fresh, previous] = work.querySelectorAll("textarea");
  assert.equal(fresh.value, "");
  assert.equal(button(work, "Send back").hidden, true);
  assert.equal(previous.value, input.value);
  assert.equal(previous.readOnly, true);
});

test("a late success never clears a newer shared draft", async t => {
  hurry(t);
  const question = task("question", 1, { stage: "decide", asked: "decision" });
  setReplyDraft(question, "First response");
  const work = taskWork({ ...question }, { changed() {} });
  assert.equal(work.querySelector("textarea").value, "First response");
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    const { requestId } = JSON.parse(detail).message;
    setReplyDraft(question, "Newer response");
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka",
      message: { requestId, value: { ...question, stage: "answered" } } } }));
  }, { once: true });
  await button(work, "Send").click();
  assert.equal(getReplyDraft(question), "Newer response");
  assert.equal(work.querySelector("textarea"), undefined);
});

test("a reply queued behind a setting change stays with the original question", async t => {
  hurry(t);
  const first = task("queued", 1, { stage: "decide", asked: "original" });
  const work = taskWork({ ...first }, { changed() {} });
  const input = work.querySelector("textarea");
  input.value = "For the first question";
  input.oninput();
  const calls = [];
  const receive = ({ detail }) => {
    const { method, requestId } = JSON.parse(detail).message;
    calls.push(method);
    const value = { tasks: [{ ...first, watch: true, asked: "replacement" }], failed: [] };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  };
  window.addEventListener("WebChannelMessageToChrome", receive);
  t.after(() => window.removeEventListener("WebChannelMessageToChrome", receive));
  await Promise.all([button(work, "Watch").click(), button(work, "Send").click()]);
  assert.deepEqual(calls, ["changeTasks"]);
  assert.equal(getReplyDraft(first), input.value);
  assert.equal(work.querySelector("textarea").value, "");
});

test("select all and bulk edit stay within the currently visible tasks", async () => {
  const board = boardFor([task("one", 1), task("two", 2), task("closed", 3, { stage: "done" })]);
  const all = board.node.querySelectorAll("input").find(field => field.ariaLabel === "Select all shown tasks");
  all.checked = true;
  all.onchange();
  const picked = () => board.list.querySelectorAll("input").filter(input => input.checked).length;
  assert.equal(picked(), 2);
  const search = board.node.querySelector("input");
  search.value = "#one";
  search.oninput();
  assert.equal(picked(), 1);
  search.value = "";
  search.oninput();
  assert.equal(picked(), 1);
  assert.equal(all.indeterminate, true);
  board.filter({ tab: "all" });
  assert.equal(picked(), 0);
  assert.equal(all.indeterminate, false);
});

const trustText = "You handle it. I trust you to decide and see this through.";
test("handing over a decision sends a note and trust together, including after Undo", async t => {
  const item = task("trust", 1, { stage: "decide", asked: "original" });
  const page = queueFor(t, [item]);
  const handOver = () => page.press(button(page.queue.node, "You handle it"));
  type(page.input(), "Keep the old one.");
  await handOver();
  await page.pass(7999);
  assert.equal(page.sent.length, 0);
  await button(page.queue.node, "Undo").click();
  assert.equal(page.input().value, "Keep the old one.");
  await handOver();
  await page.pass(8000);
  assert.deepEqual(page.sent, [{ project: "p1", ref: "trust", asked: "original", action: "answer", involve: "trust", text: trustText + "\nKeep the old one." }]);
});

test("threads get words for every question, never a choice or consent", async t => {
  const item = { uid: "thread", ref: "t", thread: true, stage: "decide", title: "Test", asked: "1",
    message: answers => ({ method: "answerThread", params: { answers } }) };
  const first = { id: "a", question: "Which?", options: [{ label: "One" }] };
  const page = queueFor(t, [], { asked: [{ ...item, questions: [first, { id: "b", question: "Why?", options: [] }] },
    { ...item, asked: "2", questions: [{ ...first, allowCustomAnswer: false }] }, { ...item, asked: "3", need: "Sign in" }] });
  type(page.input(), "Keep it simple.");
  await page.press(button(page.queue.node, "You handle it"));
  await page.pass(8000);
  assert.deepEqual(page.sent, [{ answers: { a: trustText + "\nKeep it simple.", b: trustText } }]);
  assert.equal(button(page.queue.node, "You handle it"), undefined);
  await button(page.queue.node, "Later").click();
  assert.equal(button(page.queue.node, "You handle it"), undefined);
});

test("the task card can undo a handover and still sends the words to an older home", async t => {
  const page = queueFor(t, []);
  const work = taskWork(task("card", 2, { stage: "decide", asked: "original" }), { changed() {} });
  const handOver = () => page.press(button(work, "You handle it"));
  assert.equal(work.querySelectorAll("input").filter(input => input.type === "radio").length, 4);
  type(work.querySelector("textarea"), "By Friday.");
  const first = handOver();
  await page.settle();
  await page.pass(7999);
  await button(work, "Undo").click();
  await first;
  assert.equal(page.held.at(-1), null);
  assert.equal(page.sent.length, 0);
  const second = handOver();
  await page.settle();
  await page.pass(8000);
  await second;
  assert.deepEqual(page.sent, [{ project: "p1", ref: "card", asked: "original", action: "answer", involve: "trust", text: trustText + "\nBy Friday." }]);
});

test("the person can give and take back trust without answering a pending question", async t => {
  const item = task("setting", 1, { stage: "decide", asked: "original", canTrust: true });
  const work = taskWork({ ...item }, { changed() {} });
  const editor = work.querySelector("textarea");
  const calls = [];
  const receive = ({ detail }) => {
    const { requestId, method, params } = JSON.parse(detail).message;
    const { involve } = params.changes[0].set;
    calls.push([method, involve]);
    const value = { tasks: [{ ...item, ...(involve === "trust" && { trust: true }) }], failed: [] };
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  };
  window.addEventListener("WebChannelMessageToChrome", receive);
  t.after(() => window.removeEventListener("WebChannelMessageToChrome", receive));
  const option = name => work.querySelectorAll("strong").find(label => label.children[0].data === name).parentNode.parentNode.children[0];
  await option("You handle it").onchange();
  assert.equal(option("You handle it").checked, true);
  await option("When it’s done").onchange();
  assert.equal(option("You handle it").checked, false);
  assert.equal(work.querySelector("textarea"), editor);
  assert.deepEqual(calls, [["changeTasks", "trust"], ["changeTasks", "report"]]);
});

test("leaving sends the card answer synchronously and the queue never loses its earlier answer", async t => {
  const page = queueFor(t, [task("first", 1, { stage: "decide", asked: "a" })]);
  await page.press(button(page.queue.node, "You handle it"));
  const work = taskWork(task("second", 2, { stage: "decide", asked: "b" }), { changed() {}, replies: page.queue.replies });
  const click = page.press(button(work, "You handle it"));
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.ref), ["first"]);
  assert.equal(page.held.at(-1).params.ref, "second");
  // flushDraft calls this just before closing the old web view, without awaiting it.
  void page.queue.flush();
  assert.deepEqual(page.sent.map(row => row.ref), ["first", "second"]);
  window.dispatchEvent(new Event("pagehide"));
  await page.pass(8000);
  await click;
  assert.equal(page.sent.length, 2);
});

test("a case consultation links to the owner separately from the worker", async t => {
  const { details } = await import("../client/view/project.js");
  const item = task("case", 1, { stage: "waiting", consulting: true, caseOwner: "owner", threadIds: ["worker"] });
  const calls = [];
  const receive = ({ detail }) => {
    const { method, requestId, params } = JSON.parse(detail).message;
    calls.push([method, params]);
    const value = method === "projectTasks" ? item : method === "taskThreads" ?
      params.ids.map(threadId => ({ threadId, title: threadId, environmentId: "pc" })) : {};
    window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  };
  window.addEventListener("WebChannelMessageToChrome", receive);
  t.after(() => window.removeEventListener("WebChannelMessageToChrome", receive));
  const before = document;
  globalThis.document = { ...before, querySelector() {}, body: node("body"), createElement: tag => Object.assign(node(tag), { showModal() {} }) };
  t.after(() => { globalThis.document = before; });
  const box = await details(item, () => true, () => {}, {});
  assert.equal(box.querySelector(".task-stage").children.at(-1).data, "Waiting for case owner");
  const links = box.querySelectorAll(".task-thread");
  assert.deepEqual(links.map(link => link.querySelector("span").children[0].data), ["worker", "Case owner: owner"]);
  await links[1].click();
  assert.equal(calls.at(-1)[0], "openTaskThread");
  assert.equal(calls.at(-1)[1].threadId, "owner");
});

test("an inherited pause cannot be lifted on the child or in a bulk edit", async () => {
  const { changesFor } = await import("../client/view/task-list.js");
  const child = task("child", 1, { stage: "paused", paused: true, inheritedPause: true });
  const parent = task("parent", 1, { stage: "paused", paused: true });
  const flags = item => taskWork(item, { changed() {} }).querySelectorAll("input").filter(input => input.type === "checkbox");
  assert.equal(flags(child).length, flags(parent).length - 1);
  const { changes, undo } = changesFor([child, parent], { paused: false, deep: true });
  assert.deepEqual(changes.map(row => row.set), [{ deep: true }, { paused: false, deep: true }]);
  assert.deepEqual(undo.map(row => row.set), [{ deep: false }, { paused: true, deep: false }]);
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as integration from "../client/view/integration.js";
import * as projectList from "../client/view/project-list.js";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

function fakePage() {
  const document = Object.assign(new EventTarget(), { hidden: false });
  class Node extends EventTarget {
    constructor(tag) {
      super();
      Object.assign(this, { tag, children: [], parentNode: null, dataset: {}, className: "", hidden: false, value: "", scrollTop: 0, attributes: {} });
      this.classList = { add: name => { this.className += " " + name; }, remove() {}, toggle: () => {} };
      this.style = { setProperty() {} };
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
    getAttribute(name) { return this.attributes[name] ?? null; }
    matches(selector) {
      if (selector === "[data-key]") return this.dataset.key !== undefined;
      return selector.startsWith(".") ? this.className.split(/\s+/).includes(selector.slice(1)) : this.tag === selector;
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
      if (this.disabled) return;
      this.focus();
      const event = Object.assign(new Event("click"), {});
      Object.defineProperty(event, "target", { value: this });
      for (let node = this; node; node = node.parentNode) node.dispatchEvent(Object.assign(new Event("click"), { from: this }));
      document.dispatchEvent(event);
      return this.onclick?.(event);
    }
  }
  document.body = new Node("body");
  document.activeElement = document.body;
  document.createElement = tag => new Node(tag);
  const el = (tag, className = "", ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter(c => c != null && c !== false));
    return node;
  };
  const failures = [], notices = [];
  const run = async (b, action) => {
    b.disabled = true;
    try { return await action(); } catch (error) { failures.push(error.message); } finally { b.disabled = false; }
  };
  const button = (label, action, className = "") => {
    const b = el("button", className, label);
    b.type = "button";
    b.addEventListener("click", () => void run(b, action));
    return b;
  };
  const tool = (label, symbol, action) => Object.assign(button("", action, "tool"), { title: label, ariaLabel: label });
  const notice = message => { if (message) notices.push(message); };
  return { document, Node, el, button, tool, run, notice, notices, failures };
}

const spaces = [
  { id: "home", name: "Home" },
  { id: "plan", parentId: "home", name: "plan", kataProject: "plan" },
  { id: "solo", name: "Solo" },
  { id: "secret", name: "Secret", visibleToOthers: false },
];

function openHarness(answers = {}) {
  const page = fakePage();
  const { document, el } = page;
  const asked = [], boxes = [];
  const replies = {
    spaceTasks: () => ({ projects: [], partial: false }),
    spaceDocuments: () => ({ documents: [] }),
    caretaker: () => ({ mode: "off", work: [] }),
    peekThreads: () => [],
    ...answers,
  };
  const sandbox = {
    ...integration, ...page, document, window: new EventTarget(), Intl, JSON, Map, Set, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    Option: class { constructor(label, value) { return Object.assign(el("option", "", label), { value }); } },
    locale: "en", noConfirmation: () => "No confirmation", t: en => en, icon: () => el("svg"),
    date: iso => iso ? "Dec 28, 14:32" : "",
    flash: msg => page.notice(msg),
    reset() {}, report: error => page.failures.push(error.message),
    submitOnEnter: event => event.key === "Enter",
    storageView: () => ({ bar: el("div", "storage-bar"), refresh() {}, update() {}, dispose() {} }),
    spaceFiles: () => ({ load() {}, close() {}, dispose() {} }),
    stageMark: ({ stage }) => el("span", "", stage),
    deliveryGrants: () => ({ node: el("div"), load() {}, reset() {} }),
    clearReplyDrafts() {},
    forgetFilePlaces() {},
    unseenSpaces: () => [],
    spaceQueue: () => ({ node: Object.assign(el("section"), { hidden: true }), reset() {}, flush() {}, update() {} }),
    ...projectList, dialog: () => el("dialog"), projectHome: () => ({ ...Object.fromEntries(["state", "empty", "decisions", "documents", "closed"].map(name => [name, Object.assign(el("section"), { hidden: true })])), reset() {}, load() {}, update() {}, threads() {}, tasks() {} }),
    spaceLines: () => ({ node: el("section"), on: () => false, reset() {}, update() {}, load() {} }),
    spaceDelivery: () => ({ summary: el("div"), prs: el("div"), releases: el("div"), reset() {}, update() {} }),
    currentSpace: state => state.spaces.find(s => s.id === state.spaceId),
    tellPlace() {},
    async details({ ref, project }, current) {
      await tick();
      if (!current()) return;
      const box = Object.assign(el("dialog", "", (project ? project + "#" : "#") + ref), {
        ariaLabel: ref, close() { this.closed = true; this.dispatchEvent(new Event("close")); },
      });
      boxes.push(box);
      return box;
    },
    async request(method, params) {
      asked.push([method, params]);
      if (!replies[method]) return undefined;
      return replies[method](params);
    },
  };
  sandbox.caretaker = runInNewContext(
    source("client/view/caretaker.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\ncaretaker",
    { ...sandbox },
  );
  const forms = [];
  sandbox.createTask = (...args) => {
    const form = { args, open: true, close() { this.open = false; } };
    forms.push(form);
    return form;
  };
  sandbox.spaceReports = runInNewContext(
    source("client/view/space-reports.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\nspaceReports",
    { ...sandbox },
  );
  const view = runInNewContext(
    source("client/view/space-page.js").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\n({ spacePage, forgetSpacePages })",
    { ...sandbox },
  );
  const makeState = more => ({ mode: "space", spaceId: "home", accessRevision: 1, spaces, activeProjects: [], activity: { threads: [] }, ...more });
  function open(first) {
    const main = el("main");
    document.body.append(main);
    const shown = view.spacePage(main);
    shown.update(makeState(first));
    const find = (selector, text) => main.querySelectorAll(selector).find(node => node.textContent.includes(text));
    const reportsSection = () => main.querySelector(".space-reports");
    return { main, ...shown, find, reportsSection, set: more => shown.update(makeState(more)), close() { shown.dispose(); main.remove(); } };
  }
  return { ...page, open, asked, boxes, forms, forget: () => view.forgetSpacePages() };
}

test("collapsed by default without badges, lazy-loads on expand, and explains Caretaker Off & no-caretaker Spaces", async () => {
  const h = openHarness({
    frictionReports: () => ({ spaceId: "home", totalReports: 0, groups: [] }),
  });
  const page = h.open();
  await tick();
  // Collapsed by default and never polls frictionReports until expanded.
  assert.equal(h.asked.filter(([m]) => m === "frictionReports").length, 0);
  const toggle = page.reportsSection().querySelector(".report-fold");
  assert.equal(toggle.textContent, "Reports");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");

  // Expand: fetches once, shows Caretaker Off explanation and empty state.
  toggle.click();
  await tick();
  assert.equal(h.asked.filter(([m]) => m === "frictionReports").length, 1);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const text = page.reportsSection().textContent;
  assert.match(text, /The caretaker is off\. Ongoing conversations can still record observations\./);
  assert.match(text, /No reports yet\./);

  // Switch to active Space without projects ("solo"): caretaker is available and defaults to Off.
  page.set({ spaceId: "solo" });
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.match(page.reportsSection().textContent, /The caretaker is off\. Ongoing conversations can still record observations\./);

  // Switch to an archived Space ("old"): shows no-caretaker explanation.
  page.set({ spaceId: "old", spaces: [{ id: "home", name: "Home" }, { id: "solo", name: "Solo" }, { id: "old", name: "Old", archived: true }] });
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.match(page.reportsSection().textContent, /This Space has no caretaker to start work on them automatically\./);
  page.close();
});

test("shows two distinct problems in one file, independent occurrences (not seenCount), task flags, source links, and single-entry deletion", async () => {
  let groups = [
    {
      id: "grp-1",
      spaceId: "home",
      projectId: "plan",
      symptom: "Stale backup link",
      impact: "Agent had to search manually",
      location: "runbooks/backup.md",
      count: 2,
      totalSeen: 4,
      firstSeenAt: "2026-12-28T10:00:00Z",
      lastSeenAt: "2026-12-28T14:32:00Z",
      tasks: [{ uid: "01H00000000000000000000001", project: "plan", projectId: "plan", ref: "a1b2", title: "Fix backup docs", link: "nostreka://task/01H00000000000000000000001", stage: "paused", paused: true, onlyWithPerson: true }],
      entries: [
        {
          id: "fr-2",
          symptom: "Stale backup link",
          impact: "Second thread hit same dead link",
          location: "runbooks/backup.md",
          source: { kind: "thread", environmentId: "pc", threadId: "t-2", link: "t3-thread://v1/t-2" },
          task: { uid: "01H00000000000000000000001", project: "plan", projectId: "plan", ref: "a1b2", title: "Fix backup docs", link: "nostreka://task/01H00000000000000000000001", stage: "paused", paused: true, onlyWithPerson: true },
          seenCount: 3,
          createdAt: "2026-12-28T14:00:00Z",
          updatedAt: "2026-12-28T14:32:00Z",
        },
        {
          id: "fr-1",
          symptom: "Stale backup link",
          impact: "Agent had to search manually",
          location: "runbooks/backup.md",
          source: { kind: "tet", spaceId: "home", threadId: "tet-1" },
          task: null,
          seenCount: 1,
          createdAt: "2026-12-28T10:00:00Z",
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
    },
    {
      id: "grp-2",
      spaceId: "home",
      symptom: "Missing restore verification step",
      impact: "Restore could leave service broken",
      location: "runbooks/backup.md",
      count: 1,
      totalSeen: 1,
      firstSeenAt: "2026-12-28T12:00:00Z",
      lastSeenAt: "2026-12-28T12:00:00Z",
      tasks: [],
      entries: [
        {
          id: "fr-3",
          symptom: "Missing restore verification step",
          impact: "Restore could leave service broken",
          location: "runbooks/backup.md",
          source: { kind: "thread", environmentId: "pc", threadId: "t-3", link: "t3-thread://v1/t-3" },
          task: null,
          seenCount: 1,
          createdAt: "2026-12-28T12:00:00Z",
          updatedAt: "2026-12-28T12:00:00Z",
        },
      ],
    },
  ];

  const h = openHarness({
    frictionReports: params => {
      if (params?.remove) {
        groups = groups
          .map(g => {
            const entries = g.entries.filter(e => e.id !== params.remove);
            return entries.length ? { ...g, count: entries.length, entries } : null;
          })
          .filter(Boolean);
        return { removed: params.remove, spaceId: "home", totalReports: groups.reduce((s, g) => s + g.count, 0), groups };
      }
      return { spaceId: "home", totalReports: groups.reduce((s, g) => s + g.count, 0), groups };
    },
  });
  const page = h.open();
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();

  const items = page.reportsSection().querySelectorAll(".report-item");
  assert.equal(items.length, 2);
  // First group shows count 2 (independent occurrences), NOT totalSeen 4.
  assert.match(items[0].textContent, /Independent occurrences: 2/);
  assert.doesNotMatch(items[0].textContent, /Independent occurrences: 4/);
  assert.match(items[0].textContent, /plan#a1b2 Fix backup docs/);
  assert.match(items[0].textContent, /Paused/);
  assert.match(items[0].textContent, /Only with me/);
  // Second group is single-entry in the same file, with No visible task.
  assert.match(items[1].textContent, /Missing restore verification step/);
  assert.match(items[1].textContent, /Location: runbooks\/backup\.md/);
  assert.match(items[1].textContent, /No visible task/);

  // Open task from group 1 -> opens dialog in place.
  items[0].querySelector(".report-task-link").click();
  await tick();
  await tick();
  assert.equal(h.boxes.length, 1);
  assert.equal(h.boxes[0].textContent, "plan#a1b2");

  // Expand multi-entry group 1: see both entries (thread + Tet), differing impact only.
  items[0].querySelector(".report-group-toggle").click();
  await tick();
  const entries = page.reportsSection().querySelectorAll(".report-entry");
  assert.equal(entries.length, 2);
  assert.match(entries[0].textContent, /Second thread hit same dead link/);
  assert.match(entries[0].textContent, /Open thread/);
  assert.match(entries[1].textContent, /Open Tet conversation/);
  assert.match(entries[1].textContent, /No visible task/);

  // Open source links.
  entries[0].querySelector(".report-source-btn").click();
  entries[1].querySelector(".report-source-btn").click();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.asked.find(([m]) => m === "openTaskThread"))), ["openTaskThread", { environmentId: "pc", threadId: "t-2" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.asked.find(([m]) => m === "openTet"))), ["openTet", { spaceId: "home", threadId: "tet-1" }]);

  // Delete entry fr-2 via menu -> group 1 transitions cleanly to 1-entry view, group 2 intact.
  entries[0].querySelector(".report-menu-wrap").querySelector(".tool").click();
  await tick();
  const delBtn = page.reportsSection().querySelector(".report-delete-btn");
  assert.match(page.reportsSection().querySelector(".report-menu").textContent, /The conversation, task and other observations will be kept\./);
  delBtn.click();
  await tick();
  assert.ok(h.notices.includes("Observation deleted."));
  const after = page.reportsSection().querySelectorAll(".report-item");
  assert.equal(after.length, 2);
  assert.match(after[0].textContent, /Independent occurrences: 1/);
  assert.equal(after[0].querySelector(".report-group-toggle"), null);
  page.close();
});

test("a repair that agents made by themselves can be undone from its report", async () => {
  const task = (ref, stage) => ({ uid: ref, project: "plan", projectId: "plan", ref, title: "Task " + ref, stage, link: "nostreka://task/" + ref });
  let assessment = { id: "r1", verdict: "confirmed", conclusion: "Dead link", at: "2026-12-30T10:00:00Z", task: task("a1", "done"), undo: true };
  const list = () => ({ spaceId: "home", totalReports: 1, groups: [{ id: "g", spaceId: "home", symptom: "Dead link", impact: "Lost time", location: null, count: 1, totalSeen: 1,
    firstSeenAt: "2026-12-30T10:00:00Z", lastSeenAt: "2026-12-30T10:00:00Z", tasks: [], entries: [{ id: "fr-1", symptom: "Dead link", impact: "Lost time", location: null,
      source: { kind: "thread", environmentId: "pc", threadId: "t", link: "" }, task: null, assessment, seenCount: 1, createdAt: "2026-12-30T10:00:00Z", updatedAt: "2026-12-30T10:00:00Z" }] }] });
  const h = openHarness({ frictionReports: ({ undo } = {}) => {
    if (undo) assessment = { ...assessment, task: undefined, undo: undefined, undone: task("b2", "ready") };
    return list();
  } });
  const page = h.open();
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  page.reportsSection().querySelector(".report-hand-over").click();
  await tick();
  assert.deepEqual({ ...h.asked.filter(([method]) => method === "frictionReports").at(-1)[1] }, { undo: "fr-1", task: "a1" });
  assert.match(page.reportsSection().textContent, /Still happens[^]*Undone.*plan#b2/);
  assert.equal(page.reportsSection().querySelector(".report-hand-over"), null);
  page.close();
});

test("delete error keeps entry visible with retry; 404 re-reads; older Tet 403 hides section; access/Space change clears all data immediately", async () => {
  let failDelete = true;
  let pendingRead;
  const h = openHarness({
    frictionReports: params => {
      if (params?.remove) {
        if (failDelete) throw Object.assign(new Error("boom"), { status: 500 });
        return { removed: params.remove, spaceId: "secret", totalReports: 0, groups: [] };
      }
      if (pendingRead) return pendingRead.promise;
      return {
        spaceId: "secret",
        totalReports: 1,
        groups: [{
          id: "grp-sec",
          spaceId: "secret",
          symptom: "Classified incident",
          impact: "Confidential impact",
          location: "private/notes.md",
          count: 1,
          totalSeen: 1,
          firstSeenAt: "2026-12-28T10:00:00Z",
          lastSeenAt: "2026-12-28T10:00:00Z",
          tasks: [],
          entries: [{ id: "fr-sec", symptom: "Classified incident", impact: "Confidential impact", location: "private/notes.md", source: { kind: "tet", spaceId: "secret" }, task: null, seenCount: 1, createdAt: "2026-12-28T10:00:00Z", updatedAt: "2026-12-28T10:00:00Z" }],
        }],
      };
    },
  });
  const page = h.open({ spaceId: "secret" });
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.match(page.reportsSection().textContent, /Classified incident/);

  // Failed delete keeps item visible and shows inline error + retry.
  page.reportsSection().querySelector(".report-menu-wrap").querySelector(".tool").click();
  await tick();
  page.reportsSection().querySelector(".report-delete-btn").click();
  await tick();
  assert.match(page.reportsSection().textContent, /Classified incident/);
  assert.match(page.reportsSection().textContent, /Couldn’t delete this observation\./);

  // Switch Space while another read is in flight: secret data is synchronously wiped and late response ignored.
  pendingRead = Promise.withResolvers();
  page.reportsSection().querySelector(".report-head").querySelector(".tool").click();
  page.set({ spaceId: "solo", accessRevision: 2 });
  assert.doesNotMatch(page.reportsSection().textContent, /Classified incident/);
  assert.equal(page.reportsSection().querySelector(".report-fold").getAttribute("aria-expanded"), "false");
  pendingRead.resolve({
    spaceId: "secret",
    totalReports: 1,
    groups: [{ id: "grp-late", spaceId: "secret", symptom: "Late leak", impact: "Should never show", location: null, count: 1, totalSeen: 1, firstSeenAt: "2026-12-28T10:00:00Z", lastSeenAt: "2026-12-28T10:00:00Z", tasks: [], entries: [{ id: "fr-late", symptom: "Late leak", impact: "Should never show", location: null, source: { kind: "tet", spaceId: "secret" }, task: null, seenCount: 1, createdAt: "2026-12-28T10:00:00Z", updatedAt: "2026-12-28T10:00:00Z" }] }],
  });
  await tick();
  assert.doesNotMatch(page.reportsSection().textContent, /Late leak/);
  page.close();

  // Older Tet home (403 on read): hides section cleanly without global page error.
  const older = openHarness({
    frictionReports: () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); },
  });
  const olderPage = older.open();
  await tick();
  olderPage.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.equal(olderPage.reportsSection().hidden, true);
  assert.equal(older.failures.length, 0);
  olderPage.close();

  // Older Tet home reached directly (400 "Unknown home request." on plain list read): hides section cleanly.
  const pre801 = openHarness({
    frictionReports: () => { throw Object.assign(new Error("Unknown home request."), { status: 400 }); },
  });
  const pre801Page = pre801.open();
  await tick();
  pre801Page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.equal(pre801Page.reportsSection().hidden, true);
  assert.equal(pre801.failures.length, 0);
  pre801Page.close();
});

test("in-flight read after delete does not resurrect deleted entry; failed delete during read clears Deleting… and shows retry; concurrent deletes do not resurrect each other", async () => {
  const makeEntry = (id, symptom) => ({
    id, symptom, impact: "Impact " + id, location: null,
    source: { kind: "tet", spaceId: "home" }, task: null, seenCount: 1,
    createdAt: "2026-12-28T10:00:00Z", updatedAt: "2026-12-28T10:00:00Z",
  });
  const makeGroup = (id, entries) => ({
    id, spaceId: "home", symptom: entries[0].symptom, impact: entries[0].impact, location: null,
    count: entries.length, totalSeen: entries.length,
    firstSeenAt: "2026-12-28T10:00:00Z", lastSeenAt: "2026-12-28T10:00:00Z",
    tasks: [], entries,
  });

  // Order 1: a read is in flight, delete finishes first, then the stale read resolves -> deleted entry stays gone.
  let staleRead;
  let readNum = 0;
  const h1 = openHarness({
    frictionReports: params => {
      if (params?.remove) return { removed: params.remove, spaceId: "home", totalReports: 0, groups: [] };
      readNum++;
      if (readNum === 1) return { spaceId: "home", totalReports: 1, groups: [makeGroup("g1", [makeEntry("fr-1", "Stale ghost")])] };
      staleRead = Promise.withResolvers();
      return staleRead.promise;
    },
  });
  const p1 = h1.open();
  await tick();
  p1.reportsSection().querySelector(".report-fold").click();
  await tick();
  // Start a refresh (in-flight read), then delete fr-1 before the read returns.
  p1.reportsSection().querySelector(".report-head").querySelector(".tool").click();
  p1.reportsSection().querySelector(".report-menu-wrap").querySelector(".tool").click();
  p1.reportsSection().querySelector(".report-delete-btn").click();
  await tick();
  assert.match(p1.reportsSection().textContent, /No reports yet\./);
  // Stale read from before the delete now resolves: must NOT bring fr-1 back.
  staleRead.resolve({ spaceId: "home", totalReports: 1, groups: [makeGroup("g1", [makeEntry("fr-1", "Stale ghost")])] });
  await tick();
  assert.match(p1.reportsSection().textContent, /No reports yet\./);
  assert.doesNotMatch(p1.reportsSection().textContent, /Stale ghost/);
  p1.close();

  // Order 2: a refresh starts while delete is in flight, then delete fails with 500 -> must NOT hang on "Deleting…".
  const pendingDel = Promise.withResolvers();
  const h2 = openHarness({
    frictionReports: params => {
      if (params?.remove) return pendingDel.promise;
      return { spaceId: "home", totalReports: 1, groups: [makeGroup("g1", [makeEntry("fr-1", "Keep visible")])] };
    },
  });
  const p2 = h2.open();
  await tick();
  p2.reportsSection().querySelector(".report-fold").click();
  await tick();
  p2.reportsSection().querySelector(".report-menu-wrap").querySelector(".tool").click();
  p2.reportsSection().querySelector(".report-delete-btn").click();
  await tick();
  assert.match(p2.reportsSection().textContent, /Deleting…/);
  // Trigger refresh while delete is still in flight.
  p2.reportsSection().querySelector(".report-head").querySelector(".tool").click();
  await tick();
  // Now delete fails with 500.
  pendingDel.reject(Object.assign(new Error("boom"), { status: 500 }));
  await tick();
  assert.doesNotMatch(p2.reportsSection().textContent, /Deleting…/);
  assert.match(p2.reportsSection().textContent, /Couldn’t delete this observation\./);
  assert.equal(p2.reportsSection().querySelector(".report-menu-wrap").querySelector(".tool").disabled, false);
  p2.close();

  // Order 3: two concurrent deletes finish out of order -> earlier answer must not resurrect the other deleted entry.
  const delA = Promise.withResolvers();
  const delB = Promise.withResolvers();
  const entryA = makeEntry("fr-a", "First issue");
  const entryB = makeEntry("fr-b", "Second issue");
  const h3 = openHarness({
    frictionReports: params => {
      if (params?.remove === "fr-a") return delA.promise;
      if (params?.remove === "fr-b") return delB.promise;
      return { spaceId: "home", totalReports: 2, groups: [makeGroup("ga", [entryA]), makeGroup("gb", [entryB])] };
    },
  });
  const p3 = h3.open();
  await tick();
  p3.reportsSection().querySelector(".report-fold").click();
  await tick();
  const items = p3.reportsSection().querySelectorAll(".report-item");
  items[0].querySelector(".report-menu-wrap").querySelector(".tool").click();
  p3.reportsSection().querySelector(".report-delete-btn").click();
  p3.reportsSection().querySelectorAll(".report-item")[1].querySelector(".report-menu-wrap").querySelector(".tool").click();
  p3.reportsSection().querySelector(".report-delete-btn").click();
  await tick();
  // Second delete finishes first (returns only entryA), then first delete finishes with stale snapshot still containing entryB.
  delB.resolve({ removed: "fr-b", spaceId: "home", totalReports: 1, groups: [makeGroup("ga", [entryA])] });
  await tick();
  delA.resolve({ removed: "fr-a", spaceId: "home", totalReports: 1, groups: [makeGroup("gb", [entryB])] });
  await tick();
  assert.match(p3.reportsSection().textContent, /No reports yet\./);
  assert.doesNotMatch(p3.reportsSection().textContent, /Second issue/);
  p3.close();
});

test("moving a project out of the open Space without changing accessRevision immediately clears stale reports and reloads", async () => {
  let reads = 0;
  const h = openHarness({
    frictionReports: () => {
      reads++;
      if (reads === 1) {
        return {
          spaceId: "home",
          totalReports: 1,
          groups: [{
            id: "grp-plan", spaceId: "home", projectId: "plan",
            symptom: "Plan-only issue", impact: "Should vanish when plan moves", location: null,
            count: 1, totalSeen: 1, firstSeenAt: "2026-12-28T10:00:00Z", lastSeenAt: "2026-12-28T10:00:00Z",
            tasks: [],
            entries: [{ id: "fr-plan", symptom: "Plan-only issue", impact: "Should vanish when plan moves", location: null, source: { kind: "tet", spaceId: "home" }, task: null, seenCount: 1, createdAt: "2026-12-28T10:00:00Z", updatedAt: "2026-12-28T10:00:00Z" }],
          }],
        };
      }
      return { spaceId: "home", totalReports: 0, groups: [] };
    },
  });
  const page = h.open();
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.match(page.reportsSection().textContent, /Plan-only issue/);

  // Move project `plan` to `solo` WITHOUT bumping `accessRevision`.
  const movedSpaces = spaces.map(s => s.id === "plan" ? { ...s, parentId: "solo" } : s);
  page.set({ spaces: movedSpaces });
  // Synchronously cleared before the new read resolves!
  assert.doesNotMatch(page.reportsSection().textContent, /Plan-only issue/);
  await tick();
  assert.equal(reads, 2);
  assert.match(page.reportsSection().textContent, /No reports yet\./);
  page.close();
});

test("homeGrant forwards both frictionReports read and remove to the Tet home over paired connections", async () => {
  const remoteSrc = source("shared/remote.mjs");
  const start = remoteSrc.indexOf("const homeMethods = new Set(");
  const end = remoteSrc.indexOf("export function channelTransport");
  const grantStart = remoteSrc.indexOf("export function homeGrant(");
  const grantEnd = remoteSrc.indexOf("\nexport ", grantStart + 1);
  const snippet = remoteSrc.slice(start, end) + "\n" + remoteSrc.slice(grantStart, grantEnd).replace(/^export /, "") + "\nhomeGrant";
  const homeGrant = runInNewContext(snippet, {
    Set, Object, JSON,
    spaceFileMethods: [], deliveredFileMethods: [],
    tetRequest: () => { throw new Error("unexpected"); },
    fail: (status, message) => { throw Object.assign(new Error(message), { status }); },
  });
  const seen = [];
  const grant = homeGrant({
    owner: "owner",
    homeEnvironmentId: "home",
    async request(payload) {
      seen.push(payload);
      return { status: 200, data: { value: { spaceId: payload.spaceId, groups: [], totalReports: 0, ...(payload.params?.remove && { removed: payload.params.remove }) } } };
    },
  });
  const readRes = await grant.request({ method: "frictionReports", spaceId: "home", params: {} });
  assert.equal(readRes.status, 200);
  const delRes = await grant.request({ method: "frictionReports", spaceId: "home", params: { remove: "fr-1" } });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.value.removed, "fr-1");
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [
    { method: "frictionReports", spaceId: "home", params: {} },
    { method: "frictionReports", spaceId: "home", params: { remove: "fr-1" } },
  ]);
});

test("All Spaces view lists Spaces without counters and opens chosen Space with reports expanded", async () => {
  const h = openHarness({
    frictionReports: () => ({ spaceId: "solo", totalReports: 0, groups: [] }),
  });
  const page = h.open({ all: true, spaceId: "home" });
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.equal(h.asked.filter(([m]) => m === "frictionReports").length, 0);
  const rows = page.reportsSection().querySelectorAll(".report-space-row");
  assert.deepEqual(rows.map(r => r.textContent), ["Home", "Solo", "Secret"]);
  rows[1].click();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.asked.find(([m]) => m === "openSpace"))), ["openSpace", { spaceId: "solo", show: { tab: "", reports: true } }]);
  page.close();
});

test("404 on delete re-reads from server (cross-client delete) and tasksUnavailable shows single list notice", async () => {
  let reads = 0;
  const h = openHarness({
    frictionReports: params => {
      if (params?.remove) throw Object.assign(new Error("Report not found."), { status: 404 });
      reads++;
      if (reads === 1) {
        return {
          spaceId: "home",
          totalReports: 1,
          tasksUnavailable: true,
          groups: [{
            id: "grp-x",
            spaceId: "home",
            symptom: "Already gone elsewhere",
            impact: "Deleted on phone",
            location: null,
            count: 1,
            totalSeen: 1,
            firstSeenAt: "2026-12-28T10:00:00Z",
            lastSeenAt: "2026-12-28T10:00:00Z",
            tasks: [],
            entries: [{ id: "fr-x", symptom: "Already gone elsewhere", impact: "Deleted on phone", location: null, source: { kind: "tet", spaceId: "home" }, task: null, seenCount: 1, createdAt: "2026-12-28T10:00:00Z", updatedAt: "2026-12-28T10:00:00Z" }],
          }],
        };
      }
      return { spaceId: "home", totalReports: 0, groups: [] };
    },
  });
  const page = h.open();
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.match(page.reportsSection().textContent, /Couldn’t load linked tasks\./);
  assert.doesNotMatch(page.reportsSection().textContent, /No visible task/);

  page.reportsSection().querySelector(".report-menu-wrap").querySelector(".tool").click();
  await tick();
  page.reportsSection().querySelector(".report-delete-btn").click();
  await tick();
  await tick();
  assert.equal(page.reportsSection().hidden, false);
  assert.match(page.reportsSection().textContent, /No reports yet\./);
  assert.equal(reads, 2);
  page.close();
});

test("project page shows reports, uses parent Space caretaker mode, and formats task ref without redundant project prefix", async () => {
  const h = openHarness({
    projectTasks: () => ({ open: 0, inProgress: [], ready: [], closed: [], truncated: false }),
    spaceFilesList: () => ({ entries: [] }),
    caretaker: params => {
      assert.equal(params?.spaceId, "home");
      return { mode: "off", work: [] };
    },
    frictionReports: () => ({
      spaceId: "plan",
      totalReports: 1,
      groups: [{
        id: "grp-p",
        spaceId: "home",
        projectId: "plan",
        symptom: "Broken doc link",
        impact: "Wrong runbook",
        location: "docs/deploy.md",
        count: 1,
        totalSeen: 1,
        firstSeenAt: "2026-12-28T10:00:00Z",
        lastSeenAt: "2026-12-28T10:00:00Z",
        tasks: [],
        entries: [{
          id: "fr-p",
          symptom: "Broken doc link",
          impact: "Wrong runbook",
          location: "docs/deploy.md",
          source: { kind: "thread", environmentId: "pc", threadId: "t-p", link: "t3-thread://v1/t-p" },
          task: { uid: "01H00000000000000000000002", project: "plan", projectId: "plan", ref: "b2c3", title: "Update deploy doc", link: "nostreka://task/01H00000000000000000000002", stage: "ready" },
          seenCount: 1,
          createdAt: "2026-12-28T10:00:00Z",
          updatedAt: "2026-12-28T10:00:00Z",
        }],
      }],
    }),
  });
  const page = h.open({ spaceId: "plan" });
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  const text = page.reportsSection().textContent;
  assert.match(text, /The caretaker is off\./);
  assert.match(text, /#b2c3 Update deploy doc/);
  assert.doesNotMatch(text, /plan#b2c3/);
  page.close();
});

test("desktop, web host, and workspace bridge expose frictionReports and Space openTet", () => {
  assert.match(source("client/workspace.mjs"), /if \(method === "frictionReports"\)/);
  assert.match(source("web/host.mjs"), /"frictionReports"/);
  assert.match(source("overlay/src/zen/urlbar/Nostreka.sys.mjs"), /"frictionReports"/);
  assert.match(source("overlay/src/zen/urlbar/Nostreka.sys.mjs"), /if \(method === "openTet" && view\.mode === "space"\)/);
});

test("shows what an assessment found out, tells the repair from the source task and hands a confirmed problem over", async () => {
  const task = (ref, title, stage = "ready") => ({ uid: ref, project: "plan", projectId: "plan", ref, title, link: "", stage });
  const at = "2026-12-30T08:00:00Z";
  const entry = (id, assessment, more = {}) => ({ id, symptom: "Problem " + id, impact: "Impact " + id, location: null, seenCount: 1, createdAt: at, updatedAt: at,
    source: { kind: "thread", environmentId: "pc", threadId: "t-" + id, link: "" }, task: null, ...(assessment && { assessment: { id: "result-" + id, conclusion: "Conclusion " + id, at, ...assessment } }), ...more });
  const group = (entries, more = {}) => ({ id: "g-" + entries[0].id, spaceId: "home", symptom: entries[0].symptom, impact: entries[0].impact, location: null, count: entries.length,
    totalSeen: entries.length, firstSeenAt: at, lastSeenAt: at, tasks: [], entries, ...more });
  const confirmed = { verdict: "confirmed", evidence: "Seen on main", proposal: "Create the folder and copy again" };
  const groups = [
    group([entry("a", { ...confirmed, serious: true, repairIn: ["plan", "other"] }, { task: task("src1", "Tidy up scripts", "done") })]),
    group([entry("b", { verdict: "handled", task: task("fix1", "Repair claim") })]),
    group([entry("c", { ...confirmed, task: task("fix2", "Repair copy", "done") })]),
    group([entry("d", { verdict: "gone", evidence: "Works" })]),
    group([entry("e", { verdict: "unproven", missing: "A recording" })]),
    group([entry("f", { verdict: "from-a-newer-home" })]),
    group([entry("g")]),
    group([entry("h", { ...confirmed, repairIn: ["plan"] }), entry("i", { ...confirmed, conclusion: "Conclusion h", from: "h", repairIn: ["plan"] })], { projectId: "plan" }),
    group([entry("j", { verdict: "gone", evidence: "Works" }), entry("k", { verdict: "expected", evidence: "Agreed" })]),
  ];
  const work = [{ reason: "check", threadId: "t-other", environmentId: "pc", tasks: [] }, { reason: "reports", threadId: "t-review", environmentId: "pc", tasks: [] }];
  const h = openHarness({ frictionReports: () => ({ spaceId: "home", totalReports: 9, groups }), caretaker: () => ({ mode: "off", work }) });
  const page = h.open();
  await tick();
  page.reportsSection().querySelector(".report-fold").click();
  await tick();
  const items = page.reportsSection().querySelectorAll(".report-item");
  const text = i => items[i].textContent;
  const handOver = i => items[i].querySelector(".report-hand-over");

  assert.match(text(0), /Still happens.*Serious risk.*Conclusion a.*Seen on main/);
  assert.match(text(0), /Noticed in#?.*src1 Tidy up scripts/);
  assert.match(text(1), /Being repaired.*Repairplan#fix1 Repair claim/);
  assert.doesNotMatch(text(1), /No visible task|Noticed in/);
  assert.match(text(2), /Repair task closed/);
  assert.match(text(3), /No longer happens/);
  assert.match(text(4), /Needs evidence.*Missing: A recordingOpen thread/);
  for (const i of [5, 6]) assert.equal(items[i].querySelector(".report-result"), null);
  // One result stands above the entries it answers. Different ones are only named until the group is open.
  assert.match(text(7), /Still happens.*Conclusion h/);
  assert.match(text(8), /No longer happens · Works as intended/);
  assert.equal(items[8].querySelector(".report-result"), null);
  assert.deepEqual([0, 1, 2, 3, 4, 7].map(i => !!handOver(i)), [true, false, false, false, false, true]);

  // The person gets a form with the finding and the check. Without a clear project they choose one.
  handOver(0).click();
  handOver(7).click();
  await tick();
  const [first, second] = h.forms.map(({ args }) => args);
  assert.deepEqual([first[0], second[0]], [undefined, "plan"]);
  assert.deepEqual(first[1].map(({ id }) => id), ["plan", "other"]);
  assert.deepEqual([first[3].report, first[3].title], ["a", "Problem a"]);
  assert.match(first[3].body, /Conclusion a[^]*Seen on main[^]*Create the folder and copy again[^]*t3-thread:\/\/v1\/t-a/);

  // The review that runs now leads to its thread, where it can be stopped, also while the caretaker is off.
  assert.match(page.reportsSection().textContent, /The caretaker is checking reports now\./);
  page.find(".report-source-btn", "follow or stop").click();
  await tick();
  assert.deepEqual(h.asked.filter(([method]) => method === "openTaskThread").map(([, { threadId }]) => threadId), ["t-review"]);

  // The form stays while its result holds, also when the task is there already, and leaves once another one does.
  const refresh = async () => { page.reportsSection().querySelector(".report-head").querySelector(".tool").click(); await tick(); };
  const { assessment } = groups[7].entries[0];
  assessment.task = task("fix3", "Repair h");
  await refresh();
  assert.equal(h.forms.at(-1).open, true);
  assert.equal(second[3].assessment, "result-h");
  assessment.id = "result-new";
  second[3].failed();
  await tick();
  assert.equal(h.forms.at(-1).open, false);
  assert.ok(h.notices.some(text => /has changed\. The form was closed/.test(text)));
  delete assessment.task;
  await refresh();
  page.reportsSection().querySelector(".report-hand-over").click();
  await tick();
  assert.equal(h.forms.at(-1).open, true);

  // It also leaves with the access to what it shows.
  page.set({ spaces: spaces.map(space => space.id === "plan" ? { ...space, parentId: "solo" } : space) });
  assert.equal(h.forms.at(-1).open, false);
  page.close();

  const reader = h.open({ readOnly: true });
  await tick();
  reader.reportsSection().querySelector(".report-fold").click();
  await tick();
  assert.equal(reader.reportsSection().querySelector(".report-hand-over"), null);
  assert.match(reader.reportsSection().textContent, /Still happens/);
  reader.close();
});

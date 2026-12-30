// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { portalNavigation } from "../build/seszat/web/page/exchange.js";
import { refusals } from "../build/seszat/shared/transport.mjs";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const markdown = source("client/view/markdown.jsx").replaceAll("export function", "function").match(/^(function taskUid\([\s\S]*?^function target\([\s\S]*?^})/m)[1];
const uid = "01H00000000000000000000999";
const legacy = "https://work.nostreka.dev/kata?issue=" + uid;

// Catches a source in another project opening a file of the same name in the task's own project.
test("the Tasks tab of a conversation opens a task's source in the project that has it", async () => {
  const opened = [], view = { threadTab: { kind: "tasks", spaceId: "a" } };
  const task = { source: { spaceId: "b", name: "plan.md", revisionId: "r1" } };
  const handle = runInNewContext("(" + source("overlay/src/zen/urlbar/Nostreka.sys.mjs").match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => ({}), panels: new Map(), threadTabDescriptor: () => true, broker: async () => task,
    openSpace: (_, spaceId, document) => opened.push([spaceId, document.name, document.revisionId]) });
  const open = (spaceId, document) => handle({ win: {}, view }, "openSpace", { spaceId, document }, () => true);
  await open("b", { name: "plan.md" });
  assert.equal(await handle({ win: {}, view }, "projectTasks", { issue: "abcd" }, () => true), task);
  await open("b", { name: "plan.md" });
  await open("b", { name: "plan.md", revisionId: "r1" });
  // Anything else stays in the project of the tab.
  await open("b", { name: "other.md" });
  await open("c", { name: "plan.md" });
  assert.deepEqual(opened, [["a", "plan.md", undefined], ["b", "plan.md", undefined], ["b", "plan.md", "r1"], ["a", "other.md", undefined], ["a", "plan.md", undefined]]);
});

// Catches task links escaping to the browser or opening an issue in the current Space instead of the resolved one.
test("task links resolve and open the task in its Space on desktop and web", async () => {
  const opened = [];
  function resolve({ method, params }) {
    assert.equal(method, "resolveTask");
    assert.deepEqual({ ...params }, { uid });
    return { spaceId: "target", issue: "r1sb" };
  }
  const handle = runInNewContext("(" + source("overlay/src/zen/urlbar/Nostreka.sys.mjs")
    .match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => ({}), panels: new Map(), threadTabDescriptor: () => true,
    broker: (_, data) => resolve(data),
    openSpace: (_, spaceId, { issue }) => opened.push([spaceId, issue]),
  });
  // Supply connected channels without starting the browser login and discovery loop.
  const calls = [];
  const hosts = new Map(["host", "tet"].map(service => [service, {
    route: { host: service, service },
    nav: service === "tet" ? { home: true, homeId: "home" } : { environments: [], threads: [] },
    async request(action, data) {
      calls.push([service, action, data.id]);
      if (action === "open") return { id: service + "-view" };
      if (action === "call") return resolve(data);
    },
  }]));
  const portal = runInNewContext(source("web/page/portal.js").replace(/^import .*$/gm, "")
    .replace("export function", "function").replace("const hosts = new Map();", "") + "\nconnectPortal({})",
    { hosts, portalNavigation, refusals, AbortController, crypto, t: en => en });
  const { value: thread } = await portal.post("open", { mode: "thread", operator: "host", threadId: "thread" });
  const web = (post, id) => runInNewContext(source("web/page/web.js").match(/^bind\(async [\s\S]*?^}, sessionStorage\);/m)[0], {
    bind: callback => callback, sessionStorage: {}, view: { id, controller: {} }, post,
    tabViewers: new Set(), tabThread: "remote-tab",
    open: ({ mode, spaceId, section }) => { assert.equal(mode, "space"); opened.push([spaceId, section.issue]); },
  });
  const local = web((_, data) => ({ value: resolve(data) }), "local");
  for (const request of [local, web(portal.post, thread.id), ...[{}, { mode: "tet" }, { mode: "space" }, { threadTab: { kind: "file" } }]
    .map(view => (method, params) => handle({ view }, method, params, () => true))]) {
    const target = runInNewContext(markdown + "\ntarget", { URL, request });
    for (const href of ["nostreka://task/" + uid, legacy]) {
      await target(href, {}).action();
      assert.deepEqual(opened.pop(), ["target", "r1sb"]);
    }
  }
  const lookup = [["tet", "open", undefined], ["tet", "call", "tet-view"], ["tet", "close", "tet-view"]];
  assert.deepEqual(calls, [["host", "open", undefined], ...lookup, ...lookup]);
  hosts.delete("tet");
  await assert.rejects(web(portal.post, thread.id)("openTask", { uid }), { status: 503 });
});

// Catches a citation that opens in the Space of the conversation, loses the version that was read, or asks the computer of a thread
// about something only the home knows.
test("a cited source opens where its document is now, in the version that was read, on desktop and web", async () => {
  const cite = { space: "p1", itemId: "item", revisionId: "r1", line: 12 };
  const href = "nostreka://document/p1/item/r1#L12", opened = [], asked = [];
  const answer = (method, params, spaceId) => {
    assert.equal(method, "citedSource");
    asked.push([spaceId, { ...params }]);
    return { spaceId: "target", name: "decisions.md" };
  };
  const handle = runInNewContext("(" + source("overlay/src/zen/urlbar/Nostreka.sys.mjs").match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    ownerOf: () => ({}), panels: new Map(), threadTabDescriptor: () => true, broker: async (_, data) => answer(data.method, data.params),
    openSpace: (_, spaceId, { name, cited }) => opened.push([spaceId, name, { ...cited }]) });
  let homeSpace;
  const lookups = [];
  const hosts = new Map(["host", "tet"].map(service => [service, {
    route: { host: service, service },
    nav: service === "tet" ? { home: true, homeId: "home", spaces: [{ id: "garden", name: "Garden" }],
      assignments: [{ ref: { environmentId: "host", threadId: "thread" }, spaceId: "garden" }] } : { environments: [], threads: [] },
    async request(action, data) {
      if (action === "open") { homeSpace = data.spaceId; return { id: service + "-view", ...(service === "host" && { state: { environmentId: "host", threadId: "thread" } }) }; }
      if (action === "conversationLookup") { lookups.push([service, { ...data.ref }, data.off]); return { off: data.off }; }
      if (action === "call") { assert.equal(service, "tet"); return answer(data.method, data.params, homeSpace); }
    },
  }]));
  const portal = runInNewContext(source("web/page/portal.js").replace(/^import .*$/gm, "")
    .replace("export function", "function").replace("const hosts = new Map();", "") + "\nconnectPortal({})",
    { hosts, portalNavigation, refusals, AbortController, crypto, setTimeout: () => 0, clearTimeout() {}, t: en => en });
  const { value: thread } = await portal.post("open", { mode: "thread", operator: "host", environmentId: "host", threadId: "thread" });
  const web = runInNewContext(source("web/page/web.js").match(/^bind\(async [\s\S]*?^}, sessionStorage\);/m)[0], {
    bind: callback => callback, sessionStorage: {}, view: { id: thread.id, controller: {} }, post: portal.post, tabViewers: new Set(), tabThread: "remote-tab",
    open: ({ mode, spaceId, section }) => { assert.equal(mode, "space"); opened.push([spaceId, section.name, { ...section.cited }]); } });
  for (const request of [web, ...[{}, { mode: "tet" }, { mode: "space" }, { threadTab: { kind: "file" } }]
    .map(view => (method, params) => handle({ view }, method, params, () => true))]) {
    await runInNewContext(markdown + "\ntarget", { URL, request, FileText: {} })(href, {}).action();
    assert.deepEqual(opened.pop(), ["target", "decisions.md", cite]);
  }
  // The thread's own Space decides what the person can open from it.
  assert.deepEqual(asked[0], ["garden", cite]);
  await portal.post("call", { id: thread.id, method: "conversationLookup", params: { off: true } });
  assert.deepEqual(lookups, [["tet", { environmentId: "host", threadId: "thread" }, true]]);
  const target = runInNewContext(markdown + "\ntarget", { URL, FileText: {}, splitFilePathPosition: path => ({ path }) });
  for (const bad of ["nostreka://document/p1/item", href + "x", "nostreka://document/p1/item/r1/x", "nostreka://document/p1/item/r1#L0"])
    assert.equal(target(bad, { canRead: () => false, findFile() {} }), undefined, bad);
});

// Catches a request for every link to the same task, an old answer over a newer choice, and a failed pause that stays on the screen.
test("links to one task share its state", async () => {
  const code = source("client/view/markdown.jsx").match(/^const tasks = new Map\(\)[\s\S]*?^async function readTask[\s\S]*?^}/m)[0];
  const answers = [];
  let asked = [];
  const { readTask, tasks } = runInNewContext(code + "\n({ readTask, tasks })", { Date, request: (method, params) => {
    asked.push({ ...params });
    const answer = Promise.withResolvers();
    answers.push(answer);
    return answer.promise;
  } });
  const first = readTask(uid);
  await readTask(uid);
  assert.deepEqual(asked, [{ uid }]);
  await new Promise(resolve => setTimeout(resolve, 2));
  const pause = readTask(uid, { paused: true });
  answers[1].resolve({ stage: "paused" });
  await pause;
  answers[0].resolve({ stage: "working" });
  await first;
  assert.equal(tasks.get(uid).task.stage, "paused");
  asked = [];
  const resume = readTask(uid, { paused: false });
  answers[2].reject(new Error("Offline"));
  await assert.rejects(resume, /Offline/);
  answers[3].resolve({ stage: "paused" });
  await new Promise(resolve => setTimeout(resolve, 2));
  assert.deepEqual([asked, tasks.get(uid).task.stage], [[{ uid, paused: false }, { uid }], "paused"]);
});

// Catches unrelated or credential-bearing URLs being mistaken for internal task links.
test("task links require an exact destination and valid UID", () => {
  const taskLink = runInNewContext(markdown + "\ntaskLink", { URL });
  for (const href of [legacy + "0", legacy.slice(0, -1), legacy.replace("https:", "http:"),
    legacy.replace("work.", "user:pass@work."), legacy.replace(".dev", ".dev.example"),
    legacy.replace(".dev", ".dev:8443"), legacy.replace("/kata", "/kata/"), "nostreka://task/" + uid + "/"])
    assert.equal(taskLink(href), undefined, href);
});

// Catches space reports links from daily reports failing to open the Space's reports section.
test("space reports links open the Space with reports expanded", async () => {
  const calls = [];
  const { target, spaceReportsLink } = runInNewContext(markdown + "\n({ target, spaceReportsLink })", {
    URL,
    request: async (method, params) => { calls.push([method, params.spaceId, params.show?.tab, params.show?.reports]); },
  });
  await target("nostreka://space/solo/reports", {}).action();
  assert.deepEqual(calls, [["openSpace", "solo", "", true]]);
  assert.equal(spaceReportsLink("nostreka://space/solo/other"), undefined);
});

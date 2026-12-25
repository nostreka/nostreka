// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { portalNavigation } from "../build/seszat/web/page/exchange.js";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const markdown = source("client/view/markdown.jsx").replace("export function taskLink", "function taskLink").match(/^(function taskUid\([\s\S]*?^function target\([\s\S]*?^})/m)[1];
const uid = "01H00000000000000000000999";
const legacy = "https://work.nostreka.dev/kata?issue=" + uid;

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
    { hosts, portalNavigation, AbortController, crypto, t: en => en });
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

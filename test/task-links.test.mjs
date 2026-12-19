// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const markdown = source("client/view/markdown.jsx").match(/^export (function taskLink\([\s\S]*?^function target\([\s\S]*?^})/m)[1];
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
  const web = runInNewContext(source("web/page/web.js").match(/^bind\(async [\s\S]*?^}, sessionStorage\);/m)[0], {
    bind: callback => callback, sessionStorage: {}, view: { controller: {} },
    post: (_, data) => ({ value: resolve(data) }),
    open: ({ mode, spaceId, section }) => { assert.equal(mode, "space"); opened.push([spaceId, section.issue]); },
  });
  for (const request of [web, ...[{}, { mode: "tet" }, { mode: "space" }, { threadTab: { kind: "file" } }]
    .map(view => (method, params) => handle({ view }, method, params, () => true))]) {
    const target = runInNewContext(markdown + "\ntarget", { URL, request });
    for (const href of ["nostreka://task/" + uid, legacy]) {
      await target(href, {}).action();
      assert.deepEqual(opened.pop(), ["target", "r1sb"]);
    }
  }
});

// Catches unrelated or credential-bearing URLs being mistaken for internal task links.
test("task links require an exact destination and valid UID", () => {
  const taskLink = runInNewContext(markdown + "\ntaskLink", { URL });
  for (const href of [legacy + "0", legacy.slice(0, -1), legacy.replace("https:", "http:"),
    legacy.replace("work.", "user:pass@work."), legacy.replace(".dev", ".dev.example"),
    legacy.replace(".dev", ".dev:8443"), legacy.replace("/kata", "/kata/"), "nostreka://task/" + uid + "/"])
    assert.equal(taskLink(href), undefined, href);
});

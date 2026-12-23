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
      localStorage: { getItem: () => null, setItem() {} },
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

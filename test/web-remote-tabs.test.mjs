// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as exchange from "../web/page/exchange.js";

const { portalNavigation, remoteTabPlace } = exchange;
const space = (id, visibleToOthers = true) => ({ id, name: id, open: visibleToOthers, seesOthers: true, visibleToOthers });
const tab = (thread, peer = "mac", environmentId = "env") =>
  ({ environmentId, remote: { browser: "browser", worker: "worker", peer, thread, tab: "tab-" + thread } });

function fixture({ request = () => {}, home = true, spaces = [space("personal"), space("work"), space("secret", false)] } = {}) {
  const host = { route: { host: "mac", service: "host" }, request, nav: { environments: [{ environmentId: "env", name: "Mac", ready: true }],
    threads: [["open", { agents: [{ threadId: "child", title: "Child" }] }], ["hidden", { agents: [{ threadId: "hidden-child", title: "Child" }] }],
      ["settled", { settled: true }]].map(([threadId, more]) => ({ environmentId: "env", threadId, title: "Title " + threadId, ...more })) } };
  const tet = { route: { host: "home", service: "tet" }, request, nav: home ? { home: true, homeId: "home-env", spaces,
    assignments: [["env", "open", "work"], ["env", "hidden", "secret"], ["far", "away", "work"], ["far", "away-hidden", "secret"]]
      .map(([environmentId, threadId, spaceId]) => ({ ref: { environmentId, threadId }, spaceId })) } : null };
  return (tab, homes = [tet]) => {
    const { row, reason, concealed, agent } = remoteTabPlace(tab, [host], homes, portalNavigation([host], homes, new Map()));
    return { thread: row?.threadId, title: row?.title, reason, concealed, agent: agent?.title };
  };
}

// Catches the list naming a page from a hidden Space, or offering one whose thread this browser can't reach.
test("a remote tab is named and opened only as its thread and Space allow", () => {
  const place = fixture();
  assert.deepEqual(place(tab("open")), { thread: "open", title: "Title open", reason: null, concealed: false, agent: undefined });
  // A subagent's page opens in the parent, which lists it.
  assert.deepEqual(place(tab("child")), { thread: "open", title: "Title open", reason: null, concealed: false, agent: "Child" });
  assert.deepEqual(place(tab("hidden")), { thread: "hidden", title: undefined, reason: null, concealed: true, agent: undefined });
  assert.deepEqual(place(tab("hidden-child")), { thread: "hidden", title: undefined, reason: null, concealed: true, agent: undefined });
  assert.equal(place(tab("settled")).reason, "closed");
  // The home knows the Space even of a thread on a computer this browser has no access to.
  assert.deepEqual([place(tab("away", "nas", "far")), place(tab("away-hidden", "nas", "far"))].map(p => [p.reason, p.concealed]),
    [["access", false], ["access", true]]);
  // Nobody can tell its Space, so it may be the hidden one. The same thread ID on another computer is another thread.
  assert.deepEqual([place(tab("unknown")), place(tab("open", "nas"))].map(p => [p.thread, p.reason, p.concealed]),
    [[undefined, "thread", true], [undefined, "access", false]]);
  assert.equal(fixture({ spaces: [space("personal")] })(tab("unknown")).concealed, false);
  assert.deepEqual([fixture({ request: null })(tab("open"))].map(p => [p.thread, p.reason]), [["open", "offline"]]);
  const away = fixture({ home: false });
  assert.deepEqual([away(tab("open")).reason, away(tab("open")).concealed], ["tet", true]);
  // A browser without Tet has no Spaces, and its list of threads shows their titles too.
  assert.deepEqual([away(tab("open"), []).reason, away(tab("open"), []).concealed], [null, false]);
});

const source = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
// Catches a stale row that opens its thread, or another tab in place of the one that is gone.
test("a row opens its thread only while Browser still has that exact tab", async () => {
  const listed = tab("open"), row = { environmentId: "env", threadId: "open", spaceId: "work" };
  async function click(list, place = { row, reason: null }) {
    const opened = [], said = [];
    const run = runInNewContext("let tabChoice = 0, generation = 0;\n" + source.match(/^const remoteTabKey = [\s\S]*?;$/m)[0] +
      ["openRemoteTab", "listTabs", "rowRoute"].map(name => source.match(new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0]).join("\n") +
      "\nopenRemoteTab", { portal: { remoteTabs: () => ({ list, places: () => [place] }) }, tabsPage: { hidden: false }, tabLists: new Map(),
      renderTabs() {}, t: text => text, noBrowserAccess: "No access", flash: text => said.push(text),
      open: (route, options) => { opened.push([route.threadId, options.showTab.tab]); } });
    await run("browser", listed);
    return { opened, said: said.length };
  }
  assert.deepEqual(await click(async () => [tab("other"), tab("open")]), { opened: [["open", "tab-open"]], said: 0 });
  const restarted = { ...listed, remote: { ...listed.remote, worker: "next" } };
  assert.deepEqual(await click(async () => [tab("other"), restarted]), { opened: [], said: 1 });
  assert.deepEqual(await click(async () => { throw new Error("Offline"); }), { opened: [], said: 0 });
  assert.deepEqual(await click(async () => [listed], { row, reason: "offline" }), { opened: [], said: 0 });
});

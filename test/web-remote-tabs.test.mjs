// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as exchange from "../web/page/exchange.js";

const { portalNavigation, remoteAddress, remoteTabPlace, waitingTabs } = exchange;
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

// Catches the list hiding a page of the owner's hidden Space, naming one nobody can place, or offering one whose thread this browser can't reach.
test("a remote tab is named and opened only as its thread and Space allow", () => {
  const place = fixture();
  assert.deepEqual(place(tab("open")), { thread: "open", title: "Title open", reason: null, concealed: false, agent: undefined });
  // A subagent's page opens in the parent, which lists it.
  assert.deepEqual(place(tab("child")), { thread: "open", title: "Title open", reason: null, concealed: false, agent: "Child" });
  assert.deepEqual(place(tab("hidden")), { thread: "hidden", title: "Title hidden", reason: null, concealed: false, agent: undefined });
  assert.deepEqual(place(tab("hidden-child")), { thread: "hidden", title: "Title hidden", reason: null, concealed: false, agent: "Child" });
  assert.equal(place(tab("settled")).reason, "closed");
  // The home knows the Space even of a thread on a computer this browser has no access to.
  assert.deepEqual([place(tab("away", "nas", "far")), place(tab("away-hidden", "nas", "far"))].map(p => [p.reason, p.concealed]),
    [["access", false], ["access", false]]);
  // Nobody can tell its Space. The same thread ID on another computer is another thread.
  assert.deepEqual([place(tab("unknown")), place(tab("open", "nas"))].map(p => [p.thread, p.reason, p.concealed]),
    [[undefined, "thread", true], [undefined, "access", false]]);
  assert.equal(fixture({ spaces: [space("personal")] })(tab("unknown")).concealed, false);
  assert.deepEqual([fixture({ request: null })(tab("open"))].map(p => [p.thread, p.reason]), [["open", "offline"]]);
  const away = fixture({ home: false });
  assert.deepEqual([away(tab("open")).reason, away(tab("open")).concealed], ["tet", true]);
  // A browser without Tet has no Spaces, and its list of threads shows their titles too.
  assert.deepEqual([away(tab("open"), []).reason, away(tab("open"), []).concealed], [null, false]);
  // The person's own tab has no thread to hide or to wait for. With an agent invited it follows the thread's rules.
  const own = { ...tab("page", "@personal", "personal"), personal: true };
  assert.deepEqual([away(own).reason, away(own).concealed], [null, false]);
  assert.equal(place({ ...tab("unknown"), personal: true }).concealed, true);
});

test("only the exact page an agent asks about waits, also in a hidden Space", () => {
  const tag = JSON.stringify(["page", "env", "tab-hidden"]);
  const waits = waitingTabs({ threads: [{ notices: [{ tag, requestId: "page:1" }, {}] }, {}] });
  assert.deepEqual([tab("hidden"), tab("open"), tab("hidden", "mac", "far")].map(waits), ["page:1", undefined, undefined]);
});

test("a remote tab takes only public web addresses that work over https and carry no sign-in", () => {
  assert.equal(remoteAddress(" example.org/a?b=c#d "), "https://example.org/a?b=c#d");
  for (const refused of ["http://example.org", "https://me:secret@example.org", "javascript:alert(1)", "file:///etc/passwd",
    "localhost:5173", "https://intranet", "mailto:me@example.org", "",
    "https://127.0.0.1/secret", "https://10.0.0.1/", "https://192.168.1.1/", "https://172.16.0.1/",
    "https://169.254.169.254/", "https://100.64.0.1/", "https://[::1]/",
    "https://app.localhost/", "https://printer.local/", "https://api.internal/",
    "https://example.org:8443/", "https://example.org/" + "a".repeat(4096)]) {
    assert.equal(remoteAddress(refused), undefined, refused);
  }
});

const source = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
const part = name => source.match(new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0];
const constant = name => source.match(new RegExp(`^const ${name} = [\\s\\S]*?;$`, "m"))[0];
// Catches a stale row that shows another tab in place of the one that is gone, or one that needs its thread's computer.
test("a row shows its page only while Browser still has that exact tab", async () => {
  const listed = tab("open");
  async function click(list, { asks, place = { row: { environmentId: "env", threadId: "open" }, reason: null } } = {}) {
    const shown = [], said = [];
    const run = runInNewContext("let tabChoice = 0, generation = 0;\n" + ["tabGone", "remoteTabKey", "liveTab"].map(constant).join("\n") +
      ["openRemoteTab", "listTabs", "rowRoute"].map(part).join("\n") +
      "\nopenRemoteTab", { portal: { navigation() {}, remoteTabs: () => ({ list, places: () => [place], capabilities: async () => ({ personalTabs: true }) }) },
      waitingTabs: () => () => asks, open: ({ threadId, follow }) => { shown.push([threadId, follow]); }, tabsPage: { hidden: false },
      tabLists: new Map(), renderTabs() {}, t: text => text, noBrowserAccess: "No access", flash: text => said.push(text),
      showTab: (browser, { remote }) => { shown.push([browser, remote.thread, remote.tab]); } });
    await run("browser", listed);
    return { shown, said: said.length };
  }
  assert.deepEqual(await click(async () => [tab("other"), tab("open")]), { shown: [["browser", "open", "tab-open"]], said: 0 });
  // Another device invited an agent meanwhile. It is still the same page.
  const invited = { ...listed, remote: { ...listed.remote, thread: "chosen" } };
  assert.deepEqual(await click(async () => [invited]), { shown: [["browser", "chosen", "tab-open"]], said: 0 });
  const restarted = { ...listed, remote: { ...listed.remote, worker: "next" } };
  assert.deepEqual(await click(async () => [tab("other"), restarted]), { shown: [], said: 1 });
  assert.deepEqual(await click(async () => { throw new Error("Offline"); }), { shown: [], said: 0 });
  // A page an agent asks about opens with the request, which only a reachable thread can show.
  assert.deepEqual(await click(async () => [listed], { asks: "page:1" }), { shown: [["open", "page:1"]], said: 0 });
  assert.deepEqual(await click(async () => [listed], { asks: "page:1", place: { reason: "offline" } }),
    { shown: [["browser", "open", "tab-open"]], said: 0 });
});

// Catches an invitation reported as failed although the agent already sees the page, and one that exposes a private sign-in.
test("an invitation reads back who can see the page when its reply is lost", async () => {
  const target = { peer: "mac", environment: "env", thread: "open" };
  async function bind(page, apply) {
    let live = page, sent = 0;
    const source = { list: async () => [live], async invite(browser, tab, next) {
      sent++;
      if (apply) live = { ...tab, environmentId: next.environment, remote: { ...tab.remote, peer: next.peer, thread: next.thread } };
      throw new Error("Browser request outcome unknown.");
    } };
    const run = runInNewContext(["tabGone", "remoteTabKey", "liveTab"].map(constant).join("\n") + part("bindTab") + "\nbindTab",
      { portal: { remoteTabs: () => source }, t: text => text, crypto });
    const bound = await run("browser", page, target).then(row => row.remote.thread, () => null);
    return { bound, sent };
  }
  const own = { ...tab("page", "@personal", "personal"), personal: true };
  assert.deepEqual(await bind(own, true), { bound: "open", sent: 1 });
  assert.deepEqual(await bind(own, false), { bound: null, sent: 1 });
  assert.deepEqual(await bind({ ...own, private: true }, true), { bound: null, sent: 0 });
});

// Catches a new tab in the first Browser instead of the default one, and none at all under a grant that names no default yet.
test("web opens personal tabs in the default Browser", () => {
  const portal = readFileSync(new URL("../web/page/portal.js", import.meta.url), "utf8");
  const fn = portal.match(/const browserNames = \(\) => \{[\s\S]*?\n  \};/)?.[0];
  assert.ok(fn, "browserNames helper missing in portal.js");
  const chosen = (...placements) => Array.from(runInNewContext(`${fn}\nbrowserNames()`, {
    browsers: new Map(placements.map((placement, i) => ["browser-" + i, { browser: { scope: "owner", placement } }])),
  }).filter(row => row.opens), row => row.id);
  assert.deepEqual(chosen("existing-only", "open"), ["browser-1"]);
  assert.deepEqual(chosen("existing-only"), ["browser-0"]);
});

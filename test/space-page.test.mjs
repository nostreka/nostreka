// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { peekThread } from "../build/seszat/client/notices.mjs";
import { connectOwnerMethods, createHome } from "../build/seszat/tet/service.mjs";
import { deliveredFileMethods } from "../build/seszat/client/home.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import * as integration from "../client/view/integration.js";

const { allSpaces, spaceActivity, threadLines, waitingBySpace } = integration;
const uid = n => "01H" + String(n).padStart(23, "0");
const kata = n => "kata-" + uid(n).toLowerCase();

// A home whose ledger answers from memory, asked the way a paired phone asks it.
async function openHome(t, count) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-space-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = { broken: 0, running: 0, most: 0, requests: 0,
    projects: Array.from({ length: count }, (_, i) => ({ id: i + 1, uid: uid(i + 1), name: "p" + (i + 1), stats: { open: i } })) };
  const tasks = { async request(_, path) {
    ledger.most = Math.max(ledger.most, ++ledger.running);
    ledger.requests++;
    await new Promise(resolve => setTimeout(resolve, 2));
    ledger.running--;
    const { pathname, searchParams } = new URL(path, "http://ledger");
    if (pathname === "/api/v1/projects" && ledger.offline) throw new Error("Tasks unavailable");
    if (pathname === "/api/v1/projects") return { status: 200, data: { projects: ledger.projects } };
    const n = Number(pathname.match(/projects\/(\d+)\//)?.[1]);
    if (n && n === ledger.broken) throw Object.assign(new Error("Tasks ledger request failed."), { status: 502 });
    const issue = (ref, more) => ({ uid: uid(n * 100), project_id: n, short_id: ref + n, title: ref + " " + n, status: "open", ...more });
    if (pathname.endsWith("/ready")) return { status: 200, data: { issues: [issue("next")] } };
    if (pathname.endsWith("/issues") && n) {
      assert.equal(searchParams.get("status"), "open");
      return { status: 200, data: { issues: [issue("now", { owner: "agent", metadata: { "seszat.threads": ["t" + n] } }), issue("next")] } };
    }
    return { status: 200, data: { issues: [], rows: [] } };
  } };
  const found = Promise.withResolvers();
  const create = changed => createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, changed, tasks);
  const missing = Promise.withResolvers();
  let home = create(() => {
    if (home.getSpace(kata(count))) found.resolve();
    else if (ledger.offline) missing.resolve();
  });
  const restart = async () => {
    await home.close();
    home = create(() => {});
  };
  t.after(() => home.close());
  home.start();
  await found.promise;
  const own = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const grant = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal, connectOwnerMethods.has(method)) } };
  } });
  const ask = async (method, spaceId, params) => (await grant.request({ method, spaceId, params }, t.signal)).data.value;
  return { dir, home, ledger, own, ask, restart, missing: missing.promise };
}

// A dedicated home answers its owner's devices only through Connect. Without these the portal deleted a thread
// without offering its files, and the trash did not open.
test("the owner's paired device can delete a thread's files and use the trash on a dedicated home", { timeout: 15000 }, async t => {
  const { ask } = await openHome(t, 1);
  for (const method of [...deliveredFileMethods, "threadFiles", "deleteThreadFiles"]) {
    const refused = await ask(method, "personal", {}).then(() => null, error => error.status);
    assert.notEqual(refused, 403, method);
  }
});

test("an assigned thread keeps access to an empty project through a Tasks outage and a cold start until revoked", { timeout: 15000 }, async t => {
  const { home, ledger, own, restart, missing } = await openHome(t, 1);
  const space = await own("createSpace", "personal", { name: "Garden" });
  const environmentId = "paired";
  const { threadId } = await own("reserve", space.id, { environmentId });
  const access = () => own("agentContextAccess", "personal", { environmentId, threadId });
  const initial = await access();
  assert.ok(initial.spaces.includes(kata(1)));

  ledger.offline = true;
  home.refreshProjects();
  await missing;
  assert.deepEqual(await access(), initial);
  await restart();
  assert.deepEqual(await access(), initial);

  await own("editSpace", "personal", { id: space.id, seesOthers: false });
  assert.deepEqual((await access()).spaces, [space.id]);
});

test("Tet and a paired thread read the same current context, and lose it on a move or revocation", { timeout: 15000 }, async t => {
  const { own, home } = await openHome(t, 2);
  const space = await own("createSpace", "personal", { name: "p1" });
  for (const id of [kata(1), kata(2)]) await own("editSpace", "personal", { id, parentId: space.id });
  const { threadId } = await own("reserve", space.id, { environmentId: "paired" });
  const method = "agentLookupContext";
  const agent = args => own(method, "personal", { environmentId: "paired", threadId, ...args });
  const tet = args => own(method, space.id, args);
  const write = (id, path, text, baseRevisionId = null) => own("spaceFilesWrite", id, { path, text, baseRevisionId });
  await write(space.id, "decisions.md", "**Gate hours.** Open at noon.");
  const rules = Array.from({ length: 210 }, (_, i) => `**Gate rule ${i}.** Check the gate.`);
  rules[209] += "\n\nExcept during the winter festival.";
  const book = await write(kata(1), "decisions.md", rules.join("\n\n"));
  const longRule = "**Quiet zone.** " + "Walk slowly. ".repeat(2200) + "Except on parade days.";
  await write(kata(2), "decisions.md", longRule);
  const note = await write(kata(1), "gate.md", "# Gate\n\nUse the north entrance.");
  const { areaId } = await own("editSpaceTopics", space.id, { action: "upsertArea", title: "Access", category: "current" });
  await own("editSpaceTopics", space.id, { action: "upsertTopic", areaId, title: "Gate", targetSpaceId: kata(1), targetPath: "gate.md" });
  const scope = { projects: ["p1"] };
  const first = await agent({ scope, query: "gate" });
  assert.deepEqual(first, await tet({ scope, query: "gate" }));
  assert.equal(first.status, "ok");
  assert.equal(first.index.total, 211);
  assert.equal(first.descriptions[0].revisionId, note.revisionId);
  assert.equal(new Set(first.decisions.map(item => item.project)).size, 2);
  for (const read of [agent, tet]) {
    assert.equal((await read({})).status, "ambiguous");
    assert.equal((await read({ scope: { space: "p1" } })).index.total, 1);
    assert.equal((await read({ scope, query: "sailboat" })).status, "no_match");
    const hit = await read({ scope, query: "festival" });
    const last = hit.decisions[0];
    assert.match(last.text, /winter festival/);
    assert.ok(!first.index.sources[1].entries.some(row => row.id === last.id));
    assert.ok(!first.decisions.some(item => item.id === last.id));
    const ids = [...first.index.sources[1].entries.slice(0, 4).map(row => row.id), last.id];
    const opened = await read({ scope, ids });
    assert.equal(opened.decisions.length, 5);
    assert.equal(opened.decisions.at(-1).text, last.text);
    const other = { projects: ["p2"] };
    const preview = await read({ scope: other, query: "quiet" });
    assert.equal(preview.decisions[0].complete, false);
    let cursor = preview.cursor, full = "";
    while (cursor && full.length <= longRule.length) {
      const page = await read({ scope: other, cursor });
      full += page.decisions[0].text;
      assert.equal(page.decisions[0].part.end, !page.cursor);
      cursor = page.cursor;
    }
    assert.equal(full, longRule);
  }
  await write(kata(1), "gate.md", "# Gate\n\nUse the west entrance.", note.revisionId);
  assert.equal((await agent({ scope, ids: [first.descriptions[0].id] })).status, "stale");
  assert.match((await tet({ scope, query: "entrance" })).descriptions[0].text, /west/);
  await assert.rejects(home.call(method, space.id, { scope }, t.signal, false), { status: 403 });
  assert.equal((await agent({ threadId: "unplaced", parentThreadId: threadId })).status, "unavailable");
  await own("editSpace", "personal", { id: kata(1), parentId: "personal" });
  for (const read of [agent, tet]) {
    assert.equal((await read({ scope, cursor: first.index.cursor })).status, "stale");
    assert.equal((await read({ scope, ids: [first.index.sources[1].entries[0].id] })).status, "stale");
  }
  const moved = await agent({ scope });
  await write(kata(1), "decisions.md", rules.slice(1).join("\n\n"), book.revisionId);
  for (const read of [agent, tet]) {
    const ids = [moved.index.sources.find(row => row.project).entries[0].id];
    assert.equal((await read({ scope, ids })).status, "stale");
    assert.equal((await read({ scope, cursor: moved.index.cursor })).status, "stale");
  }
  await own("editSpace", "personal", { id: space.id, visibleToOthers: false, seesOthers: false });
  assert.equal((await tet({})).status, "unavailable");
  assert.equal((await agent({ scope })).status, "unavailable");
  assert.equal((await agent({ scope: { space: space.id } })).index.total, 1);
});

test("both callers can follow a preview exception beyond the first hits and refresh it before acting", async t => {
  const { own } = await openHome(t, 1);
  const space = kata(1);
  const { threadId } = await own("reserve", space, { environmentId: "paired" });
  const scope = { projects: ["p1"] };
  const write = (hours, baseRevisionId = null) => own("spaceFilesWrite", space, { path: "decisions.md", baseRevisionId,
    text: ["**Preview access.** Only invited readers can view a preview.", "**Preview size.** Small preview.",
      "**Preview color.** Blue preview.", `**Link lifetime.** Expires ${hours} hours after creation.`,
      "## Drafts\n\n**Preview forever.** Never expires."].join("\n\n") });
  const book = await write(24);
  const callers = [args => own("agentLookupContext", space, { scope, ...args }),
    args => own("agentLookupContext", "personal", { scope, environmentId: "paired", threadId, ...args })];
  const lookup = async (read, hours) => {
    const result = await read({ query: "preview" });
    assert.equal(result.index.total, 4);
    assert.equal(result.decisions.length, 3);
    assert.ok(result.decisions.some(row => row.text.includes("invited readers")));
    assert.doesNotMatch(JSON.stringify(result), /forever|Never expires|after creation/);
    const id = result.index.sources.flatMap(source => source.entries).find(row => row.title.includes("Link lifetime")).id;
    const opened = await read({ ids: [id] });
    assert.ok(opened.decisions[0].text.includes(`${hours} hours after creation`));
    return id;
  };
  const ids = [];
  for (const read of callers) ids.push(await lookup(read, 24));
  await write(12, book.revisionId);
  for (const [i, read] of callers.entries()) {
    assert.equal((await read({ ids: [ids[i]] })).status, "stale");
    await lookup(read, 12);
  }
});

// Catches a citation that shows another version or entry than the one read, or outlives access to it.
test("a cited entry opens in the version that was read, says when it is old, and follows its document", { timeout: 15000 }, async t => {
  const { own, home } = await openHome(t, 1);
  const space = await own("createSpace", "personal", { name: "Garden" });
  const studio = await own("createSpace", "personal", { name: "Studio" });
  await own("editSpace", "personal", { id: kata(1), parentId: space.id });
  const write = (path, text, baseRevisionId = null) => own("spaceFilesWrite", kata(1), { path, text, baseRevisionId });
  const book = await write("decisions.md", "# Rules\n\n**Gate hours.** Open at noon.\n\nException: closed in winter.\n\n**Paths.** Keep left.");
  const note = await write("gate.md", "# Gate\n\nUse the north entrance.\n\n## Keys\n\nAsk at the shed.");
  const scope = { projects: ["p1"], documents: [{ space: "p1", name: "gate.md" }] };
  const found = await own("agentLookupContext", space.id, { scope, query: "gate hours keys shed" });
  const parse = link => {
    const [, space, itemId, revisionId, line] = /^nostreka:\/\/document\/([^/]+)\/([^/]+)\/([^/#]+)(?:#L(\d+))?$/.exec(link);
    return { space, itemId, revisionId, line: line && Number(line) };
  };
  const rule = parse(found.decisions.find(row => row.title === "Gate hours").link);
  const keys = parse(found.descriptions[0].link);
  assert.deepEqual(rule, { space: kata(1), itemId: book.itemId, revisionId: book.revisionId, line: 3 });
  const open = (cite, from = space.id) => own("citedSource", from, cite);
  const first = await open(rule);
  assert.deepEqual([first.spaceId, first.name, first.isCurrent, first.decision.slug], [kata(1), "decisions.md", true, "gate-hours"]);
  assert.match(first.decision.text, /noon/);
  const part = await open(keys);
  assert.deepEqual([part.name, part.anchor, part.section], ["gate.md", "keys", { title: "Keys", text: "## Keys\n\nAsk at the shed." }]);

  // The first rule is another one now. The link still means the old one.
  await write("decisions.md", "# Rules\n\n**Benches.** Paint them green.\n\n**Gate hours.** Open at ten.", book.revisionId);
  const old = await open(rule);
  assert.deepEqual([old.isCurrent, old.revisionId, old.decision.title], [false, book.revisionId, "Gate hours"]);
  assert.match(old.decision.text, /noon/);

  await own("spaceFilesMove", kata(1), { from: "gate.md", to: "entrance.md" });
  assert.equal((await open(keys)).name, "entrance.md");
  const { preview } = await own("previewMove", kata(1), { id: note.itemId, to: studio.id });
  await own("moveSaved", kata(1), { id: note.itemId, to: studio.id, preview });
  assert.deepEqual([(await open(keys)).spaceId, (await open(keys)).anchor], [studio.id, "keys"]);
  assert.deepEqual({ ...await open({ ...keys, revisionId: "gone" }), spaceId: undefined },
    { spaceId: undefined, space: "Studio", project: false, itemId: note.itemId, name: "entrance.md", gone: true });

  await own("editSpace", "personal", { id: studio.id, visibleToOthers: false });
  await assert.rejects(open(keys), { status: 404 });
  assert.equal((await open(keys, studio.id)).name, "entrance.md");
  await own("editSpace", "personal", { id: space.id, visibleToOthers: false });
  await assert.rejects(open(rule, "personal"), { status: 404 });
  assert.equal((await open(rule)).name, "decisions.md");
  for (const bad of [{}, { ...rule, line: -1 }, { ...rule, itemId: "../decisions.md\0" }]) await assert.rejects(open(bad), { status: 400 });
  await assert.rejects(home.call("conversationLookup", "personal", { off: true }, t.signal, false), { status: 403 });
});

// Catches Tet's switch reaching threads that work on their own, or the other way round.
test("Tet and a thread have their own lookup switch", { timeout: 15000 }, async t => {
  const { own, ask, restart } = await openHome(t, 1);
  const { threadId } = await own("reserve", "personal", { environmentId: "paired" });
  await own("spaceFilesWrite", "personal", { path: "decisions.md", text: "**Gate.** Open at noon.", baseRevisionId: null });
  const status = async () => [(await own("agentLookupContext", "personal", { query: "gate" })).status,
    (await own("agentLookupContext", "personal", { environmentId: "paired", threadId, query: "gate" })).status];
  assert.deepEqual(await status(), ["ok", "ok"]);
  await own("conversationLookup", "personal", { off: true });
  assert.deepEqual(await status(), ["off", "ok"]);
  await restart();
  assert.deepEqual(await status(), ["off", "ok"]);
  await own("conversationLookup", "personal", { ref: { environmentId: "paired", threadId }, off: true });
  await own("conversationLookup", "personal", { off: false });
  assert.deepEqual(await status(), ["ok", "off"]);
  // The phone and the web reach the home through Connect, which passes on only some methods as the owner's.
  const ref = { source: "seszat", environmentId: "paired", threadId };
  await ask("conversationLookup", "personal", { off: true });
  await ask("conversationLookup", "personal", { ref, off: false });
  assert.deepEqual(await status(), ["off", "ok"]);
  assert.deepEqual((await ask("catalog", "personal")).lookupOff, { tet: true, threads: [] });
});

// Catches a page that asks the ledger project by project, floods it, loses every task to one broken project,
// or shows tasks from an archived project or another Space.
test("one request returns the tasks of a Space's projects", { timeout: 10000 }, async t => {
  const { ledger, own, ask } = await openHome(t, 18);
  const hidden = await own("createSpace", "personal", { name: "Case", visibleToOthers: false });
  await own("editSpace", "personal", { id: kata(2), parentId: hidden.id });
  await own("editSpace", "personal", { id: kata(3), archived: true });
  ledger.most = ledger.requests = 0;
  const all = await ask("spaceTasks", "personal");
  assert.equal(all.partial, false);
  assert.deepEqual(all.projects.map(p => p.name).sort(), ledger.projects.map(p => p.name).filter(name => !["p2", "p3"].includes(name)).sort());
  assert.deepEqual(all.projects.find(p => p.id === kata(5)), { id: kata(5), name: "p5", open: 4,
    inProgress: [{ ref: "now5", title: "now 5", owner: "agent", threadIds: ["t5"] }],
    ready: [{ ref: "next5", title: "next 5", owner: undefined }], closed: [], truncated: false });
  assert.ok(ledger.most > 3 && ledger.most <= 20, `${ledger.most} at once`);
  assert.equal(ledger.requests, 1 + 16 * 3);
  // A project and the Space that holds it always reach each other, also when others cannot see them.
  assert.deepEqual((await ask("spaceTasks", hidden.id)).projects.map(p => p.name), ["p2"]);
  ledger.broken = 5;
  const partial = await ask("spaceTasks", "personal");
  assert.equal(partial.partial, true);
  assert.equal(partial.projects.length, 15);
  await assert.rejects(ask("spaceTasks", kata(1)), { status: 404 });
});

// Catches old documents pushed to the top, a new project without a folder reported as a failure,
// and names from a hidden Space or an archived project shown on another Space's page.
test("one request returns the latest documents of a Space and its projects", { timeout: 10000 }, async t => {
  const { dir, home, own, ask } = await openHome(t, 4);
  const hidden = await own("createSpace", "personal", { name: "Case", visibleToOthers: false });
  await own("editSpace", "personal", { id: kata(2), parentId: hidden.id });
  const folder = id => join(dir, "spaces", home.getSpace(id).folderName);
  const write = (id, name, minute) => {
    fs.mkdirSync(folder(id), { recursive: true });
    fs.writeFileSync(join(folder(id), name), name);
    fs.utimesSync(join(folder(id), name), minute * 60, minute * 60);
  };
  write("personal", "lease.pdf", 3);
  write("personal", "notes.tmp", 99);
  write(kata(1), "decisions.md", 5);
  write(kata(2), "secret.md", 9);
  write(kata(3), "old.md", 9);
  await own("editSpace", "personal", { id: kata(3), archived: true });
  fs.rmSync(folder(kata(4)), { recursive: true, force: true });
  const { documents, partial } = await ask("spaceDocuments", "personal");
  assert.equal(partial, false);
  assert.deepEqual(documents.map(({ revisionId, ...row }) => (assert.equal(typeof revisionId, "string"), row)), [
    { spaceId: kata(1), name: "decisions.md", updatedAt: "1970-01-01T00:05:00.000Z" },
    { spaceId: "personal", name: "lease.pdf", updatedAt: "1970-01-01T00:03:00.000Z" },
  ]);
  assert.deepEqual((await ask("spaceDocuments", hidden.id)).documents.map(row => row.name), ["secret.md"]);
  for (let i = 0; i < 25; i++) write(kata(1), `d${i}.md`, 10 + i);
  assert.deepEqual((await ask("spaceDocuments", "personal")).documents.map(row => row.name),
    Array.from({ length: 20 }, (_, i) => `d${24 - i}.md`));
});

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const spaces = [{ id: "home" }, { id: "p", parentId: "home", name: "plan" }, { id: "case", visibleToOthers: false }];
const row = (threadId, more) => ({ environmentId: "pc", threadId, title: threadId, spaceId: "home", date: "2026-12-23T10:00:00Z", ...more });

// Catches a thread shown in the wrong Space or twice, one that the home no longer finds there, a closed failure that
// returns after a reload, a hidden Space whose own page keeps its titles from the owner, a close button on a
// thread that still runs something, and a second question that the page never reads.
test("the page of a Space lists its threads by whose turn it is", () => {
  const { threads, decisions, waiting } = spaceActivity("home", spaces, [
    row("read"), row("new", { unread: true }), row("works", { running: true, stoppable: true }), row("command", { stoppable: true }),
    row("broken", { outcome: "failed", background: true, stoppable: true }), row("limit", { outcome: "limit" }),
    row("asks", { waiting: true, stoppable: true, notices: [{ id: "asks:question:2", kind: "question" }] }),
    row("later", { background: true, backgroundDescription: "CI", spaceId: "p" }),
    row("settled", { settled: true, unread: true }), row("settled failure", { settled: true, outcome: "failed" }),
    row("settled limit", { settled: true, outcome: "limit" }), row("unplaced", { unplaced: true, waiting: true }), row("old", { archived: true }), row("helper", { hiddenHelper: true }),
    row("elsewhere", { spaceId: "case" }),
  ], { decisions: [{ spaceId: "p", issue: "ab", title: "Choose", accept: true }, { spaceId: "case", issue: "cd" }],
    waiting: [{ spaceId: "home", key: "action/1", title: "Mail" }, { spaceId: "case", key: "action/2" }] });
  assert.deepEqual(threads.slice(0, 4).map(t => t.threadId), ["asks", "broken", "limit", "new"]);
  assert.deepEqual(threads.slice(4).map(t => t.threadId).sort(), ["command", "later", "read", "works"]);
  assert.deepEqual(threads.filter(t => t.closable).map(t => t.threadId), ["limit", "new", "read"]);
  assert.equal(threads[0].ask, "asks:question:2");
  assert.equal(threads.find(t => t.threadId === "later").line, "CI");
  assert.deepEqual(decisions, [{ project: "p", spaceId: "home", issue: "ab", title: "Choose", name: "plan", accept: true }]);
  assert.deepEqual(waiting, [{ key: "action/1", title: "Mail", spaceId: "home" }]);
  // Settled or not, a thread that still does something or asks is on the page.
  assert.deepEqual(spaceActivity("home", spaces, [row("a", { settled: true, background: true, outcome: "failed", stoppable: true }),
    row("b", { settled: true, waiting: true }), row("c", { settled: true, running: true })]).threads.map(t => t.threadId).sort(), ["a", "b", "c"]);
  // The caretaker's threads are here only while they do something, and any helper while it asks.
  assert.deepEqual(spaceActivity("home", spaces, [row("a", { hiddenHelper: "caretaker", running: true }), row("b", { hiddenHelper: "caretaker", unread: true }),
    row("c", { hiddenHelper: "caretaker", outcome: "failed" }), row("d", { hiddenHelper: true, running: true }), row("e", { hiddenHelper: true, waiting: true })]).threads.map(t => t.threadId), ["e", "a"]);
  // The page of all Spaces names the Space of each row, never the project.
  const all = spaceActivity(allSpaces, spaces, [row("later", { spaceId: "p", running: true }), row("elsewhere", { spaceId: "case", waiting: true })],
    { waiting: [{ spaceId: "case", key: "action/2" }], counts: waitingBySpace(spaces, [{ spaceId: "p" }, { spaceId: "case" }, { spaceId: "home" }, { spaceId: "gone" }]) });
  assert.deepEqual(all.threads.map(t => [t.threadId, t.spaceId]), [["elsewhere", "case"], ["later", "home"]]);
  assert.deepEqual([all.waiting[0].spaceId, all.counts], ["case", { home: 2, case: 1 }]);
  const [hidden] = spaceActivity("case", spaces, [row("secret", { spaceId: "case", background: true, backgroundDescription: "secret" })]).threads;
  assert.deepEqual([hidden.title, hidden.line], ["secret", "secret"]);
});

// Catches an open page that keeps an answered question, because the hosted page refreshes its list between view updates.
test("a change in the list of threads reaches the open page of a Space", () => {
  const web = source("web/page/web.js");
  const take = name => web.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0];
  const published = [];
  const run = runInNewContext(`let current = { mode: "space", spaceId: "home" }, nav, opened = true, portal;
    function renderNav(data) { nav = { ...data, waiting: [] }; }
    ${["spaceThreads", "refreshActivity", "showNavigation"].map(take).join("\n")}; showNavigation`, { ...integration, sending: () => false, publish: event => published.push(event) });
  for (const waiting of [true, true, false]) run({ spaces, threads: [row("asks", { waiting })] });
  assert.deepEqual(published.map(event => event.state.activity.threads[0].status), ["waiting", ""]);
  assert.match(web, /connectPortal\(\{[^}]*renderNav: showNavigation/);
});

// Catches a line taken from an earlier answer while the agent works on something new, and a lost question.
test("a listed thread says what it does or asks", async () => {
  const at = minute => new Date(Date.UTC(2026, 11, 23, 10, minute)).toISOString();
  const client = projection => ({ threads: { async getSnapshot(id, options) {
    assert.deepEqual([id, options], ["t", { bounded: true }]);
    return { projection: { thread: { id: "t" }, runtimeRequests: [], turnItems: [], messages: [], ...projection } };
  } } });
  const said = (text, minute) => ({ id: text, threadId: "t", role: "assistant", text, createdAt: at(minute) });
  const run = (id, minute, status) => ({ id, threadId: "t", status, requestedAt: at(minute) });
  const command = { id: "c", threadId: "t", runId: "b", type: "command_execution", input: "bash -lc 'npm test'" };
  const runs = [run("a", 1, "completed"), run("b", 5, "running")];
  assert.equal((await peekThread(client({ runs, turnItems: [command], messages: [said("Old answer", 2)] }), "t")).line, "npm test");
  assert.equal((await peekThread(client({ runs, turnItems: [command], messages: [said("## Now\n**Fixing** `it`", 6)] }), "t")).line, "Now Fixing it");
  const error = { id: "e", threadId: "t", runId: "b", type: "error", failure: { message: "Disconnected" } };
  assert.equal((await peekThread(client({ runs: [run("b", 5, "failed")], turnItems: [error], messages: [said("Halfway", 6)] }), "t")).line, "Disconnected");
  const { question } = await peekThread(client({ runs, turnItems: [{ id: "q", threadId: "t", runId: "b", type: "user_input_request", requestId: "r", title: "Pick",
    questions: [{ id: "v", question: "Which?", options: [{ label: "A" }] }] }],
  runtimeRequests: [{ id: "r", kind: "user_input", status: "pending", responseCapability: { type: "message" } }] }), "t");
  assert.deepEqual([question.id, question.kind, question.questions[0].question], ["r", "question", "Which?"]);
  // What the agent reported before it asked comes whole, with its paragraphs. Without a question nobody needs it.
  const report = { runs, messages: [said("**Eleven** changes.\n\n" + "Long. ".repeat(80), 6)] };
  assert.equal((await peekThread(client(report), "t")).said, undefined);
  const asks = await peekThread(client({ ...report, turnItems: [{ id: "q", threadId: "t", runId: "b", type: "user_input_request", requestId: "r", questions: [{ id: "v", question: "Which?", options: [] }] }],
    runtimeRequests: [{ id: "r", kind: "user_input", status: "pending", responseCapability: { type: "message" } }] }), "t");
  assert.match(asks.said, /^Eleven changes\.\n\nLong\./);
  assert.ok(asks.line.length <= 300 && asks.said.length > 300);
});

const settled = () => new Promise(resolve => setTimeout(resolve, 5));
const asks = (n, more) => ({ environmentId: "pc", threadId: "t", status: "waiting", ask: "t:question:" + n, time: n, ...more });

// Catches the answers to one question offered under the next, which would send the wrong answer.
test("a thread's row never keeps the answers of an earlier question", async () => {
  let reply = async () => [{ threadId: "t", question: { id: "1" } }];
  const lines = threadLines((...args) => reply(...args), () => {}, () => false);
  lines.sync([asks(1)]);
  await settled();
  assert.equal(lines.get(asks(1)).question.id, "1");
  // The same question stays on screen while something else about the thread changes, even if reading fails.
  reply = async () => { throw new Error("offline"); };
  lines.sync([asks(1, { time: 9 })]);
  assert.equal(lines.get(asks(1)).question.id, "1");
  lines.sync([asks(2)]);
  assert.equal(lines.get(asks(2)).question, undefined);
  await settled();
  assert.equal(lines.get(asks(2)).question, undefined);
  // The computer may also leave out a thread that it could not read.
  reply = async () => [];
  lines.refresh();
  await settled();
  reply = async () => [{ threadId: "t", question: { id: "2" } }];
  lines.refresh();
  await settled();
  assert.equal(lines.get(asks(2)).question.id, "2");
});

// Catches a busy list that floods a computer with reads, and reads for a page that nobody looks at.
test("the lines of a list are read one round at a time and only for a visible page", async () => {
  const reads = [], gates = [];
  let hidden = false;
  const lines = threadLines((environmentId, threadIds) => {
    reads.push([environmentId, threadIds.length]);
    const gate = Promise.withResolvers();
    gates.push(() => gate.resolve(threadIds.map(threadId => ({ threadId, line: "Works" }))));
    return gate.promise;
  }, () => {}, () => hidden);
  const list = time => Array.from({ length: 40 }, (_, i) => ({ environmentId: i % 2 ? "a" : "b", threadId: "t" + i, status: "running", time }));
  for (let i = 0; i < 12; i++) lines.sync(list(i));
  assert.deepEqual(reads, [["b", 20], ["a", 20]]);
  gates.splice(0).forEach(open => open());
  await settled();
  assert.equal(reads.length, 4, "all changes in between are one more round");
  gates.splice(0).forEach(open => open());
  await settled();
  assert.equal(reads.length, 4);
  hidden = true;
  lines.sync(list(99));
  lines.refresh();
  await settled();
  assert.equal(reads.length, 4);
  hidden = false;
  lines.refresh();
  assert.equal(reads.length, 6);
});

// Catches a view that closes before the answer still waiting on its page goes out, so the computer refuses it.
test("leaving the web page sends the waiting answer before its view closes", async () => {
  const web = source("web/page/web.js"), window = new EventTarget(), sent = [], answered = Promise.withResolvers();
  const view = { id: "v", controller: new AbortController(), leaving: new Set() };
  runInNewContext(["function closeView", 'window.addEventListener("pagehide"'].map(start =>
    web.slice(web.indexOf("\n" + start), web.indexOf("\n}", web.indexOf("\n" + start)) + (start.startsWith("window") ? 4 : 2))).join("\n"), {
    window, view, portal: undefined, clearSearch() {}, get: () => ({}),
    publish({ type }) {
      if (type !== "flushDraft") return;
      sent.push("answerTask");
      view.leaving.add(answered.promise);
    },
    async post(action) { sent.push(action); },
  });
  window.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(sent, ["answerTask"]);
  answered.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(sent, ["answerTask", "close"]);
});

test("Back and Forward pass between a Space and the threads opened around it", () => {
  const web = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const location = { pathname: "/", search: "", hash: "" };
  const entries = [{ state: null, hash: "" }];
  let at = 0;
  const put = (state, url) => {
    if (url) location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
    entries[at] = { state, hash: location.hash };
  };
  const history = {
    get state() { return entries[at].state; },
    replaceState: (state, _, url) => put(state, url),
    pushState(state, _, url) { entries.length = ++at; put(state, url); },
  };
  const context = { location, history, crypto, allSpaces: "all" };
  runInNewContext(web.match(/^const spaceHash = .*$/m)[0] + web.match(/^const visited = [\s\S]*?^}/m)[0] +
    "\nglobalThis.recordVisit = recordVisit; globalThis.visited = visited;", context);
  let shown;
  const open = route => { context.recordVisit(route, shown); shown = route; };
  // The page opens what the entry it lands on stands for.
  const go = by => {
    location.hash = entries[at += by].hash;
    const route = context.visited.get(history.state?.visit);
    if (route) open(route);
    return route?.threadId ?? location.hash;
  };
  const thread = threadId => ({ mode: "thread", threadId });
  const space = { mode: "space", spaceId: "personal" };
  open(thread("a"));
  assert.deepEqual(entries, [{ state: null, hash: "" }]);
  open(space);
  assert.equal(go(-1), "a");
  assert.equal(go(1), "#space/personal");
  open(space);
  open(thread("b"));
  assert.deepEqual([go(-1), go(1), go(-1)], ["a", "b", "a"]);
  open(thread("c"));
  open(space);
  assert.equal(go(-1), "c");
  assert.doesNotMatch(JSON.stringify(entries), /threadId|"[abc]"/);
});

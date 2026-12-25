// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { peekThread } from "../build/seszat/client/notices.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { spaceActivity } from "../client/view/integration.js";
import { threadLines } from "../client/view/thread-lines.js";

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
  const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, () => { if (home?.getSpace(kata(count))) found.resolve(); }, tasks);
  t.after(() => home.close());
  home.start();
  await found.promise;
  const own = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const grant = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const ask = async (method, spaceId) => (await grant.request({ method, spaceId }, t.signal)).data.value;
  return { dir, home, ledger, own, ask };
}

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
// returns after a reload, a hidden Space that leaks what was said, a close button on a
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
  assert.deepEqual(decisions, [{ project: "p", issue: "ab", title: "Choose", name: "plan", accept: true }]);
  assert.deepEqual(waiting, [{ key: "action/1", title: "Mail" }]);
  // Settled or not, a thread that still does something or asks is on the page.
  assert.deepEqual(spaceActivity("home", spaces, [row("a", { settled: true, background: true, outcome: "failed", stoppable: true }),
    row("b", { settled: true, waiting: true }), row("c", { settled: true, running: true })]).threads.map(t => t.threadId).sort(), ["a", "b", "c"]);
  // The caretaker's threads are here only while they do something.
  assert.deepEqual(spaceActivity("home", spaces, [row("a", { hiddenHelper: "caretaker", running: true }), row("b", { hiddenHelper: "caretaker", unread: true }),
    row("c", { hiddenHelper: "caretaker", outcome: "failed" }), row("d", { hiddenHelper: true, running: true })]).threads.map(t => t.threadId), ["a"]);
  const [hidden] = spaceActivity("case", spaces, [row("secret", { spaceId: "case", background: true, backgroundDescription: "secret" })]).threads;
  assert.deepEqual([hidden.hidden, hidden.title, hidden.line], [true, undefined, undefined]);
});

// Catches an open page that keeps an answered question, because the hosted page refreshes its list between view updates.
test("a change in the list of threads reaches the open page of a Space", () => {
  const web = source("web/page/web.js");
  const take = name => web.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0];
  const published = [];
  const run = runInNewContext(`let current = { mode: "space", spaceId: "home" }, nav, opened = true, portal;
    function renderNav(data) { nav = { ...data, waiting: [] }; }
    ${["spaceThreads", "refreshActivity", "showNavigation"].map(take).join("\n")}; showNavigation`, { spaceActivity, sending: () => false, publish: event => published.push(event) });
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

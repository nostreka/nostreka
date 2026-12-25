// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHome } from "../build/seszat/tet/service.mjs";
import { spaceStatus } from "../build/seszat/tet/space-status.mjs";
import { createTasksClient, proxyTasksRpc, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { changesFor, common, visibleTasks } from "../client/view/task-list.js";

// A home with a real ledger, asked the way a paired phone asks it. `ledger` is what an agent's ntsk reaches.
async function openHome(t, titles) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-task-board-"));
  const daemon = await startTasksDaemon({ dir });
  let home;
  t.after(async () => {
    home?.close();
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const tasks = createTasksClient(daemon.endpoint);
  const ledger = async (method, pathname, body) => {
    const { status, bodyBase64 } = await proxyTasksRpc({ method, pathname, headers: { "content-type": "application/json" },
      bodyBase64: body && Buffer.from(JSON.stringify({ actor: "agent", ...body })).toString("base64") }, daemon, { signal: t.signal });
    return { status, data: bodyBase64 ? JSON.parse(Buffer.from(bodyBase64, "base64")) : null };
  };
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "studio", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const refs = [];
  for (const title of titles) refs.push((await ledger("POST", issues, { title })).data.issue.short_id);
  const found = Promise.withResolvers();
  const id = "kata-" + project.uid.toLowerCase();
  home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, () => { if (home?.getSpace(id)) found.resolve(); }, tasks);
  home.start();
  await found.promise;
  const grant = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const ask = async (method, params, spaceId = "personal") => (await grant.request({ method, spaceId, params }, t.signal)).data.value;
  return { id, issues, refs, ledger, ask, home, tasks };
}

// Catches tasks past the hundredth missing from the board, an agent's word about the work getting lost, and a
// task that waits for the person missing from Your turn.
test("the board has every open task and what its agent says", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask } = await openHome(t, Array.from({ length: 104 }, (_, i) => "Task " + i));
  const say = (ref, now) => ledger("POST", `${issues}/${ref}/metadata`, { patch: { "nostreka.now": now } });
  await say(refs[0], { state: "accept", text: "Works on the phone.", next: "Open a thread and go back.", at: "2026-12-24T10:00:00Z" });
  await say(refs[1], { state: "invented", text: "Half done." });
  await say(refs[2], "Only words");
  await ledger("POST", `${issues}/${refs[3]}/actions/claim`, {});
  const board = await ask("taskBoard");
  assert.deepEqual(board.projects, [{ id, name: "studio" }]);
  assert.equal(board.tasks.length, 104);
  const row = ref => board.tasks.find(task => task.ref === ref);
  assert.deepEqual([row(refs[0]).stage, row(refs[0]).next, row(refs[0]).at], ["accept", "Open a thread and go back.", "2026-12-24T10:00:00.000Z"]);
  assert.deepEqual([row(refs[1]).stage, row(refs[1]).text], ["ready", "Half done."]);
  assert.deepEqual([row(refs[2]).stage, row(refs[2]).text], ["ready", "Only words"]);
  assert.equal(row(refs[3]).stage, "assigned");
  assert.equal((await ask("taskBoard", {}, id)).tasks.length, 104);
  assert.equal((await ask("catalog")).taskBoard, true);
});

// Catches a setting that wipes another one or the agent's words, and an undo that leaves traces.
test("settings change together, name what failed and can be taken back", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask } = await openHome(t, ["One", "Two"]);
  await ledger("POST", `${issues}/${refs[0]}/metadata`, { patch: { "nostreka.now": { state: "working", text: "Started." } } });
  await ledger("POST", `${issues}/${refs[0]}/actions/priority`, { priority: 3 });
  const before = (await ask("taskBoard")).tasks;
  const { changes, undo } = changesFor(before, { priority: 0, watch: true, involve: "decide" });
  const saved = await ask("changeTasks", { changes: [...changes, { project: id, ref: "zzzz", set: { watch: true } }] });
  assert.deepEqual(saved.failed, [{ project: id, ref: "zzzz" }]);
  for (const task of saved.tasks) assert.deepEqual([task.priority, task.watch, task.involve], [0, true, "decide"]);
  assert.equal(saved.tasks.find(task => task.ref === refs[0]).text, "Started.");
  await ask("changeTasks", { changes: undo });
  const plain = ({ updatedAt, ...task }) => task;
  const byRef = (a, b) => a.ref.localeCompare(b.ref);
  assert.deepEqual((await ask("taskBoard")).tasks.map(plain).sort(byRef), before.map(plain).sort(byRef));
  await assert.rejects(ask("changeTasks", { changes: [{ project: "personal", ref: refs[0], set: { watch: true } }] }), { status: 404 });
  await assert.rejects(ask("changeTasks", { changes: [{ project: id, ref: refs[0], set: { title: "Mine" } }] }), { status: 400 });
});

// Catches an agent closing what the person wanted to accept, a stale screen accepting it, a repeat, and words of the person that no agent will find.
test("a task to accept closes only with the person", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask } = await openHome(t, ["Drag with the mouse"]);
  const [ref] = refs, path = `${issues}/${ref}`;
  const close = () => ledger("POST", path + "/actions/close", { reason: "done", message: "Everything works and was checked on production.",
    evidence: [{ type: "external", account: "Checked by hand on production." }] });
  await ask("changeTasks", { changes: [{ project: id, ref, set: { involve: "accept" } }] });
  const refused = await close();
  assert.deepEqual([refused.status, refused.data.error.code], [409, "awaiting_acceptance"]);
  await ledger("POST", path + "/labels", { label: "needs-decision" });
  assert.equal((await ask("taskBoard")).tasks[0].stage, "decide");
  const answered = await ask("answerTask", { project: id, ref, action: "answer", text: "The cursor still jumps." });
  assert.deepEqual([answered.stage, answered.text], ["answered", "The cursor still jumps."]);
  await ask("answerTask", { project: id, ref, action: "answer", text: "The cursor still jumps." });
  await assert.rejects(ask("answerTask", { project: id, ref, action: "accept" }), { status: 409 });
  const { comments } = await ask("projectTasks", { issue: ref }, id);
  assert.deepEqual(comments.map(({ author, body }) => [author, body]), [["owner", "The cursor still jumps."]]);
  await ledger("POST", path + "/metadata", { patch: { "nostreka.now": { state: "accept", text: "Fixed." } } });
  assert.equal((await ask("answerTask", { project: id, ref, action: "accept", text: "ok" })).stage, "done");
  await assert.rejects(ask("answerTask", { project: id, ref, action: "accept" }), { status: 409 });
  // Without that wish an agent closes its own work as before.
  await ledger("POST", path + "/actions/reopen", {});
  await ask("changeTasks", { changes: [{ project: id, ref, set: { involve: "report" } }] });
  assert.equal((await close()).status, 200);
});

// Catches a decided task that stays in Your turn until every project was read again, and a slow read that brings it back.
test("a decided task leaves Your turn at once", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask, home, tasks } = await openHome(t, ["Drag with the mouse", "Pick a color"]);
  const say = (ref, state) => ledger("POST", `${issues}/${ref}/metadata`, { patch: { "nostreka.now": { state, text: "Ready." } } });
  await say(refs[0], "accept");
  await say(refs[1], "decide");
  const turn = async () => (await ask("catalog")).decisions.map(row => row.issue).sort();
  home.refreshProjects();
  while ((await turn()).length < 2) await new Promise(resolve => setTimeout(resolve, 20));
  // From here on every round reads what waits and then takes long over the threads of the tasks.
  const { request } = tasks, rounds = [Promise.withResolvers(), Promise.withResolvers()], open = Promise.withResolvers();
  let round = 0;
  tasks.request = async (method, path, options) => {
    if (path.includes("meta=seszat.threads")) {
      rounds[round++]?.resolve();
      await open.promise;
    }
    return request(method, path, options);
  };
  home.refreshProjects();
  await rounds[0].promise;
  await ask("answerTask", { project: id, ref: refs[0], action: "accept" });
  assert.deepEqual(await turn(), [refs[1]]);
  await ask("answerTask", { project: id, ref: refs[1], action: "answer", text: "Blue." });
  assert.deepEqual(await turn(), []);
  open.resolve();
  await rounds[1].promise;
  assert.deepEqual(await turn(), []);
});

// Catches an answer about how things stand that leaves out what waits, hides that part of the picture is missing, or
// takes a task for work in progress when no thread is on it.
test("the status of a Space says what waits, goes on and is missing", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask, home } = await openHome(t, ["Choose", "Try", "Store", "Pause", "New", "Closed"]);
  const say = (ref, now) => ledger("POST", `${issues}/${ref}/metadata`, { patch: { "nostreka.now": { at: "2026-12-24T10:00:00Z", ...now } } });
  await say(refs[0], { state: "decide", next: "Blue or green?" });
  await say(refs[1], { state: "accept" });
  await say(refs[2], { state: "waiting", text: "Sent to the store." });
  await ask("changeTasks", { changes: [{ project: id, ref: refs[3], set: { paused: true } }] });
  await ledger("POST", `${issues}/${refs[5]}/actions/close`, { reason: "done", message: "Everything works and was checked on production.",
    evidence: [{ type: "external", account: "Checked by hand on production." }] });
  // An agent of the person asks from a conversation in Personal, which holds the project.
  const read = params => home.call("agentSpaceStatus", "personal", { environmentId: "home", threadId: "talk", ...params }, t.signal, true);
  const status = await read();
  const titles = key => status[key].tasks.map(row => row.title).sort();
  assert.deepEqual([titles("waitsForPerson"), titles("waiting"), titles("paused"), status.notStarted, status.closedInLastDay],
    [["Choose", "Try"], ["Store"], ["Pause"], 1, { total: 1, titles: ["Closed"] }]);
  const choose = status.waitsForPerson.tasks.find(row => row.title === "Choose");
  assert.deepEqual([choose.task, choose.next, choose.since], [`studio#${refs[0]}`, "Blue or green?", "2026-12-24T10:00:00.000Z"]);
  assert.match(choose.link, /^nostreka:\/\/task\/\w{26}$/);
  assert.deepEqual([status.caretaker.mode, status.incomplete], ["off", { computersAway: ["Home"] }]);
  assert.equal((await read({ space: "studio" })).caretaker, undefined);
  await assert.rejects(read({ space: "nowhere" }), { status: 404 });
  const task = (ref, threadIds) => ({ project: "p", ref, uid: ref, title: ref, stage: "working", updatedAt: "2026-12-24T10:00:00Z", threadIds });
  const { working, threads } = spaceStatus({ projects: [{ id: "p", kataProject: "plan" }], board: { tasks: [task("a", ["one"]), task("b", ["two"])] },
    threads: [{ threadId: "one", title: "One", status: "running" }, { threadId: "two", title: "Two", status: "ended its turn" }], now: Date.now() });
  assert.deepEqual([working.tasks.map(row => row.threadAtWork), threads.total], [[true, false], 2]);
});

// Catches a link in a message that shows an old state, or a pause from there that does not reach the ledger.
test("a linked task tells its state and can be put on hold", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask } = await openHome(t, ["Drag with the mouse"]);
  const { uid } = (await ask("taskBoard")).tasks[0];
  await ledger("POST", `${issues}/${refs[0]}/metadata`, { patch: { "nostreka.now": { state: "working", text: "Started." }, "nostreka.go": true } });
  const about = { spaceId: id, issue: refs[0], title: "Drag with the mouse", go: true };
  assert.deepEqual(await ask("resolveTask", { uid }), { ...about, stage: "working" });
  assert.deepEqual(await ask("resolveTask", { uid, paused: true }), { ...about, stage: "paused", paused: true });
  assert.equal((await ask("taskBoard")).tasks[0].stage, "paused");
  assert.deepEqual(await ask("resolveTask", { uid, paused: false }), { ...about, stage: "working" });
  await assert.rejects(ask("resolveTask", { uid, paused: "yes" }), { status: 400 });
});

// Catches search that misses Polish letters or closed work, and a mixed setting shown as one value.
test("the list finds, orders and compares tasks", () => {
  const task = (ref, more) => ({ project: "p", ref, title: ref, stage: "ready", updatedAt: "2026-12-24T10:00:00Z", ...more });
  const tasks = [task("a", { title: "Przeciąganie dla agentów", stage: "done" }), task("b", { title: "Łącze", priority: 2, updatedAt: "2026-12-01T10:00:00Z" }),
    task("c", { stage: "from-the-future", priority: 1, watch: true })];
  const refs = view => visibleTasks(tasks, { tab: "open", ...view }, () => "studio").map(row => row.ref);
  assert.deepEqual(refs({ tab: "all", query: "PRZECIAGANIE agent" }), ["a"]);
  assert.deepEqual(refs({ tab: "all", query: "lacze" }), ["b"]);
  assert.deepEqual(refs({ tab: "all", query: "studio#c" }), ["c"]);
  assert.deepEqual(refs({ sort: "priority" }), ["c", "b"]);
  assert.deepEqual(refs({ sort: "oldest" }), ["b", "c"]);
  assert.deepEqual(refs({ stage: "assigned" }), ["c"]);
  assert.equal(common(tasks, "priority"), undefined);
  assert.equal(common(tasks, "involve"), "report");
  assert.deepEqual(changesFor(tasks, { watch: true }).changes.map(row => row.ref), ["a", "b"]);
});

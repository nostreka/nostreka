// SPDX-License-Identifier: MPL-2.0
// A computer's own delivery tool: a repository on another forge goes from the handover to a confirmed release, with the
// real ledger, the real host code and a fake command.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDeliveryTool, releaseOf, stateOf, targetsOf } from "../build/seszat/connect/delivery-tool.mjs";
import { createPullActions } from "../build/seszat/connect/pull-actions.mjs";
import { offered, releaseJobs } from "../build/seszat/connect/release-jobs.mjs";
import { covers } from "../build/seszat/shared/delivery-patterns.mjs";
import { createDeliveryGrants } from "../build/seszat/tet/delivery-grants.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullDelivery } from "../build/seszat/tet/pull-delivery.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { createReleaseTimetable, nextStart } from "../build/seszat/tet/release-timetable.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const minute = 60_000, hour = 60 * minute, sha = ch => ch.repeat(40), wait = { timeout: 30000 };
const link = n => `https://git.example/team/app/~pulls/${n}`;
const ok = [{ name: "CI", status: "success", url: "run-1" }], red = [{ name: "CI", status: "failure", url: "run-1" }];

// The command keeps its world in a file. `lose` acts and then dies without an answer.
const script = `import fs from "node:fs";
const [file, action] = process.argv.slice(2), ask = JSON.parse(fs.readFileSync(0, "utf8")), world = JSON.parse(fs.readFileSync(file));
const pull = world.pulls[ask.number], save = () => fs.writeFileSync(file, JSON.stringify(world));
if (action !== "pull" || world.away || (world.silent && ask.ask === "state" && pull.state === "merged")) process.exit(1);
let answer = {};
if (ask.ask === "target") answer = { account: "ada", accountId: world.account ?? "ada@forge", base: "main", branches: ["main"] };
else if (ask.ask === "state") answer = { ...pull, base: ask.base ? { state: pull.state, headSha: pull.head, baseBranch: "main", headParents: [], baseSha: "c".repeat(40), mergeState: "clean",
  overlap: [], overlapComplete: true, baseChecks: pull.before ?? [{ name: "CI", status: "success", url: "x" }], mergeCommitSha: pull.merge, mergeChecks: pull.mergeChecks } : undefined };
else if (ask.ask === "release") answer = world.release[ask.number];
else {
  if (ask.accountId !== (world.account ?? "ada@forge")) process.exit(1);
  world.log.push([ask.ask, ask.number, ask.head]);
  if (ask.ask === "merge") Object.assign(pull, { state: "merged", merge: String(ask.number).repeat(40), mergedAt: new Date().toISOString(), mergeChecks: pull.mergeChecks ?? [{ name: "CI", status: "success", url: "m" }] });
  if (ask.ask === "retry" && !world.slow) for (const key of ["checks", "mergeChecks"]) if (pull[key]) pull[key] = [{ name: "CI", status: "success", url: "run-2" }];
  save();
  if (world.lose) process.exit(1);
  answer = { merged: true };
}
process.stdout.write(JSON.stringify(answer));`;

async function open(t, { reviews = true, actions = ["merge", "update", "retry", "timetable"] } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-tool-")), secrets = join(dir, "userdata/secrets");
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(join(dir, "tool.mjs"), script);
  const file = join(dir, "world.json"), read = () => JSON.parse(fs.readFileSync(file));
  const world = change => { const now = fs.existsSync(file) ? read() : { pulls: {}, release: {}, log: [] }; change?.(now); fs.writeFileSync(file, JSON.stringify(now)); return now; };
  world();
  const timetable = [{ job: "train", zone: "UTC", hours: [0, 12] }];
  fs.writeFileSync(join(secrets, "release-jobs.json"), JSON.stringify({ command: [process.execPath, join(dir, "tool.mjs"), file], jobs: ["train", "promote"], pulls: ["git.example/*"], timetable }), { mode: 0o600 });
  const daemon = await startTasksDaemon({ dir });
  let db = new DatabaseSync(join(dir, "home.sqlite")), work = new DatabaseSync(join(dir, "work.sqlite")), delivery;
  t.after(async () => { delivery?.close(); db.close(); work.close(); await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint), kata = createKata(tasks);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "app", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const app = { id: "kata-" + project.uid.toLowerCase(), name: "App", kataProject: "app", parentId: "work" }, space = { id: "work", name: "Work" };
  const clock = { now: Date.now() }, jobs = [], asked = [];
  let handovers, grants;
  function start() {
    const tool = createDeliveryTool(() => releaseJobs(dir)), act = createPullActions(work, () => assert.fail("GitHub"), tool);
    handovers = createPullHandovers(db, { kata, getSpace: id => [app, space].find(row => row.id === id), findProject: () => app, now: () => clock.now,
      care: () => ({ reviews, work: [] }), automatic: op => grants.automatic(op), enrolled: (...args) => grants.enrolled(...args), tool: op => grants.tool(op) });
    const task = (row, signal) => kata.pullTask(app, row.ref, signal);
    grants = createDeliveryGrants(db, { handovers, task, now: () => clock.now, active: () => true,
      hosts: () => [{ environmentId: "host", name: "Desk", ready: true, actions: [], ...offered(dir) }],
      targets: (_, input, signal) => targetsOf(tool, null, input, signal), releases: (_, input, signal) => releaseOf(tool, null, input, signal), perform: (_, input, signal) => act(input, signal) });
    delivery = createPullDelivery(db, { handovers, grants, task, now: () => clock.now, every: 1e9,
      promote: async (id, order) => { jobs.push(order); }, releaseNow: (...args) => !!asked.push(args),
      look: (op, { accountId }, more, signal) => stateOf(tool, null, { repository: op.id.split("#")[0], number: Number(op.id.split("#")[1]), accountId, ...more }, signal) });
  }
  start();
  await grants.add(space, { repository: "git.example/*", base: "main", environmentId: "host", accountId: "ada@forge", actions });
  const make = (n, more) => world(now => {
    now.pulls[n] = { state: "open", draft: false, head: sha("a"), branch: "main", mergeability: "mergeable", fork: false, approvals: 0, hold: false, checks: ok, ...more };
    now.release[n] = { state: "tracked", job: "train", destinations: [{ place: "web", kind: "deployed", confirmed: false }, { place: "desk", kind: "installed", confirmed: false }] };
  });
  return { dir, world, make, clock, jobs, asked, kata, app, db: () => db,
    grants: () => grants, handovers: () => handovers, delivery: () => delivery,
    task: async (title, now) => (await tasks.request("POST", issues, { body: { title, actor: "agent", ...(now && { metadata: { "nostreka.now": now } }) } })).data.issue.short_id,
    meta: async ref => (await tasks.request("GET", `${issues}/${ref}`)).data.issue.metadata,
    set: async (ref, now) => kata.changePulls(app, ref, () => ({ "nostreka.now": now })),
    restart() { delivery.close(); db.close(); db = new DatabaseSync(join(dir, "home.sqlite")); start(); },
    hand: (n, more) => handovers.handOverPull({ ...app }, { pull: link(n), head: sha("a"), environmentId: "host", threadId: "author", ...more }),
    review: (n, verdict = "ok", text) => handovers.recordReview(app, { pull: link(n), head: sha("a"), verdict, text, threadId: "reviewer" }),
    async round(more = 3 * minute) { clock.now += more; await delivery.check(); } };
}
const confirm = (...places) => now => { for (const row of Object.values(now.release)) for (const item of row.destinations) if (places.includes(item.place)) Object.assign(item, { confirmed: true, sha: sha("e"), version: "v2" }); };

test("patterns cover everything below a path and nothing beside it", () => {
  assert.equal(covers(["git.example/*"], "git.example/team/app/deployment"), true);
  assert.equal(covers(["git.example/team/*"], "git.example/teams/app"), false);
  assert.equal(covers(["github.com/Studio/App"], "github.com/studio/app"), true);
  assert.equal(covers(undefined, "github.com/studio/app"), false);
});

// Catches a change that is merged twice, called released too early, or whose author loses what they wrote on the task.
test("a change goes from the handover to its last place once, and the author's words stay", wait, async t => {
  const home = await open(t), ref = await home.task("Zmiana dla ludzi", { state: "working", text: "Poprawiłem listę.", next: "Sprawdzić listę na telefonie.", at: "2026-01-01T00:00:00Z" });
  home.make(1);
  assert.equal((await home.hand(1, { task: "app#" + ref, back: { when: "live", why: "test it" } })).delivery, true);
  await home.round();
  assert.deepEqual(home.world().log, []);
  await home.review(1);
  await home.round();
  assert.deepEqual(home.world().log, [["merge", 1, sha("a")]]);
  await home.round();
  let { "nostreka.now": now, "nostreka.delivery": delivery } = await home.meta(ref);
  assert.equal(now.text, "Poprawiłem listę.");
  assert.match(now.next, /^Scalone\. Wyjdzie z najbliższym wydaniem\.\nSprawdzić listę na telefonie\.$/);
  assert.equal(now.state, "waiting");
  assert.equal(delivery.pulls[0].releasedAt, undefined);
  home.world(confirm("web"));
  home.restart();
  await home.round();
  assert.equal((await home.delivery().callbacks()).length, 0);
  home.world(confirm("desk"));
  await home.round();
  ({ "nostreka.now": now, "nostreka.delivery": delivery } = await home.meta(ref));
  assert.deepEqual([delivery.pulls[0].state, delivery.pulls[0].places, delivery.pulls[0].version], ["done", ["web", "desk"], "v2"]);
  assert.ok(delivery.pulls[0].releasedAt);
  const [back, ...more] = await home.delivery().callbacks();
  assert.equal(more.length, 0);
  assert.match(back.text, /live in web, desk/);
  await home.delivery().acknowledge(back.id);
  home.restart();
  await home.round();
  assert.equal((await home.delivery().callbacks()).length, 0);
  now = (await home.meta(ref))["nostreka.now"];
  assert.equal(now.state, "check");
  assert.match(now.next, /^Wydane: web, desk\.\nSprawdzić listę na telefonie\.$/);
  assert.equal(home.world().log.length, 1);
});

// Catches a second pull request that wipes what the author wrote on their common task.
test("the author's words survive every pull request of a task", wait, async t => {
  const home = await open(t), ref = await home.task("Zmiana", { state: "working", text: "Poprawiłem listę.", next: "Sprawdzić listę.", at: "2026-01-01T00:00:00Z" });
  for (const n of [1, 2]) {
    home.make(n);
    await home.hand(n, { task: "app#" + ref });
    await home.review(n);
  }
  for (let i = 0; i < 3; i++) await home.round();
  home.restart();
  home.world(confirm("web", "desk"));
  for (let i = 0; i < 2; i++) await home.round();
  const { state, text, next } = (await home.meta(ref))["nostreka.now"];
  assert.deepEqual([state, text, next], ["check", "Poprawiłem listę.", "Wydane: web, desk.\nSprawdzić listę."]);
});

// Catches an update that brings back words the author has replaced since, or loses those that only a pull request still has.
test("words kept with each pull request are taken over as they stand on the task", wait, async t => {
  const first = { text: "Pierwszy opis.", next: "Sprawdzić A." }, second = { text: "Drugi opis.", next: "Sprawdzić B." };
  for (const [shown, kept, expected] of [[second, [first, second], second], [first, [first, second], first], [undefined, [first], first], [undefined, [first, second], second]]) {
    const home = await open(t), ref = await home.task("Zmiana listy zadań");
    for (const n of [1, 2]) {
      home.make(n);
      home.clock.now += minute;
      await home.hand(n, { task: "app#" + ref });
      await home.review(n);
    }
    await home.round();
    // The database and the task as the earlier version left them.
    home.db().exec("DELETE FROM tet_task_words");
    kept.forEach((words, i) => {
      const id = `git.example/team/app#${i + 1}`, { uid } = home.handovers().byId(id).tasks[0];
      home.db().prepare("UPDATE tet_pull_handovers SET data=json_set(data,'$.words',json(?)) WHERE id=?").run(JSON.stringify({ [uid]: words }), id);
    });
    await home.set(ref, { state: "waiting", by: "nostreka", at: new Date().toISOString(), text: shown?.text ?? "Scalone.", ...(shown && { next: "Scalone.\n" + shown.next }) });
    home.restart();
    home.world(confirm("web", "desk"));
    for (let i = 0; i < 3; i++) await home.round();
    const { text, next } = (await home.meta(ref))["nostreka.now"];
    assert.deepEqual([text, next], [expected.text, "Wydane: web, desk.\n" + expected.next]);
  }
});

test("a lost merge answer is read back, and an outage is no result", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1);
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  home.world(now => { now.lose = true; });
  await home.round();
  home.world(now => { now.lose = false; now.away = true; });
  home.restart();
  await home.round();
  home.world(now => { now.away = false; });
  await home.round();
  await home.round();
  assert.deepEqual(home.world().log, [["merge", 1, sha("a")]]);
  assert.equal((await home.meta(ref))["nostreka.delivery"].pulls[0].state, "merged");
});

test("nothing is merged while a release holds the branch, and an urgent change asks for one release", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1, { hold: true });
  await home.hand(1, { task: "app#" + ref, now: "broken", skipReview: "a fresh agent has read it" });
  await home.round();
  assert.equal(home.world().log.length, 0);
  home.world(now => { now.pulls[1].hold = false; now.release[1].promote = [{ number: 7 }]; });
  for (let i = 0; i < 5; i++) await home.round();
  assert.deepEqual(home.asked, [["host", "train", "broken"]]);
  assert.equal(new Set(home.jobs.map(job => job.commandId)).size, 1);
  assert.equal(home.jobs[0].job, "promote");
});

test("failed checks are tried once more, then the author hears of it once", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1, { mergeChecks: red });
  home.make(2, { checks: red });
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  for (let i = 0; i < 3; i++) await home.round();
  assert.deepEqual(home.world().log, [["merge", 1, sha("a")], ["retry", 1, sha("a")]]);
  assert.equal((await home.delivery().problems()).length, 0);
  await home.hand(2, { task: "app#" + ref });
  await home.round();
  home.world(now => { now.pulls[2].checks = [{ ...red[0], url: "run-3" }]; });
  for (let i = 0; i < 4; i++) await home.round(12 * minute);
  assert.equal(home.world().log.filter(([action, n]) => action === "retry" && n === 2).length, 1);
  assert.equal((await home.delivery().problems()).length, 1);
});

test("a commit that slipped into the merge calls the author, and the change is still followed", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1);
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  home.world(now => { Object.assign(now.pulls[1], { state: "merged", head: sha("b"), merge: sha("1"), mergeChecks: ok }); });
  for (let i = 0; i < 3; i++) await home.round(20 * minute);
  assert.match((await home.delivery().problems())[0].text, /newer commit b{40}/);
  home.world(confirm("web", "desk"));
  await home.round(20 * minute);
  assert.equal((await home.meta(ref))["nostreka.delivery"].pulls[0].state, "done");
  const [left] = await home.delivery().problems();
  home.delivery().heard(left.id);
  assert.equal((await home.delivery().problems()).length, 0);
});

test("a dependent change waits for its place, and never for one that a change does not reach", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1);
  home.make(2);
  home.make(3);
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  await home.hand(2, { task: "app#" + ref, after: [{ pull: link(1), place: "desk", kind: "installed" }] });
  await home.review(2);
  await home.hand(3, { task: "app#" + ref, after: [{ pull: link(1), place: "phone", kind: "published" }] });
  await home.review(3);
  for (let i = 0; i < 4; i++) await home.round();
  assert.deepEqual(home.world().log.map(row => row[1]), [1]);
  assert.match((await home.delivery().problems())[0].text, /pulls\/3/);
  home.world(confirm("desk"));
  await home.round();
  assert.deepEqual(home.world().log.map(row => row[1]), [1, 2]);
});

test("a change is taken back, and only its own agents or the task's next one can go on", wait, async t => {
  const home = await open(t), ref = await home.task("Change"), other = await home.task("Other");
  home.make(1);
  await home.hand(1, { task: "app#" + ref });
  assert.equal((await home.hand(1, { task: "app#" + other, threadId: "stranger" })).status, "already-handed-over");
  assert.equal((await home.hand(1, { task: "app#" + ref, threadId: "successor", environmentId: "other" })).delivery, true);
  await home.delivery().cancel(home.app, { pull: link(1) });
  await home.round();
  await home.round();
  assert.equal(home.world().log.length, 0);
  assert.equal((await home.meta(ref))["nostreka.delivery"].pulls[0].state, "cancelled");
});

test("an agent that is still at the task keeps its state until it lets go", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1);
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  await home.set(ref, { state: "working", text: "More to do.", next: "Look at the list.", at: new Date().toISOString() });
  home.world(confirm("web", "desk"));
  for (let i = 0; i < 4; i++) await home.round();
  assert.equal((await home.meta(ref))["nostreka.now"].state, "working");
  await home.set(ref, { state: "waiting", text: "More to do.", next: "Look at the list.", at: new Date().toISOString() });
  await home.round(10 * minute);
  assert.equal((await home.meta(ref))["nostreka.now"].state, "check");
});

// Catches a second release after a restart or a lost answer, a missed hour that is lost, and one that runs without consent.
test("the timetable starts each hour once, catches up, and repeats an ID and not a release", async t => {
  const file = join(fs.mkdtempSync(join(tmpdir(), "nostreka-timetable-")), "home.sqlite");
  let db = new DatabaseSync(file), table;
  t.after(() => { table.close(); db.close(); });
  const clock = { now: Date.parse("2026-03-01T01:00:00Z") }, sent = [], told = [], world = { allowed: true, answers: [] };
  const zone = "UTC", timetable = [{ job: "train", zone, hours: [0, 3, 6] }, { job: "phone", zone, hours: [1, 2, 3, 4, 5, 6, 7], daily: true }];
  const start = () => { table = createReleaseTimetable(db, { computers: () => world.allowed ? [{ environmentId: "host", spaceId: world.space ?? "work", timetable }] : [], now: () => clock.now, every: 1e9,
    trouble: async (_, held) => { if (world.away) throw new Error("away"); told.push(held); },
    async run(space, order) { sent.push([order.job, order.commandId, order.inputs.reason]); const next = world.answers.shift() ?? { state: "done" }; if (next instanceof Error) throw next; return { allowed: true, ...next }; } }); };
  start();
  const round = async at => { if (at) clock.now = Date.parse(at); await table.check(); };
  await round();
  assert.deepEqual(sent, []);
  world.answers = [new Error("lost"), { state: "running" }, { state: "done" }];
  await round("2026-03-01T03:10:00Z");
  table.close();
  db.close();
  db = new DatabaseSync(file);
  start();
  await round();
  await round();
  assert.deepEqual(sent.map(row => row[0]), ["train", "train", "train"]);
  assert.equal(new Set(sent.map(row => row[1])).size, 1);
  world.answers = [{ state: "later" }];
  await round();
  await round("2026-03-01T04:00:00Z");
  await round("2026-03-01T05:00:00Z");
  assert.deepEqual(sent.slice(3).map(row => row[0]), ["phone", "phone"]);
  world.answers = [{ state: "held", reason: "CI\nred" }];
  world.away = true;
  assert.equal(table.ask("host", "train", "broken"), true);
  await round();
  world.away = false;
  await round();
  await round();
  assert.equal(sent.at(-1)[2], "broken");
  assert.deepEqual(told, [{ job: "train", reason: "CI\nred" }]);
  // Another Space allows it from now on. Neither sees what belongs to the other.
  world.space = "home";
  const only = id => space => space === id;
  assert.throws(() => table.release("train", "why", only("work")), error => error.status === 404);
  assert.deepEqual([table.read(only("work")).next, table.read(only("home")).releases], [[], []]);
  assert.ok(table.read(only("work")).releases.some(row => row.reason === "CI\nred"));
  world.allowed = false;
  const count = sent.length;
  await round("2026-03-01T06:30:00Z");
  assert.equal(sent.length, count);
  assert.equal(table.ask("host", "train", "x"), false);
});

// Catches a release that blocks every later one, a request that another Space carries out, and a failure told to the wrong one.
test("a release stays with the Space that started it when the consent moves", async t => {
  const db = new DatabaseSync(":memory:"), clock = { now: Date.parse("2026-03-01T01:00:00Z") }, world = { space: "a", away: true }, sent = [], told = [];
  const table = createReleaseTimetable(db, { now: () => clock.now, every: 1e9,
    computers: () => [{ environmentId: "host", spaceId: world.space, timetable: [{ job: "train", zone: "UTC", hours: [0, 3, 6] }] }],
    run: async (space, { inputs }) => { sent.push([space, inputs.reason]); return { allowed: true, state: "running" }; },
    outcome: async space => { assert.equal(space, "a"); return world.outcome; },
    trouble: async ({ spaceId }, { reason }) => { if (world.away) throw new Error("away"); told.push([spaceId, reason]); } });
  t.after(() => { table.close(); db.close(); });
  const round = async at => { if (at) clock.now = Date.parse(at); await table.check(); };
  await round();
  await round("2026-03-01T03:00:00Z");
  table.ask("host", "train", "a wants it");
  await round();
  world.space = "b";
  world.outcome = { state: "running" };
  await round();
  assert.deepEqual(sent.filter(([space]) => space === "b"), []);
  assert.match(table.read(id => id === "a").releases[0].reason, /another Space/);
  world.outcome = { state: "held", reason: "CI" };
  await round();
  await round();
  assert.deepEqual([told, sent.filter(([space]) => space === "b")], [[], []]);
  world.away = false;
  await round();
  assert.deepEqual(told, [["a", "CI"]]);
  await round("2026-03-01T06:00:00Z");
  assert.deepEqual(sent.at(-1), ["b", undefined]);
});

test("the next start follows the clock of its zone", () => {
  const at = Date.parse("2026-12-31T20:30:00Z"), row = { zone: "Europe/Warsaw", hours: [0, 12] };
  assert.equal(new Date(nextStart(row, at)).toISOString(), "2026-12-31T23:00:00.000Z");
});

// Catches a merged change that nobody follows any more, because the forge still named the old run or a retry was not allowed.
test("a red target branch never loses a merged change", wait, async t => {
  for (const [actions, slow] of [[undefined, true], [["merge"], false]]) {
    const home = await open(t, { actions }), ref = await home.task("Change");
    home.make(1, { mergeChecks: red });
    home.world(now => { now.slow = slow; });
    await home.hand(1, { task: "app#" + ref, back: { when: "live", why: "test it" } });
    await home.review(1);
    await home.round();
    await home.round();
    if (slow) {
      assert.equal((await home.delivery().problems()).length, 0);
      home.world(now => { now.pulls[1].mergeChecks = ok; });
      await home.round();
    } else assert.match((await home.delivery().problems())[0].text, /failed on the target branch/);
      assert.equal(home.delivery().list(() => true).length, 1);
    home.world(confirm("web", "desk"));
    await home.round(20 * minute);
    assert.equal((await home.meta(ref))["nostreka.delivery"].pulls[0].state, "done");
    assert.equal((await home.delivery().callbacks()).length, 1);
    // The release does not take back what the author has not heard yet.
    const left = await home.delivery().problems();
    assert.equal(left.length, slow ? 0 : 1);
    for (const { id } of left) home.delivery().heard(id);
    assert.equal((await home.delivery().problems()).length, 0);
  }
});

test("a merged change is not taken back, also when the merge was on its way", wait, async t => {
  const home = await open(t), ref = await home.task("Change"), refused = error => error.status === 409;
  home.make(1);
  await home.hand(1, { task: "app#" + ref, back: { when: "live", why: "test it" } });
  await home.review(1);
  await home.round();
  await assert.rejects(home.delivery().cancel(home.app, { pull: link(1) }), refused);
  home.world(confirm("web", "desk"));
  await home.round();
  assert.equal((await home.delivery().callbacks()).length, 1);
  // The merge leaves, its answer is lost, and the change is taken back before the next round.
  home.make(2);
  await home.hand(2, { task: "app#" + ref, back: { when: "live", why: "test it" } });
  await home.review(2);
  home.world(now => { now.lose = true; });
  const act = home.grants().run;
  home.grants().run = async (...args) => { await act(...args); throw new Error("lost"); };
  await home.round();
  home.grants().run = act;
  home.world(now => { now.lose = false; });
  await assert.rejects(home.delivery().cancel(home.app, { pull: link(2) }), refused);
  await home.handovers().cancel(home.app, { pull: link(2) });
  home.world(confirm("web", "desk"));
  for (let i = 0; i < 3; i++) await home.round();
  assert.equal((await home.meta(ref))["nostreka.delivery"].pulls.find(row => row.url === link(2)).state, "done");
  assert.equal((await home.delivery().callbacks()).length, 2);
  assert.equal(home.world().log.filter(row => row[1] === 2).length, 1);
});

test("a merge that nobody can read for a while is neither taken back nor lost", wait, async t => {
  const home = await open(t), ref = await home.task("Change"), refused = error => error.status === 409;
  home.make(1);
  await home.hand(1, { task: "app#" + ref, back: { when: "live", why: "test it" } });
  await home.review(1);
  // The merge goes through, and then the computer answers nothing.
  home.world(now => { now.lose = now.silent = true; });
  await home.round();
  for (let i = 0; i < 4; i++) await home.round();
  await assert.rejects(home.delivery().cancel(home.app, { pull: link(1) }), refused);
  await home.handovers().cancel(home.app, { pull: link(1) });
  await home.round();
  home.world(now => { now.lose = now.silent = false; });
  home.world(confirm("web", "desk"));
  for (let i = 0; i < 3; i++) await home.round();
  assert.deepEqual(home.world().log, [["merge", 1, sha("a")]]);
  assert.equal((await home.meta(ref))["nostreka.delivery"].pulls[0].state, "done");
  assert.equal((await home.delivery().callbacks()).length, 1);
});

test("whoever asked to come back after the merge hears once, whatever its checks and release do", wait, async t => {
  for (const mergeChecks of [[{ name: "CI", status: "pending", url: "run-1" }], red]) {
    const home = await open(t, { actions: ["merge"] }), ref = await home.task("Change");
    home.make(1, { mergeChecks });
    await home.hand(1, { task: "app#" + ref, back: { when: "merged", why: "go on" } });
    await home.review(1);
    await home.round();
    const [back] = await home.delivery().callbacks();
    assert.equal(back.outcome, "merged");
    await home.delivery().acknowledge(back.id);
    home.world(now => { now.pulls[1].mergeChecks = ok; now.release[1] = { state: "superseded" }; });
    for (let i = 0; i < 3; i++) await home.round(20 * minute);
    assert.equal((await home.delivery().callbacks()).length, 0);
  }
});

test("a consent for one account does not merge under another", wait, async t => {
  const home = await open(t), ref = await home.task("Change");
  home.make(1);
  await home.hand(1, { task: "app#" + ref });
  await home.review(1);
  home.world(now => { now.account = "eve@forge"; });
  for (let i = 0; i < 3; i++) await home.round();
  assert.equal(home.world().log.length, 0);
  home.world(now => { now.account = "ada@forge"; });
  for (let i = 0; i < 2; i++) await home.round();
  assert.equal(home.world().log.length, 1);
});

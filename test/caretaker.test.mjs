// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { balanced, createAutonomy, limits, offers, questions, standards, why } from "../build/seszat/tet/autonomy.mjs";
import { brief, createCaretaker, planWork, threadActivity } from "../build/seszat/tet/caretaker.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { createFrictionReports } from "../build/seszat/tet/friction-reports.mjs";
import { caseWrite } from "../build/seszat/tet/task-board.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { handing, judging } from "../build/seszat/tet/pull-reviews.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const minute = 60_000, hour = 60 * minute;

// A real ledger with a work host whose threads the test drives. Time moves only when the test says so.
async function openSpace(t, titles) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-caretaker-"));
  const daemon = await startTasksDaemon({ dir });
  const database = join(dir, "home.sqlite");
  let db = new DatabaseSync(database), handovers;
  const tasks = createTasksClient(daemon.endpoint);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "studio", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const refs = [];
  for (const title of titles) refs.push((await tasks.request("POST", issues, { body: { title, actor: "agent" } })).data.issue.short_id);
  const studio = { id: "kata-" + project.uid.toLowerCase(), name: "Studio", kataProject: "studio", parentId: "work" };
  const space = { id: "work", name: "Work" };
  const clock = { now: Date.now() }, threads = new Map(), sent = [];
  const world = { away: false, lose: false };
  const kata = createKata(tasks), { board, changePulls } = kata;
  kata.changePulls = async (...args) => {
    if (world.ledgerAway) throw Object.assign(new Error("Offline"), { status: 503 });
    return changePulls(...args);
  };
  kata.board = async (...args) => world.unread ? { projects: [], tasks: [], partial: true } : board(...args);
  const receipts = () => createPullHandovers(db, { kata, getSpace: id => [studio, space].find(row => row.id === id), now: () => clock.now,
    findProject: () => studio, care: owner => caretaker.read(owner), reported: () => !!world.reported });
  handovers = receipts();
  const open = () => createCaretaker(db, {
    handovers, reported: id => !!world.reported && id === studio.id, problems: async () => world.problems?.() ?? [],
    callbacks: async () => world.callbacks?.() ?? [], acknowledge: async id => world.acknowledged(id),
    reports: async (s, signal) => world.reports ? world.reports(s, signal) : { reports: [] },
    repairs: async (s, signal) => world.repairs ? world.repairs(s, signal) : 0,
    autonomy: () => world.autonomy ?? balanced,
    kata: { ...kata, async board(...args) {
      const board = await kata.board(...args);
      return { ...board, tasks: board.tasks.filter(task => !world.elsewhere?.includes(task.ref)) };
    } }, spaces: () => world.archived ? [] : [space], projectsIn: (_, all) => world.folded && !all ? [] : [studio], changed() {}, now: () => clock.now, every: 1e9,
    spaceOf: () => space.id,
    readers: new Map([["host", { ready: true, environmentId: "host", connect: true,
      scheduleFailures: (restore, signal) => world.scheduled?.("scheduleFailures", { restore }, signal) ?? [],
      client: { threads: { list: async () => { if (world.restarting) throw Object.assign(new Error("Restarting"), { status: 503 }); return [...threads.values()].map(row => ({ ...row.shell })); } } } }],
      ...(world.unreachable ? [["laptop", { ready: false }]] : [])]),
    taskHost: () => { if (world.away) throw Object.assign(new Error("Away"), { status: 503 }); return "host"; },
    async start(s, { title, text, commandId }) {
      if (world.refused) throw Object.assign(new Error("Limits"), { status: 429 });
      const id = "thread-" + commandId;
      if (!threads.has(id)) {
        threads.set(id, { shell: { id, updatedAt: new Date(clock.now).toISOString(), activeRunId: "run" }, result: { status: "working", runId: "run" } });
        sent.push({ id, title, text });
        world.started?.();
      }
      if (world.lose) throw Object.assign(new Error("Lost"), { status: 503 });
      return { ref: { source: "seszat", environmentId: "host", threadId: id }, messageId: "first" };
    },
    result: async (s, { ref }) => {
      if (world.restarting) throw Object.assign(new Error("Restarting"), { status: 503 });
      world.looked?.();
      return threads.get(ref.threadId).result;
    },
    // A work host takes nothing but a UUID as the ID of a command.
    async adopt(s, { ref, commandId }) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(commandId)) throw Object.assign(new Error("Invalid work."), { status: 400 });
      world.adopted = ref.threadId;
    },
    // The computer closes a thread unless the person wrote in it, pinned it or something still runs there.
    async settle(s, { ref, known, discard, expected }) {
      const { shell, wrote = [], pinned } = threads.get(ref.threadId);
      world.asked = (world.asked ?? 0) + 1;
      world.beforeSettle?.(shell);
      if (expected !== !!shell.settledAt) return { settled: !!shell.settledAt, discarded: false };
      if (shell.activeRunId) throw Object.assign(new Error("Busy"), { status: 503 });
      if (wrote.some(id => !known.includes(id))) return { settled: false, person: true };
      if (pinned) return { settled: false };
      shell.settledAt ??= new Date(clock.now).toISOString();
      if (!discard || world.older) return { settled: true };
      (world.discarded ??= []).push(ref.threadId);
      return { settled: true, discarded: true };
    },
    async write(s, { ref, text, commandId }) {
      if (world.closed) throw Object.assign(new Error("Closed"), { status: 403 });
      sent.push({ id: ref.threadId, text, nudge: true });
      Object.assign(threads.get(ref.threadId), { result: { status: "working", runId: commandId } });
      Object.assign(threads.get(ref.threadId).shell, { activeRunId: commandId, settledAt: null, latestUserAuthoredMessageAt: new Date(clock.now).toISOString() });
      if (world.lose) throw Object.assign(new Error("Lost"), { status: 503 });
    },
  });
  let caretaker = open();
  t.after(async () => {
    caretaker.close();
    db.close();
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    refs, sent, threads, world, clock,
    say: (ref, now) => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: { "nostreka.now": { at: new Date(clock.now).toISOString(), ...now } } } }),
    set: (ref, set) => kata.change([studio], [{ project: studio.id, ref, set }], t.signal),
    answer: (ref, text) => kata.answer(studio, { ref, action: "answer", text }, t.signal),
    async stage(ref) { return (await kata.board([studio], t.signal)).tasks.find(task => task.ref === ref); },
    // A thread the person started works on the task.
    async join(ref, id, more) {
      threads.set(id, { shell: { id, updatedAt: new Date(clock.now).toISOString(), activeRunId: null, ...more }, result: { status: "completed", runId: "run" } });
      const { threadIds = [] } = (await kata.board([studio], t.signal)).tasks.find(task => task.ref === ref);
      const pathname = `${issues}/${ref}/metadata`;
      const body = { actor: "agent", patch: { "seszat.threads": [...threadIds, id] } };
      const checked = await caseWrite(tasks, { method: "POST", pathname, headers: { "x-seszat-thread-id": id },
        body: JSON.stringify(body) }, t.signal, () => true);
      await tasks.request("POST", pathname, { body: checked ? JSON.parse(checked) : body });
    },
    // The conversation that leads a matter, which the home writes down when it creates the task.
    lead: (ref, threadId) => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: { "nostreka.caseOwner": { environmentId: "host", threadId } } } }),
    // Makes a task a part of another one.
    part: (ref, parent) => tasks.request("POST", `${issues}/${ref}/links`, { body: { actor: "agent", type: "parent", to_ref: parent } }),
    block: (ref, blocker) => tasks.request("POST", `${issues}/${blocker}/links`, { body: { actor: "agent", type: "blocks", to_ref: ref } }),
    under: (ref, plan) => tasks.request("POST", `${issues}/${ref}/links`, { body: { actor: "agent", type: "parent", to_ref: plan } }),
    // The thread's turn ends.
    stop(id, status) {
      const row = threads.get(id);
      row.shell.activeRunId = null;
      row.shell.status = status;
      row.result = { ...row.result, status };
    },
    async mode(mode) { caretaker.set(space, { mode }); await caretaker.check(); },
    async most(threads) { caretaker.set(space, { threads }); await caretaker.check(); },
    async reviews(on) { caretaker.set(space, { reviews: on }); await caretaker.check(); },
    // An agent hands a version of its pull request over, and a reviewer says what it found.
    hand: (ref, url, head, more) => kata.changePulls(studio, ref, handing(url, { head, at: new Date(clock.now).toISOString(), ...more }), t.signal),
    move: id => { studio.parentId = space.id = id; },
    handed: () => handovers.handed(t.signal),
    judge: (pull, head, verdict, text, threadId = "reviewer") => handovers.recordReview(space, { pull, head, verdict, text, threadId }, t.signal),
    writeVerdict: (ref, url, head, verdict, text) => kata.changePulls(studio, ref, judging(url, { head, verdict, text, at: new Date(clock.now).toISOString() }), t.signal),
    async verdict(ref, url) { return (await kata.handed(t.signal)).find(row => row.ref === ref).pulls.find(pull => pull.url === url).review?.verdict; },
    bind: repository => tasks.request("POST", "/api/v1/projects", { body: { name: "studio", alias: { identity: repository, kind: "git" }, actor: "agent" } }),
    async board() { return (await kata.board([studio], t.signal)).tasks; },
    setting: () => (({ mode, threads }) => [mode, threads])(caretaker.read(space)),
    async pass(time = 0) { clock.now += time; await caretaker.check(); },
    async restart() { caretaker.close(); db.close(); db = new DatabaseSync(database); handovers = receipts(); caretaker = open(); },
    submit: (ref, args) => handovers.handOverPull(space, { task: "studio#" + ref, environmentId: "host", threadId: "child", parentThreadId: "author", ...args }, t.signal),
    status: (pull, threadId = "child") => handovers.pullStatus(space, { pull, threadId }, t.signal),
    patch: (ref, patch) => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch } }),
    hidden(id) {
      const item = { ref: { environmentId: "host", threadId: id } };
      caretaker.hide([item]);
      return item.hiddenHelper;
    },
    show: id => caretaker.show(id),
    closed: id => !!threads.get(id).shell.settledAt,
    end: ref => tasks.request("POST", `${issues}/${ref}/actions/close`, { body: { actor: "agent", reason: "done", message: "Everything works and was checked on production.", evidence: [{ type: "external", account: "Checked by hand on production." }] } }),
    reopen: ref => tasks.request("POST", `${issues}/${ref}/actions/reopen`, { body: { actor: "agent" } }),
    // The person writes in a thread.
    write: id => { threads.get(id).shell.latestUserAuthoredMessageAt = new Date(clock.now).toISOString(); },
    owns: id => caretaker.owns(id),
    host: () => caretaker.read(space).host,
    past: () => caretaker.past(space.id, 0, clock.now + 1),
    work: () => caretaker.read(space).work.map(row => row.tasks.map(task => task.ref)),
    read: () => caretaker.read(space),
    check: () => caretaker.check(),
    space, studio, kata, tasks,
    get db() { return db; },
  };
}

// Catches a report that puts today's limit beside old results, or takes a visit that only checks for building.
test("the caretaker remembers its settings and which threads only checked", { timeout: 30000 }, async t => {
  const { refs, sent, say, set, mode, most, pass, restart, past, clock } = await openSpace(t, ["Check", "First"]);
  const began = clock.now;
  await say(refs[0], { state: "check" });
  await set(refs[1], { priority: 0 });
  await mode("care");
  await pass(hour);
  await most(5);
  await most(5);
  await restart();
  const { limits, visits, resumed } = past();
  assert.deepEqual(limits.map(row => [row.at - began, row.mode, row.threads]), [[0, "care", 3], [hour, "care", 5]]);
  assert.deepEqual([...visits], sent.filter(row => row.title.startsWith("Check: ")).map(row => row.id));
  assert.deepEqual([sent.length, visits.size, resumed], [2, 1, []]);
});

// Catches the caretaker spending the person's limits on tasks they did not ask for, and one that ignores a pause.
test("a watching caretaker starts only what the person put first", { timeout: 30000 }, async t => {
  const { refs, sent, set, mode, work } = await openSpace(t, ["Any", "First", "Paused"]);
  await set(refs[1], { priority: 0 });
  await set(refs[2], { priority: 0, paused: true });
  await mode("off");
  assert.equal(sent.length, 0);
  await mode("care");
  assert.deepEqual(work(), [[refs[1]]]);
  assert.equal(sent[0].title, "First");
  assert.match(sent[0].text, new RegExp(`studio#${refs[1]}: First`));
  await mode("act");
  assert.deepEqual(work().flat().sort(), [refs[0], refs[1]].sort());
  assert.equal(sent.length, 2);
});

// Catches a round that keeps starting threads, or writing in one, in a Space the person archived meanwhile.
test("archiving a Space stops the caretaker in the middle of a round", { timeout: 30000 }, async t => {
  const { sent, stop, mode, pass, world } = await openSpace(t, ["One", "Two"]);
  world.started = () => { world.archived = true; };
  await mode("act");
  assert.equal(sent.length, 1);
  await pass(minute);
  assert.equal(sent.length, 1);
  // Restored, it goes on. Archived again while it reads how a thread ended, it asks that thread for nothing.
  world.archived = false;
  world.started = undefined;
  await pass(minute);
  assert.equal(sent.length, 2);
  for (const { id } of sent) stop(id, "completed");
  await pass(minute);
  world.looked = () => { world.archived = true; };
  await pass(31 * minute);
  assert.equal(sent.length, 2);
});

// Catches a second thread for the same task after a lost answer or a restart of the home.
test("a lost answer never starts a task twice", { timeout: 30000 }, async t => {
  const { refs, sent, set, mode, pass, restart, work, host, world } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  world.lose = true;
  await mode("care");
  assert.deepEqual([work(), host()], [[], false]);
  await restart();
  world.lose = false;
  await pass(minute);
  await pass(minute);
  assert.equal(sent.length, 1);
  assert.deepEqual([work(), host()], [[[refs[0]]], undefined]);
});

// Catches work that stops without a word, endless retries, and an answer nobody picks up.
test("stopped work is resumed once, then the person decides, and whoever asked goes on", { timeout: 30000 }, async t => {
  const { refs, sent, set, say, stop, answer, mode, pass, stage } = await openSpace(t, ["First"]);
  const [ref] = refs;
  await set(ref, { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  await say(ref, { state: "working", text: "Zacząłem." });
  stop(id, "completed");
  await pass(minute);
  assert.equal(sent.length, 1);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[1].id, sent[1].nudge], [2, id, true]);
  stop(id, "completed");
  await pass(minute);
  await pass(31 * minute);
  assert.equal((await stage(ref)).stage, "decide");
  assert.match((await stage(ref)).text, /^Opiekun .* Zacząłem\.$/);
  await pass(12 * hour);
  assert.equal(sent.length, 2);
  await answer(ref, "Try it without the cache.");
  await pass(minute);
  // A thread that got stuck twice makes room for a new one.
  assert.deepEqual([sent.length, sent[2].nudge], [3, undefined]);
  await say(ref, { state: "decide", next: "Which one?" });
  stop(sent[2].id, "completed");
  await pass(minute);
  await answer(ref, "The blue one.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[3].id, sent[3].nudge], [4, sent[2].id, true]);
});

for (const together of [false, true]) test(`the case owner working on a part keeps the answer (together: ${together})`, async t => {
  const { refs: [plan, step], lead, part, join, set, say, answer, mode, pass, sent, stop } = await openSpace(t, ["Plan", "Step"]);
  await lead(plan, "mine");
  await part(step, plan);
  await lead(step, "mine");
  if (together) await set(plan, { involve: "together" });
  await join(step, "mine", { activeRunId: "work" });
  await say(step, { state: "working" });
  await mode("care");
  await pass(7 * hour);
  assert.equal(sent.length, 0);
  await say(step, { state: "decide", next: "Which colour?" });
  stop("mine", "completed");
  await answer(step, "Green");
  await pass(minute);
  assert.deepEqual(sent.map(row => row.id), ["mine"]);
});

test("a comment by the case owner on a single task keeps the answer with the worker", async t => {
  const { refs: [ref], lead, join, say, answer, mode, pass, sent } = await openSpace(t, ["Single"]);
  await lead(ref, "owner");
  await join(ref, "worker");
  await say(ref, { state: "decide", next: "Which colour?" });
  await join(ref, "owner");
  await answer(ref, "Green");
  await mode("care");
  await pass(minute);
  assert.deepEqual(sent.map(row => row.id), ["worker"]);
});

// Catches an answer that starts a stranger while the person's own thread waits for it, one that thread hears over and
// over, and that thread disappearing from the person's list.
test("an answer goes to the person's thread that asked", { timeout: 30000 }, async t => {
  const { refs, sent, world, join, say, stop, answer, mode, pass, hidden, restart } = await openSpace(t, ["Talk", "Closed", "Refused"]);
  await mode("care");
  await join(refs[0], "mine");
  await join(refs[0], "helper", { lineage: { relationshipToParent: "subagent", parentThreadId: "mine" } });
  await say(refs[0], { state: "decide", next: "Shall we build it?" });
  await answer(refs[0], "Details first.");
  await pass(minute);
  assert.deepEqual(sent, [{ id: "mine", text: `> studio#${refs[0]}: Talk\n\nDetails first.`, nudge: true }]);
  assert.equal(world.adopted, "mine");
  // It talks with the person and forgets to say so on the task.
  stop("mine", "completed");
  for (let i = 0; i < 4; i++) await pass(hour);
  await restart();
  await pass(minute);
  assert.deepEqual([sent.length, hidden("mine")], [1, undefined]);
  await pass(3 * hour);
  assert.deepEqual([sent.length, sent[1].nudge], [2, undefined]);
  // A thread the person closed stays closed, and one that takes no message does not lose the answer.
  await join(refs[1], "done", { settledAt: new Date().toISOString() });
  await say(refs[1], { state: "decide", next: "Shall we build it?" });
  await answer(refs[1], "Yes.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].nudge], [3, undefined]);
  world.closed = true;
  await join(refs[2], "locked");
  await say(refs[2], { state: "decide", next: "Shall we build it?" });
  await answer(refs[2], "Yes.");
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[3].nudge], [4, undefined]);
});

// Catches the caretaker taking up, resuming, checking or closing what the person does only together with an agent, and an answer
// of theirs that starts an agent of its own.
test("what is done only with the person stays with them", { timeout: 30000 }, async t => {
  const { refs, sent, world, say, set, join, stop, answer, mode, pass, work } =
    await openSpace(t, ["First", "Stopped", "Finished", "Next", "Asked", "Asked and closed", "Waiting to start", "Two talks"]);
  const [first, stopped, finished, , asked, closed, unsent, two] = refs;
  for (const ref of refs) await set(ref, { involve: "together" });
  await set(first, { priority: 0 });
  await say(stopped, { state: "working" });
  await say(finished, { state: "check" });
  await join(asked, "mine");
  await join(closed, "gone", { settledAt: new Date().toISOString() });
  // One of them asked and was closed, the other only left a note.
  await join(two, "asker", { settledAt: new Date().toISOString() });
  await join(two, "passer-by");
  for (const ref of [asked, closed, two]) {
    await say(ref, { state: "decide", next: "Wipe the disks?" });
    await answer(ref, "Not yet.");
  }
  await mode("act");
  for (let i = 0; i < 40; i++) await pass(hour);
  assert.deepEqual(sent.map(row => [row.id, row.text]), [["mine", `> studio#${asked}: Asked\n\nNot yet.`]]);
  // This one was about to start when the person took it over.
  world.lose = true;
  await set(unsent, { involve: "report", priority: 0 });
  await pass(minute);
  await set(unsent, { involve: "together" });
  world.lose = false;
  const { length } = sent;
  // Nor does it start while the ledger can't be read.
  world.unread = true;
  await pass(minute);
  world.unread = false;
  for (let i = 0; i < 3; i++) await pass(minute);
  assert.deepEqual([length, sent.length, work()], [2, 2, []]);
  // Handed back, it goes on like any other task.
  await set(first, { involve: "report" });
  await pass(minute);
  assert.ok(sent.at(-1).text.includes("#" + first));
});

// Catches an order that still tells the agent to ask, and the caretaker asking by itself what the person handed over.
test("what the person handed over goes on without questions", { timeout: 30000 }, async t => {
  const { refs, sent, say, set, join, answer, stop, stage, mode, pass } = await openSpace(t, ["Alone", "Usual", "In a talk"]);
  const [alone, usual, talk] = refs;
  await set(alone, { involve: "trust", priority: 0 });
  await set(usual, { priority: 0 });
  await set(talk, { involve: "trust" });
  await join(talk, "mine");
  await say(talk, { state: "decide", next: "Which color?", reason: "hands" });
  await answer(talk, "Ogarnij to sam");
  await mode("care");
  const order = ref => sent.find(row => row.text.includes("#" + ref));
  assert.match(order(alone).text, /trusts you to handle this without them/);
  assert.doesNotMatch(order(usual).text, /trusts you to handle this/);
  assert.match(order(talk).text, /^> studio#.*\n\nOgarnij to sam\n\nThe person trusts you to handle this/);
  // Their threads end without a result, also after the reminder.
  for (let i = 0; i < 6; i++) {
    for (const ref of [alone, usual]) stop(order(ref).id, "completed");
    await pass(hour);
  }
  assert.equal((await stage(usual)).stage, "decide");
  const { stage: now, wakeAt } = await stage(alone);
  assert.equal(now, "waiting");
  assert.ok(wakeAt);
});

// Catches the trust in one task spreading to another that the same thread checks.
test("a thread with several tasks trusts itself only with those handed over", { timeout: 30000 }, async t => {
  const { refs: [handed, usual], sent, say, set, stop, mode, pass } = await openSpace(t, ["Handed over", "Usual"]);
  await set(handed, { involve: "trust" });
  await set(usual, { involve: "decide" });
  for (const ref of [handed, usual]) await say(ref, { state: "check" });
  await mode("care");
  assert.equal(sent.length, 1);
  stop(sent[0].id, "completed");
  for (let i = 0; i < 2; i++) await pass(hour);
  assert.equal(sent[1].nudge, true);
  for (const { text } of sent) assert.ok(text.includes(`About studio#${handed}: The person trusts you`));
  assert.match(sent[1].text, /If you cannot go on, try another way\. Ask the person with `decide` only for one of the reasons[^.]*\. About/);
});

// Catches a plan that stops at the person's checkpoint while nothing tells them, and their answer that reaches nobody.
test("finished work puts the question on the person's own task, and their answer starts an agent", { timeout: 30000 }, async t => {
  const { refs, sent, threads, say, set, block, answer, end, stop, mode, pass, stage } =
    await openSpace(t, ["Debate", "Checkpoint", "Needs more", "Other work", "Not theirs"]);
  const [debate, checkpoint, more, other, plain] = refs;
  for (const ref of [checkpoint, more]) await set(ref, { involve: "together" });
  for (const ref of [checkpoint, more, plain]) await block(ref, debate);
  await block(more, other);
  await say(other, { state: "waiting" });
  await set(debate, { priority: 0 });
  await mode("care");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`clears the way for studio#${checkpoint}, which the person keeps`));
  await say(checkpoint, { state: "decide", next: "Go on?" });
  await end(debate);
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(sent.length, 1);
  await answer(checkpoint, "Go on without the machine.");
  await pass(minute);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, new RegExp(`studio#${checkpoint}[^]*Do exactly what the answer says and nothing beyond it`));
  // Work that stops halfway through an answer is not forgotten either.
  await say(checkpoint, { state: "working" });
  stop(sent[1].id, "completed");
  await pass(minute);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[2].id, sent[2].nudge], [3, sent[1].id, true]);
  await end(checkpoint);
  stop(sent[1].id, "completed");
  await pass(minute);
  assert.equal((await stage(checkpoint)).stage, "done");
  assert.equal(threads.size, 2);
});

// Catches questions to the person about work that only ran into the limits of its models.
test("failed turns are tried again for hours before the person hears of them", { timeout: 30000 }, async t => {
  const { refs, sent, set, stop, mode, pass, stage } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  for (const hours of [0.5, 1, 2, 4]) {
    const before = sent.length;
    stop(sent[0].id, "failed");
    await pass();
    await pass((hours - 0.1) * hour);
    assert.equal(sent.length, before);
    await pass(0.2 * hour);
    assert.deepEqual([sent.length, (await stage(refs[0])).stage], [before + 1, "ready"]);
  }
  stop(sent[0].id, "failed");
  await pass();
  await pass(9 * hour);
  assert.equal((await stage(refs[0])).stage, "decide");
});

// Catches a question about work that only keeps failing, a try every day without an end, and a count that a try itself resets.
test("with a daily report stopped work is tried ever more rarely, then its cause is looked for once", { timeout: 30000 }, async t => {
  const { refs: [ref], sent, world, clock, set, say, stop, mode, pass, stage, restart } = await openSpace(t, ["Szybszy start"]);
  world.reported = true;
  await set(ref, { priority: 0 });
  await mode("care");
  const day = 24 * hour, orders = () => sent.filter(row => !row.nudge);
  // The thread ends twice without a result. In between it may or may not have written something.
  async function stall(text) {
    const { id } = orders().at(-1);
    if (text) await say(ref, { state: "working", text });
    for (let i = 0; i < 2; i++) {
      stop(id, "completed");
      await pass(minute);
      await pass(31 * minute);
    }
  }
  const waits = async days => {
    const { stage: now, wakeAt } = await stage(ref);
    assert.deepEqual([now, Math.round((Date.parse(wakeAt) - clock.now) / day)], ["waiting", days]);
  };
  await stall("Test pada.");
  for (const [i, days] of [1, 2, 4, 8].entries()) {
    await waits(days);
    if (i === 1) await restart();
    await pass((days - 0.1) * day);
    assert.equal(orders().length, i + 1);
    await pass(0.2 * day);
    assert.equal(orders().length, i + 2);
    assert.match(orders().at(-1).text, /go about it in another way/);
    await stall(i % 2 ? "Próba znów się nie udała." : undefined);
  }
  assert.equal((await stage(ref)).text.match(/Ostatni zapis/g).length, 1);
  await pass(minute);
  assert.equal(orders().length, 6);
  assert.match(orders().at(-1).text, /Find out why, once and thoroughly/);
  // Something outside stands in the way.
  await say(ref, { state: "waiting", text: "Sklep nie przyjmuje wersji.", next: "Sklep musi odblokować konto." });
  stop(orders().at(-1).id, "completed");
  for (let i = 0; i < 29; i++) await pass(day);
  assert.equal(orders().length, 6);
  await pass(2 * day);
  assert.match(orders().at(-1).text, /^You check/);
  // A date for every day does not bring it back every day.
  await say(ref, { state: "waiting", text: "Bez zmian.", wakeAt: new Date(clock.now + day).toISOString() });
  stop(orders().at(-1).id, "completed");
  for (let i = 0; i < 7; i++) await pass(day);
  assert.equal(orders().length, 7);
  await pass(2 * day);
  assert.equal(orders().length, 8);
  // The cause was looked for already.
  await stall("Znów się nie udało.");
  await waits(30);
  assert.match((await stage(ref)).next, /samo nie ruszy/);
});

// Catches a count that outlives the person's answer or the end of the task, and a wait without a report to show it.
test("an answer or the end of a task starts the count of failed tries over", { timeout: 30000 }, async t => {
  const { refs, sent, world, clock, db, set, say, stop, answer, end, mode, pass, stage } = await openSpace(t, ["Answered", "Closed"]);
  const [ref, closed] = refs, count = async ref => db.prepare("SELECT tries FROM tet_care_stalls WHERE uid=?").get((await stage(ref)).uid)?.tries;
  world.reported = true;
  for (const ref of refs) await set(ref, { priority: 0 });
  await mode("care");
  const stall = async ref => {
    const { id } = sent.findLast(row => !row.nudge && row.text.includes("#" + ref));
    for (let i = 0; i < 2; i++) {
      stop(id, "completed");
      await pass(minute);
      await pass(31 * minute);
    }
  };
  for (const ref of refs) await stall(ref);
  assert.deepEqual([await count(ref), await count(closed)], [1, 1]);
  await end(closed);
  // The next try finds a real question, and by then nobody reads a report any more.
  await pass(25 * hour);
  await say(ref, { state: "decide", next: "Which one?" });
  stop(sent.findLast(row => row.text.includes("#" + ref)).id, "completed");
  await pass(minute);
  assert.deepEqual([await count(ref), await count(closed)], [1, undefined]);
  await answer(ref, "The blue one.");
  await pass(minute);
  assert.equal(await count(ref), undefined);
  world.reported = false;
  for (let i = 0; i < 4; i++) {
    stop(sent.at(-1).id, "completed");
    await pass(hour);
  }
  assert.equal((await stage(ref)).stage, "decide");
});

// Catches a whole Space standing still for half an hour after a usage limit that another model took over at once.
test("only a failure that lasts holds up the other work", { timeout: 30000 }, async t => {
  const { refs, sent, threads, set, stop, mode, pass, read } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  await mode("act");
  const { id } = sent[0];
  stop(id, "failed");
  await pass();
  threads.get(id).result = { status: "working", runId: "other-model" };
  threads.get(id).shell.activeRunId = "other-model";
  await pass(minute);
  assert.equal(read().rest, undefined);
  stop(id, "failed");
  await pass();
  await pass(minute);
  assert.ok(read().rest);
});

// Catches a new visit every minute to a task whose state the last visit left as it was, and a visit the person stopped.
test("a visit that changes nothing is not repeated over and over", { timeout: 30000 }, async t => {
  const { refs, sent, say, stop, mode, pass, stage } = await openSpace(t, ["Waits for the store"]);
  await say(refs[0], { state: "waiting", text: "Sent to the store." });
  await pass(25 * hour);
  await mode("care");
  assert.equal(sent.length, 1);
  stop(sent[0].id, "completed");
  for (let i = 0; i < 5; i++) await pass(minute);
  assert.equal(sent.length, 1);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[1].nudge], [2, true]);
  stop(sent[0].id, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  assert.equal((await stage(refs[0])).stage, "paused");
  await pass(48 * hour);
  assert.equal(sent.length, 2);
});

// Catches a task held for a day by a thread that is gone, and an answer lost because its thread takes no more messages.
test("a task outlives its thread", { timeout: 30000 }, async t => {
  const { refs, sent, threads, world, set, say, stop, answer, mode, pass } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  threads.get(sent[0].id).result = { status: "deleted", runId: null };
  threads.get(sent[0].id).shell.activeRunId = null;
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[1].nudge], [2, undefined]);
  await say(refs[0], { state: "decide", next: "Which one?" });
  stop(sent[1].id, "completed");
  await pass(minute);
  await answer(refs[0], "The blue one.");
  world.closed = true;
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].nudge], [3, undefined]);
  assert.notEqual(sent[2].id, sent[1].id);
});

// Catches a number the person chose that switches the mode, is lost over a restart, stops running work, or holds up their answer.
test("the person sets how many threads work at once", { timeout: 30000 }, async t => {
  const { refs, sent, set, say, most, setting, stop, join, answer, mode, pass, restart } = await openSpace(t, ["A", "B", "C", "D", "E", "Asked"]);
  for (const ref of refs.slice(0, 5)) await set(ref, { priority: 0 });
  await most(1);
  assert.deepEqual([setting(), sent.length], [["off", 1], 0]);
  await mode("care");
  assert.equal(sent.length, 1);
  await restart();
  await most(4);
  assert.deepEqual([setting(), sent.length], [["care", 4], 4]);
  await most(2);
  stop(sent[0].id, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  assert.equal(sent.length, 4);
  await join(refs[5], "mine");
  await say(refs[5], { state: "decide", next: "Shall we build it?" });
  await answer(refs[5], "Yes.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[4].id], [5, "mine"]);
  for (const threads of [0, 11, 2.5, "4"]) await assert.rejects(most(threads), { status: 400 });
});

test("silence is a reason to check the run, never to interrupt it or start a second worker", { timeout: 30000 }, async t => {
  const { refs, sent, threads, world, set, say, most, mode, pass, restart, work } = await openSpace(t, ["A", "B"]);
  for (const ref of refs) await set(ref, { priority: 0 });
  await most(1);
  await mode("care");
  const row = threads.get(sent[0].id);
  let reads = 0;
  world.looked = () => reads++;
  await pass(hour - minute);
  assert.equal(reads, 0);
  await pass(minute);
  assert.equal(reads, 1);
  await restart();
  for (const result of [{ status: "waiting" }, { status: "unknown" }, { status: "completed", runId: "older" }]) {
    row.result = result;
    await pass(hour);
    await pass(hour);
    assert.equal(sent.length, 1);
  }
  // The list still says running. The snapshot confirms the end of precisely that turn.
  await say(work()[0][0], { state: "waiting", text: "Build" });
  row.result = { status: "completed", runId: "run" };
  await pass(minute);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].title, sent[1].title);
});

// Catches a command that hangs in the background and keeps a place and its task for as long as the computer runs.
test("a command left in the background gives the place back after an hour", { timeout: 30000 }, async t => {
  const { refs, sent, threads, set, say, stop, most, mode, pass } = await openSpace(t, ["Unfinished", "Handed on", "Next"]);
  await most(1);
  for (const [index, ref] of refs.entries()) if (index < 2) await set(ref, { priority: 0 });
  await mode("care");
  const leave = id => {
    stop(id, "completed");
    Object.assign(threads.get(id).shell, { hasBackgroundTasks: true });
  };
  const [first] = refs.filter(ref => sent[0].text.includes("#" + ref)), second = refs.slice(0, 2).find(ref => ref !== first);
  await say(first, { state: "working" });
  leave(sent[0].id);
  await pass(50 * minute);
  assert.equal(sent.length, 1);
  await pass(10 * minute);
  assert.deepEqual([sent.length, sent[1].id, sent[1].nudge], [2, sent[0].id, true]);
  // Now it only waits for a result, so the next task gets the place.
  await say(first, { state: "waiting" });
  leave(sent[0].id);
  Object.assign(threads.get(sent[0].id).shell, { updatedAt: new Date().toISOString() });
  await pass(hour);
  assert.equal(sent.length, 3);
  assert.ok(sent[2].text.includes("#" + second));
});

test("a known wait or a fresh turn is not unexplained silence", () => {
  const now = Date.now(), old = { activeRunId: "run", updatedAt: new Date(now - hour) };
  assert.equal(threadActivity(old, now).quiet, true);
  for (const extra of [{ pendingRuntimeRequest: {} }, { blockedOnThreadWait: true }, { runningSubagentCount: 1 },
    { pendingBackgroundTasks: [{}] }, { activityRunStatus: "waiting" }, { activityRunStartedAt: new Date(now) }]) {
    const { active, quiet } = threadActivity({ ...old, ...extra }, now);
    assert.deepEqual([active, quiet], [true, false]);
  }
});

test("the caretaker never takes over a quiet personal thread while its host is missing", { timeout: 30000 }, async t => {
  const { refs, sent, world, join, set, mode, pass } = await openSpace(t, ["Personal"]);
  await set(refs[0], { priority: 0 });
  await join(refs[0], "mine", { activeRunId: "run" });
  await mode("care");
  await pass(2 * hour);
  world.restarting = true;
  await pass(8 * 24 * hour);
  world.restarting = false;
  await pass(minute);
  assert.deepEqual(sent, []);
});

// Catches a restart of the computer that frees the places of its threads, which then go on beside new ones.
test("threads keep their places while their computer restarts", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, most, mode, pass } = await openSpace(t, ["A", "B", "C", "D"]);
  for (const ref of refs) await set(ref, { priority: 0 });
  await most(2);
  await mode("care");
  assert.equal(sent.length, 2);
  world.restarting = true;
  await pass(minute);
  await pass(minute);
  world.restarting = false;
  await pass(minute);
  assert.equal(sent.length, 2);
  // One that stays away does not stop the work for good.
  world.restarting = true;
  await pass(minute);
  await pass(61 * minute);
  assert.equal(sent.length, 4);
  await pass(25 * hour);
  await pass(2 * hour);
  assert.equal(sent.length, 4);
});

// Catches the caretaker restarting what the person stopped, or writing over a conversation they lead.
test("the person's stop and the person's words win", { timeout: 30000 }, async t => {
  const { refs, sent, threads, set, say, stop, mode, pass, stage, work } = await openSpace(t, ["Stopped", "Led"]);
  for (const ref of refs) await set(ref, { priority: 0 });
  await mode("care");
  const of = ref => sent.find(row => row.text.includes("#" + ref)).id;
  stop(of(refs[0]), "cancelled");
  await say(refs[1], { state: "working", text: "Started." });
  threads.get(of(refs[1])).result.inputs = [{ id: "first" }, { id: "the person's" }];
  stop(of(refs[1]), "completed");
  await pass(minute);
  assert.equal((await stage(refs[0])).stage, "ready");
  await pass(6 * minute);
  assert.equal((await stage(refs[0])).stage, "paused");
  await pass(31 * minute);
  assert.equal(sent.length, 2);
  assert.deepEqual(work(), []);
});

// Catches caretaker threads that pile up on the person's list, and a conversation of theirs that disappears from it.
test("its threads stay off the list until the person writes in one", { timeout: 30000 }, async t => {
  const { refs, sent, set, stop, mode, pass, write, hidden, restart } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  assert.deepEqual([hidden(id), hidden("another")], ["caretaker", undefined]);
  stop(id, "completed");
  await mode("off");
  await restart();
  await pass(5 * minute);
  assert.equal(hidden(id), "caretaker");
  write(id);
  await pass(minute);
  assert.equal(hidden(id), undefined);
});

test("a thread shows on the person's list when it has to tell them its news itself", async t => {
  const { refs, sent, set, mode, pass, hidden, show } = await openSpace(t, ["First"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  assert.equal(hidden(id), "caretaker");
  show(id);
  await pass(minute);
  assert.equal(hidden(id), undefined);
});

// Catches old tasks nobody looks at, the same ones looked at over and over, and a look that turns into work or a question.
test("old tasks are looked through a few at a time, once in a while", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, stop, mode, pass, stage } = await openSpace(t, ["A", "B", "C", "D", "E", "F", "Paused"]);
  await set(refs[6], { paused: true });
  await mode("care");
  assert.equal(sent.length, 0);
  await pass(25 * hour);
  const seen = text => refs.filter(ref => text.includes("#" + ref + ":"));
  assert.deepEqual([sent.length, seen(sent[0].text).length], [1, 5]);
  assert.match(sent[0].text, /Build nothing and claim nothing/);
  assert.doesNotMatch(sent[0].text, /Claim the task|Set `decide`/);
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, [...seen(sent[0].text), ...seen(sent[1].text)].sort()], [2, refs.slice(0, 6).sort()]);
  // A look takes no task up, so its files go although the tasks are still open.
  assert.deepEqual(world.discarded, [sent[0].id]);
  stop(sent[1].id, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  await pass(48 * hour);
  assert.deepEqual([sent.length, (await stage(refs[0])).stage], [2, "ready"]);
  await pass(29 * 24 * hour);
  assert.equal(sent.length, 3);
});

// Catches finished work that waits behind a single thread, and a thread for each task that comes in.
test("a lot of finished work is checked side by side", { timeout: 30000 }, async t => {
  const { refs, sent, say, mode, most, pass } = await openSpace(t, Array.from({ length: 13 }, (_, i) => `Task ${i}`));
  await most(5);
  for (const ref of refs.slice(0, 12)) await say(ref, { state: "check" });
  await mode("care");
  const seen = i => refs.filter(ref => sent[i].text.includes("#" + ref + ":"));
  assert.deepEqual(sent.map((_, i) => seen(i).length), [5, 5]);
  // Finished tasks must not look like work that starts over.
  assert.match(sent[0].title, /^Check: Task \d+ \+4$/);
  assert.match(sent[0].text, /^You check 5 tasks [^]*These look finished[^]*#/);
  await say(refs[12], { state: "check" });
  await pass(30 * minute);
  assert.equal(sent.length, 2);
  await pass(31 * minute);
  assert.deepEqual(sent.map((_, i) => seen(i).length), [5, 5, 3]);
  assert.equal(new Set(sent.flatMap((_, i) => seen(i))).size, 13);
});

const pull = n => `https://github.com/studio/app/pull/${n}`, sha = c => c.repeat(40);

// Catches a review that waits for the caretaker's mode or for long work, one that runs twice, and an author who is nagged.
test("a handed-over pull request is reviewed once per version, whatever the mode", { timeout: 30000 }, async t => {
  const { refs, sent, say, hand, judge, verdict, most, mode, reviews, pass, restart, stop, work } = await openSpace(t, ["Author", "Long work", "Review me"]);
  await most(1);
  await say(refs[0], { state: "working" });
  await mode("act");
  assert.equal(sent.length, 1);
  await reviews(true);
  await hand(refs[2], pull(1), sha("a"), { merges: "ship" });
  await hand(refs[2], pull(2), sha("b"), { merges: "ship" });
  await pass(minute);
  // Above the limit of one, and both changes of the task together.
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /^Review of a pull request: Review me/);
  assert.ok([pull(1), pull(2), sha("a"), "record_review"].every(part => sent[1].text.includes(part)));
  assert.equal(await verdict(refs[2], pull(1)), "started");
  await restart();
  await pass(minute);
  assert.equal(sent.length, 2);
  await judge(pull(1), sha("a"), "ok");
  await judge(pull(2), sha("b"), "faults", "It deletes the wrong row.");
  stop(sent[1].id, "completed");
  await pass(minute);
  await pass(48 * hour);
  assert.equal(sent.filter(row => /record_review/.test(row.text)).length, 1);
  await hand(refs[2], pull(2), sha("c"), { merges: "ship" });
  await pass(minute);
  const again = sent.at(-1).text;
  assert.ok(again.includes(sha("c")) && again.includes("It deletes the wrong row.") && !again.includes(pull(1)));
  await mode("off");
  assert.deepEqual(work().at(-1), [refs[2]]);
});

test("a restart repairs a missing handover and verdict without a second review", { timeout: 30000 }, async t => {
  const { refs: [ref], reviews, submit, pass, sent, judge, restart, stop, verdict, stage, world } = await openSpace(t, ["Start faster"]);
  await reviews(true);
  const change = { pull: pull(11), head: sha("a") };
  world.ledgerAway = true;
  await assert.rejects(submit(ref, change), { status: 503 });
  assert.equal((await stage(ref)).delivery, undefined);
  await restart();
  world.ledgerAway = false;
  await pass();
  assert.equal(await verdict(ref, change.pull), "started");
  world.ledgerAway = true;
  await assert.rejects(judge(change.pull, change.head, "ok"), { status: 503 });
  stop(sent[0].id, "completed");
  await restart();
  world.ledgerAway = false;
  await pass(minute);
  await pass(minute);
  assert.equal(await verdict(ref, change.pull), "ok");
  assert.equal((await stage(ref)).stage, "accept");
  assert.equal(sent.length, 1);
});

test("one home review and fault message survive a lost reply, two linked tasks and a restart", { timeout: 30000 }, async t => {
  const { refs: [first, second], reviews, join, submit, pass, sent, judge, restart, stop, patch, verdict, stage, world } =
    await openSpace(t, ["Desktop", "Phone"]);
  await reviews(true);
  await join(first, "author");
  const change = { pull: pull(12), head: sha("a") };
  const [one, again, other] = await Promise.all([first, first, second].map(ref => submit(ref, change)));
  assert.deepEqual(one, again);
  assert.equal(other.task, "studio#" + second);
  world.lose = true;
  await pass();
  world.lose = false;
  await restart();
  assert.deepEqual(await submit(first, change), one);
  await pass(minute);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /record_review/);
  assert.equal(await verdict(second, change.pull), "started");
  await judge(change.pull, change.head, "faults", "The title is lost.");
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(sent.filter(row => row.id === "author").length, 1);
  await patch(first, { "nostreka.pulls": {}, "nostreka.reviews": {}, "nostreka.now": { state: "decide", text: "Wait for me." } });
  await restart();
  await pass(31 * 24 * hour);
  assert.equal(await verdict(first, change.pull), "faults");
  assert.equal((await stage(first)).text, "Wait for me.");
  assert.equal(await verdict(second, change.pull), "faults");
  assert.equal(sent.filter(row => row.id === "author").length, 1);
  await submit(first, { ...change, head: sha("b"), threadId: "author" });
  assert.equal(await verdict(second, change.pull), undefined);
  assert.equal((await stage(first)).text, "Wait for me.");
  await assert.rejects(submit(second, change), { status: 409 });
  await pass(minute);
  assert.equal(sent.filter(row => !row.nudge && row.text.includes("record_review")).length, 2);
});

test("a delegated repair keeps the parent and names the new author only for a new commit", async t => {
  const { refs: [ref], submit, judge, reviews, handed } = await openSpace(t, ["Repair"]);
  await reviews(true);
  const change = { pull: pull(1), head: sha("a") };
  await submit(ref, change);
  await submit(ref, { ...change, threadId: "sibling" });
  assert.equal((await handed())[0].pulls[0].by, "child");
  const repair = { ...change, head: sha("b"), threadId: "sibling" };
  assert.equal((await submit(ref, repair)).review, true);
  const [entry] = (await handed())[0].pulls;
  assert.deepEqual([entry.thread, entry.by], ["author", "sibling"]);
  for (const id of ["author", "sibling"]) await assert.rejects(judge(repair.pull, repair.head, "ok", undefined, id), { status: 403 });
});

test("when faults cannot reach the author the task can pass to a new repair thread", async t => {
  const { refs: [ref, other], submit, judge, join, reviews, restart, pass, sent, stage, answer, mode } = await openSpace(t, ["Repair", "Other"]);
  await reviews(true);
  await join(ref, "author", { settledAt: new Date().toISOString() });
  const change = { pull: pull(1), head: sha("a") };
  await submit(ref, change);
  await judge(change.pull, change.head, "faults", "Missing title");
  const repair = { ...change, head: sha("b"), parentThreadId: undefined, threadId: "other" };
  assert.equal((await submit(ref, repair)).status, "already-handed-over");
  await pass();
  assert.equal((await stage(ref)).stage, "decide");
  await restart();
  await answer(ref, "Repair it");
  await mode("act");
  assert.equal((await submit(ref, repair)).status, "already-handed-over");
  repair.threadId = sent.find(row => row.title === "Repair").id;
  assert.equal((await submit(other, repair)).status, "already-handed-over");
  assert.equal((await submit(ref, { ...repair, environmentId: "away" })).status, "already-handed-over");
  assert.equal((await submit(ref, repair)).review, true);
  await assert.rejects(judge(repair.pull, repair.head, "ok", undefined, repair.threadId), { status: 403 });
  await judge(repair.pull, repair.head, "faults", "Still missing");
  await pass(minute);
  assert.ok(sent.some(row => row.id === repair.threadId && row.nudge && row.text.includes("Still missing")));
});

test("a merging tool can take over a linked task at the same or a new commit", async t => {
  const { refs, submit, judge, patch, reviews, handed, verdict, pass, sent } = await openSpace(t, ["Same", "New"]);
  await reviews(true);
  for (const [i, ref] of refs.entries()) {
    const url = pull(i), head = sha(i ? "b" : "a");
    await submit(ref, { pull: url, head: sha("a") });
    await judge(url, sha("a"), "ok");
    const entry = { merges: "ship", head, thread: "writer", note: "Check both.", at: new Date().toISOString() };
    await patch(ref, { "nostreka.pulls": { [url]: entry }, "nostreka.reviews": {} });
    const [seen] = (await handed()).find(task => task.ref === ref).pulls;
    assert.deepEqual([seen.merges, seen.thread, seen.note, seen.head], ["ship", "writer", entry.note, head]);
    assert.equal(await verdict(ref, url), i ? undefined : "ok");
    await pass(minute);
    assert.equal(sent.length, i);
    if (i) assert.ok(sent[0].text.includes(entry.note) && sent[0].text.includes(head));
    await assert.rejects(judge(url, head, "ok", undefined, "writer"), { status: 403 });
    await judge(url, head, "ok");
    assert.equal(await verdict(ref, url), "ok");
  }
});

// Catches a tool that merges beside the home: a second review or fault message, an author who may review the change, a task
// left behind, or a claim by somebody who neither wrote it nor names its task.
test("a merging tool takes over what its author handed over and keeps one review", { timeout: 30000 }, async t => {
  const { refs: [ref, other], reviews, join, submit, handed, judge, pass, sent, stop, restart, status, patch, stage, verdict } =
    await openSpace(t, ["Start faster", "Other"]);
  await reviews(true);
  await join(ref, "author");
  const change = { pull: pull(1), head: sha("a") }, tool = { ...change, merges: "ship" };
  assert.deepEqual(await status(change.pull), { status: "not-handed-over" });
  await submit(ref, change);
  await pass();
  assert.deepEqual(await status(change.pull, "stranger"),
    { status: "handed-over", owner: "nostreka", head: change.head, tasks: ["studio#" + ref], verdict: "started", yours: false });
  const refused = await submit(other, { ...tool, threadId: "stranger", parentThreadId: undefined });
  assert.deepEqual([refused.status, refused.owner, refused.tasks], ["already-handed-over", "nostreka", ["studio#" + ref]]);
  // The author ships the same version for another task as well. Twice, because the answer got lost.
  for (let i = 0; i < 2; i++) assert.deepEqual((await submit(other, tool)).owner, "ship");
  await restart();
  assert.equal((await status(change.pull)).owner, "ship");
  assert.deepEqual([(await submit(ref, change)).status, (await submit(ref, change)).owner], ["already-handed-over", "ship"]);
  assert.equal((await submit(ref, { ...change, merges: "another" })).owner, "ship");
  // The entry of the home now names the tool, so nobody else acts on it before the tool writes its own.
  assert.equal((await handed()).find(task => task.ref === ref).pulls[0].merges, "ship");
  assert.equal((await stage(other)).delivery, undefined);
  await patch(ref, { "nostreka.pulls": {} });
  await patch(other, { "nostreka.pulls": { [change.pull]: { head: change.head, thread: "child", merges: "ship", at: new Date(Date.now() + 1000).toISOString() } } });
  await pass(minute);
  for (const id of ["author", "child"]) await assert.rejects(judge(change.pull, change.head, "ok", undefined, id), { status: 403 });
  await judge(change.pull, change.head, "faults", "It starts twice.");
  assert.equal(await verdict(other, change.pull), "faults");
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(sent.length, 1);
});

// Catches a subagent that approves its own change once its parent has handed it to the tool.
test("neither the subagent that wrote a change nor its parent reviews it after the parent takes it to a merging tool", async t => {
  const { refs: [ref], reviews, submit, judge, restart, patch, handed, verdict } = await openSpace(t, ["Start faster"]);
  await reviews(true);
  const change = { pull: pull(1), head: sha("a") };
  await submit(ref, change);
  await submit(ref, { ...change, merges: "ship", threadId: "author", parentThreadId: undefined });
  const refused = async () => { for (const id of ["child", "author"]) await assert.rejects(judge(change.pull, change.head, "ok", undefined, id), { status: 403 }); };
  await refused();
  const [{ thread, by }] = (await handed())[0].pulls;
  assert.deepEqual([thread, by], ["author", "child"]);
  await patch(ref, { "nostreka.pulls": { [change.pull]: { head: change.head, thread: "author", merges: "ship", at: new Date(Date.now() + 1000).toISOString() } } });
  await refused();
  await restart();
  await refused();
  await judge(change.pull, change.head, "ok");
  assert.equal(await verdict(ref, change.pull), "ok");
});

test("a tool that merges first keeps the pull request, with reviews off and before it has written on the task", async t => {
  const { refs: [ref], reviews, submit, status, stage, handed } = await openSpace(t, ["Start faster"]);
  const change = { pull: pull(1), head: sha("a") };
  await assert.rejects(submit(ref, { ...change, merges: "nostreka" }), { status: 400 });
  assert.equal((await submit(ref, { ...change, merges: "ship" })).status, "handed-over");
  assert.equal((await stage(ref)).delivery, undefined);
  await reviews(true);
  assert.equal((await submit(ref, change)).status, "already-handed-over");
  assert.deepEqual(await handed(), []);
  assert.deepEqual(await status(change.pull), { status: "handed-over", owner: "ship", head: change.head, tasks: ["studio#" + ref], yours: true });
});

test("a newer external handover can return to an earlier commit while an older task cannot", async t => {
  const { refs: [first, second], hand, judge, clock, handed, restart, patch, verdict } = await openSpace(t, ["First", "Second"]);
  const url = pull(1), entry = { merges: "ship" };
  await hand(first, url, sha("a"), entry);
  await judge(url, sha("a"), "ok");
  clock.now += minute;
  await hand(second, url, sha("b"), entry);
  await judge(url, sha("b"), "ok");
  clock.now += minute;
  await patch(first, { "nostreka.pulls": { [url]: { ...entry, head: sha("a"), at: new Date(clock.now).toISOString() } } });
  await restart();
  const rows = await handed();
  assert.deepEqual(rows.map(row => row.ref), [first]);
  assert.equal(await verdict(first, url), undefined);
  await judge(url, sha("a"), "ok");
  await patch(first, { "nostreka.pulls": {} });
  assert.deepEqual(await handed(), []);
});

test("home and external reviews follow a project to its new Space", async t => {
  const { refs: [first, second], submit, judge, hand, handed, reviews, move, pass, verdict } = await openSpace(t, ["Home", "External"]);
  await reviews(true);
  await submit(first, { pull: pull(1), head: sha("a") });
  await hand(second, pull(2), sha("a"), { merges: "ship" });
  assert.equal((await handed()).length, 2);
  move("new-space");
  await pass();
  assert.equal(await verdict(second, pull(2)), "skipped");
  const repair = { pull: pull(1), head: sha("b") };
  assert.equal((await submit(first, repair)).review, false);
  await reviews(true);
  assert.equal((await submit(first, repair)).review, true);
  await hand(second, pull(2), sha("b"), { merges: "ship" });
  await judge(pull(2), sha("b"), "ok");
  assert.equal(await verdict(second, pull(2)), "ok");
});

// Catches an author who keeps a place and is asked to go on after the change is out of their hands.
test("handing over ends the author's work", { timeout: 30000 }, async t => {
  const { refs, sent, world, hand, mode, reviews, judge, pass, stop, work } = await openSpace(t, ["Build it"]);
  await reviews(true);
  await mode("act");
  await hand(refs[0], pull(1), sha("a"), { merges: "ship", thread: sent[0].id });
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(sent.length, 2);
  await judge(pull(1), sha("a"), "ok");
  stop(sent[1].id, "completed");
  await pass(minute);
  await pass(10 * hour);
  assert.deepEqual([sent.length, work()], [2, []]);
  // The reviewer leaves nothing to keep. The author's task goes on, and so do its files.
  assert.deepEqual(world.discarded, [sent[1].id]);
});

// Catches verdicts and hand-overs that overwrite each other, and a verdict that counts for a version nobody read.
test("two hands that write on a task at once lose nothing", { timeout: 30000 }, async t => {
  const { refs, hand, writeVerdict, verdict, stage } = await openSpace(t, ["Desktop and phone"]);
  const [ref] = refs, all = [1, 2, 3, 4, 5].map(pull);
  await Promise.all(all.map(url => hand(ref, url, sha("a"))));
  await Promise.all(all.flatMap(url => [writeVerdict(ref, url, sha("a"), "ok"), writeVerdict(ref, url, sha("a"), "started")]));
  assert.deepEqual(await Promise.all(all.map(url => verdict(ref, url))), all.map(() => "ok"));
  assert.equal((await stage(ref)).stage, "accept");
  // The same version again after a lost answer.
  await hand(ref, pull(1), sha("a"));
  assert.equal((await stage(ref)).stage, "accept");
  await hand(ref, pull(1), sha("b"));
  await assert.rejects(writeVerdict(ref, pull(1), sha("a"), "ok"), { status: 409, message: new RegExp(sha("b")) });
  assert.deepEqual([await verdict(ref, pull(1)), (await stage(ref)).stage], [undefined, "review"]);
});

// Catches one change that two tasks name being read twice.
test("a pull request of two tasks is reviewed once", { timeout: 30000 }, async t => {
  const { refs, clock, sent, hand, reviews, pass } = await openSpace(t, ["First", "Second"]);
  await reviews(true);
  await hand(refs[0], pull(1), sha("a"), { merges: "ship" });
  clock.now += minute;
  await hand(refs[1], pull(1), sha("a"), { merges: "ship" });
  await pass();
  await pass(minute);
  assert.equal(sent.length, 1);
});

// Catches a change in an archived project that waits for a reviewer who never comes.
test("a pull request is reviewed in an archived project too", { timeout: 30000 }, async t => {
  const { refs, world, sent, hand, verdict, reviews, pass } = await openSpace(t, ["Folded away"]);
  world.folded = true;
  await reviews(true);
  await hand(refs[0], pull(1), sha("a"), { merges: "ship" });
  await pass();
  await pass(minute);
  assert.deepEqual([sent.length, await verdict(refs[0], pull(1))], [1, "started"]);
});

// Catches a tool that waits forever: in a Space without reviews, and after reviewers that never give a verdict.
test("a tool that merges always gets an answer", { timeout: 30000 }, async t => {
  const { refs, sent, hand, verdict, reviews, pass, stop } = await openSpace(t, ["Off", "Silent"]);
  await hand(refs[0], pull(1), sha("a"), { merges: "ship" });
  await pass(minute);
  assert.deepEqual([sent.length, await verdict(refs[0], pull(1))], [0, "skipped"]);
  await reviews(true);
  await hand(refs[1], pull(2), sha("b"), { merges: "ship" });
  for (let i = 0; i < 24; i++) {
    await pass(6 * minute);
    if (sent.length) stop(sent.at(-1).id, "completed");
  }
  assert.equal(await verdict(refs[1], pull(2)), "unavailable");
  assert.equal(sent.filter(row => !row.nudge).length, 3);
  await pass(48 * hour);
  assert.equal(sent.filter(row => !row.nudge).length, 3);
});

// Catches limits that never end, and a person without a tool who is never told that nobody could read the change.
test("refused starts end in a question where nobody merges by tool", { timeout: 30000 }, async t => {
  const { refs, world, hand, verdict, reviews, pass, stage } = await openSpace(t, ["Limits", "Switched off"]);
  await reviews(true);
  world.refused = true;
  await hand(refs[0], pull(1), sha("a"));
  for (let i = 0; i < 5; i++) await pass(31 * minute);
  assert.deepEqual([await verdict(refs[0], pull(1)), (await stage(refs[0])).stage], ["unavailable", "decide"]);
  await hand(refs[1], pull(2), sha("a"));
  await reviews(false);
  assert.deepEqual([await verdict(refs[1], pull(2)), (await stage(refs[1])).stage], ["skipped", "decide"]);
});

// Catches a daily-report reader asked about a review that keeps failing or a repair whose author is gone.
test("with a daily report a failed review and a lost repair stay with agents", { timeout: 30000 }, async t => {
  const { refs, sent, world, hand, judge, join, mode, reviews, pass, stage } = await openSpace(t, ["Limits", "Closed thread"]);
  world.reported = true;
  await reviews(true);
  await join(refs[1], "gone", { settledAt: new Date().toISOString() });
  await hand(refs[1], pull(2), sha("a"), { thread: "gone" });
  await judge(pull(2), sha("a"), "faults", "It loses the draft.");
  world.refused = true;
  await hand(refs[0], pull(1), sha("a"));
  for (let i = 0; i < 5; i++) await pass(31 * minute);
  assert.deepEqual([(await stage(refs[0])).stage, (await stage(refs[1])).stage], ["working", "working"]);
  assert.match((await stage(refs[1])).text, /It loses the draft/);
  world.refused = false;
  await mode("care");
  await pass(7 * hour);
  for (const ref of refs) assert.ok(sent.some(row => row.text.startsWith("You take on") && row.text.includes("#" + ref)));
});

// Catches a task the caretaker never takes up left without a question, also when the plan above it says so, and a review
// that starts again after the person stopped it.
test("a daily report hides no question about the person's own tasks or a review they stopped", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, say, answer, hand, judge, join, stop, mode, reviews, under, pass, stage } =
    await openSpace(t, ["Stopped answer", "Lost repair", "Plan", "Repair in the plan", "Answer in the plan", "No review in the plan", "Stopped review"]);
  const [own, repair, plan, part, planned, unread, stopped] = refs, stages = refs => Promise.all(refs.map(async ref => (await stage(ref)).stage));
  world.reported = true;
  for (const ref of [own, repair, plan]) await set(ref, { involve: "together" });
  for (const ref of [part, planned, unread]) await under(ref, plan);
  for (const ref of [own, planned]) {
    await say(ref, { state: "decide", next: "Wipe the disks?" });
    await answer(ref, "Yes.");
  }
  await mode("care");
  const { length } = sent;
  assert.equal(length, 2);
  for (let i = 0; i < 2; i++) {
    for (const { id } of sent.slice(0, length)) stop(id, "completed");
    await pass(minute);
    await pass(31 * minute);
  }
  assert.deepEqual(await stages([own, planned]), ["decide", "decide"]);
  await reviews(true);
  for (const [i, ref] of [repair, part].entries()) {
    await join(ref, "gone" + i, { settledAt: new Date().toISOString() });
    await hand(ref, pull(i), sha("a"), { thread: "gone" + i });
    await judge(pull(i), sha("a"), "faults", "It loses the draft.");
  }
  await pass(minute);
  await pass(minute);
  assert.deepEqual(await stages([repair, part]), ["decide", "decide"]);
  await hand(stopped, pull(3), sha("a"));
  await pass(minute);
  const review = sent.at(-1);
  assert.match(review.text, /^You review/);
  stop(review.id, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  assert.equal((await stage(stopped)).stage, "decide");
  world.refused = true;
  await hand(unread, pull(4), sha("a"));
  for (let i = 0; i < 5; i++) await pass(31 * minute);
  assert.equal((await stage(unread)).stage, "decide");
  world.refused = false;
  const before = sent.length;
  for (let i = 0; i < 3; i++) await pass(8 * hour);
  assert.equal(sent.length, before);
});

// Catches faults that reach nobody where no tool merges, or that reach the author twice.
test("without a tool that merges the author hears about faults from the home", { timeout: 30000 }, async t => {
  const { refs, sent, world, hand, judge, join, reviews, pass, stage } = await openSpace(t, ["Open thread", "Closed thread"]);
  await reviews(true);
  await join(refs[0], "author");
  await join(refs[1], "gone", { settledAt: new Date().toISOString() });
  for (const [i, thread] of ["author", "gone"].entries()) {
    await hand(refs[i], pull(i), sha("a"), { thread });
    await judge(pull(i), sha("a"), "faults", "It loses the draft.");
  }
  await pass(minute);
  await pass(minute);
  const told = sent.filter(row => row.id === "author");
  assert.deepEqual([told.length, world.adopted], [1, "author"]);
  assert.match(told[0].text, /It loses the draft\.[^]*hand_over_pull_request/);
  const task = await stage(refs[1]);
  assert.equal(task.stage, "decide");
  assert.match(task.text, /It loses the draft/);
});

// Catches an author who never learns that the checks failed, or learns it every minute.
test("the author hears once why the home does not merge, also with everything else off", { timeout: 30000 }, async t => {
  const { refs: [ref], sent, threads, world, join, pass, stage } = await openSpace(t, ["Szybszy start przeglądarki"]);
  await join(ref, "author");
  const pull = { url: "https://github.com/studio/app/pull/7", head: "a".repeat(40), at: new Date().toISOString(), thread: "author" };
  const task = await stage(ref), problem = { id: "stuck:one", spaceId: "work", pull, text: "These checks failed: test.", task };
  world.problems = () => [problem];
  await pass(minute);
  await pass(minute);
  assert.deepEqual(sent, [{ id: "author", text: problem.text, nudge: true }]);
  // Its thread is closed by now, so the next one goes to the person.
  threads.get("author").shell.settledAt = new Date().toISOString();
  problem.id = "stuck:two";
  await pass(minute);
  await pass(minute);
  assert.equal(sent.length, 1);
  const { stage: now, text } = await stage(ref);
  assert.equal(now, "decide");
  assert.match(text, /These checks failed: test/);
});

// Catches an author's computer that is only away, and a repair by the caretaker's own thread beside a full Space.
test("faults wait for the author's computer and for a place", { timeout: 30000 }, async t => {
  const { refs, sent, world, hand, judge, most, mode, reviews, pass, stage, stop } = await openSpace(t, ["Author", "Other work"]);
  await most(1);
  await mode("act");
  const [author] = sent;
  await reviews(true);
  await hand(refs[sent[0].text.includes(refs[0]) ? 0 : 1], pull(1), sha("a"), { thread: author.id });
  stop(author.id, "completed");
  await pass(minute);
  await most(2);
  const ref = author.text.includes(refs[0]) ? refs[0] : refs[1], other = ref === refs[0] ? refs[1] : refs[0];
  assert.ok(sent.some(row => row.text.includes("#" + other + ":")));
  await judge(pull(1), sha("a"), "faults", "It loses the draft.");
  for (const row of sent) if (row.text.includes("record_review")) stop(row.id, "completed");
  await most(1);
  world.restarting = true;
  await pass(minute);
  world.restarting = false;
  assert.equal((await stage(ref)).stage, "working");
  await pass(minute);
  await pass(minute);
  assert.equal(sent.filter(row => row.id === author.id).length, 1);
  stop(sent.find(row => row.text.includes("#" + other + ":")).id, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  await pass(minute);
  assert.equal(sent.filter(row => row.id === author.id).length, 2);
});

// Catches forgotten pull requests, one task for each of them, and questions about threads that are still open or closed long ago.
test("a closed thread leaves its open pull requests in one question", { timeout: 30000 }, async t => {
  const { clock, refs, threads, hand, bind, board, reviews, pass, restart } = await openSpace(t, ["Handed over"]);
  await bind("github.com/studio/app");
  const link = (n, state = "open") => ({ url: pull(n), source: "agent", snapshot: { state } });
  const thread = (id, more) => threads.set(id, { shell: { id, title: "Speed up " + id, updatedAt: new Date(clock.now).toISOString(), activeRunId: null, ...more }, result: { status: "completed" } });
  thread("old", { settledAt: new Date(clock.now - hour).toISOString(), pullRequests: [link(9)] });
  await reviews(true);
  await hand(refs[0], pull(4), sha("a"), { merges: "ship" });
  clock.now += minute;
  thread("main", { pullRequests: [link(1), link(2, "merged"), link(4)] });
  thread("helper", { pullRequests: [link(3)], lineage: { relationshipToParent: "subagent", parentThreadId: "main" }, settledAt: new Date(clock.now).toISOString() });
  thread("elsewhere", { settledAt: new Date(clock.now).toISOString(), pullRequests: [{ ...link(1), url: "https://github.com/other/game/pull/1" }] });
  await pass(minute);
  const asked = async () => (await board()).filter(task => task.stage === "decide");
  assert.equal((await asked()).length, 0);
  threads.get("main").shell.settledAt = new Date(clock.now + minute).toISOString();
  await pass(2 * minute);
  await restart();
  await pass(minute);
  const [task, ...more] = await asked();
  assert.equal(more.length, 0);
  assert.ok(task.text.includes(pull(1)) && task.text.includes(pull(3)) && !/pull\/[249]$/m.test(task.text));
  assert.deepEqual(task.threadIds, ["main"]);
});

// Catches a question to the person for every pull request that a closed thread forgot.
test("with the caretaker on, an agent settles what a closed thread left open", { timeout: 30000 }, async t => {
  const { clock, threads, sent, bind, board, mode, reviews, pass } = await openSpace(t, []);
  await bind("github.com/studio/app");
  await mode("care");
  await reviews(true);
  threads.set("main", { shell: { id: "main", title: "Speed up", updatedAt: new Date(clock.now).toISOString(), activeRunId: null, settledAt: new Date(clock.now + minute).toISOString(),
    pullRequests: [{ url: pull(1), source: "agent", snapshot: { state: "open" } }] }, result: { status: "completed" } });
  const { warn } = console, warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  t.after(() => { console.warn = warn; });
  await pass(2 * minute);
  await pass(minute);
  assert.deepEqual(warnings, []);
  const [task, ...more] = await board();
  assert.deepEqual([more.length, task.go, task.stage === "decide"], [0, true, false]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /t3-thread:\/\/v1\/main/);
});

// Catches one release per change, a visit per finished task, and taking work from an agent that is still on it.
test("finished work goes in one go and busy threads keep theirs", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const task = (uid, stage, hours, more) => ({ project: "p", uid, ref: uid, stage, createdAt: new Date(now).toISOString(), updatedAt: new Date(now - hours * hour).toISOString(), ...more });
  const tasks = [task("a", "release", 3), task("b", "release", 0), task("c", "check", 2), task("d", "check", 2), task("e", "check", 0),
    task("f", "working", 7), task("g", "working", 7, { busy: true }), task("h", "working", 2), task("i", "waiting", 30),
    task("j", "answered", 0), task("k", "ready", 9), task("l", "ready", 9, { priority: 0, children: { open: 1, total: 2 } }), task("m", "decide", 90)];
  const plan = more => planWork(tasks, { mode: "care", now, active: row => !!row.busy, left: () => true, ...more })
    .map(({ reason, tasks }) => [reason, tasks.map(row => row.uid).join("")]);
  assert.deepEqual(plan(), [["answered", "j"], ["release", "ab"], ["resume", "f"], ["check", "icde"]]);
  assert.deepEqual(plan({ mode: "act" }).at(-1), ["next", "k"]);
  assert.deepEqual(plan({ left: () => false }), [["answered", "j"], ["release", "ab"]]);
  assert.deepEqual(plan({ taken: new Set(["a", "b", "j"]) })[0], ["resume", "f"]);
});

// Catches a new agent that brings back what the person has already turned down in an earlier thread.
test("whoever takes on a task reads first what was agreed", () => {
  for (const reason of ["answered", "first", "next"]) {
    const text = brief({ reason, tasks: [{ name: "studio", ref: "ab12", title: "Start faster" }], earlier: ["t3-thread://v1/earlier"] }, { space: "Work" });
    assert.match(text, /Read first what the task and its earlier threads agreed[^]*Do not propose again[^]*t3-thread:\/\/v1\/earlier/, reason);
  }
});

// Catches results that wait for the person's acceptance although they never asked to see them.
test("only what the person marked goes to them for acceptance", () => {
  const text = brief({ reason: "check", tasks: [{ name: "studio", ref: "ab12", title: "Start faster" }] }, { space: "Work" });
  assert.match(text, /clean test installation, which counts as much/);
  assert.match(text, /never ask the person to test what you can test/);
  assert.match(text, /or `accept` where `nostreka\.involve` is `accept`/);
});

// Catches a caretaker that asks about what the person left to agents, or closes what they want to accept.
test("the opening message follows the level of autonomy in the Space", () => {
  const db = new DatabaseSync(":memory:");
  const autonomy = createAutonomy(db, () => [{ id: "work", name: "Work" }, { id: "home", name: "Home" }]);
  const open = id => brief({ reason: "first", tasks: [{ name: "studio", ref: "ab12", title: "Start faster" }] }, { space: "Work", autonomy: autonomy.inSpace(id) });
  assert.match(open("work"), /Accounts and access[^\n]*ask first/);
  autonomy.settings({ level: "high", spaces: { home: "cautious" } });
  assert.match(open("work"), /Accounts and access[^\n]*change what the work needs/);
  assert.match(open("home"), /Configuration[^\n]*ask first/);
  assert.doesNotMatch(open("home"), /or `accept` where `nostreka\.involve`/);
  for (const id of ["work", "home"]) {
    assert.match(open(id), /spend money, delete the only copy of data/);
    assert.match(open(id), /Use existing access[^.]*without asking/);
    assert.match(open(id), /someone else's private content/);
    assert.match(open(id), /quote their words/);
  }
  db.close();
});

// Catches an agent that reads one rule in its order and another in the skill, in the rule for all agents or after a refusal.
test("everything that tells agents when to ask uses the same words", () => {
  const db = new DatabaseSync(":memory:");
  const autonomy = createAutonomy(db, () => [{ id: "work", name: "Work" }]);
  const plain = text => text.replace(/\s+/g, " ");
  const skill = plain(fs.readFileSync(new URL("../defaults/skills/nostreka-work/tasks.md", import.meta.url), "utf8"));
  for (const text of [limits, standards, offers, ...Object.entries(why).map(([key, text]) => `\`${key}\`: ${text}`)]) assert.ok(skill.includes(text), text);
  const order = (more, level) => brief({ reason: "first", tasks: [{ name: "studio", ref: "ab12", title: "Start faster", ...more }] }, { space: "Work", autonomy: level });
  for (const level of ["balanced", "high"]) {
    autonomy.settings({ level });
    const { reasons } = autonomy.inSpace("work"), text = questions(reasons);
    assert.equal(reasons.includes("level"), level === "balanced");
    assert.ok(autonomy.rule().instructions.includes(text));
    assert.ok(order({}, autonomy.inSpace("work")).includes(text));
  }
  // What the person handed over has only its own, shorter list.
  assert.doesNotMatch(order({ trust: true }, autonomy.inSpace("work")), /- `product`/);
  // One Space where agents have to ask is enough for the rule that all of them read.
  autonomy.settings({ spaces: { work: "cautious" } });
  assert.match(autonomy.rule().instructions, /- `level`/);
  db.close();
});

// Catches a task marked as waiting, or a turn that ends, while work that needs no result is still left.
test("whoever hands a change to a tool first finishes what does not depend on it", () => {
  const tasks = [{ name: "studio", ref: "ab12", title: "Start faster" }];
  for (const reason of ["answered", "first", "next", "resume", "check"])
    assert.match(brief({ reason, tasks }, { space: "Work" }), /leave its review and delivery to the tool\. Continue any work[^]*even within the same task\. Set `waiting` on a task only when nothing but that result is left/, reason);
  for (const reason of ["release", "review"]) assert.doesNotMatch(brief({ reason, tasks }, { space: "Work" }), /leave its review and delivery/, reason);
});

// Catches finished work that is never checked because a queued message left its thread before the turn began.
test("only a stop holds finished work back, not a message dropped from the queue", { timeout: 30000 }, async t => {
  const { refs, say, join, mode, pass, work } = await openSpace(t, ["Dropped", "Stopped", "Stopped early", "Archived"]);
  for (const ref of refs) await say(ref, { state: "check" });
  const at = new Date().toISOString();
  await join(refs[0], "dropped", { status: "cancelled", latestRunStartedAt: null, latestRunStopRequested: false });
  await join(refs[1], "stopped", { status: "cancelled", latestRunStartedAt: at, latestRunStopRequested: true });
  await join(refs[2], "early", { status: "cancelled", latestRunStartedAt: null, latestRunStopRequested: true });
  await join(refs[3], "archived", { status: "cancelled", latestRunStartedAt: null, latestRunStopRequested: false, archivedAt: at });
  await mode("care");
  await pass(minute);
  assert.deepEqual(work(), [[refs[0]]]);
});

test("a dated wait survives a restart and only becomes eligible at its deadline", { timeout: 30000 }, async t => {
  const { refs, clock, say, set, join, mode, restart, pass, stage, work } =
    await openSpace(t, ["Soon", "Later", "Paused", "Busy", "Bad date", "Stopped"]);
  const wakeAt = new Date(clock.now + 5 * minute).toISOString();
  for (const ref of refs) await say(ref, { state: "waiting", wakeAt });
  await say(refs[1], { state: "waiting", wakeAt: new Date(clock.now + 48 * hour).toISOString() });
  await set(refs[2], { paused: true });
  await join(refs[3], "busy", { activeRunId: "active" });
  await say(refs[4], { state: "waiting", wakeAt: "tomorrow" });
  await join(refs[5], "stopped", { status: "cancelled" });
  assert.equal((await stage(refs[0])).wakeAt, wakeAt);
  assert.equal((await stage(refs[4])).wakeAt, undefined);
  await mode("care");
  await restart();
  await pass(5 * minute - 1);
  assert.deepEqual(work(), []);
  await pass(1);
  assert.deepEqual(work(), [[refs[0]]]);
  await pass(25 * hour);
  assert.deepEqual(work(), [[refs[0]], [refs[4]]]);
});

test("ready checks share the Space limit, oldest first, without starting any twice", { timeout: 30000 }, async t => {
  const { refs, clock, say, most, mode, pass, sent, work, stop, end, restart } =
    await openSpace(t, Array.from({ length: 12 }, (_, i) => "Ready " + i));
  for (const [i, ref] of refs.slice(0, 11).entries()) await say(ref, { state: "check", at: new Date(clock.now - (12 - i) * minute).toISOString() });
  await say(refs[11], { state: "waiting", wakeAt: new Date(clock.now + minute).toISOString() });
  await most(2);
  await mode("care");
  assert.deepEqual(work(), [refs.slice(0, 5), refs.slice(5, 10)]);
  await restart();
  await pass(minute);
  assert.equal(sent.length, 2);
  for (const ref of refs.slice(0, 5)) await end(ref);
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(minute);
  assert.deepEqual(work(), [refs.slice(5, 10), refs.slice(10)]);
  assert.equal(sent.length, 3);
});

// Catches a message that a restart of the computer held back. Its turn never starts, and it kept a place and its task for good.
test("an answer goes back to the thread that took held work over", { timeout: 30000 }, async t => {
  const { refs, sent, threads, set, say, stop, answer, mode, pass } = await openSpace(t, ["Build"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  Object.assign(threads.get(sent[0].id).shell, { activeRunId: null, status: "idle" });
  threads.get(sent[0].id).result = { status: "working", runId: "run", held: true };
  await pass(minute);
  await pass(10 * minute);
  assert.equal(sent.length, 2);
  await say(refs[0], { state: "decide", next: "Which one?" });
  stop(sent[1].id, "completed");
  await pass(minute);
  await answer(refs[0], "The blue one.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].id, sent[2].nudge], [3, sent[1].id, true]);
});

test("work whose message is held back goes to another thread", { timeout: 30000 }, async t => {
  const { refs, sent, threads, say, hand, verdict, judge, mode, most, reviews, pass, work, restart, closed } = await openSpace(t, ["Build", "Review me"]);
  const hold = id => {
    const row = threads.get(id);
    Object.assign(row.shell, { activeRunId: null, status: "idle" });
    row.result = { status: "working", runId: "run", held: true };
  };
  await say(refs[1], { state: "working" });
  await most(1);
  await mode("act");
  const [{ id: first }] = sent;
  assert.deepEqual(work(), [[refs[0]]]);
  hold(first);
  await pass(minute);
  await restart();
  await pass(8 * minute);
  assert.equal(sent.length, 1);
  await pass(2 * minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[1].nudge, work()], [2, undefined, [[refs[0]]]]);
  assert.equal(closed(first), true);
  // The person may send it after all before that. Then it is at work like any other.
  hold(sent[1].id);
  await pass(minute);
  Object.assign(threads.get(sent[1].id), { result: { status: "working", runId: "run" } }).shell.activeRunId = "run";
  await pass(hour);
  assert.equal(sent.length, 2);
  await reviews(true);
  await hand(refs[1], pull(1), sha("a"), { merges: "ship" });
  await pass(minute);
  const reviewers = () => sent.filter(row => row.text.includes("record_review"));
  hold(reviewers()[0].id);
  await pass(minute);
  await pass(11 * minute);
  await pass(minute);
  assert.equal(reviewers().length, 2);
  await judge(pull(1), sha("a"), "ok");
  assert.equal(await verdict(refs[1], pull(1)), "ok");
});

// Catches finished work that nobody checks because a conversation that once wrote on it goes on about other things.
test("a long conversation holds only the tasks that its turn works on", { timeout: 30000 }, async t => {
  const { refs, clock, say, join, mode, pass, work } = await openSpace(t, ["Released", "Waiting", "Written on now", "Building", "Old computer"]);
  const at = ms => new Date(clock.now + ms).toISOString();
  await say(refs[0], { state: "check" });
  await say(refs[1], { state: "waiting", at: at(-25 * hour) });
  await say(refs[2], { state: "check" });
  await say(refs[3], { state: "working", at: at(-25 * hour) });
  await say(refs[4], { state: "check" });
  const turn = began => ({ activeRunId: "active", latestRunStartedAt: at(began), activityRunStartedAt: at(began) });
  await join(refs[0], "long", turn(minute));
  await join(refs[1], "long too", turn(minute));
  await join(refs[2], "same turn", turn(-hour));
  await join(refs[3], "building", turn(minute));
  // It does not tell when a turn began.
  await join(refs[4], "old", { activeRunId: "active" });
  await mode("care");
  await pass(2 * minute);
  assert.deepEqual(work().flat().sort(), [refs[0], refs[1]].sort());
});

// Catches a wait for another task that goes on for a day after that one is done, and a second visit for the same news.
test("what waits for another task is taken up once that is done", { timeout: 30000 }, async t => {
  const { refs, sent, say, block, end, mode, pass, restart, stop, work } = await openSpace(t, ["Blocker", "Waits", "Waits until later", "Unlinked"]);
  const [blocker, waits, later, unlinked] = refs;
  await say(blocker, { state: "decide", next: "Which one?" });
  await block(waits, blocker);
  await block(later, blocker);
  await say(waits, { state: "waiting" });
  await say(later, { state: "waiting", wakeAt: "2099-01-01T00:00:00Z" });
  await say(unlinked, { state: "waiting" });
  await mode("care");
  await pass(minute);
  assert.deepEqual(work(), []);
  await end(blocker);
  await restart();
  await pass(minute);
  assert.deepEqual(work().map(row => row.sort()), [[waits, later].sort()]);
  // Now they wait for something else.
  await say(waits, { state: "waiting", at: new Date(Date.now() + 2 * minute).toISOString() });
  await say(later, { state: "waiting", wakeAt: "2099-01-01T00:00:00Z", at: new Date(Date.now() + 2 * minute).toISOString() });
  stop(sent[0].id, "completed");
  for (let i = 0; i < 5; i++) await pass(hour);
  assert.equal(sent.length, 1);
});

test("the last green merge starts and wakes dependents before the release check", { timeout: 30000 }, async t => {
  const { refs, sent, say, patch, block, mode, pass, work, stage, clock } =
    await openSpace(t, ["Build", "Start", "Resume", "Needs the deployment", "Also needs a decision", "Decision"]);
  const [build, start, resume, live, both, decision] = refs;
  for (const ref of [start, resume, live, both]) await block(ref, build);
  await say(decision, { state: "decide" });
  await block(both, decision);
  await patch(live, { "nostreka.waitForLive": [(await stage(build)).uid] });
  const at = new Date(clock.now).toISOString();
  await say(build, { state: "waiting", by: "ship" });
  await say(resume, { state: "waiting", wakeAt: "2099-01-01T00:00:00Z" });
  const deliver = (state, ci) => patch(build, { "nostreka.delivery": { pulls: [
    { url: pull(1), at, state: "done", ci: "passed", releasedAt: at },
    { url: pull(2), at: new Date().toISOString(), state, ci },
  ] } });
  await deliver("queued", "passed");
  await mode("act");
  for (const [state, ci] of [["stopped", "passed"], ["merged", "failed"], ["merged", "pending"], ["merged", undefined]]) {
    await deliver(state, ci);
    await pass(minute);
    assert.deepEqual(work(), []);
  }
  // The tool can update delivery without rewriting the task's earlier waiting note.
  await deliver("merged", "passed");
  await pass(minute);
  assert.deepEqual(work().flat().sort(), [start, resume].sort());
  for (const message of sent) assert.match(message.text, /may still be waiting for release/);
  assert.equal((await stage(build)).stage, "waiting");
  assert.equal((await stage(live)).stage, "blocked");
  assert.equal((await stage(both)).stage, "blocked");
  await deliver("done", "passed");
  await say(build, { state: "check", by: "ship" });
  // The check of "Resume" is still running, so the next batch gathers for an hour.
  await pass(hour);
  assert.ok(work().flat().includes(build));
  assert.equal((await stage(start)).stage, "ready");
  assert.equal((await stage(live)).stage, "blocked");
  await say(build, { state: "live" });
  assert.equal((await stage(live)).stage, "ready");
});

// Catches a chain of work that stands still behind a result the person has not tried yet, and one that overtakes the person's word.
test("work builds on a result that only waits for the person", { timeout: 30000 }, async t => {
  const { refs, sent, say, set, block, mode, pass, work } = await openSpace(t, ["Released", "Next step", "Asked first", "Behind that", "Open question", "Behind the question"]);
  for (const [i, state] of [[0, "accept"], [2, "accept"], [4, "decide"]]) {
    await say(refs[i], { state, next: "Try it." });
    await block(refs[i + 1], refs[i]);
  }
  await set(refs[2], { involve: "accept" });
  await mode("act");
  await pass(minute);
  assert.deepEqual(work(), [[refs[1]]]);
  assert.match(sent[0].text, /still open[^]*Build on/);
  // The person no longer needs to see it first.
  await set(refs[2], { involve: "report" });
  await pass(minute);
  assert.deepEqual(work(), [[refs[1]], [refs[3]]]);
});

// Catches a check that a long turn holds although a tool put the task down after that turn began.
test("a tool that hands a task over ends the hold of an older turn", { timeout: 30000 }, async t => {
  const { refs, clock, say, join, mode, pass, work } = await openSpace(t, ["Released by a tool", "Put down by its agent", "Taken up after that"]);
  const at = ms => new Date(clock.now + ms).toISOString();
  for (const [i, by] of [[0, "ship"], [1, undefined], [2, "ship"]]) {
    await say(refs[i], { state: "check", at: at(0), by });
    // The third turn began later and has written on the task since.
    const began = at(i === 2 ? 1 : -hour);
    await join(refs[i], "turn " + i, { activeRunId: "active", latestRunStartedAt: began, activityRunStartedAt: began });
  }
  await mode("care");
  await pass(minute);
  assert.deepEqual(work(), [[refs[0]]]);
});

// Catches a blocker that was linked and closed while the caretaker did not look, and its news lost with a held thread.
test("the end of a blocker is noticed after a break and survives a held message", { timeout: 30000 }, async t => {
  const { refs, sent, threads, say, block, end, mode, pass, stop, work } = await openSpace(t, ["Blocker", "Waits until later", "Done before the wait", "Waits for something else"]);
  const [blocker, waits, before, other] = refs;
  await block(waits, blocker);
  await block(other, before);
  await say(waits, { state: "waiting", wakeAt: "2099-01-01T00:00:00Z", at: new Date(Date.now() - minute).toISOString() });
  await end(blocker);
  await end(before);
  await new Promise(resolve => setTimeout(resolve, 5));
  await say(other, { state: "waiting", at: new Date().toISOString() });
  await mode("care");
  assert.deepEqual(work(), [[waits]]);
  const hold = id => { Object.assign(threads.get(id).shell, { activeRunId: null, status: "idle" }); threads.get(id).result = { status: "working", runId: "run", held: true }; };
  hold(sent[0].id);
  await pass(minute);
  await pass(10 * minute);
  assert.deepEqual([sent.length, sent[1].nudge, work()], [2, undefined, [[waits]]]);
  assert.ok(sent[1].text.includes("#" + waits) && sent[1].text.includes(sent[0].id));
  // Somebody has looked, so the same news starts nobody again.
  await say(waits, { state: "waiting", wakeAt: "2099-01-01T00:00:00Z", text: "Still waits.", at: new Date(Date.now() - minute).toISOString() });
  stop(sent[1].id, "completed");
  for (let i = 0; i < 4; i++) await pass(hour);
  assert.equal(sent.length, 2);
});

// Catches a callback taken for delivered although the caretaker's thread never read it.
test("a held callback reaches another thread before it is acknowledged", { timeout: 30000 }, async t => {
  for (const always of [false, true]) {
    const { refs, sent, threads, world, say, set, stop, mode, pass, work, board } = await openSpace(t, ["Release"]);
    const [ref] = refs, hold = id => { Object.assign(threads.get(id).shell, { activeRunId: null, status: "idle" }); threads.get(id).result = { status: "working", runId: "run", held: true }; };
    await set(ref, { priority: 0 });
    await mode("care");
    const author = sent[0].id, [task] = await board(), done = [];
    await say(ref, { state: "waiting" });
    stop(author, "completed");
    await pass(minute);
    const back = { id: "back:1", spaceId: "work", task, text: "It is live. Try the upload.", why: "Try the upload.", at: new Date().toISOString(),
      pull: { url: pull(1), head: sha("a"), at: new Date().toISOString(), thread: author } };
    world.callbacks = () => done.length ? [] : [back];
    world.acknowledged = id => done.push(id);
    await pass(minute);
    assert.deepEqual([sent[1].id, sent[1].text], [author, back.text]);
    for (let i = 1; i <= (always ? 4 : 1); i++) {
      hold(sent.at(-1).id);
      await pass(minute);
      assert.deepEqual(done, []);
      await pass(10 * minute);
    }
    if (always) {
      // No thread there ever begins, so the message becomes a task instead of being lost.
      await pass(minute);
      assert.deepEqual([sent.length, done], [6, ["back:1"]]);
      assert.equal(sent[5].title, "Follow-up after delivery: Release");
      continue;
    }
    assert.deepEqual([sent.length, sent[2].nudge, work()], [3, undefined, [[ref]]]);
    assert.ok(sent[2].id !== author && sent[2].text.includes(back.text));
    stop(sent[2].id, "completed");
    await pass(minute);
    await pass(minute);
    assert.deepEqual([sent.length, done], [3, ["back:1"]]);
  }
});

// Catches finished threads that pile up on the computer, and a thread closed while it waits with its task or belongs to the person.
test("a thread closes once its work is over and stays open while its task waits", { timeout: 30000 }, async t => {
  const { refs, sent, threads, world, set, say, stop, answer, end, closed, hidden, mode, most, pass, restart } =
    await openSpace(t, ["Done", "Waits", "Person's", "Pinned"]);
  for (const ref of refs) await set(ref, { priority: 0 });
  await most(4);
  await mode("care");
  const [done, waits, theirs, pinned] = refs.map(ref => sent.find(row => row.text.includes("#" + ref)).id);
  await end(refs[0]);
  await say(refs[1], { state: "decide", next: "Which one?" });
  await end(refs[2]);
  await end(refs[3]);
  threads.get(theirs).wrote = ["first", "the person's"];
  threads.get(done).wrote = ["first"];
  threads.get(pinned).pinned = true;
  await pass(minute);
  assert.deepEqual([done, waits, theirs, pinned].map(closed), [false, false, false, false], "a thread at work stays open");
  for (const id of [done, waits, theirs, pinned]) stop(id, "completed");
  await pass(minute);
  await pass(minute);
  assert.deepEqual([done, waits, theirs, pinned].map(closed), [true, false, false, false]);
  assert.deepEqual([hidden(done), hidden(theirs)], ["caretaker", undefined]);
  // It asks about the pinned one again only later, and never about the others.
  const { asked } = world;
  await pass(minute);
  assert.equal(world.asked, asked);
  await pass(hour);
  assert.equal(world.asked, asked + 1);
  // What the person opens again stays open.
  threads.get(done).shell.settledAt = null;
  await restart();
  await pass(hour);
  assert.equal(closed(done), false);
  // The answer goes to the thread that waited, and that one closes with its task, also after the caretaker is switched off.
  await answer(refs[1], "The blue one.");
  await pass(minute);
  assert.deepEqual([sent.at(-1).id, sent.at(-1).nudge], [waits, true]);
  await end(refs[1]);
  stop(waits, "completed");
  await mode("off");
  await pass(minute);
  await pass(minute);
  assert.equal(closed(waits), true);
});

// Catches a thread that waits for a release for ever although another one has released the change.
test("a thread closes when another one takes its task up", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, say, join, stop, end, closed, mode, pass } = await openSpace(t, ["Merged"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  await say(refs[0], { state: "release", text: "Merged." });
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(minute);
  assert.equal(closed(sent[0].id), false);
  await pass(3 * hour);
  assert.equal(sent.length, 2);
  await pass(minute);
  assert.deepEqual(sent.map(row => closed(row.id)), [true, false]);
  // The second thread may still need the files of the first, until the task is over.
  assert.equal(world.discarded, undefined);
  await pass(2 * hour);
  assert.equal(world.discarded, undefined);
  await join(refs[0], "helper", { activeRunId: "run" });
  await end(refs[0]);
  stop(sent[1].id, "completed");
  for (let round = 0; round < 3; round++) await pass(minute);
  assert.equal(world.discarded, undefined);
  stop("helper", "completed");
  await pass(hour);
  await pass(minute);
  assert.deepEqual(world.discarded.toSorted(), sent.map(row => row.id).toSorted());
  await pass(2 * hour);
  assert.equal(world.discarded.length, 2);
});

// Catches files that stay for days after the work, a backlog that floods or keeps asking the computer, and one that reaches a
// thread the person has a part in.
test("the files of threads closed before are given up once, a few at a time", { timeout: 30000 }, async t => {
  const { refs, sent, threads, world, set, stop, end, write, hidden, most, mode, pass } =
    await openSpace(t, Array.from({ length: 24 }, (_, i) => "Old " + i));
  world.older = true;
  for (const ref of refs) await set(ref, { priority: 0 });
  await most(10);
  await mode("care");
  const finish = async () => {
    for (const { id, text } of sent) if (threads.get(id).shell.activeRunId) {
      stop(id, "completed");
      await end(refs.find(ref => text.includes("#" + ref)));
    }
    await pass(minute);
  };
  while (sent.length < refs.length) await finish();
  await finish();
  for (let round = 0; round < 4; round++) await pass(minute);
  assert.ok(sent.every(({ id }) => threads.get(id).shell.settledAt));
  // An older computer is asked about one of its closed threads in an hour.
  await pass(hour);
  const { asked } = world;
  for (let round = 0; round < 5; round++) await pass(minute);
  assert.equal(world.asked, asked);
  world.older = false;
  const [reopened, theirs, ...rest] = sent.map(row => row.id);
  threads.get(reopened).shell.settledAt = null;
  write(theirs);
  const before = new Map(rest.map(id => [id, threads.get(id).shell.settledAt]));
  await pass(hour);
  assert.equal(world.discarded.length, 20);
  await pass(minute);
  await pass(2 * hour);
  assert.deepEqual(world.discarded.toSorted(), rest.toSorted());
  assert.ok(rest.every(id => threads.get(id).shell.settledAt === before.get(id)));
  assert.equal(threads.get(reopened).shell.settledAt, null);
  assert.equal(hidden(theirs), undefined);
});

// Catches files that go at once although the task may go on somewhere the caretaker can't see, or that the person kept.
test("a thread keeps its files while anything about its task is unknown", { timeout: 30000 }, async t => {
  const { refs, sent, threads, world, clock, set, join, stop, end, closed, most, mode, pass } =
    await openSpace(t, ["Moved", "Helped", "Closed by hand", "Plain"]);
  for (const ref of refs) await set(ref, { priority: 0 });
  await most(4);
  await mode("care");
  const [moved, helped, byHand, plain] = refs.map(ref => sent.find(row => row.text.includes("#" + ref)).id);
  await join(refs[1], "unknown", {});
  threads.delete("unknown");
  for (const ref of refs) await end(ref);
  for (const id of [moved, helped, byHand, plain]) stop(id, "completed");
  world.elsewhere = [refs[0]];
  threads.get(byHand).shell.settledAt = new Date(clock.now).toISOString();
  for (let round = 0; round < 3; round++) await pass(minute);
  assert.ok([moved, helped, byHand, plain].every(closed));
  assert.deepEqual(world.discarded, [plain]);
  // What becomes known later still counts, only not for the thread the person closed.
  world.elsewhere = [];
  threads.set("unknown", { shell: { id: "unknown", updatedAt: new Date(clock.now).toISOString(), activeRunId: null } });
  await pass(2 * hour);
  await pass(minute);
  assert.deepEqual(world.discarded.toSorted(), [plain, moved, helped].toSorted());
});

test("a thread the person closes just before the caretaker does keeps its files", { timeout: 30000 }, async t => {
  const { sent, refs, world, clock, set, stop, end, closed, mode, pass } = await openSpace(t, ["Done"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  await end(refs[0]);
  stop(sent[0].id, "completed");
  world.beforeSettle = shell => { shell.settledAt ??= new Date(clock.now).toISOString(); };
  for (let round = 0; round < 3; round++) await pass(minute);
  assert.deepEqual([closed(sent[0].id), world.asked], [true, 1]);
  await pass(2 * hour);
  assert.deepEqual([world.asked, world.discarded], [1, undefined]);
});

test("a computer that does not answer holds the files back, not the closing", { timeout: 30000 }, async t => {
  const { sent, refs, world, set, stop, end, closed, mode, pass, restart } = await openSpace(t, ["Done"]);
  await set(refs[0], { priority: 0 });
  world.unreachable = true;
  await restart();
  await mode("care");
  await end(refs[0]);
  stop(sent[0].id, "completed");
  for (let round = 0; round < 3; round++) await pass(minute);
  assert.deepEqual([closed(sent[0].id), world.discarded], [true, undefined]);
  await pass(2 * hour);
  assert.equal(world.discarded, undefined);
  world.unreachable = false;
  await restart();
  await pass(minute);
  assert.deepEqual(world.discarded, [sent[0].id]);
});

// Catches the caretaker's own message, whose receipt was lost, passing for the person's and keeping the thread open for ever.
test("a message with a lost receipt stays the caretaker's", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, say, stop, answer, end, closed, hidden, mode, pass } = await openSpace(t, ["Asked"]);
  await set(refs[0], { priority: 0 });
  await mode("care");
  await say(refs[0], { state: "decide", next: "Which one?" });
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(10 * minute);
  await answer(refs[0], "The blue one.");
  world.lose = true;
  await pass(minute);
  world.lose = false;
  await pass(minute);
  assert.equal(hidden(sent[0].id), "caretaker");
  await end(refs[0]);
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(minute);
  assert.equal(closed(sent[0].id), true);
});

test("caretaker assesses friction reports without projects or tasks, and respects mode and empty queue", { timeout: 30000 }, async t => {
  const { sent, world, stop, mode, pass, read, hidden, closed, past, board } = await openSpace(t, []);
  world.folded = true; // no projects in Space
  const queue = [{ id: "r1", symptom: "Stary link", impact: "Agent błądzi" }];
  world.reports = async () => ({ reports: [...queue] });
  // Off mode starts nothing even with reports waiting.
  await pass(minute);
  assert.equal(sent.length, 0);
  // Switching to care evaluates the backlog with no tasks or projects.
  await mode("care");
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /^Przegląd zgłoszeń: Work/);
  assert.match(sent[0].text, /nostreka-ai reports next/);
  assert.equal(hidden(sent[0].id), "caretaker");
  assert.deepEqual(read().work.map(w => ({ reason: w.reason, tasks: w.tasks, threadId: w.threadId })),
    [{ reason: "reports", tasks: [], threadId: sent[0].id }]);
  assert.equal((await board()).length, 0); // no synthetic task created
  // Finish assessment -> queue empties -> job ends and thread closes.
  queue.length = 0;
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(read().work.length, 0);
  assert.equal(past().visits.has(sent[0].id), true);
  await pass(minute);
  assert.equal(closed(sent[0].id), true);
  // Empty queue starts nothing in care or act.
  await pass(hour);
  await mode("act");
  assert.equal(sent.length, 1);
  // New report after queue emptied triggers a new review.
  queue.push({ id: "r2", symptom: "Nowy problem", impact: "Spowalnia" });
  await pass(minute);
  assert.equal(sent.length, 2);
});

test("caretaker limits report reviews to one per Space, prioritizes human tasks, and handles concurrent checks", { timeout: 30000 }, async t => {
  const { refs, sent, world, set, stop, most, mode, pass, check, read, end } = await openSpace(t, ["Urgent"]);
  const queue = Array.from({ length: 7 }, (_, i) => ({ id: "r" + i, symptom: "S" + i, impact: "I" + i }));
  world.reports = async () => ({ reports: queue.slice(0, 5) });
  await set(refs[0], { priority: 0 });
  await most(1);
  await mode("care");
  // Single slot goes to human's priority-0 task, not reports.
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp("#" + refs[0]));
  assert.equal(read().work.every(w => w.reason !== "reports"), true);
  // Free the slot and increase limit to 3; concurrent checks still start at most one report review.
  await end(refs[0]);
  stop(sent[0].id, "completed");
  await most(3);
  await Promise.all([check(), check(), check()]);
  const reportThreads = read().work.filter(w => w.reason === "reports");
  assert.equal(reportThreads.length, 1);
  assert.equal(sent.length, 2);
  await pass(minute);
  assert.equal(sent.length, 2);
});

test("report review resumes after 2 of 5 assessments, handles mid-run deletion, mode off, manual stop, and bounded error retries", { timeout: 30000 }, async t => {
  const { sent, world, stop, mode, pass, read } = await openSpace(t, []);
  let queue = ["r1", "r2", "r3", "r4", "r5"].map(id => ({ id, symptom: "Problem " + id, impact: "Effect" }));
  world.reports = async () => ({ reports: queue.slice(0, 5) });
  await mode("care");
  assert.equal(sent.length, 1);
  const firstId = sent[0].id;
  // Agent assesses 2 of 5 then ends early -> nudged once after 5 min.
  queue = queue.slice(2);
  stop(firstId, "completed");
  await pass(minute);
  assert.equal(sent.length, 1);
  await pass(5 * minute);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].id, firstId);
  assert.equal(sent[1].nudge, true);
  // Remaining 3 reports deleted mid-run -> finishes cleanly without another nudge.
  queue = [];
  stop(firstId, "completed");
  await pass(minute);
  assert.equal(read().work.length, 0);
  assert.equal(sent.length, 2);

  // Manual stop (cancelled) does not restart immediately.
  queue = [{ id: "r6", symptom: "Manual stop test", impact: "Impact" }];
  await pass(minute);
  assert.equal(sent.length, 3);
  const cancelledId = sent[2].id;
  stop(cancelledId, "cancelled");
  await pass(minute);
  await pass(5 * minute);
  assert.equal(read().work.length, 0);
  await pass(hour);
  assert.equal(sent.length, 3); // still paused, no immediate restart
  // Changing mode clears the manual-stop pause.
  await mode("act");
  assert.equal(sent.length, 4);
  const modeId = sent[3].id;
  // Switching to off while running lets it finish and starts no further work.
  await mode("off");
  assert.equal(read().work.length, 1);
  stop(modeId, "completed");
  await pass(minute);
  await pass(5 * minute);
  assert.equal(read().work.length, 0);
  await pass(hour);
  assert.equal(sent.length, 4);

  // Bounded retries after repeated failures (no infinite loop).
  await mode("care");
  const startCount = sent.length;
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = sent.at(-1).id;
    // Fail initial turn + 4 nudges (FAILURES = 4).
    for (let f = 0; f <= 4; f++) {
      stop(id, "failed");
      await pass(minute);
      await pass(30 * minute * 2 ** f);
    }
    assert.equal(read().work.length, 0);
    if (attempt < 2) {
      // Backoff between attempts on the same head.
      await pass(30 * minute * 2 ** attempt);
      assert.equal(read().work.length, 1);
    }
  }
  const afterExhausted = sent.length;
  assert.ok(afterExhausted > startCount);
  // Even after a full day, the same stuck head does not loop.
  await pass(25 * hour);
  assert.equal(sent.length, afterExhausted);
  // Once the stuck report is removed and a new one exists, planning resumes.
  queue = [{ id: "r7", symptom: "Fresh report", impact: "Impact" }];
  await pass(minute);
  assert.equal(sent.length, afterExhausted + 1);
});

test("caretaker with real friction-reports store preserves scopes, skips paused/together, does not starve old reports or reopen assessed ones", { timeout: 30000 }, async t => {
  const { refs, sent, world, clock, set, stop, mode, pass, read, db, space, studio, kata } = await openSpace(t, ["Paused", "Together"]);
  await set(refs[0], { paused: true });
  await set(refs[1], { involve: "together" });
  const pausedUid = (await kata.board([studio], t.signal)).tasks.find(row => row.ref === refs[0]).uid;
  const togetherUid = (await kata.board([studio], t.signal)).tasks.find(row => row.ref === refs[1]).uid;
  const allSpaces = [space, studio];
  const reports = createFrictionReports(db, {
    lib: { spaces: () => allSpaces, spaceOf: () => space.id },
    kata,
    findSpace: (caller, query) => allSpaces.find(row => row.id === query || row.kataProject === query),
    now: () => clock.now,
    projectsReady: () => undefined,
  });
  world.reports = (s, signal) => reports.nextBatch(s, signal);

  // Silent record on paused and together tasks must not start work.
  await reports.record(space, { symptom: "Paused issue", impact: "Impact", task: "studio#" + refs[0] }, { threadId: "t1" }, t.signal);
  await reports.record(space, { symptom: "Together issue", impact: "Impact", task: "studio#" + refs[1] }, { threadId: "t2" }, t.signal);
  assert.equal(sent.length, 0);
  await mode("care");
  assert.equal(sent.length, 0);

  // Add older Space-level reports and newer project-level reports; oldest scope goes first and is not starved by newer entries.
  const spaceIds = [];
  for (let i = 0; i < 6; i++) {
    clock.now += 1000;
    const { id } = await reports.record(space, { symptom: "Space old " + i, impact: "Impact " + i }, { threadId: "ts" + i }, t.signal);
    spaceIds.push(id);
  }
  clock.now += 1000;
  const { id: projReportId } = await reports.record(studio, { symptom: "Project new", impact: "Impact", space: "studio" }, { threadId: "tp1" }, t.signal);

  await pass(minute);
  assert.equal(sent.length, 1);
  // First batch is strictly the 5 oldest Space-level reports (separate from project scope).
  const b1 = await reports.nextBatch(space, t.signal);
  assert.deepEqual(b1.reports.map(r => r.id), spaceIds.slice(0, 5));
  assert.equal(b1.project, undefined);
  // Assess them while a brand-new report arrives -> 6th old Space report still goes before the newer ones.
  for (const id of spaceIds.slice(0, 5)) {
    await reports.assess(space, { report: id, verdict: "gone", conclusion: "Fixed", evidence: "Verified" }, t.signal);
  }
  clock.now += 1000;
  const { id: newestId } = await reports.record(space, { symptom: "Brand new", impact: "Impact" }, { threadId: "ts-new" }, t.signal);
  stop(sent[0].id, "completed");
  await pass(minute);
  assert.equal(sent.length, 2);
  const b2 = await reports.nextBatch(space, t.signal);
  assert.deepEqual(b2.reports.map(r => r.id), [spaceIds[5], newestId]);
  for (const id of [spaceIds[5], newestId]) {
    await reports.assess(space, { report: id, verdict: "gone", conclusion: "Fixed", evidence: "Verified" }, t.signal);
  }
  stop(sent[1].id, "completed");
  await pass(minute);
  // Next batch is the project-scoped report.
  assert.equal(sent.length, 3);
  const b3 = await reports.nextBatch(space, t.signal);
  assert.equal(b3.project, "studio");
  assert.deepEqual(b3.reports.map(r => r.id), [projReportId]);
  await reports.assess(space, { report: projReportId, verdict: "gone", conclusion: "Fixed", evidence: "Verified" }, t.signal);
  stop(sent[2].id, "completed");
  await pass(minute);
  assert.equal(read().work.length, 0);
  // Already-assessed reports are not reopened without new evidence (nor are paused/together ones).
  assert.ok(pausedUid && togetherUid);
  await pass(hour);
  assert.equal(sent.length, 3);
});

// Catches a question to the conversation that leads the matter which stops the work for good, one that goes on in a stranger's
// thread or twice, and silence that passes for the person's consent.
test("after an hour without an answer the thread that asked goes on by itself", { timeout: 30000 }, async t => {
  const { refs: [ref], sent, lead, patch, set, say, stop, mode, pass, restart, stage } = await openSpace(t, ["Build"]);
  await lead(ref, "owner");
  await set(ref, { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  await patch(ref, { "seszat.threads": [id] });
  await say(ref, { state: "waiting", consulting: true, text: "Blue or green?", next: "Blue, it is there already." });
  stop(id, "completed");
  await pass(minute);
  await restart();
  await pass(58 * minute);
  assert.equal(sent.length, 1);
  await pass(minute);
  assert.deepEqual([sent.length, sent[1].id, sent[1].nudge], [2, id, true]);
  assert.match(sent[1].text, /Go on with your own recommendation:\n\n> Blue, it is there already\.[^]*no consent of the person[^]*never permits[^]*`product` or `reserved`/);
  await restart();
  for (let i = 0; i < 3; i++) await pass(minute);
  assert.equal(sent.length, 2);
  // A turn that ends without a word is followed like any other.
  stop(id, "completed");
  await pass(minute);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[2].id, (await stage(ref)).stage], [3, id, "waiting"]);
  // Another question is a new one.
  await say(ref, { state: "waiting", consulting: true, text: "Large or small?", next: "Small." });
  stop(id, "completed");
  await pass(minute);
  await pass(hour);
  assert.deepEqual([sent.length, sent[3].id], [4, id]);
  assert.match(sent[3].text, /> Small\./);
});

// Catches a message that hides the person's own thread or comes again, and a question whose thread is gone or was never the asker.
test("a question without an answer goes on where it was asked, or in a new thread", { timeout: 30000 }, async t => {
  const { refs, sent, world, lead, join, say, mode, pass, hidden, owns } = await openSpace(t, ["Asked", "Closed", "Asked by the lead"]);
  const [asked, closed, led] = refs;
  for (const ref of refs) await lead(ref, "owner");
  await join(asked, "mine");
  await join(asked, "helper", { lineage: { relationshipToParent: "subagent", parentThreadId: "mine" } });
  await join(closed, "gone", { settledAt: new Date().toISOString() });
  await join(led, "owner");
  for (const ref of refs) await say(ref, { state: "waiting", consulting: true, text: "Blue or green?", next: "Blue." });
  await mode("care");
  await pass(59 * minute);
  assert.equal(sent.length, 0);
  await pass(minute);
  const of = ref => sent.filter(row => row.text.includes("#" + ref + ":"));
  assert.deepEqual([of(asked).map(row => row.id), world.adopted, hidden("mine"), owns("mine")], [["mine"], "mine", undefined, false]);
  for (const ref of [closed, led]) {
    assert.deepEqual([of(ref).length, of(ref)[0].nudge, owns(of(ref)[0].id)], [1, undefined, true]);
    assert.match(of(ref)[0].text, /got no answer within an hour[^]*Earlier threads: t3-thread:\/\/v1\/owner/);
  }
  assert.equal(sent.some(row => row.id === "owner"), false);
  await pass(minute);
  assert.equal(sent.length, 3);
});

// Catches an order to go on that arrives after the answer and contradicts it.
test("an answer in time wins over the order to go on", { timeout: 30000 }, async t => {
  const { refs: [ref], sent, lead, patch, threads, world, clock, set, say, stop, mode, pass, work } = await openSpace(t, ["Build"]);
  await lead(ref, "owner");
  await set(ref, { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  await patch(ref, { "seszat.threads": [id] });
  await say(ref, { state: "waiting", consulting: true, text: "Blue or green?", next: "Blue." });
  stop(id, "completed");
  await pass(59 * minute);
  // The answer has started a turn that has not written on the task yet.
  Object.assign(threads.get(id).shell, { activeRunId: "reply", latestRunStartedAt: new Date(clock.now).toISOString(), status: "running" });
  await pass(10 * minute);
  assert.equal(sent.length, 1);
  Object.assign(threads.get(id).shell, { activeRunId: null, status: "completed" });
  // The message could not leave, and meanwhile the agent went on with the answer.
  world.lose = true;
  await pass(minute);
  const { length } = sent;
  world.lose = false;
  stop(id, "completed");
  await say(ref, { state: "working", text: "Green." });
  for (let i = 0; i < 3; i++) await pass(minute);
  assert.deepEqual([length, sent.length, work()], [2, 2, []]);
});

// Catches a matter that somebody takes up as new work, one that ends unnoticed, and a conversation that hears of it over and over.
test("the conversation that leads a matter hears once that its parts are closed", { timeout: 30000 }, async t => {
  const { refs: [matter, one, two, reopened], sent, world, lead, clock, join, part, set, say, end, reopen, stop, mode, pass, restart, owns } =
    await openSpace(t, ["Matter", "Part", "Another part", "Stopped"]);
  await lead(matter, "owner");
  await join(reopened, "owner");
  await set(reopened, { paused: true });
  await part(one, matter);
  for (const ref of [one, two]) await say(ref, { state: "decide", next: "Which one?" });
  await set(matter, { priority: 0 });
  await mode("act");
  for (let i = 0; i < 5; i++) await pass(12 * hour);
  assert.equal(sent.length, 0);
  await end(one);
  await pass(minute);
  assert.deepEqual(sent.map(row => [row.id, row.nudge]), [["owner", true]]);
  assert.match(sent[0].text, new RegExp(`All parts of studio#${matter} are closed`));
  assert.deepEqual([world.adopted, owns("owner")], ["owner", false]);
  // It says what the matter still waits for.
  stop("owner", "completed");
  await say(matter, { state: "waiting", wakeAt: new Date(clock.now + 200 * hour).toISOString() });
  await restart();
  for (let i = 0; i < 5; i++) await pass(12 * hour);
  assert.equal(sent.length, 1);
  // Another part is new work, and its end is news again.
  await part(two, matter);
  await say(matter, { state: "waiting" });
  await pass(48 * hour);
  assert.equal(sent.length, 1);
  await end(two);
  await pass(minute);
  await pass(minute);
  assert.deepEqual(sent.map(row => row.id), ["owner", "owner"]);
  // So is the end of a part that was opened again.
  stop("owner", "completed");
  await reopen(two);
  await pass(minute);
  await end(two);
  await pass(minute);
  await pass(minute);
  assert.deepEqual(sent.map(row => row.id), ["owner", "owner", "owner"]);
});

// Catches a finished matter that stays open because its conversation is closed, refuses the message or does nothing about it.
test("a finished matter without its conversation goes to an ordinary thread", { timeout: 30000 }, async t => {
  const { refs: [matter, one, more], sent, world, lead, threads, join, part, end, stop, mode, pass, stage, work } = await openSpace(t, ["Matter", "Part", "What is missing"]);
  await lead(matter, "owner");
  await join(more, "owner", { settledAt: new Date().toISOString() });
  await part(one, matter);
  await end(one);
  await mode("care");
  assert.deepEqual([sent.length, sent[0].nudge], [1, undefined]);
  assert.match(sent[0].text, /Every part of this matter is closed[^]*Do not take it up as new work[^]*Earlier threads: t3-thread:\/\/v1\/owner/);
  assert.doesNotMatch(sent[0].text, /see it through to the end: build|leads the matter of/);
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[1].id, sent[1].nudge], [2, sent[0].id, true]);
  // What is missing becomes a part, which ends this visit.
  await part(more, matter);
  stop(sent[0].id, "completed");
  await pass(minute);
  await pass(minute);
  assert.deepEqual([work(), (await stage(matter)).stage], [[], "ready"]);
  // The conversation is open again, and takes no message.
  threads.get("owner").shell.settledAt = null;
  world.closed = true;
  await end(more);
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].nudge], [3, undefined]);
});

test("a conversation that hears of its finished matter and does nothing is followed by another thread", { timeout: 30000 }, async t => {
  const { refs: [matter, one, other], sent, world, lead, threads, join, part, end, stop, mode, pass } = await openSpace(t, ["Matter", "Part", "Other"]);
  await lead(matter, "owner");
  await join(other, "owner", { activeRunId: "talk", latestRunStartedAt: new Date().toISOString() });
  await part(one, matter);
  await end(one);
  // It is still at work and may close the matter itself.
  await mode("care");
  await pass(minute);
  assert.equal(sent.length, 0);
  threads.get("owner").shell.activeRunId = null;
  // Its computer is away.
  world.restarting = true;
  await pass(minute);
  assert.equal(sent.length, 0);
  world.restarting = false;
  await pass(minute);
  assert.deepEqual(sent.map(row => row.id), ["owner"]);
  stop("owner", "completed");
  await pass(5 * hour);
  assert.equal(sent.length, 1);
  await pass(2 * hour);
  assert.deepEqual([sent.length, sent[1].nudge], [2, undefined]);
});

// Catches a Space without a caretaker, or a pause, in which somebody still hears of a question or of a finished matter.
test("neither a switched-off caretaker nor a pause sends anything about a matter", { timeout: 30000 }, async t => {
  const { refs: [matter, one, asks], sent, lead, join, part, end, say, set, mode, pass } = await openSpace(t, ["Matter", "Part", "Asks"]);
  for (const ref of [matter, asks]) await lead(ref, "owner");
  await join(asks, "mine");
  await join(one, "owner");
  await part(one, matter);
  await end(one);
  await say(asks, { state: "waiting", consulting: true, next: "Blue." });
  await mode("off");
  await pass(12 * hour);
  assert.equal(sent.length, 0);
  for (const ref of [matter, asks]) await set(ref, { paused: true });
  await mode("act");
  await pass(12 * hour);
  assert.equal(sent.length, 0);
});

// Catches an agent that does not know whom to ask, or that asks a conversation which can't answer.
test("an order names the conversation that leads the matter and how to ask it", () => {
  const order = (reason, more) => brief({ reason, tasks: [{ name: "studio", ref: "ab12", title: "Start faster", ...more }] }, { space: "Work" });
  const lead = { environmentId: "host", threadId: "owner" };
  assert.match(order("first", { lead }), /t3-thread:\/\/v1\/owner leads the matter of studio#ab12[^]*"consulting":true[^]*"environmentId":"host","threadId":"owner"[^]*not the person's consent/);
  for (const text of [order("first"), order("review", { lead }), order("case", { lead })]) assert.doesNotMatch(text, /leads the matter of/);
});

test("an open part does not strand a worker on the parent or start a new one on a plan", () => {
  const now = Date.now();
  const task = { uid: "parent", caseOwner: "conversation", children: { open: 1, total: 1 }, at: new Date(now - 30 * hour).toISOString() };
  const plan = more => planWork([{ ...task, ...more }], { now, mode: "care", active: () => false, left: () => true }).map(job => job.reason);
  for (const stage of ["working", "assigned", "review"]) {
    assert.deepEqual(plan({ stage, threadIds: ["worker"] }), ["resume"]);
    assert.deepEqual(plan({ stage, threadIds: ["conversation"] }), []);
    assert.deepEqual(plan({ stage }), []);
    const recent = { stage, threadIds: ["worker"], at: new Date(now - 2 * hour).toISOString() };
    assert.deepEqual(plan(recent), []);
    assert.deepEqual(plan({ ...recent, priority: 0 }), ["resume"]);
  }
  assert.deepEqual(plan({ stage: "ready", threadIds: ["worker"], go: true }), []);
});

test("small confirmed problems become agents' tasks by themselves, once for a cause, and can be undone", { timeout: 60000 }, async t => {
  const { sent, world, clock, set, stop, mode, pass, db, end, space, studio, kata, tasks } = await openSpace(t, ["Noticed here"]);
  const allSpaces = [space, studio];
  const reports = createFrictionReports(db, { lib: { spaces: () => allSpaces, spaceOf: () => space.id }, kata,
    findSpace: (caller, query) => allSpaces.find(row => row.id === query || row.kataProject === query), sourceThread: ref => ref, now: () => clock.now });
  world.reports = (s, signal) => reports.nextBatch(s, signal);
  world.repairs = (s, signal) => reports.repairAlone(s, signal);
  const board = async () => (await kata.board([studio], t.signal)).tasks;
  const made = async () => (await board()).filter(task => task.title !== "Noticed here");
  let count = 0;
  const report = async (symptom, extra) => {
    clock.now += 1000;
    return (await reports.record(space, { symptom, impact: "Dłuższa praca", ...extra }, { kind: "thread", environmentId: "host", threadId: "noticed-" + ++count }, t.signal)).id;
  };
  const assess = (id, more) => {
    clock.now += 1000;
    return reports.assess(space, { report: id, verdict: "confirmed", conclusion: "Odsyłacz nie działa", evidence: "404", proposal: "Popraw odsyłacz", repair: "link", project: "studio", ...more }, t.signal);
  };
  const entry = async id => (await reports.list(space, t.signal)).groups.flatMap(group => group.entries).find(row => row.id === id).assessment;
  const undo = async (id, uid) => { clock.now += 1000; return reports.undo(space, id, uid, t.signal); };

  // The kind says that nothing needs the person, so it stands only with a confirmed problem and a project.
  const link = await report("Stary odsyłacz do kopii");
  await assert.rejects(assess(link, { repair: "everything" }), { status: 400 });
  await assert.rejects(assess(link, { project: undefined }), { status: 400 });
  await assert.rejects(assess(link, { verdict: "gone", proposal: undefined }), { status: 400 });
  await assess(link);
  const plain = await report("Mylący opis");
  await assess(plain, { repair: undefined, project: undefined });

  // Only where the caretaker picks the work and agents may repair.
  await mode("care");
  assert.equal((await made()).length, 0);
  assert.equal(createAutonomy(db, () => allSpaces).inSpace(space.id).repairs, true);
  world.autonomy = { ...balanced, repairs: false };
  await mode("act");
  assert.equal((await made()).length, 0);
  delete world.autonomy;
  await pass(minute);
  const [task] = await made();
  assert.equal((await made()).length, 1);
  assert.deepEqual([task.title, task.trust, task.go], ["Stary odsyłacz do kopii", true, undefined]);
  const { issue } = (await tasks.request("GET", "/api/v1/issues/" + task.uid)).data;
  assert.equal(issue.author, "agent");
  assert.match(issue.body, /Zadanie założył Opiekun ze zgłoszenia/);
  assert.ok(sent.some(({ text }) => text.includes("#" + task.ref)));
  assert.equal(reports.endsHere([task.uid]), true);
  assert.equal((await entry(plain)).task, undefined);
  assert.equal((await entry(link)).undo, undefined);

  // Another report of the same cause joins the repair that is under way.
  const twin = await report("Odsyłacz do kopii prowadzi donikąd");
  await assess(twin, { same: [link] });
  await pass(minute);
  assert.equal((await made()).length, 1);

  // It comes back after the repair, so the next task knows the first try.
  await end(task.ref);
  assert.equal((await entry(link)).undo, true);
  await pass(minute);
  assert.equal((await made()).filter(row => row.stage !== "done").length, 0);
  const again = await report("Odsyłacz do kopii znowu nie działa");
  await assess(again, { same: [link] });
  await pass(minute);
  const second = (await made()).find(row => row.stage !== "done");
  assert.match((await tasks.request("GET", "/api/v1/issues/" + second.uid)).data.issue.body, new RegExp(`Wcześniejsze próby[^]*studio#${task.ref}`));
  await assert.rejects(undo(again, second.uid), { status: 409 });

  // The person has it undone. Two clicks make one task, and only a report from later can start another repair.
  await end(second.ref);
  // A page from before the second repair still shows the first one. Its click must not undo another.
  await assert.rejects(undo(link, task.uid), { status: 409 });
  await assert.rejects(undo(link), { status: 400 });
  const undone = await undo(link, second.uid);
  assert.deepEqual(await undo(again, second.uid), undone);
  await assert.rejects(undo(link, task.uid), { status: 409 });
  const shown = await entry(again);
  assert.deepEqual([shown.undone.ref, shown.task, shown.undo], [undone.ref, undefined, undefined]);
  assert.equal(reports.endsHere([shown.undone.uid]), true);
  const total = (await made()).length;
  await pass(minute);
  assert.equal((await made()).length, total);
  const later = await report("Odsyłacz do kopii dalej nie działa");
  await assess(later, { same: [again] });
  await pass(minute);
  assert.equal((await made()).length, total + 1);
  const third = (await made()).find(row => row.stage !== "done" && row.uid !== shown.undone.uid);
  assert.match((await tasks.request("GET", "/api/v1/issues/" + third.uid)).data.issue.body, /cofnięta przez człowieka/);

  // A report during a repair names its task. Its result answers the first report too, and the repair can still be undone.
  const broken = await report("Skrypt kopii nie startuje");
  await assess(broken, { repair: "tool" });
  await pass(minute);
  const { task: script } = await entry(broken);
  const during = await report("Kopia nie rusza");
  await assess(during, { verdict: "handled", proposal: undefined, repair: undefined, project: undefined, task: "studio#" + script.ref, same: [broken] });
  assert.deepEqual([(await entry(broken)).verdict, (await entry(broken)).undo], ["handled", undefined]);
  await end(script.ref);
  assert.deepEqual([(await entry(broken)).undo, (await entry(during)).undo], [true, true]);
  const taken = await undo(broken, script.uid);
  assert.deepEqual(await undo(during, script.uid), taken);
  for (const id of [broken, during]) {
    const { verdict, task, undo, undone } = await entry(id);
    assert.deepEqual([verdict, task, undo, undone.ref], ["confirmed", undefined, undefined, taken.ref]);
  }

  // Work the person paused is left alone, also when they pause it after the assessment.
  const [source] = (await board()).filter(row => row.title === "Noticed here");
  const paused = await report("Zła ścieżka w instrukcji", { task: "studio#" + source.ref });
  await assess(paused, { repair: "instruction" });
  await set(source.ref, { paused: true });
  await pass(minute);
  assert.equal((await entry(paused)).task, undefined);
  await set(source.ref, { paused: false });
  await pass(minute);
  assert.ok((await entry(paused)).task);
});

// Catches other kinds of repairs that start before the first ones have proved themselves, or go on after one was undone.
test("other small repairs wait for ten finished ones since the last that was undone", { timeout: 60000 }, async t => {
  const { clock, db, end, space, studio, kata } = await openSpace(t, []);
  const allSpaces = [space, studio];
  const reports = createFrictionReports(db, { lib: { spaces: () => allSpaces, spaceOf: () => space.id }, kata,
    findSpace: (caller, query) => allSpaces.find(row => row.id === query || row.kataProject === query), sourceThread: ref => ref, now: () => clock.now });
  let count = 0;
  const confirm = async repair => {
    clock.now += 1000;
    const { id } = await reports.record(space, { symptom: "Problem " + ++count, impact: "Effect" }, { kind: "thread", environmentId: "host", threadId: "t" + count }, t.signal);
    clock.now += 1000;
    await reports.assess(space, { report: id, verdict: "confirmed", conclusion: "Broken", evidence: "Seen", proposal: "Fix", repair, project: "studio" }, t.signal);
    clock.now += 1000;
    return id;
  };
  const taskOf = async id => (await reports.list(space, t.signal)).groups.flatMap(group => group.entries).find(row => row.id === id).assessment.task;
  const alone = () => reports.repairAlone(space, t.signal);
  const repaired = async times => {
    let id;
    for (let i = 0; i < times; i++) {
      id = await confirm(["link", "instruction", "tool"][i % 3]);
      assert.equal(await alone(), 1);
      await end((await taskOf(id)).ref);
    }
    return id;
  };
  const other = await confirm("other");
  const last = await repaired(9);
  assert.equal(await alone(), 0);
  await reports.undo(space, last, (await taskOf(last)).uid, t.signal);
  clock.now += 1000;
  await repaired(9);
  assert.equal(await taskOf(other), undefined);
  // The tenth is made, but only a finished one counts.
  const tenth = await confirm("link");
  assert.equal(await alone(), 1);
  assert.equal(await alone(), 0);
  await end((await taskOf(tenth)).ref);
  assert.equal(await alone(), 1);
  assert.ok(await taskOf(other));
});

// A successful turn can still leave one suite unrun. The schedule hands that work over explicitly.
test("a successful schedule can hand off the missing suite without waiting for another night", async t => {
  const { sent, mode, pass, kata, studio, join } = await openSpace(t, []);
  await mode("care");
  const ref = await kata.create(studio, { title: "Run the missing suite", body: "Only the last suite timed out.",
    metadata: { "nostreka.go": true } }, t.signal);
  await join(ref, "nightly", { status: "completed" });
  await pass(minute);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Run the missing suite/);
});

// Real task creation, dispatch and receipts. The work host replays the same snapshot on every read.
test("background failures go to the right caretaker once, or bring back their own thread", async t => {
  const { mode, sent, world, restart, pass, kata, studio, clock } = await openSpace(t, []);
  const at = new Date(clock.now).toISOString();
  const restored = [];
  const task = { id: "nightly", title: "Nocne próby", threadId: "bound", enabled: true, background: true,
    prompt: "Check each suite.\nProjekt naprawy: studio", failures: [{ at, threadId: null, kind: "missed" }] };
  const tasks = [task, { ...task, id: "unrelated", prompt: "Ordinary schedule" }, { ...task, id: "disabled", enabled: false },
    { ...task, id: "foreign-task", ownerSubject: "other" },
    { ...task, id: "foreign", threadId: "other", failures: [...task.failures] }, { ...task, id: "success", failures: [] }];
  const server = { onclose() {}, async send(data) { peer.onmessage(data); } };
  const peer = { async send(data) { server.onmessage(data); } };
  serveWork(server, ":memory:", "grant", { ready: true, personal: true, environmentId: "host", client: {
    getConfig: async () => ({ environment: { capabilities: {} } }),
    getState: async () => ({ phase: "connected", environmentId: "host", generation: 1 }),
    getDescriptor: async () => ({ environmentId: "host" }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    async *subscribe(method, options) {
      if (method === "scheduledTasks.subscribe" && options.includeFailures) yield { tasks };
    },
    threads: { list: async () => [{ id: "bound" }, { id: "other", ownerSubject: "other" }],
      unsettle: async id => { restored.push(id); } },
  } });
  t.after(() => server.onclose());
  world.scheduled = workClient(peer);
  assert.equal((await world.scheduled("hello")).scheduleFailures, true);
  const [failure] = await world.scheduled("scheduleFailures");
  assert.equal(failure.kind, "missed");
  assert.equal("prompt" in failure, false);
  await assert.rejects(world.scheduled("scheduleFailures", { restore: "unknown" }));
  await mode("care");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Dokończ: Nocne próby/);
  await restart();
  await pass(minute);
  assert.equal((await kata.board([studio], t.signal)).tasks.length, 1);
  task.failures.push({ at: new Date(clock.now).toISOString(), threadId: "bound", kind: "failed" });
  await pass(minute);
  assert.equal(sent.length, 2);
  await mode("off");
  task.failures.push({ at: new Date(clock.now).toISOString(), threadId: null, kind: "dispatch" });
  await pass(minute);
  await pass(minute);
  assert.deepEqual(restored, ["bound"]);
  assert.equal(sent.length, 2);
});

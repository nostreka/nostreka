// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCaretaker, planWork } from "../build/seszat/tet/caretaker.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const minute = 60_000, hour = 60 * minute;

// A real ledger with a work host whose threads the test drives. Time moves only when the test says so.
async function openSpace(t, titles) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-caretaker-"));
  const daemon = await startTasksDaemon({ dir });
  const db = new DatabaseSync(":memory:");
  const tasks = createTasksClient(daemon.endpoint);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "studio", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const refs = [];
  for (const title of titles) refs.push((await tasks.request("POST", issues, { body: { title, actor: "agent" } })).data.issue.short_id);
  const studio = { id: "kata-" + project.uid.toLowerCase(), name: "Studio", kataProject: "studio" };
  const space = { id: "work", name: "Work" };
  const clock = { now: Date.now() }, threads = new Map(), sent = [];
  const world = { away: false, lose: false };
  const kata = createKata(tasks);
  const open = () => createCaretaker(db, {
    kata, spaces: () => world.archived ? [] : [space], projectsIn: () => [studio], changed() {}, now: () => clock.now, every: 1e9,
    readers: new Map([["host", { ready: true, environmentId: "host", client: { threads: { list: async () => { if (world.restarting) throw Object.assign(new Error("Restarting"), { status: 503 }); return [...threads.values()].map(row => ({ ...row.shell })); } } } }]]),
    taskHost: () => { if (world.away) throw Object.assign(new Error("Away"), { status: 503 }); return "host"; },
    async start(s, { title, text, commandId }) {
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
    async adopt(s, { ref }) { world.adopted = ref.threadId; },
    // The computer closes a thread unless the person wrote in it, pinned it or something still runs there.
    async settle(s, { ref, known }) {
      const { shell, wrote = [], pinned } = threads.get(ref.threadId);
      world.asked = (world.asked ?? 0) + 1;
      if (shell.activeRunId) throw Object.assign(new Error("Busy"), { status: 503 });
      if (wrote.some(id => !known.includes(id))) return { settled: false, person: true };
      if (pinned) return { settled: false };
      shell.settledAt = new Date(clock.now).toISOString();
      return { settled: true };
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
      await tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: { "seszat.threads": [...threadIds, id] } } });
    },
    // The thread's turn ends.
    stop(id, status) {
      const row = threads.get(id);
      row.shell.activeRunId = null;
      row.shell.status = status;
      row.result = { ...row.result, status };
    },
    async mode(mode) { caretaker.set(space, { mode }); await caretaker.check(); },
    async most(threads) { caretaker.set(space, { threads }); await caretaker.check(); },
    setting: () => (({ mode, threads }) => [mode, threads])(caretaker.read(space)),
    async pass(time = 0) { clock.now += time; await caretaker.check(); },
    async restart() { caretaker.close(); caretaker = open(); },
    hidden(id) {
      const item = { ref: { environmentId: "host", threadId: id } };
      caretaker.hide([item]);
      return item.hiddenHelper;
    },
    closed: id => !!threads.get(id).shell.settledAt,
    end: ref => tasks.request("POST", `${issues}/${ref}/actions/close`, { body: { actor: "agent", reason: "done", message: "Everything works and was checked on production.", evidence: [{ type: "external", account: "Checked by hand on production." }] } }),
    // The person writes in a thread.
    write: id => { threads.get(id).shell.latestUserAuthoredMessageAt = new Date(clock.now).toISOString(); },
    host: () => caretaker.read(space).host,
    work: () => caretaker.read(space).work.map(row => row.tasks.map(task => task.ref)),
  };
}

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
  await answer(refs[1], "Yes.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].nudge], [3, undefined]);
  world.closed = true;
  await join(refs[2], "locked");
  await answer(refs[2], "Yes.");
  await pass(minute);
  await pass(minute);
  assert.deepEqual([sent.length, sent[3].nudge], [4, undefined]);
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
  const { refs, sent, set, most, setting, stop, join, answer, mode, pass, restart } = await openSpace(t, ["A", "B", "C", "D", "E", "Asked"]);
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
  await answer(refs[5], "Yes.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[4].id], [5, "mine"]);
  for (const threads of [0, 11, 2.5, "4"]) await assert.rejects(most(threads), { status: 400 });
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

// Catches old tasks nobody looks at, the same ones looked at over and over, and a look that turns into work or a question.
test("old tasks are looked through a few at a time, once in a while", { timeout: 30000 }, async t => {
  const { refs, sent, set, stop, mode, pass, stage } = await openSpace(t, ["A", "B", "C", "D", "E", "F", "Paused"]);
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

// Catches finished work that is never checked because a queued message left its thread before the turn began.
test("only a stop by the person holds a task back, not a message dropped from the queue", { timeout: 30000 }, async t => {
  const { refs, sent, threads, set, say, join, stop, mode, pass, stage, work } = await openSpace(t, ["Dropped", "Stopped", "Stopped early", "Own"]);
  await set(refs[3], { priority: 0 });
  for (const ref of refs.slice(0, 3)) await say(ref, { state: "check" });
  await join(refs[0], "dropped", { status: "cancelled", latestRunStartedAt: null, latestRunStopRequested: false });
  await join(refs[1], "stopped", { status: "cancelled", latestRunStartedAt: new Date().toISOString(), latestRunStopRequested: true });
  await join(refs[2], "early", { status: "cancelled", latestRunStartedAt: null, latestRunStopRequested: true });
  await mode("care");
  await pass(minute);
  assert.deepEqual(work(), [[refs[3]], [refs[0]]]);
  const own = sent.find(row => row.text.includes("#" + refs[3])).id;
  threads.get(own).shell.latestRunStartedAt = null;
  stop(own, "cancelled");
  await pass(minute);
  await pass(31 * minute);
  assert.deepEqual([(await stage(refs[3])).stage, sent.filter(row => row.id === own).length], ["ready", 2]);
  threads.get(own).shell.latestRunStartedAt = new Date().toISOString();
  stop(own, "cancelled");
  await pass(minute);
  await pass(6 * minute);
  assert.equal((await stage(refs[3])).stage, "paused");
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
  const { refs, sent, set, say, stop, closed, mode, pass } = await openSpace(t, ["Merged"]);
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

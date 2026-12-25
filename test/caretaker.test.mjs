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
    kata, spaces: () => [space], projectsIn: () => [studio], changed() {}, now: () => clock.now, every: 1e9,
    readers: new Map([["host", { ready: true, environmentId: "host", client: { threads: { list: async () => [...threads.values()].map(row => ({ ...row.shell })) } } }]]),
    taskHost: () => { if (world.away) throw Object.assign(new Error("Away"), { status: 503 }); return "host"; },
    async start(s, { text, commandId }) {
      const id = "thread-" + commandId;
      if (!threads.has(id)) {
        threads.set(id, { shell: { id, updatedAt: new Date(clock.now).toISOString(), activeRunId: "run" }, result: { status: "working", runId: "run" } });
        sent.push({ id, text });
      }
      if (world.lose) throw Object.assign(new Error("Lost"), { status: 503 });
      return { ref: { source: "seszat", environmentId: "host", threadId: id }, messageId: "first" };
    },
    result: async (s, { ref }) => threads.get(ref.threadId).result,
    async write(s, { ref, text, commandId }) {
      sent.push({ id: ref.threadId, text, nudge: true });
      Object.assign(threads.get(ref.threadId), { result: { status: "working", runId: commandId } });
      threads.get(ref.threadId).shell.activeRunId = commandId;
    },
  });
  let caretaker = open();
  t.after(async () => {
    await caretaker.close();
    db.close();
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    refs, sent, threads, world,
    say: (ref, now) => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: { "nostreka.now": { at: new Date(clock.now).toISOString(), ...now } } } }),
    set: (ref, set) => kata.change([studio], [{ project: studio.id, ref, set }], t.signal),
    answer: (ref, text) => kata.answer(studio, { ref, action: "answer", text }, t.signal),
    async stage(ref) { return (await kata.board([studio], t.signal)).tasks.find(task => task.ref === ref); },
    // The thread's turn ends.
    stop(id, status) {
      const row = threads.get(id);
      row.shell.activeRunId = null;
      row.shell.status = status;
      row.result = { ...row.result, status };
    },
    async mode(mode) { caretaker.set(space, { mode, language: "pl" }); await caretaker.check(); },
    async pass(time = 0) { clock.now += time; await caretaker.check(); },
    async restart() { await caretaker.close(); caretaker = open(); },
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
  assert.match(sent[0].text, new RegExp(`studio#${refs[1]}: First`));
  assert.match(sent[0].text, /in Polish/);
  await mode("act");
  assert.deepEqual(work().flat().sort(), [refs[0], refs[1]].sort());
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
test("stopped work is resumed once, then the person decides and the same thread goes on", { timeout: 30000 }, async t => {
  const { refs, sent, set, say, stop, answer, mode, pass, stage } = await openSpace(t, ["First"]);
  const [ref] = refs;
  await set(ref, { priority: 0 });
  await mode("care");
  const [{ id }] = sent;
  await say(ref, { state: "working", text: "Started." });
  stop(id, "completed");
  await pass(minute);
  assert.equal(sent.length, 1);
  await pass(31 * minute);
  assert.deepEqual([sent.length, sent[1].id, sent[1].nudge], [2, id, true]);
  stop(id, "failed");
  await pass(minute);
  await pass(31 * minute);
  assert.equal((await stage(ref)).stage, "decide");
  await pass(12 * hour);
  assert.equal(sent.length, 2);
  await answer(ref, "Try it without the cache.");
  await pass(minute);
  assert.deepEqual([sent.length, sent[2].id, sent[2].nudge], [3, id, true]);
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

// Catches one release per change, a visit per finished task, and taking work from an agent that is still on it.
test("finished work goes in one go and busy threads keep theirs", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const task = (uid, stage, hours, more) => ({ project: "p", uid, ref: uid, stage, updatedAt: new Date(now - hours * hour).toISOString(), ...more });
  const tasks = [task("a", "release", 3), task("b", "release", 0), task("c", "check", 2), task("d", "check", 2), task("e", "check", 0),
    task("f", "working", 7), task("g", "working", 7, { busy: true }), task("h", "working", 2), task("i", "waiting", 30),
    task("j", "answered", 0), task("k", "ready", 9), task("l", "ready", 9, { priority: 0, children: { open: 1, total: 2 } }), task("m", "decide", 90)];
  const plan = more => planWork(tasks, { mode: "care", now, active: row => !!row.busy, left: () => true, ...more })
    .map(({ reason, tasks }) => [reason, tasks.map(row => row.uid).join("")]);
  assert.deepEqual(plan(), [["answered", "j"], ["release", "ab"], ["resume", "f"], ["check", "cdi"]]);
  assert.deepEqual(plan({ mode: "act" }).at(-1), ["next", "k"]);
  assert.deepEqual(plan({ left: () => false }), [["answered", "j"], ["release", "ab"]]);
  assert.deepEqual(plan({ taken: new Set(["a", "b", "j"]) })[0], ["resume", "f"]);
});

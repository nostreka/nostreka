// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHome } from "../build/seszat/tet/service.mjs";
import { spaceStatus } from "../build/seszat/tet/space-status.mjs";
import { caseWrite } from "../build/seszat/tet/task-board.mjs";
import { taskOrigin } from "../build/seszat/tet/task-origin.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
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

test("the home groups only work assigned to or claimed by this thread", async t => {
  const { home, ask, id, issues, refs: [plan, other], ledger } = await openHome(t, ["Plan", "Other"]);
  const post = async (path, body, threadId = "writer") => {
    const reply = await home.call("tasksProxy", "personal", {
      environmentId: "computer", method: "POST", pathname: path,
      headers: { "content-type": "application/json", "x-seszat-thread-id": threadId },
      bodyBase64: Buffer.from(JSON.stringify({ actor: "agent", ...body })).toString("base64"),
    }, t.signal, true);
    assert.ok(reply.status < 300, Buffer.from(reply.bodyBase64, "base64").toString());
    return JSON.parse(Buffer.from(reply.bodyBase64, "base64")).issue;
  };
  const make = async (input = {}, thread) => {
    const issue = await post(issues, { title: randomUUID(), ...input }, thread);
    const { data } = await ledger("GET", issues + "/" + issue.short_id);
    return data.links.find(link => link.type === "parent")?.to.short_id;
  };
  const action = (ref, verb) => post(issues + "/" + ref + "/actions/" + verb, {});
  const patch = patch => post(issues + "/" + plan + "/metadata", { patch });
  await patch({ "seszat.threads": ["writer"] });
  assert.equal(await make(), undefined);
  const part = await post(issues, { title: "Part", links: [{ type: "parent", to_ref: plan }] });
  await action(part.short_id, "claim");
  assert.equal(await make(), plan);
  const space = await ask("createSpace", { name: "Cases" });
  await ask("editSpace", { id, parentId: space.id });
  await ask("caretaker", { mode: "care" }, space.id);
  const owner = { environmentId: "home", threadId: "origin" };
  await patch({ "nostreka.caseOwner": owner });
  const added = await post(issues, { title: "Another part from the worker" });
  assert.deepEqual(added.metadata["nostreka.caseOwner"], owner);
  assert.equal(await make({}, "someone-else"), undefined);
  assert.equal(await make({ links: [{ type: "parent", to_ref: other }] }), other);
  for (const setting of ["together", "trust"]) {
    await patch({ "nostreka.involve": setting });
    assert.equal(await make(), undefined);
  }
  await patch({ "nostreka.involve": null });
  await action(other, "claim");
  assert.equal(await make(), undefined);
  await action(other, "unassign");
  assert.equal(await make(), plan);
  await action(part.short_id, "unassign");
  assert.equal(await make(), undefined);
  // A parent must close after its children. It cannot also be their prerequisite.
  const waitsFor = to_ref => make({ links: [{ type: "blocks", to_ref, incoming: true }] });
  const first = await post(issues, { title: "First step" });
  await action(first.short_id, "claim");
  for (const ref of [first.short_id, "studio#" + first.short_id, first.uid]) {
    assert.equal(await waitsFor(ref), undefined);
  }
  const second = await post(issues, { title: "Second step", links: [{ type: "blocks", to_ref: first.short_id, incoming: true }] });
  assert.equal(await waitsFor(second.short_id), undefined);
  const closed = await post(issues + "/" + first.short_id + "/actions/close", {
    reason: "done", message: "Finished the first step and verified its result.",
    evidence: [{ type: "external", account: "Checked the result of the first step." }],
  });
  assert.equal(closed.status, "closed");
  const job = { ref: { environmentId: "computer", threadId: "writer" }, tasks: [{ uid: part.uid }] };
  home.db.prepare("INSERT INTO tet_care_work(id,spaceId,data) VALUES (?,?,?)").run("job", "personal", JSON.stringify(job));
  assert.equal(await make(), plan);
  assert.equal(await waitsFor(plan), undefined);
  assert.equal(await waitsFor(part.short_id), undefined);
  assert.equal(await make({ links: [{ type: "blocks", to_ref: part.short_id, incoming: true },
    { type: "parent", to_ref: plan }] }), plan);
  const automatic = await post(issues, { title: "Upgrade", metadata: { "maintenance.key": "check" } });
  assert.equal(automatic.metadata["nostreka.involve"], "trust");
  assert.deepEqual((await ledger("GET", issues + "/" + automatic.short_id)).data.links, []);
});

test("only the current scheduled turn hands over a new task, also across Connect", async t => {
  const { home, issues } = await openHome(t, []);
  const projection = { thread: { id: "thread", activeRunId: "run" }, runs: [{ id: "run", userMessageId: "start" }],
    messages: [{ id: "start", threadId: "thread", scheduledTaskId: "daily" }] };
  const origin = taskOrigin(home.db, { snapshot: () => ({ projection }), assigned: () => [] });
  const write = () => origin.apply({ method: "POST", pathname: issues, environmentId: "computer",
    headers: { "x-seszat-thread-id": "thread" }, body: JSON.stringify({ title: "Check" }) }, t.signal);
  assert.equal(JSON.parse(await write()).metadata["nostreka.involve"], "trust");
  projection.thread.activeRunId = "later";
  assert.equal(await write(), undefined);
  projection.scheduled = true;
  assert.equal(JSON.parse(await write()).metadata["nostreka.involve"], "trust");
});

test("a Space creates a ticket once in the chosen project and only there", async t => {
  const { ask, id } = await openHome(t, []);
  const params = { project: id, title: "Phone layout", body: "Try a narrow screen.", priority: 1, once: randomUUID() };
  const made = await ask("createTask", params);
  assert.deepEqual(await ask("createTask", params), made);
  const { tasks, canCreate } = await ask("taskBoard");
  assert.equal(canCreate, true);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].ref, made.ref);
  assert.equal(tasks[0].priority, 1);
  assert.equal((await ask("projectTasks", { issue: made.ref }, id)).body, params.body);
  await assert.rejects(ask("createTask", { ...params, project: "unrelated" }), { status: 404 });
  await assert.rejects(ask("createTask", { ...params, priority: 5 }), { status: 400 });
});

test("an invisible handover or an external merger cannot be displaced by a competing task", { timeout: 30000 }, async t => {
  const { home, id, issues, refs: [ref], ledger, tasks } = await openHome(t, ["First"]);
  const own = (method, params, space = "personal") => home.call(method, space, params, t.signal, true);
  const hidden = await own("createSpace", { name: "Private", visibleToOthers: false });
  await own("editSpace", { id, parentId: hidden.id });
  await own("caretaker", { reviews: true }, hidden.id);
  await own("caretaker", { reviews: true });
  const environmentId = "computer";
  for (const threadId of ["writer", "reader", "parent"]) home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)")
    .run(JSON.stringify({ source: "seszat", environmentId, threadId }), hidden.id);
  const pull = "https://github.com/org/project/pull/42", head = "a".repeat(40), task = "studio#" + ref;
  const hand = (threadId, args) => own("agentHandOverPull", { environmentId, threadId, pull, head, ...args });
  const judge = (threadId, args) => own("agentRecordReview", { environmentId, threadId, pull, head, verdict: "ok", ...args });
  const [accepted, conflict] = await Promise.all([hand("writer", { task, parentThreadId: "parent" }),
    hand("other", { title: "A different task", pull: "https://github.com/ORG/Project/pulls/42#note" })]);
  assert.equal(accepted.task, task);
  assert.equal(conflict.status, "already-handed-over");
  // Catches an author who drops the rest of the work, waits for the result or merges.
  for (const { next } of [accepted, conflict]) {
    assert.match(next, /Continue any work already requested in this thread[^]*even within the same task\. End your turn when no such work remains\.$/);
    assert.match(next, /Don't [^.]*review[^.]* merge/);
  }
  assert.doesNotMatch(JSON.stringify(conflict), /studio|Private|writer|parent|computer/);
  assert.equal((await tasks.request("GET", "/api/v1/issues")).data.issues.length, 1);
  await assert.rejects(judge("other"), { status: 404 });
  await assert.rejects(judge("parent"), { status: 403 });
  const next = "b".repeat(40);
  // Whoever sees the project learns where the work goes on. The other Space above and an unknown thread do not.
  const stands = { ...conflict, head, tasks: [task] };
  assert.deepEqual(await hand("reader", { task, head: next }), stands);
  assert.deepEqual(await hand("writer", { task, head: next, environmentId: "another" }), conflict);
  // Catches a reviewer of several pull requests who stops after the first verdict.
  assert.deepEqual(await judge("reader"), { recorded: "ok", next: "Finish any other reviews assigned to this thread, then end your turn." });
  const external = "https://forge.example/org/project/~pulls/42", entry = { head, thread: "writer", merges: "tool", at: new Date().toISOString() };
  const read = async () => (await ledger("GET", `${issues}/${ref}`)).data.issue.metadata;
  const earlier = await read();
  assert.equal(earlier["nostreka.reviews"][pull].verdict, "ok");
  await ledger("POST", `${issues}/${ref}/metadata`, { patch: { "nostreka.pulls": { ...earlier["nostreka.pulls"], [external]: entry } } });
  assert.deepEqual(await hand("writer", { task, pull: external, head: next }), { ...stands, owner: "tool" });
  await judge("reader", { pull: external });
  const after = await read();
  assert.deepEqual(after["nostreka.pulls"][external], entry);
  assert.equal(after["nostreka.reviews"][external].verdict, "ok");
  assert.deepEqual(after["nostreka.now"], earlier["nostreka.now"]);
  await ledger("POST", `${issues}/${ref}/metadata`, { patch: { "nostreka.pulls": earlier["nostreka.pulls"] } });
  assert.deepEqual(await hand("writer", { task, pull: external, head: next }), { ...stands, owner: "tool", verdict: "ok" });
  assert.equal((await read())["nostreka.pulls"][external], undefined);
});

test("delivery stays on a task after merge and only the review of that version counts", async t => {
  const { ask, ledger, issues, refs: [ref] } = await openHome(t, ["Release"]);
  const head = "b".repeat(40), url = "https://github.com/org/project/pull/42", at = new Date().toISOString();
  const post = patch => ledger("POST", issues + "/" + ref + "/metadata", { patch });
  const result = async () => (await ask("taskBoard")).tasks[0].delivery;
  await post({ "nostreka.pulls": { [url]: { head, at, note: "Agent only" } },
    "nostreka.reviews": { [url]: { head: "a".repeat(40), verdict: "ok", at } } });
  assert.equal((await result()).pulls[0].review, undefined);
  assert.equal((await result()).pulls[0].note, undefined);
  await post({ "nostreka.pulls": {}, "nostreka.reviews": { [url]: { head, verdict: "ok", at } },
    "nostreka.delivery": { pulls: [{ url, head, at, state: "done", releasedAt: at, ci: "passed", private: "internal" },
      { url: "file:///local", state: "queued", at }], schedule: { zone: "Europe/Warsaw", everyHours: 3 } } });
  const { pulls, schedule } = await result();
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0].review, "ok");
  assert.equal(pulls[0].releasedAt, at);
  assert.equal(pulls[0].private, undefined);
  assert.equal(schedule.everyHours, 3);
});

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

// Catches a plan the person leads whose subtasks look free to take: deeper down, added later, or below a part that is long closed.
test("a plan worked on only with the person covers everything under it", { timeout: 30000 }, async t => {
  const { id, issues, refs: [plan, other], ledger, ask, tasks } = await openHome(t, ["Move the servers", "Unrelated"]);
  const under = async (parent, title) => (await ledger("POST", issues, { title, links: [{ type: "parent", to_ref: parent }] })).data.issue.short_id;
  const part = await under(plan, "Install"), step = await under(part, "Format the disks");
  const together = async () => Object.fromEntries((await ask("taskBoard")).tasks.map(task => [task.ref, task.together]));
  const [row] = (await ask("taskBoard")).tasks.filter(task => task.ref === plan);
  const { changes, undo } = changesFor([row], { involve: "together" });
  assert.equal((await ask("changeTasks", { changes })).tasks[0].together, true);
  const late = await under(part, "Added later");
  const title = "Move the servers";
  assert.deepEqual(await together(), { [plan]: true, [other]: undefined, [part]: title, [step]: title, [late]: title });
  assert.equal((await ask("projectTasks", { issue: step }, id)).together, title);
  // It is changed on the plan, not on a subtask.
  const steps = (await ask("taskBoard")).tasks.filter(task => task.ref === step);
  assert.deepEqual([common(steps, "involve"), changesFor(steps, { involve: "accept" }).changes], ["together", []]);
  const now = Date.now(), board = await ask("taskBoard");
  const { notStarted } = spaceStatus({ projects: [{ id, kataProject: "studio" }], board, threads: [], now });
  assert.equal(notStarted, 5);
  // A task elsewhere belongs to it too, but not everybody who sees that project may see this one.
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "garden", actor: "agent" } })).data;
  const far = (await ledger("POST", `/api/v1/projects/${project.id}/issues`, { title: "Elsewhere", links: [{ type: "parent", to_ref: "studio#" + step }] })).data.issue;
  const garden = { id: "kata-" + project.uid.toLowerCase(), kataProject: "garden" };
  assert.deepEqual((await createKata(tasks).board([garden], t.signal)).tasks.map(task => [task.ref, task.together]), [[far.short_id, ""]]);
  // A closed plan still covers what is opened again under it.
  const close = ref => ledger("POST", `${issues}/${ref}/actions/close`, { reason: "done", message: "Everything works and was checked on production.",
    evidence: [{ type: "external", account: "Checked by hand on production." }] });
  await ledger("POST", `/api/v1/projects/${project.id}/issues/${far.short_id}/actions/close`, { reason: "wontfix", message: "Nobody needs this any more, because the garden is sold and the servers moved." });
  for (const ref of [step, late, part, plan]) assert.equal((await close(ref)).status, 200);
  await ledger("POST", `${issues}/${step}/actions/reopen`, {});
  assert.equal((await together())[step], title);
  await ask("changeTasks", { changes: undo });
  assert.deepEqual(Object.values(await together()).filter(value => value !== undefined), []);
});

// Catches a task that stays blocked by a result in another project which is out, and one shown differently on the board and by itself.
// Catches a question about something the person handed over, in the task itself, below it or in another project.
test("what the person handed over asks them only for a serious reason", { timeout: 30000 }, async t => {
  const { id, issues, refs: [plan, other, mine], ledger, ask, tasks } = await openHome(t, ["Clean the disks", "Unrelated", "Only with me"]);
  const say = (ref, now, at = issues) => ledger("POST", `${at}/${ref}/metadata`, { patch: { "nostreka.now": now } });
  const set = (ref, set) => ask("changeTasks", { changes: [{ project: id, ref, set }] });
  const row = async ref => (await ask("taskBoard")).tasks.find(task => task.ref === ref);
  const under = async (parent, title, more) => await ledger("POST", issues, { title, links: [{ type: "parent", to_ref: parent }], ...more });
  const question = { state: "decide", text: "Two disks are full.", next: "Delete the old copies?" };
  assert.equal((await say(plan, question)).status, 200);

  // The answer and the setting arrive together, and a repeat after a lost reply adds nothing.
  const { asked } = await row(plan), answer = { project: id, ref: plan, action: "answer", text: "Ogarnij to sam", asked, involve: "trust" };
  const answered = await ask("answerTask", answer);
  assert.deepEqual([answered.stage, answered.text, answered.trust, answered.involve], ["answered", "Ogarnij to sam", true, undefined]);
  const { events } = (await tasks.request("GET", issues.replace(/issues$/, "events?after_id=0&limit=1000"))).data;
  const wrote = events.filter(event => event.payload?.diff?.["nostreka.involve"]);
  assert.deepEqual([wrote.length, wrote[0].payload.diff["nostreka.now"].to.state], [1, "answered"]);
  const { revision } = (await tasks.request("GET", `${issues}/${plan}`)).data.issue;
  await ask("answerTask", answer);
  assert.equal((await tasks.request("GET", `${issues}/${plan}`)).data.issue.revision, revision);
  const detail = await ask("projectTasks", { issue: plan }, id);
  assert.deepEqual([detail.comments.length, detail.canTrust, detail.trust], [1, true, true]);
  for (const wrong of [{ involve: "accept" }, { action: "accept" }]) await assert.rejects(ask("answerTask", { ...answer, ...wrong }), { status: 400 });

  // A client that does not know the value keeps it when it changes something else.
  await set(plan, { deep: true, priority: 1 });
  assert.equal((await row(plan)).trust, true);

  const refused = await say(plan, question);
  assert.deepEqual([refused.status, refused.data.error.code], [409, "handed_over"]);
  assert.match(refused.data.error.message, /decide yourself/);
  assert.equal((await row(plan)).stage, "answered");
  assert.equal((await say(plan, { ...question, reason: "bored" })).status, 409);
  assert.equal((await ledger("POST", `${issues}/${plan}/labels`, { label: "needs-decision" })).status, 409);
  assert.equal((await say(other, question)).status, 200);
  assert.equal((await say(plan, { state: "working", text: "Copying first." })).status, 200);
  for (const reason of ["broken", "reserved", "hands"]) assert.equal((await say(plan, { ...question, reason })).status, 200);
  assert.equal((await row(plan)).stage, "decide");

  // Subtasks too, also later ones, new ones that begin with the question and ones in another project.
  const part = (await under(plan, "Added later")).data.issue.short_id;
  assert.equal((await row(part)).trust, "Clean the disks");
  assert.equal((await say(part, question)).status, 409);
  for (const parent of [part, "studio#" + part]) assert.equal((await under(parent, "Asks at once", { metadata: { "nostreka.now": question } })).status, 409);
  assert.equal((await under(other, "Asks elsewhere", { metadata: { "nostreka.now": question } })).status, 200);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "garden", actor: "agent" } })).data;
  const garden = `/api/v1/projects/${project.id}/issues`;
  const far = (await ledger("POST", garden, { title: "Elsewhere", links: [{ type: "parent", to_ref: "studio#" + part }] })).data.issue;
  assert.equal((await say(far.short_id, question, garden)).status, 409);
  // The home's own question goes to the next agent.
  await createKata(tasks).say({ id: "kata-" + project.uid.toLowerCase(), kataProject: "garden" }, far.short_id, { ...question, options: ["Yes"] }, t.signal);
  const { "nostreka.now": left } = (await tasks.request("GET", `${garden}/${far.short_id}`)).data.issue.metadata;
  assert.deepEqual(left, { ...question, state: "working" });

  // The other settings work as before, and the nearest one counts.
  await set(part, { involve: "decide" });
  assert.deepEqual([(await say(part, question)).status, (await row(part)).trust], [200, undefined]);
  await set(part, { involve: "accept" });
  assert.equal((await say(part, question)).status, 409);
  assert.equal((await say(part, { state: "accept", text: "Clean." })).status, 200);
  assert.equal((await row(part)).stage, "accept");
  await set(part, { involve: "together" });
  assert.deepEqual([(await say(part, question)).status, (await row(part)).together], [200, true]);
  await set(mine, { involve: "together" });
  const step = (await under(mine, "Step")).data.issue.short_id;
  await set(step, { involve: "trust" });
  assert.deepEqual([(await row(step)).trust, (await row(step)).together], [true, undefined]);
  await set(plan, { paused: true });
  assert.equal((await row(plan)).stage, "paused");

  // Taken back, agents may ask again.
  await set(plan, { paused: false, involve: "report" });
  assert.deepEqual([(await row(plan)).trust, (await say(plan, question)).status, (await ask("taskBoard")).canTrust], [undefined, 200, true]);
});

// Catches a question for which nobody but the agent had a reason, one that is refused where no caretaker is on, and an answer
// that no person gave. The agent's ledger goes through the home, which knows the Space and its level.
test("where a caretaker is on, an agent asks only for a reason and never answers for the person", { timeout: 30000 }, async t => {
  const { id, issues, refs: [plan, mine], ask, tasks, home } = await openHome(t, ["Clean the disks", "Only with me"]);
  const ledger = async (pathname, body) => {
    const { status, bodyBase64 } = await home.call("tasksProxy", "personal", { environmentId: "home", method: "POST", pathname,
      headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ actor: "agent", ...body })).toString("base64") }, t.signal, true);
    return { status, ...JSON.parse(Buffer.from(bodyBase64, "base64")) };
  };
  const say = (ref, now) => ledger(`${issues}/${ref}/metadata`, { patch: { "nostreka.now": now } });
  const set = (ref, set) => ask("changeTasks", { changes: [{ project: id, ref, set }] }, space.id);
  const row = async ref => (await ask("taskBoard", {}, space.id)).tasks.find(task => task.ref === ref);
  const under = (parent, more) => ledger(issues, { title: "Part of it", force_new: true, links: [{ type: "parent", to_ref: parent }], ...more });
  const question = { state: "decide", text: "Two disks are full.", next: "Delete the old copies?" };
  const product = { ...question, reason: "product", notice: "Old photos open more slowly." };
  const part = (await under(plan)).issue.short_id;

  const space = await ask("createSpace", { name: "Home" });
  await ask("editSpace", { id, parentId: space.id });
  for (const now of [question, { state: "answered", text: "Yes" }]) assert.equal((await say(plan, now)).status, 200);
  await ask("caretaker", { mode: "care" }, space.id);

  // A plan, a part of it and a new task alike.
  for (const refused of [await say(plan, question), await say(part, question), await under(plan, { metadata: { "nostreka.now": question } }), await say(plan, { ...question, reason: "unsure" })]) {
    assert.deepEqual([refused.status, refused.error.code], [409, "needs_reason"]);
    assert.match(refused.error.message, /Decide it yourself[^]*the conversation that leads it[^]*simplest full solution[^]*second copy[^]*approved once[^]*`product`[^]*`level`/);
  }
  assert.match((await ledger(`${issues}/${plan}/labels`, { label: "needs-decision" })).error.message, /no place for a reason/);
  for (const notice of [undefined, " "]) assert.match((await say(plan, { ...product, notice })).error.message, /needs `notice`/);
  for (const now of [product, ...["reserved", "hands", "broken", "level"].map(reason => ({ ...question, reason }))]) assert.equal((await say(part, now)).status, 200);
  // Every reason can be counted later.
  const { events } = (await tasks.request("GET", issues.replace(/issues$/, "events?after_id=0&limit=1000"))).data;
  assert.deepEqual(events.map(event => event.payload?.diff?.["nostreka.now"]?.to?.reason).filter(Boolean), ["product", "reserved", "hands", "broken", "level"]);

  // Agents that may do everything on their own have no level to ask for.
  await home.call("autonomySettings", "personal", { spaces: { [space.id]: "high" } }, t.signal, true);
  assert.equal((await say(part, { ...question, reason: "level" })).status, 409);

  // Only the person's button answers.
  await say(plan, product);
  const refused = await say(plan, { state: "answered", text: "Yes" });
  assert.deepEqual([refused.status, refused.error.code], [409, "not_answered"]);
  assert.match(refused.error.message, /comment[^]*without `state`[^]*`nostreka\.go`/);
  assert.equal((await row(plan)).stage, "decide");
  assert.equal((await ask("answerTask", { project: id, ref: plan, action: "answer", text: "Yes", asked: (await row(plan)).asked }, space.id)).stage, "answered");
  assert.equal((await say(plan, { state: "working", text: "Deleting them." })).status, 200);

  // What the person wants to take part in keeps its questions, with everything below. What they handed over loses `product`.
  for (const involve of ["decide", "together"]) {
    await set(mine, { involve });
    assert.equal((await say(mine, question)).status, 200);
    assert.equal((await under(mine, { metadata: { "nostreka.now": question } })).status, 200);
  }
  await set(plan, { involve: "trust" });
  for (const reason of ["product", "level"]) assert.equal((await say(part, { ...product, reason })).error.code, "handed_over");
  assert.equal((await say(part, { ...question, reason: "hands" })).status, 200);

  await set(plan, { involve: "report" });
  await ask("caretaker", { mode: "off" }, space.id);
  for (const now of [question, { state: "answered", text: "Yes" }]) assert.equal((await say(part, now)).status, 200);
});

test("a blocker that only waits for the person blocks nothing, in any project", { timeout: 30000 }, async t => {
  const { id, issues, refs: [ref], ledger, ask, tasks } = await openHome(t, ["Change the phrase"]);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "garden", actor: "agent" } })).data;
  const elsewhere = `/api/v1/projects/${project.id}/issues`;
  const far = (await ledger("POST", elsewhere, { title: "Suggest a phrase", links: [{ type: "blocks", to_ref: "studio#" + ref }] })).data.issue.short_id;
  const say = patch => ledger("POST", `${elsewhere}/${far}/metadata`, { patch });
  const seen = async () => [(await ask("taskBoard")).tasks[0], await ask("projectTasks", { issue: ref }, id)].map(({ stage, blocked, ahead }) => [stage, blocked, ahead]);
  const blocked = ["blocked", true, undefined], open = ["ready", undefined, true];
  assert.deepEqual(await seen(), [blocked, blocked]);
  await say({ "nostreka.now": { state: "accept", text: "Works." } });
  assert.deepEqual(await seen(), [open, open]);
  await say({ "nostreka.involve": "accept" });
  assert.deepEqual(await seen(), [blocked, blocked]);
  await say({ "nostreka.involve": null });
  // It is ready for the person to merge, or on its way with a tool, and then out.
  const url = "https://github.com/studio/app/pull/1", head = "a".repeat(40), at = new Date().toISOString();
  await say({ "nostreka.pulls": { [url]: { head, at } } });
  assert.deepEqual(await seen(), [blocked, blocked]);
  for (const [state, expected] of [["merged", blocked], ["done", open]]) {
    await say({ "nostreka.pulls": {}, "nostreka.delivery": { pulls: [{ url, head, state, at }] } });
    assert.deepEqual(await seen(), [expected, expected], state);
  }
  await say({ "nostreka.delivery": { pulls: [{ url, head, state: "merged", ci: "passed", at }] } });
  assert.deepEqual(await seen(), [open, open]);
  await say({ "nostreka.involve": "accept" });
  assert.deepEqual(await seen(), [blocked, blocked]);
  await say({ "nostreka.involve": null, "nostreka.now": { state: "waiting", by: "nostreka" } });
  assert.deepEqual(await seen(), [open, open]);
  for (const state of ["working", "waiting", "decide"]) {
    await say({ "nostreka.now": { state } });
    assert.deepEqual(await seen(), [blocked, blocked]);
  }
  await say({ "nostreka.now": { state: "release" } });
  assert.deepEqual(await seen(), [open, open]);
  // The label asks for a decision, whatever the agent says.
  await ledger("POST", `${elsewhere}/${far}/labels`, { label: "needs-decision" });
  assert.deepEqual(await seen(), [blocked, blocked]);
  // Its agent can take it up and finish it while the other one is still open.
  assert.equal((await ledger("POST", `${issues}/${ref}/actions/claim`, {})).status, 200);
  assert.equal((await ledger("POST", `${issues}/${ref}/actions/close`, { reason: "done", message: "Everything works and was checked on production.",
    evidence: [{ type: "external", account: "Checked by hand on production." }] })).status, 200);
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

// Catches words meant for an old question landing on a new one, from a stale screen, a second device, a change just before the
// write or a repeat after a lost reply.
test("an answer reaches only the question the person saw", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask, tasks } = await openHome(t, ["Pick a color"]);
  const [ref] = refs, path = `${issues}/${ref}`;
  const say = now => ledger("POST", path + "/metadata", { patch: { "nostreka.now": now } });
  const read = () => ask("projectTasks", { issue: ref }, id);
  const send = (asked, text) => ask("answerTask", { project: id, ref, action: "answer", text, asked });
  const said = async () => (await read()).comments.map(row => row.body);
  await say({ state: "decide", next: "Blue?", at: "2026-12-24T10:00:00Z" });
  const { asked } = await read();
  assert.equal((await ask("taskBoard")).tasks[0].asked, asked);
  // Nothing the question is about.
  await ledger("POST", path + "/actions/priority", { priority: 1 });
  await ledger("POST", path + "/labels", { label: "needs-decision" });
  await say({ state: "decide", next: "Blue?", at: "2026-12-24T11:00:00Z" });
  assert.equal((await read()).asked, asked);
  await say({ state: "decide", next: "Delete the old ones?" });
  await assert.rejects(send(asked, "Yes"), { status: 409 });
  assert.deepEqual([(await read()).stage, await said()], ["decide", []]);

  // Answers to choose from belong to the question. What the page could not show is left out.
  const label = "Yes, delete them", offer = [{ label, hint: "The list stays." }, " Keep them ", { label }, { label: "x".repeat(121) }, { hint: "No label" }, 7];
  const plain = (await read()).asked;
  await say({ state: "decide", next: "Delete the old ones?", options: offer });
  const offered = await read();
  assert.deepEqual(offered.options, [{ label, hint: "The list stays." }, { label: "Keep them" }]);
  assert.notEqual(offered.asked, plain);
  assert.deepEqual((await ask("taskBoard")).tasks[0].options, offered.options);
  await say({ state: "decide", next: "Delete the old ones?", options: offer.slice(0, 1) });
  await assert.rejects(send(offered.asked, label), { status: 409 });
  await say({ state: "working", next: "Delete the old ones?", options: offer });
  assert.equal((await read()).options, undefined);
  await say({ state: "decide", next: "Delete the old ones?", options: "Yes" });
  assert.deepEqual([(await read()).options, (await read()).asked], [undefined, plain]);

  // An agent asks something else between the check and the write.
  const { request } = tasks;
  const before = (matches, act) => {
    tasks.request = async (method, pathname, options) => {
      if (matches(method, pathname)) {
        tasks.request = request;
        await act();
      }
      return request(method, pathname, options);
    };
  };
  const writes = (method, pathname) => method === "POST" && pathname.endsWith("/metadata");
  const second = (await read()).asked;
  before(writes, () => say({ state: "decide", next: "Blue?" }));
  await assert.rejects(send(second, "Yes"), { status: 409 });
  assert.deepEqual([(await read()).next, await said()], ["Blue?", []]);
  // A change that has nothing to do with the question does not cost the person their answer.
  before(writes, () => ledger("POST", path + "/metadata", { patch: { "seszat.threads": ["one"] } }));
  const answers = await Promise.allSettled([send(asked, "Yes"), send(asked, "No")]);
  assert.deepEqual(answers.map(row => row.status).sort(), ["fulfilled", "rejected"]);
  const won = answers[0].status === "fulfilled" ? "Yes" : "No";
  assert.deepEqual([(await read()).text, await said(), (await read()).stage], [won, [won], "answered"]);

  // The same question again is a new one. A repeat of the first answer changes nothing.
  await say({ state: "decide", next: "Blue?" });
  const again = await read();
  assert.notEqual(again.asked, asked);
  assert.equal((await send(asked, won)).asked, again.asked);
  await assert.rejects(send(asked, "Maybe"), { status: 409 });
  assert.deepEqual([(await read()).stage, await said()], ["decide", [won]]);

  // The home stops halfway. The repeat finishes what is missing.
  before((method, pathname) => pathname.endsWith("/comments"), () => { throw new Error("Lost"); });
  await assert.rejects(send(again.asked, "Green"));
  assert.equal((await send(again.asked, "Green")).stage, "answered");
  await send(again.asked, "Green");
  assert.deepEqual(await said(), [won, "Green"]);

  // An older client says only which task it means, and cannot start work that nobody asked about.
  await say({ state: "working" });
  await assert.rejects(send(undefined, "Yes"), { status: 409 });
  await say({ state: "decide", next: "Blue?" });
  assert.equal((await send(undefined, "Yes")).stage, "answered");
});

// Catches accepting a result the person has not seen, and an acceptance that fails only because its reply got lost.
test("only the result the person saw is accepted", { timeout: 30000 }, async t => {
  const { id, issues, refs, ledger, ask, tasks } = await openHome(t, ["Drag with the mouse"]);
  const [ref] = refs, path = `${issues}/${ref}`;
  const say = text => ledger("POST", path + "/metadata", { patch: { "nostreka.now": { state: "accept", text } } });
  const read = () => ask("projectTasks", { issue: ref }, id);
  const accept = asked => ask("answerTask", { project: id, ref, action: "accept", asked });
  await say("Works on the phone.");
  const { asked } = await read();
  await say("Works everywhere, without undo.");
  await assert.rejects(accept(asked), { status: 409 });
  const { request } = tasks;
  tasks.request = async (method, pathname, options) => {
    if (pathname.endsWith("/actions/close")) {
      tasks.request = request;
      await say("Works on the phone.");
    }
    return request(method, pathname, options);
  };
  await assert.rejects(accept((await read()).asked), { status: 409 });
  assert.deepEqual([(await read()).stage, (await read()).text], ["accept", "Works on the phone."]);
  assert.equal((await accept(asked)).stage, "done");
  assert.equal((await accept(asked)).stage, "done");
  await assert.rejects(accept("another"), { status: 409 });

  // Two devices disagree. Whichever comes first counts, and a refusal keeps its words.
  await ledger("POST", path + "/actions/reopen", {});
  await Promise.allSettled([ask("answerTask", { project: id, ref, action: "answer", text: "Not yet.", asked }), accept(asked)])
    .then(rows => assert.deepEqual(rows.map(row => row.status), ["fulfilled", "rejected"]));
  assert.deepEqual([(await read()).stage, (await read()).comments.at(-1).body], ["answered", "Not yet."]);

  // Somebody else closes the task with another result just before. It stays closed.
  await say("Works on the phone.");
  const last = (await read()).asked;
  tasks.request = async (method, pathname, options) => {
    if (pathname.endsWith("/actions/close")) {
      tasks.request = request;
      await say("Not needed any more.");
      const closed = await ledger("POST", path + "/actions/close", { reason: "wontfix",
        message: "The person no longer needs this, as they said in today's conversation about the board." });
      assert.equal(closed.status, 200);
    }
    return request(method, pathname, options);
  };
  await assert.rejects(accept(last), { status: 409 });
  assert.equal((await read()).stage, "done");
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

// Catches a matter told from an old description, a wrong count of its parts, and the title of a part that is not visible here.
test("the status tells each matter from its summary and names what changed since", { timeout: 30000 }, async t => {
  const { issues, refs: [plan, bare], ledger, home, tasks } = await openHome(t, ["Files", "No description"]);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "garden", actor: "agent" } })).data;
  const part = async (title, parent, at = issues) => (await ledger("POST", at, { title, links: [{ type: "parent", to_ref: parent }] })).data.issue.short_id;
  const first = await part("Search", plan), second = await part("Phone", plan);
  await part("Alone", bare);
  const say = (ref, patch) => ledger("POST", `${issues}/${ref}/metadata`, { patch });
  const close = ref => ledger("POST", `${issues}/${ref}/actions/close`, { reason: "done", message: "Everything works and was checked on production.",
    evidence: [{ type: "external", account: "Checked by hand on production." }] });
  const read = params => home.call("agentSpaceStatus", "personal", { environmentId: "home", threadId: "talk", ...params }, t.signal, true);
  const matter = async params => (await read(params)).cases.find(row => row.title === "Files");
  await close(first);
  const now = { state: "waiting", text: "Which color?", consulting: true, at: "2026-12-24T10:00:00Z" };
  await say(plan, { "nostreka.now": now });
  await new Promise(resolve => setTimeout(resolve, 20));
  const at = new Date().toISOString();
  await say(plan, { "nostreka.summary": { works: "Search works.", next: "The phone.", at } });
  let files = await matter({ space: "studio" });
  assert.deepEqual([files.summary, files.parts, files.changed], [{ works: "Search works.", next: "The phone.", at }, { done: 1, total: 2 }, undefined]);
  assert.deepEqual((await tasks.request("GET", `${issues}/${plan}`)).data.issue.metadata["nostreka.now"], now);

  await say(second, { "nostreka.now": { state: "release", text: "Merged." } });
  await part("Secret", "studio#" + plan, `/api/v1/projects/${project.id}/issues`);
  files = await matter({ space: "studio" });
  assert.deepEqual([files.parts, files.changed.total, files.changed.parts.map(row => [row.title, row.stage, row.text])], [{ done: 1, total: 3 }, 2, [["Phone", "release", "Merged."]]]);

  // A time still to come hides nothing.
  await say(plan, { "nostreka.summary": { works: "Search works.", at: "2999-01-01T00:00:00Z" } });
  await new Promise(resolve => setTimeout(resolve, 20));
  await close(second);
  assert.deepEqual((await matter({ space: "studio" })).changed.parts.map(row => [row.title, row.stage]), [["Phone", "done"]]);

  // Tet asks from Personal about every Space at once.
  const all = await read({ everywhere: true });
  assert.deepEqual([Object.keys(all).sort(), all.cases.map(row => [row.title, !!row.summary, row.parts.total]).sort()],
    [["cases", "waitsForPerson"], [["Files", true, 3], ["No description", false, 1]]]);
  await assert.rejects(read({ everywhere: true, space: "studio" }), { status: 400 });
});

// Catches a plan that waits for the person while the answer to "how do we stand" says that nothing does.
test("what only the person can move is named", () => {
  const task = (ref, stage, more) => ({ project: "p", ref, uid: ref, title: ref, stage, createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z", together: "", ...more });
  const { forPersonToLead } = spaceStatus({ projects: [{ id: "p", kataProject: "plan" }], threads: [], now: Date.now(), board: { tasks: [task("ready", "ready"), task("done", "check"),
    task("blocked", "blocked"), task("plan", "ready", { children: { open: 1, total: 1 } }), task("theirs", "ready", { together: undefined })] } });
  assert.deepEqual([forPersonToLead.total, forPersonToLead.tasks.map(row => row.title)], [2, ["done", "ready"]]);
});

test("quiet threads stay visible beyond the latest thirty, even without a task", () => {
  const quietSince = "2026-12-24T10:00:00Z";
  const threads = Array.from({ length: 30 }, (_, i) => ({ threadId: String(i), status: "ended its turn" }));
  for (const threadId of ["worker", "conversation"]) threads.push({ threadId, title: threadId, status: "running", quietSince });
  const result = spaceStatus({ projects: [], threads, now: Date.now(),
    board: { tasks: [{ stage: "working", threadIds: ["worker"] }] } });
  assert.equal(result.working.tasks[0].noVisibleProgress, true);
  assert.deepEqual(result.threads.noVisibleProgress.map(row => row.link), ["t3-thread://v1/worker", "t3-thread://v1/conversation"]);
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

test("filtering includes inherited trust and undo restores the task’s own setting", () => {
  const tasks = [true, "Plan", "", undefined].map((trust, i) => ({ project: "p", ref: String(i), stage: "ready", trust }));
  tasks[2].involve = "accept";
  assert.deepEqual(visibleTasks(tasks, { tab: "open", involve: "trust" }, () => "P"), tasks.slice(0, 3));
  const { undo } = changesFor(tasks, { involve: "decide" });
  assert.deepEqual(undo.map(row => row.set.involve), ["trust", "report", "accept", "report"]);
  assert.deepEqual(changesFor(tasks, { involve: "report" }).changes.map(row => row.ref), ["0", "2"]);
});


test("the originating conversation leads the case without taking a worker's answers", async t => {
  const { ask, id, issues, tasks, home, ledger } = await openHome(t, []);
  const owner = { environmentId: "home", threadId: "conversation" };
  const make = async (title, parent) => {
    const input = { title, ...(parent && { links: [{ type: "parent", to_ref: parent }] }) };
    const body = await caseWrite(tasks, { method: "POST", pathname: issues, body: JSON.stringify(input),
      headers: { "x-seszat-thread-id": parent ? "worker" : owner.threadId } }, t.signal, home.questionReasons,
      async () => parent ? assert.fail("a part already has an owner") : owner);
    return (await ledger("POST", issues, body ? JSON.parse(body) : input)).data.issue.short_id;
  };
  const detail = ref => ask("projectTasks", { issue: ref }, id);
  const write = async (ref, patch, threadId = "worker") => {
    const result = await home.call("tasksProxy", "personal", { environmentId: "home", method: "POST",
      pathname: `${issues}/${ref}/metadata`, headers: { "content-type": "application/json", "x-seszat-thread-id": threadId },
      bodyBase64: Buffer.from(JSON.stringify({ actor: "agent", patch })).toString("base64") }, t.signal, true);
    return { status: result.status, ...JSON.parse(Buffer.from(result.bodyBase64, "base64")) };
  };
  const space = await ask("createSpace", { name: "Cases" });
  await ask("editSpace", { id, parentId: space.id });
  assert.equal((await detail(await make("Off"))).caseOwner, undefined);
  await ask("caretaker", { mode: "care" }, space.id);
  const plan = await make("Finish the kitchen"), part = await make("Paint", plan), step = await make("Order paint", part);
  for (const ref of [plan, part, step]) assert.equal((await detail(ref)).caseOwner, owner.threadId);
  await write(step, { "seszat.threads": ["worker"] });
  await ledger("POST", `${issues}/${step}/comments`, { body: "I recommend green." });
  assert.equal((await write(step, { "seszat.threads": ["worker", owner.threadId] }, owner.threadId)).status, 200);
  assert.deepEqual((await detail(step)).threadIds, ["worker"]);
  const refusal = await write(step, { "nostreka.now": { state: "decide" } });
  assert.match(refusal.error.message, /seszat_thread_send.*"threadId":"conversation"/);
  const at = new Date().toISOString();
  await write(step, { "nostreka.now": { state: "waiting", consulting: true, text: "Which paint?", next: "Green", at } });
  const waiting = await detail(step);
  assert.deepEqual([waiting.stage, waiting.consulting, Date.parse(waiting.wakeAt) - Date.parse(at)], ["waiting", true, 3600000]);
  await write(plan, { "nostreka.paused": true });
  assert.equal((await detail(step)).inheritedPause, true);
  assert.equal((await ask("resolveTask", { uid: waiting.uid }, space.id)).inheritedPause, true);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "garden", actor: "agent" } })).data;
  await ledger("POST", `/api/v1/projects/${project.id}/issues`, { title: "Fence", links: [{ type: "parent", to_ref: "studio#" + step }] });
  const garden = { id: "kata-" + project.uid.toLowerCase(), kataProject: "garden" };
  const remote = async enabled => (await createKata(tasks, () => enabled).board([garden], t.signal)).tasks[0];
  assert.equal((await remote(true)).stage, "paused");
  assert.equal((await remote(false)).stage, "ready");
  // The daily report asks by ID, also for a plan under the paused one and for one that is gone.
  const gone = "01MB00000000000000000000ZZ";
  assert.deepEqual([...await createKata(tasks).pausedPlans([waiting.uid, gone], t.signal)], [waiting.uid]);
  assert.equal((await ask("taskBoard", {}, space.id)).tasks.find(row => row.ref === step).stage, "paused");
  await write(part, { "nostreka.paused": true });
  await write(plan, { "nostreka.paused": false });
  assert.equal((await detail(step)).stage, "paused");
  await write(part, { "nostreka.paused": false });
  assert.equal((await detail(step)).stage, "waiting");
  assert.equal((await remote(true)).stage, "ready");
});

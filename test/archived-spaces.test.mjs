// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient, proxyTasksRpc, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";
import { spaceLabel } from "../client/view/integration.js";
import { portalNavigation, waitingRows } from "../web/page/exchange.js";

// A home with a real ledger. The project "studio" sits in the Space Renovation, which other Spaces may or may not see.
async function openHome(t, visibleToOthers) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-archived-"));
  const daemon = await startTasksDaemon({ dir });
  let home;
  t.after(async () => {
    await home?.close();
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const tasks = createTasksClient(daemon.endpoint);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "studio", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const ledger = async (pathname, body) => {
    const { bodyBase64 } = await proxyTasksRpc({ method: "POST", pathname, headers: { "content-type": "application/json" },
      bodyBase64: Buffer.from(JSON.stringify({ actor: "agent", ...body })).toString("base64") }, daemon, { signal: t.signal });
    return bodyBase64 ? JSON.parse(Buffer.from(bodyBase64, "base64")) : null;
  };
  const ref = (await ledger(issues, { title: "Choose the tiles" })).issue.short_id;
  await ledger(`${issues}/${ref}/labels`, { label: "needs-decision" });
  const found = Promise.withResolvers(), id = "kata-" + project.uid.toLowerCase();
  home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, () => { if (home?.getSpace(id)) found.resolve(); }, tasks);
  home.start();
  await found.promise;
  const own = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const space = await own("createSpace", "personal", { name: "Renovation", visibleToOthers });
  await own("editSpace", "personal", { id, parentId: space.id });
  const assign = (threadId, spaceId, environmentId = "home") => home.db.prepare("INSERT INTO lib_threads(key,spaceId,placedBy) VALUES (?,?,'person')")
    .run(JSON.stringify({ source: "seszat", environmentId, threadId }), spaceId);
  return { home, own, id, ref, space: space.id, assign };
}

const status = code => error => (assert.equal(error.status, code, error.message), true);

// Catches archiving that freezes a Space: a decision nobody sees, tasks or files that need a restore first, or work there
// that restores the Space, widens what other Spaces find or wakes the caretaker.
for (const visible of [true, false]) test(`work goes on in an archived ${visible ? "visible" : "hidden"} Space`, { timeout: 30_000 }, async t => {
  const { home, own, id, ref, space, assign } = await openHome(t, visible);
  assign("inside", space);
  assign("outside", "personal");
  const agent = (threadId, params) => ({ environmentId: "home", threadId, ...params });
  await own("editSpace", "personal", { id: space, archived: true });
  assert.deepEqual([home.getSpace(space).archived, home.getSpace(id).archived], [true, true]);

  // The decision waits once, named and with its archived source, however often the ledger is read.
  const decisions = async () => (await own("catalog", "personal")).decisions;
  while (!(await decisions()).length) await new Promise(resolve => setTimeout(resolve, 20));
  for (let round = 0; round < 2; round++) {
    home.refreshProjects();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(await decisions(), [{ spaceId: id, issue: ref, title: "Choose the tiles" }]);
  const catalog = await own("catalog", "personal");
  const rows = waitingRows(portalNavigation([], [{ nav: { home: true, ...catalog }, route: {} }], new Map()));
  assert.deepEqual(rows.map(row => [row.title, spaceLabel(catalog.spaces.find(s => s.id === row.spaceId), en => en)]), [["Choose the tiles", "studio · Archived"]]);
  // Another reader learns the title only where the Space is visible.
  const [foreign] = (await home.call("catalog", "personal", {}, t.signal)).decisions;
  assert.equal(foreign.title, visible ? "Choose the tiles" : undefined);

  // Tasks open from the Space and from the project.
  assert.deepEqual((await own("spaceTasks", space)).projects.map(row => [row.id, row.open]), [[id, 1]]);
  assert.equal((await own("projectTasks", id, { issue: ref })).title, "Choose the tiles");
  assert.deepEqual((await own("taskBoard", space)).tasks.map(row => row.ref), [ref]);
  await own("changeTasks", space, { changes: [{ project: id, ref, set: { priority: 1 } }] });

  // The person and an agent of that Space write files in place. The switches still decide about everybody else.
  await own("spaceFilesWrite", space, { path: "estimate.md", text: "Limestone 12 000" });
  await own("spaceFilesWrite", id, { path: "plan.md", text: "Limestone in the hall" });
  const write = (threadId, text, baseRevisionId = null) => own("spaceFilesHomeOp", "personal",
    agent(threadId, { space, op: "write", path: `${threadId}.md`, text, baseRevisionId }));
  assert.ok((await write("inside", "From the inside")).revisionId);
  if (visible) assert.ok((await write("outside", "From Personal")).revisionId);
  else await assert.rejects(write("outside", "No"), status(403));
  const search = (from, everywhere) => own("search", from, { query: "limestone", visibleThreads: [], everywhere });
  const found = ({ hits }) => hits.map(hit => [hit.title.split(":")[0], hit.archivedSpace]).sort();
  const both = [["estimate.md", true], ["plan.md", true]];
  assert.deepEqual(found(await search("personal")), visible ? both : []);
  assert.deepEqual(found(await search("personal", true)), both);
  const resolved = own("spaceFilesResolve", "personal", agent("outside", { space: "Renovation" }));
  if (visible) assert.equal((await resolved).space.archived, true);
  else await assert.rejects(resolved, status(403));

  // A file and a thread can be moved there by choice.
  const note = await own("saveNote", "personal", { title: "Tiles", text: "Grey" });
  const move = { id: note.id, to: space };
  await own("moveSaved", "personal", { ...move, preview: (await own("previewMove", "personal", move)).preview });
  assert.ok((await own("library", space)).some(item => item.id === note.id));

  // So can an agent on the person's word, both ways, with the switches deciding what it reaches.
  const agentMove = (threadId, params) => own("agentMoveToSpace", "personal", agent(threadId, params));
  const reply = { thread: { environmentId: "laptop", threadId: "talk" } };
  if (visible) {
    assign("talk", "personal", "laptop");
    const there = await agentMove("outside", { to: "Renovation", ...reply });
    assert.deepEqual([there.moved, there.from, there.to, there.toArchived], [true, "Personal", "Renovation", true]);
    const back = await agentMove("outside", { to: "Personal", ...reply });
    assert.deepEqual([back.moved, back.from, back.toArchived], [true, "Renovation", undefined]);
  } else await assert.rejects(agentMove("outside", { to: "Renovation", ...reply }), status(403));

  // Tet's own initiative stays quiet, and nothing above restored the Space.
  await assert.rejects(own("caretaker", space), status(404));
  // A token issued to an outside worker reaches active projects only, as before.
  const outside = () => home.documentTool("read_document", { space: "studio", name: "plan.md" }, t.signal);
  await assert.rejects(outside(), status(404));
  await assert.rejects(own("agentEditSpace", "personal", agent("inside", { space, caretaker: "act" })), status(400));
  assert.deepEqual([home.getSpace(space).archived, home.getSpace(space).visibleToOthers], [true, visible]);
  const everyday = async threadId => (await own("agentListSpaces", "personal", agent(threadId))).spaces.map(row => row.id);
  assert.ok(!(await everyday("outside")).includes(space));

  await own("answerTask", space, { project: id, ref, action: "answer", text: "Grey ones." });
  assert.deepEqual(await decisions(), []);
  await own("editSpace", "personal", { id: space, archived: false });
  assert.equal((await outside()).text, "Limestone in the hall");
  assert.equal((await everyday("outside")).includes(space), visible);
  assert.ok((await everyday("inside")).includes(space));
});

// Catches a decision that disappears with an archived project of an active Space, or cannot be answered from that Space.
test("a decision in an archived project reaches the person through its active Space", { timeout: 30_000 }, async t => {
  const { home, own, id, ref, space } = await openHome(t, true);
  await own("editSpace", "personal", { id, archived: true });
  home.refreshProjects();
  const decisions = async () => (await own("catalog", "personal")).decisions.map(row => row.issue);
  while (!(await decisions()).length) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await decisions(), [ref]);
  // The project itself stays folded away.
  assert.deepEqual([(await own("spaceTasks", space)).projects, (await own("taskBoard", space)).tasks], [[], []]);
  await own("answerTask", space, { project: id, ref, action: "answer", text: "Grey ones." });
  assert.deepEqual(await decisions(), []);
  assert.equal(home.getSpace(id).archived, true);
});

// Catches a person who cannot file a thread or a project in an archived Space, and work that lands there with nobody choosing it.
test("only a deliberate choice puts something in an archived Space", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.linkProjects([{ id: "kata-app", name: "app" }]);
  const old = lib.createSpace({ name: "Old" });
  lib.updateSpace(old.id, { archived: true });
  assert.equal(lib.updateSpace("kata-app", { parentId: old.id }).archived, true);
  const live = threadId => ({ source: "seszat", environmentId: "work", threadId });
  for (const threadId of ["auto", "chosen"]) lib.assign(live(threadId), "personal");
  assert.equal(lib.place(live("auto"), "kata-app"), null);
  assert.equal(lib.spaceOf(live("auto")), "personal");
  lib.move(live("chosen"), old.id, { commit: true });
  assert.equal(lib.spaceOf(live("chosen")), old.id);
  // The thread can go on to another computer from there.
  const next = lib.reserveHandoff(old.id, live("chosen"), "laptop");
  assert.equal(lib.spaceOf({ source: "seszat", environmentId: "laptop", threadId: next.threadId }), old.id);
  assert.equal(lib.space(old.id).archived, true);
});

// Catches a recurring task that starts by itself in an archived Space, or refuses the person who asks for a run there.
test("a recurring task rests in an archived Space until the person runs it", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-05-04T05:00Z"), archived = true;
  const started = [];
  const matters = createMatters(db, {
    now: () => now, home: { ready: true }, changed() {}, allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    updateWake: async () => new Date(now + 60_000).toISOString(), startEvent() {}, async deliver() {}, dormant: () => archived,
    taskHost: () => "laptop", taskBrief: async (_, data) => data.brief ?? "Check",
    async startTask(_, { commandId }, signal, onReserved) {
      const ref = { source: "seszat", environmentId: "laptop", threadId: commandId };
      onReserved(ref);
      started.push(commandId);
      return { ref, messageId: "m" };
    },
    jobResult: async (_, { ref }) => ({ runId: ref.threadId, userMessageId: "m", asked: true, status: "completed",
      report: { summary: "Done.", verified: [], notVerified: [], files: [], revision: 1 } }),
  });
  const daily = { days: [1, 2, 3, 4, 5, 6, 7], time: "08:00", timeZone: "UTC" };
  const { id } = await matters.add("old", {}, "reminder", { title: "Boiler", task: "Read the pressure.", repeat: daily }, t.signal);
  const tick = async at => { now = Date.parse(at); for (let i = 0; i < 3; i++, now += 20_000) await matters.check(t.signal); };
  await tick("2026-05-04T08:00:00Z");
  assert.equal(started.length, 0);
  await matters.manage("old", id, "run");
  await tick("2026-05-04T09:00:00Z");
  assert.equal(started.length, 1);
  await tick("2026-05-05T08:00:00Z");
  assert.equal(started.length, 1);
  // Cancelled work stays cancelled, also after the Space comes back.
  await matters.manage("old", id, "cancel");
  archived = false;
  await tick("2026-05-06T08:00:00Z");
  assert.equal(started.length, 1);
});

// Catches a scheduled run that waited for its computer and starts after the Space was archived, one that loses a helper
// which had already started, and a run the person asked for that gives up with them.
test("a run waiting for its computer ends with an archived Space unless its helper already started", async t => {
  async function scenario({ asked = false, reached = false, reserved = reached }) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let now = Date.parse("2026-05-04T05:00Z"), archived = false, online = false;
    const sent = [], notices = [], threads = new Map();
    const matters = createMatters(db, {
      now: () => now, home: { ready: true }, changed() {}, allowed: () => true, jobInSpace: () => true, recent: () => ({}),
      updateWake: async () => new Date(now + 60_000).toISOString(), startEvent() {}, dormant: () => archived,
      async deliver(_, id) { notices.push(id); }, taskHost: () => "laptop", taskBrief: async () => "Read the pressure.",
      async startTask(_, { commandId }, signal, onReserved) {
        const ref = { source: "seszat", environmentId: "laptop", threadId: commandId };
        if (online || reserved) onReserved(ref);
        if (online || reached) threads.set(commandId, ref);
        sent.push(online);
        if (!online) throw Object.assign(new Error("Offline"), { status: 503 });
        return { ref, messageId: "m" };
      },
      async recoverJob(_, { commandId }) {
        if (!online) throw Object.assign(new Error("Offline"), { status: 503 });
        return { ref: { source: "seszat", environmentId: "laptop", threadId: commandId }, messageId: "m" };
      },
      jobResult: async (_, { ref }) => threads.has(ref.threadId) ? { runId: ref.threadId, userMessageId: "m", asked: true, status: "completed",
        report: { summary: "Done.", verified: [], notVerified: [], files: [], revision: 1 } } : { runId: null, status: "deleted" },
    });
    const daily = { days: [1, 2, 3, 4, 5, 6, 7], time: "08:00", timeZone: "UTC" };
    const { id } = await matters.add("old", {}, "reminder", { title: "Boiler", task: "Read the pressure.", repeat: daily }, t.signal);
    const tick = async at => { now = Date.parse(at); for (let i = 0; i < 3; i++, now += 20_000) await matters.check(t.signal); };
    if (asked) await matters.manage("old", id, "run");
    await tick(asked ? "2026-05-04T07:00:00Z" : "2026-05-04T08:00:00Z");
    assert.ok(sent.length > 0 && !sent.includes(true));
    archived = true;
    // Nobody hears that a run they put away is late.
    if (!asked) { await tick("2026-05-04T09:00:00Z"); assert.deepEqual(notices, []); }
    online = true;
    await tick("2026-05-04T09:10:00Z");
    const jobs = db.prepare("SELECT data FROM tet_matters WHERE kind='job'").all().map(row => JSON.parse(row.data));
    return [sent.includes(true), jobs.length, jobs[0]?.runs?.[0]?.report?.summary];
  }
  assert.deepEqual(await scenario({}), [false, 0, undefined]);
  assert.deepEqual(await scenario({ reserved: true }), [false, 0, undefined]);
  assert.deepEqual(await scenario({ reached: true }), [false, 1, "Done."]);
  assert.deepEqual(await scenario({ asked: true }), [true, 1, "Done."]);
});

// Catches an archived Space or its threads missing from the address bar, unmarked, or ahead of everyday ones.
test("the address bar finds archived Spaces and marks them", () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const code = source.match(/^function (?:localMatches|threadGroup)\([\s\S]*?^}/gm).join("\n");
  const opened = [];
  const thread = (id, title) => [id, { id, title, updatedAt: "2026-12-25", lastMessageAt: "2026-12-25" }];
  const owner = { environmentId: "pc", name: "PC", files: [], projects: new Map(), threads: new Map([thread("a", "Flat paint"), thread("b", "Flat rent")]) };
  const spaces = [{ id: "personal", name: "Personal" }, { id: "old", name: "Flat", archived: true }, { id: "new", name: "Flat hunt" }];
  const localMatches = runInNewContext(code + "\nlocalMatches", {
    allHosts: () => [owner], tabs: () => [], PathUtils: { toFileURI: () => "file:///files" }, host: {}, icon: "", threadsFilter: "threads:", archiveAfter: 1,
    groupNames: { Thread: "Thread", Archived: "Archived" }, busy: () => false, away: () => false, t: en => en, spaceLabel, listedSpace: id => spaces.find(s => s.id === id),
    openSpace: (_, id) => opened.push(id),
    catalog: { spaces, threadSpaces: { '["pc","a"]': "old", '["pc","b"]': "personal" }, history: [],
      files: [{ id: "f", name: "flat.pdf", spaceId: "old" }] },
  });
  const matches = localMatches("fla", {});
  assert.deepEqual([...matches].map(row => [row.label, row.extraPayload.prettyName]), [["Flat hunt", "Space"], ["Flat rent", "Thread · PC"],
    ["flat.pdf", "Saved file · Archived Space"], ["Flat", "Space · Archived"], ["Flat paint", "Thread · Archived Space · PC"]]);
  matches[3].command({});
  assert.deepEqual(opened, ["old"]);
});

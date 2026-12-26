// SPDX-License-Identifier: MPL-2.0
// The caretaker of a Space hands its tasks to ordinary agent threads and sees each one through to an end.
// This file only decides who works on what. No model runs here.
import { randomUUID } from "node:crypto";
import { busy, fail } from "../shared/seszat.mjs";
import { listThreads } from "./lineage.mjs";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
// Threads at work in one Space, unless the person chose another number.
const SLOTS = 3;
const MOST = 10;
const BATCH = 5;
// A task the caretaker keeps starting without an end goes to the person.
const STARTS = 5;
const FAILURES = 4;
// A task nobody works on is looked at again after this long, in case the product has moved on.
const REVIEW = 30 * day;
// Threads closed in one round, so that a long backlog does not hold the work up.
const CLOSES = 20;
const modes = ["off", "care", "act"];
const reasons = ["answered", "first", "release", "resume", "check", "review", "next"];
// Visits to several tasks at once.
const visits = ["release", "check", "review"];
// The agent's own note tells when the work last moved. A setting of the person changes only the task.
const moved = task => task.at ?? task.updatedAt;
// A queued message that left its thread before the turn began. Nobody stopped any work.
const dropped = row => row.status === "cancelled" && row.latestRunStartedAt === null && !row.latestRunStopRequested;
const unfinished = new Set(["working", "review", "answered", "check", "assigned"]);

// What to start, the most important first. `left(task, ms)` tells that nobody has worked on it for so long,
// `reviewed(task)` that somebody lately made sure it still makes sense.
export function planWork(tasks, { mode, taken = new Set(), left, active, reviewed = () => false, now }) {
  const jobs = [], gathered = new Map(), checks = [];
  const add = (reason, task) => jobs.push({ reason, project: task.project, tasks: [task] });
  const gather = (reason, task) => {
    const key = reason + "/" + task.project;
    let job = gathered.get(key);
    if (!job || (reason !== "release" && job.tasks.length === BATCH)) {
      jobs.push(job = { reason, project: task.project, tasks: [] });
      gathered.set(key, job);
    }
    job.tasks.push(task);
  };
  for (const task of tasks) {
    if (taken.has(task.uid) || active(task)) continue;
    const age = now - Date.parse(moved(task));
    if (task.stage === "answered") add("answered", task);
    else if (task.stage === "release") gather("release", task);
    else if (task.stage === "ready" || task.stage === "blocked") {
      const mine = task.stage === "ready" && !task.children?.open;
      if (mine && (task.priority === 0 || task.go)) add("first", task);
      else if (now - Date.parse(task.createdAt) > day && !reviewed(task)) gather("review", task);
      else if (mine && mode === "act") add("next", task);
    } else if (["working", "review", "assigned"].includes(task.stage)) {
      const patience = task.priority === 0 ? hour : 6 * hour;
      if (age > patience && left(task, patience)) add("resume", task);
    } else if (["check", "waiting", "live"].includes(task.stage)) {
      // An explicit handoff or a scheduled check need not wait for a day of silence.
      const delay = task.stage === "check" || task.wakeAt ? 0 : day;
      const due = Date.parse(task.wakeAt ?? moved(task)) + delay;
      if (due <= now && left(task, delay)) checks.push({ task, due });
    }
  }
  // A stream of fresh releases must not keep pushing older checks out of the first batch.
  checks.sort((a, b) => (a.task.priority ?? 5) - (b.task.priority ?? 5) || a.due - b.due);
  for (const { task } of checks) gather("check", task);
  // Changes merged one after another go out together.
  const due = job => job.reason !== "release" || job.tasks.some(task => now - Date.parse(moved(task)) > 2 * hour);
  const rank = ({ reason, tasks: [task] }) => [reasons.indexOf(reason), task.priority ?? 5];
  return jobs.filter(due).sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1]);
}

const purposes = {
  answered: "The person has decided. Their words are in `nostreka.now` and in the last comment. Carry them out. " +
    "Read first what the earlier threads agreed with the person. Do not propose again what they turned down.",
  first: "The person wants this done now.",
  next: "The person asked for progress in this Space and left the choice of tasks open. This one is next.",
  resume: "Somebody started this and stopped. Read how it stands and the last messages of its earlier threads before you touch anything. " +
    "Continue from what exists. If the person asked there to pause it, set `nostreka.paused` to true and leave it.",
  check: "These look finished or have waited long for something. Find out how each one stands now. Try things in the real product where you can, " +
    "one visit for all of them. Close what works with evidence. Finish something small that is missing. If more is missing, release your claim " +
    "and remove the `state` from `nostreka.now`, with `text` saying what is left. If something is still pending, renew `waiting` and " +
    "replace the old `wakeAt` with the next UTC check time or omit it when an external service will report back.",
  review: "Nobody works on these. Only find out whether each one still makes sense, and leave the list easier to read. Build nothing and claim " +
    "nothing. Look at the current code, the released product and newer tasks. Age alone proves nothing. Close one that is done, a duplicate or " +
    "outdated, with evidence. When you are not sure, leave it open. Rewrite only a title that would not tell the person what it is about three " +
    "months later. A title says what changes for people, without names from the code. Those belong in the description. " +
    "Correct a description that is no longer true, keeping the person's own words. Link tasks that belong together.",
  release: "These changes are merged and wait for a release. What a tool or a schedule of the project or the person releases, leave to it: " +
    "check what is already out and set the rest to `waiting`. Release everything else together the way the project describes, once, then check each task in " +
    "what you released. Look first whether a release already contains them or is under way. If a machine or an account you need is unavailable, " +
    "say so with `waiting`.",
};

export function brief({ reason, tasks, earlier = [] }, { space }) {
  return `${reason === "check" ? "You check" : reason === "review" ? "You look through" : reason === "release" ? "You release" : "You take on"} ${tasks.length === 1 ? "a task" : tasks.length + " tasks"} for the caretaker of the Space "${space}". ` +
    "The person agreed that this runs without them, and nobody watches this thread.\n\n" + purposes[reason] + "\n\n" +
    tasks.map(task => `- ${task.name}#${task.ref}: ${task.title}`).join("\n") + "\n\n" +
    (earlier.length ? "Earlier threads: " + earlier.join(", ") + "\n" : "") + (reason === "review" ? `
Work by the skill \`nostreka-work\`, except for claiming. Leave alone what another thread has taken up meanwhile. Set no \`state\` in \`nostreka.now\`, and ask the person nothing.` : `
Work by the skill \`nostreka-work\`. Claim the task with \`ntsk\` before you start. If a thread that is still at work holds it, leave it alone and finish here.
First make sure that the task still makes sense. Close one that is already done, a duplicate or outdated, with evidence.
Then see it through to the end: build, verify, review, merge and check it where people use it, as far as the project's own rules and the person's rules allow.
${reason === "release" ? "" : "Do not release a change on its own. When a tool of the person's merges and releases, hand the pull request to it, set `waiting` and end your turn. Otherwise, when a change is merged and only the release is missing, set `release` in `nostreka.now`. The caretaker releases such changes together.\n"}
Bring these to the person instead of deciding yourself:
- a new look or behavior that nobody has settled
- two decisions of theirs that contradict each other
- anything that deletes data, costs money, touches accounts or access, or writes to other people
Set \`decide\` in \`nostreka.now\` with one question and your recommendation, and end your turn. The caretaker returns with the answer. Do not ask in this thread, where nobody looks.

Before you end your turn, every task here is closed, paused at the person's word, held by another thread at work, or its \`nostreka.now\` says \`decide\`, \`accept\`, \`release\` or \`waiting\`${reason === "check" ? ", or has no \`state\` because work is left" : ""}. Use \`waiting\` also when you wait for a check that will wake you.`) + `
Write everything on the tasks in the language the person talks to their agents in, in plain words. Their rules and earlier threads show it. Older tasks may be in another one. If the person writes in this thread, follow them.`;
}

// Agents write in the person's language, so what they wrote tells which one it is.
const polish = texts => texts.some(text => /[ąćęłńśźż]/i.test(text ?? ""));
// The person finds the thread in their list by the name of the task. A visit says what it is for, because its tasks
// are mostly done and would look like work that starts over.
const visitNames = { check: ["Check", "Sprawdzenie"], release: ["Release", "Wydanie"], review: ["Review", "Przegląd"] };
const threadTitle = (reason, [task, ...more]) => (visitNames[reason] ? visitNames[reason][+polish([task, ...more].map(task => task.title))] + ": " : "") +
  task.title.slice(0, 100) + (more.length ? ` +${more.length}` : "");
const again = (tasks, failed) => (failed ? "Your last turn failed" : "You ended your turn") + " and this is not settled yet: " +
  tasks.map(task => `${task.name}#${task.ref}`).join(", ") + ". Continue from where you stopped until each task is closed or its `nostreka.now` says " +
  "`decide`, `accept`, `release` or `waiting`. If you cannot go on, ask the person with `decide`.";
const decided = "The person has answered. Their words are in `nostreka.now` and in the last comment on the task. Carry them out and see the task through as before.";
// A thread the person leads gets their words the way they would have written them there.
const words = (task, name) => task.text ? `> ${name}#${task.ref}: ${task.title}\n\n${task.text}` : `${name}#${task.ref}: ${decided}`;
const stuck = tasks => polish(tasks.map(task => task.text))
  ? { text: "Opiekun próbował doprowadzić to do końca, ale praca za każdym razem stawała.", last: "Ostatni zapis: ", next: "Co z tym zrobić? Napisz, jak podejść do tego inaczej, albo zamknij zadanie." }
  : { text: "The caretaker tried to see this through, but the work kept stopping.", last: "Last note: ", next: "What should happen with it? Say how to approach it differently, or close the task." };

export function createCaretaker(db, { kata, spaces, projectsIn, readers, taskHost, start, adopt, result, write, settle, changed, now = Date.now, every = minute }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_care (spaceId TEXT PRIMARY KEY, mode TEXT NOT NULL, rest INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS tet_care_starts (uid TEXT PRIMARY KEY, starts INTEGER NOT NULL, answer TEXT);
    CREATE TABLE IF NOT EXISTS tet_care_reviews (uid TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tet_care_threads (environmentId TEXT, threadId TEXT, wrote INTEGER NOT NULL, theirs INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (environmentId,threadId));
    CREATE TABLE IF NOT EXISTS tet_care_work (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, ended INTEGER, data TEXT NOT NULL)`);
  const sql = db.createTagStore();
  if (!sql.get`SELECT 1 FROM pragma_table_info('tet_care') WHERE name='threads'`) db.exec("ALTER TABLE tet_care ADD COLUMN threads INTEGER");
  if (!sql.get`SELECT 1 FROM pragma_table_info('tet_care_threads') WHERE name='closed'`) db.exec("ALTER TABLE tet_care_threads ADD COLUMN closed INTEGER NOT NULL DEFAULT 0");
  const controller = new AbortController();
  const { signal } = controller;
  const settings = id => sql.get`SELECT * FROM tet_care WHERE spaceId=${id}` ?? { mode: "off", rest: 0 };
  // The person can switch the caretaker off or archive the Space while a round is on.
  const off = id => settings(id).mode === "off" || !spaces().some(space => space.id === id);
  const slots = setting => setting.threads ?? SLOTS;
  const atWork = id => sql.all`SELECT id,data FROM tet_care_work WHERE spaceId=${id} AND ended IS NULL ORDER BY rowid`
    .map(row => ({ id: row.id, spaceId: id, ...JSON.parse(row.data) }));
  function save({ id, spaceId, ...data }) {
    sql.run`INSERT INTO tet_care_work VALUES (${id},${spaceId},NULL,${JSON.stringify(data)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`;
  }
  // The thread that last worked on this task alone, when it came to an end by itself.
  function previous(spaceId, uid) {
    const row = sql.get`SELECT data FROM tet_care_work WHERE spaceId=${spaceId} AND ended IS NOT NULL AND data->'$.ref' IS NOT NULL
      AND json_array_length(data,'$.tasks')=1 AND data->>'$.tasks[0].uid'=${uid} ORDER BY rowid DESC`;
    const job = row && JSON.parse(row.data);
    return job?.settled ? job : undefined;
  }
  // The thread of the person's own that asked about this task. Agents add themselves to the list when they write on a task.
  function leading(task, states) {
    for (const id of (task.threadIds ?? []).toReversed()) {
      const state = states.get(id);
      // A subagent worked for a thread that is on the list too, and a look through old tasks asks nothing.
      if (state?.child) continue;
      if (sql.get`SELECT 1 FROM tet_care_threads WHERE threadId=${id} AND theirs=0`) {
        const row = sql.get`SELECT data->>'$.reason' AS reason FROM tet_care_work WHERE data->>'$.ref.threadId'=${id} ORDER BY rowid DESC`;
        if (row?.reason === "review") continue;
        return;
      }
      return state && !state.stopped && !state.closed ? { source: "seszat", environmentId: state.environmentId, threadId: id } : undefined;
    }
  }
  function end(job, status) {
    sql.run`UPDATE tet_care_work SET ended=${now()} WHERE id=${job.id}`;
    // A visit the person ended counts too, or it would start again at once.
    if (job.reason !== "review" || !["completed", "cancelled", "deleted"].includes(status)) return;
    for (const { uid } of job.tasks) sql.run`INSERT INTO tet_care_reviews VALUES (${uid},${now()}) ON CONFLICT(uid) DO UPDATE SET at=excluded.at`;
  }
  const rest = spaceId => sql.run`UPDATE tet_care SET rest=${now() + 30 * minute} WHERE spaceId=${spaceId}`;

  // Remembers a thread as the caretaker's, and when the caretaker last wrote in it.
  const own = ({ environmentId, threadId }) => sql.run`INSERT INTO tet_care_threads (environmentId,threadId,wrote) VALUES (${environmentId},${threadId},${now()})
    ON CONFLICT DO UPDATE SET wrote=excluded.wrote,closed=0`;
  // The threads it started before it remembered them.
  for (const { ref } of sql.all`SELECT data->'$.ref' AS ref FROM tet_care_work WHERE data->'$.ref' IS NOT NULL AND data->'$.answer' IS NULL`) {
    const { environmentId, threadId } = JSON.parse(ref);
    sql.run`INSERT OR IGNORE INTO tet_care_threads (environmentId,threadId,wrote) VALUES (${environmentId},${threadId},${now()})`;
  }

  // The same command starts at most one thread, so a lost answer is settled by sending it again. Returns whether it was sent.
  async function dispatch(job) {
    try {
      if (job.message) {
        // The person leads this thread. It gets the answer and nothing more from here.
        if (job.answer) await adopt(job.spaceId, { ref: job.ref, commandId: job.id }, signal);
        // Noted before it leaves too, or a lost answer would make this message pass for the person's.
        if (!job.answer) own(job.ref);
        await write(job.spaceId, { ref: job.ref, text: job.message.text, commandId: job.message.id }, signal);
        if (job.answer) job.delivered = true;
        else own(job.ref);
        job.sent.push(job.message.id);
        job.message = undefined;
      } else {
        const { ref, messageId } = await start(job.spaceId, { environmentId: job.environmentId, title: threadTitle(job.reason, job.tasks), text: job.text, commandId: job.id, onReserved: own }, signal);
        own(ref);
        Object.assign(job, { ref, messageId, sent: [messageId], text: undefined });
      }
      job.refused = undefined;
      save(job);
      if (job.answer) end(job);
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      // The computer may be away for a while, or its models are at their limits. A refusal, or a day without it, gives the tasks back.
      if ((error.status >= 400 && error.status < 500) || now() - job.startedAt > day) {
        console.warn("The caretaker could not start work:", error.status ?? error.name);
        end(job);
        // A thread that takes no more messages is no reason to hold the others up. The task gets a new one.
        if (!job.message) rest(job.spaceId);
      } else if (!job.refused) save(Object.assign(job, { refused: true }));
      return false;
    }
  }

  async function ask(project, task, board) {
    const { text, last, next } = stuck(board.tasks);
    await kata.say(project, task.ref, { state: "decide", text: task.text ? `${text} ${last}${task.text}` : text, next, at: new Date(now()).toISOString() }, signal);
    sql.run`DELETE FROM tet_care_starts WHERE uid=${task.uid}`;
  }

  // Settles what a thread did. Returns whether it takes up one of the places.
  async function follow(job, board, projects, { states }) {
    if (!job.ref || job.message) {
      if (off(job.spaceId)) end(job);
      else await dispatch(job);
      return true;
    }
    // A check or a subagent in the background wakes the thread again.
    const found = states.get(job.ref.threadId)?.active ? { status: "working" } : await result(job.spaceId, job, signal).catch(error => {
      signal.throwIfAborted();
      return { status: error.status === 503 ? "away" : "unknown" };
    });
    const { runId } = found;
    const status = found.status === "cancelled" && states.get(job.ref.threadId)?.dropped ? "completed" : found.status;
    if (status === "working" || status === "waiting") {
      if (job.quiet) save(Object.assign(job, { quiet: undefined }));
      return true;
    }
    if (status === "deleted") return void end(job, status);
    if (job.quiet?.status !== status || job.quiet.runId !== runId) {
      save(Object.assign(job, { quiet: { status, runId, at: now() } }));
      if (status === "failed") rest(job.spaceId);
    }
    const tasks = job.tasks.map(({ uid }) => board.tasks.find(task => task.uid === uid));
    if (board.partial && tasks.includes(undefined)) return true;
    // What this thread leaves unsettled. A task that another thread works on is that thread's.
    const open = tasks.filter((task, i) => task && !task.threadIds?.some(id => id !== job.ref.threadId && states.get(id)?.active) &&
      (unfinished.has(task.stage) || task.stage === job.reason || (task.stage === "ready" && ["first", "next"].includes(job.reason)) ||
        (job.reason === "check" && ["waiting", "live"].includes(task.stage) && moved(task) === job.tasks[i].moved)));
    // A restart picks a stopped turn up again and a new turn takes a moment to start, so only a lasting silence counts.
    // A turn fails mostly because the models are at their limits, so each next try waits longer.
    const failures = job.failures ?? 0;
    const silence = { completed: open.length ? 30 * minute : 0, failed: 30 * minute * 2 ** failures, cancelled: 5 * minute, away: day }[status] ?? hour;
    // Threads go on after a restart, so for a while they keep their places. A computer away for longer does not hold up the others.
    if (now() - job.quiet.at < silence) return status !== "away" || now() - job.quiet.at < hour;
    // The person wrote there and leads the work now.
    const theirs = found.inputs?.some(input => !job.sent.includes(input.id));
    if (status === "completed" && !open.length && !theirs) save(Object.assign(job, { settled: true }));
    if (!open.length || theirs || off(job.spaceId) || status === "unknown" || status === "away") return void end(job, status);
    if (status === "cancelled") {
      // Stopped by the person, so it waits until they resume the task.
      const { failed } = await kata.change(projects, open.map(({ project, ref }) => ({ project, ref, set: { paused: true } })), signal);
      if (failed.length) return true;
      return void end(job, status);
    }
    if (status === "failed" ? failures >= FAILURES : job.nudged) {
      for (const task of open) await ask(projects.find(row => row.id === task.project), task, board);
      return void end(job);
    }
    const named = open.map(task => ({ ...task, name: projects.find(row => row.id === task.project).kataProject }));
    Object.assign(job, status === "failed" ? { failures: failures + 1 } : { nudged: true },
      { quiet: undefined, message: { id: randomUUID(), text: again(named, status === "failed") } });
    save(job);
    await dispatch(job);
    return true;
  }

  // The threads on the person's computers: when each last moved and whether it is at work or was stopped.
  // `complete` when every computer answered, so a thread that is missing does not exist any more.
  const instant = at => Date.parse(at?.toJSON?.() ?? at) || 0;
  let looked = false;
  async function threadStates() {
    looked = true;
    const states = new Map();
    let complete = true;
    await Promise.all([...readers.values()].map(async host => {
      const rows = host.ready && await listThreads(host).catch(() => null);
      if (!rows) complete = false;
      for (const row of rows || []) states.set(row.id, { environmentId: host.environmentId, wrote: instant(row.latestUserAuthoredMessageAt), at: instant(row.updatedAt),
        child: !!(row.delegatedFrom || row.lineage?.relationshipToParent === "subagent" || row.lineage?.sideChat || row.lineage?.workflowStep),
        closed: !!(row.settledAt || row.archivedAt), active: !!(row.busy ?? busy(row)),
        dropped: dropped(row), stopped: ["cancelled", "interrupted"].includes(row.status) && !dropped(row) });
    }));
    // A thread the person writes in is theirs, and belongs on their list. Clocks of two computers differ a little.
    let found = 0;
    for (const { threadId, wrote } of sql.all`SELECT threadId,wrote FROM tet_care_threads WHERE theirs=0`) {
      if (states.get(threadId)?.wrote > wrote + minute) found += sql.run`UPDATE tet_care_threads SET theirs=1 WHERE threadId=${threadId}`.changes;
    }
    if (found) changed();
    return { states, complete };
  }

  // The caretaker's threads that are still open, with everything it did in each and the tasks each one worked on last.
  function openThreads(spaceId) {
    const found = new Map(), last = new Map();
    for (const { threadId, environmentId } of sql.all`SELECT threadId,environmentId FROM tet_care_threads WHERE theirs=0 AND closed=0`)
      found.set(threadId, { ref: { source: "seszat", environmentId, threadId }, jobs: [] });
    if (!found.size) return [];
    for (const { data, ended } of sql.all`SELECT data,ended FROM tet_care_work WHERE spaceId=${spaceId} AND data->'$.ref' IS NOT NULL ORDER BY rowid`) {
      const job = JSON.parse(data), { threadId } = job.ref;
      // A look through old tasks takes none of them up.
      if (job.reason !== "review") for (const { uid } of job.tasks) last.set(uid, threadId);
      found.get(threadId)?.jobs.push({ ...job, ended });
    }
    return [...found.values()].filter(({ jobs }) => jobs.length).map(({ ref, jobs }) => ({ ref, jobs,
      tasks: new Set([...last].filter(([, threadId]) => threadId === ref.threadId).map(([uid]) => uid)) }));
  }

  // Closes the threads whose work is over. One that waits with its task for an answer, a release or anything else stays
  // open until the task ends or another thread takes it up. A thread the person wrote in is theirs to close.
  const asked = new Map();
  async function close(spaceId, board, { states, complete }) {
    if (board.partial) return;
    const waits = new Set(board.tasks.filter(task => !["ready", "blocked", "done"].includes(task.stage)).map(task => task.uid));
    let left = CLOSES;
    for (const { ref, jobs, tasks } of openThreads(spaceId)) {
      const { threadId } = ref, state = states.get(threadId);
      if (signal.aborted) return;
      if (jobs.some(job => !job.ended) || [...tasks].some(uid => waits.has(uid)) || state?.active) continue;
      if (state?.closed || (!state && complete)) {
        sql.run`UPDATE tet_care_threads SET closed=1 WHERE threadId=${threadId}`;
        continue;
      }
      if (!state || asked.get(threadId) > now()) continue;
      if (!left--) return;
      // A computer that is away, or a thread that still has something to do, is asked again later.
      asked.set(threadId, now() + hour);
      const known = [...new Set(jobs.flatMap(job => [job.messageId, ...job.sent ?? [], job.message?.id]).filter(Boolean))];
      const { settled, person } = await settle(spaceId, { ref, known }, signal).catch(() => ({}));
      if (settled) sql.run`UPDATE tet_care_threads SET closed=1 WHERE threadId=${threadId}`;
      else if (person) {
        sql.run`UPDATE tet_care_threads SET theirs=1 WHERE threadId=${threadId}`;
        changed();
      }
    }
  }

  async function care(space) {
    const jobs = atWork(space.id);
    if (settings(space.id).mode === "off" && !jobs.length && !openThreads(space.id).length) return;
    const projects = projectsIn(space.id);
    // Read after the threads, the board has everything that the idle ones wrote.
    const threads = await threadStates(), { states } = threads;
    const board = await kata.board(projects, signal);
    let used = 0;
    // Before the rest of the round, which goes on from what the board says now.
    await close(space.id, board, threads);
    for (const job of jobs) if (await follow(job, board, projects, threads)) used++;
    const setting = settings(space.id);
    if (off(space.id) || setting.rest > now()) return;
    const running = atWork(space.id);
    // The board is older than what just happened to these tasks. The next round sees them as they are.
    const taken = new Set(jobs.flatMap(job => job.tasks.map(task => task.uid)));
    const of = task => (task.threadIds ?? []).map(id => states.get(id)).filter(Boolean);
    function left(task, time) {
      const last = task.threadIds?.at(-1);
      // The last thread may be on a computer that is away and still hold the work.
      if (last && !states.has(last) && !threads.complete) return now() - Date.parse(task.updatedAt) > 7 * day;
      return !states.get(last)?.stopped && of(task).every(state => now() - state.at > time);
    }
    const reviewed = task => !!sql.get`SELECT 1 FROM tet_care_reviews WHERE uid=${task.uid} AND at>${now() - REVIEW}`;
    const plan = planWork(board.tasks, { mode: setting.mode, now: now(), taken, left, reviewed, active: task => of(task).some(state => state.active) });
    for (const { reason, project, tasks } of plan) {
      const current = settings(space.id);
      if (signal.aborted || off(space.id)) break;
      const visit = visits.includes(reason);
      // Small batches gather for up to an hour alongside another check, unless a timed wait has come due.
      const gather = reason === "check" && tasks.length < BATCH && !tasks.some(task => task.wakeAt);
      if (visit && running.some(job => job.reason === reason && (reason === "review" || job.tasks[0].project === project) &&
        (reason !== "check" || (gather && now() - job.startedAt < hour)))) continue;
      const owner = projects.find(row => row.id === project), [first] = tasks;
      const answer = first.at ?? first.updatedAt;
      let lead = reason === "answered" && leading(first, states);
      const told = lead && sql.get`SELECT data->>'$.delivered' AS delivered FROM tet_care_work
        WHERE data->>'$.tasks[0].uid'=${first.uid} AND data->>'$.answer'=${answer} ORDER BY rowid DESC`;
      if (told) {
        // The thread has the answer already. Another one takes over only when nothing comes of it.
        if (told.delivered && !left(first, 6 * hour)) continue;
        lead = undefined;
      }
      // An answer to the person's own thread takes up no place.
      if (!lead && used >= slots(current)) continue;
      const counted = !visit;
      // A new answer from the person is a new beginning.
      if (reason === "answered") sql.run`DELETE FROM tet_care_starts WHERE uid=${first.uid} AND answer IS NOT ${first.at ?? null}`;
      if (counted && sql.get`SELECT 1 FROM tet_care_starts WHERE uid=${first.uid} AND starts>=${STARTS}`) {
        await ask(owner, first, board);
        continue;
      }
      const listed = tasks.map(task => ({ project, name: owner.kataProject, uid: task.uid, ref: task.ref, title: task.title, moved: moved(task) }));
      const job = { id: randomUUID(), spaceId: space.id, reason, tasks: listed, startedAt: now() };
      // The thread that asked knows the matter best.
      const asker = reason === "answered" && !lead && previous(space.id, first.uid);
      const its = asker && states.get(asker.ref.threadId);
      if (lead) {
        Object.assign(job, { ref: lead, answer, sent: [], message: { id: randomUUID(), text: words(first, owner.kataProject) } });
      } else if (its && !its.active && !its.stopped) {
        Object.assign(job, { ref: asker.ref, messageId: asker.messageId, sent: asker.sent, message: { id: randomUUID(), text: decided } });
      } else {
        try { job.environmentId = taskHost(); } catch { break; }
        const earlier = [...new Set(tasks.flatMap(task => task.threadIds ?? []))].slice(-5).map(id => `t3-thread://v1/${id}`);
        job.text = brief({ reason, tasks: listed, earlier }, { space: space.name });
      }
      save(job);
      if (counted) sql.run`INSERT INTO tet_care_starts VALUES (${first.uid},1,${reason === "answered" ? first.at ?? null : null})
        ON CONFLICT(uid) DO UPDATE SET starts=starts+1,answer=COALESCE(excluded.answer,answer)`;
      running.push(job);
      if (!lead) used++;
      const sent = await dispatch(job);
      changed();
      // What stopped this one stops the next one too.
      if (!sent) break;
    }
  }

  // Work of the caretaker shows on the page of its Space and stays off the person's list of threads.
  function hide(assignments) {
    const hidden = new Set(sql.all`SELECT environmentId,threadId FROM tet_care_threads WHERE theirs=0`.map(row => row.environmentId + "/" + row.threadId));
    for (const item of assignments) if (!item.helper && hidden.has(item.ref.environmentId + "/" + item.ref.threadId)) item.hiddenHelper = "caretaker";
  }

  let timer, running, queued = false;
  function check() {
    clearTimeout(timer);
    if (signal.aborted) return Promise.resolve();
    if (running) {
      queued = true;
      return running;
    }
    running = (async () => {
      do {
        queued = false;
        // The ledger or a computer is away. The next round reads everything again.
        const failed = error => { if (!signal.aborted) console.warn("The caretaker's round failed:", error.status ?? error.name); };
        try {
          sql.run`DELETE FROM tet_care_work WHERE ended<${now() - 30 * day} AND NOT EXISTS
            (SELECT 1 FROM tet_care_threads t WHERE t.threadId=tet_care_work.data->>'$.ref.threadId' AND t.theirs=0 AND t.closed=0)`;
          looked = false;
          for (const space of spaces()) {
            await care(space).catch(failed);
            if (signal.aborted) return;
          }
          // The person can also write in a thread after they switched the caretaker off.
          if (!looked && sql.get`SELECT 1 FROM tet_care_threads WHERE theirs=0`) await threadStates();
        } catch (error) { failed(error); }
      } while (queued && !signal.aborted);
    })().finally(() => {
      running = null;
      if (!signal.aborted) timer = setTimeout(check, every).unref();
    });
    return running;
  }

  return {
    check, hide,
    read(space) {
      const setting = settings(space.id), { mode, rest: until } = setting;
      const jobs = atWork(space.id);
      let host = !jobs.some(job => job.refused);
      try { taskHost(); } catch { host = false; }
      return { mode, threads: slots(setting), ...(mode !== "off" && until > now() && { rest: new Date(until).toISOString() }), ...(!host && { host }),
        work: jobs.filter(job => job.ref).map(({ reason, ref, startedAt, tasks }) => ({ reason, startedAt: new Date(startedAt).toISOString(),
          environmentId: ref.environmentId, threadId: ref.threadId, tasks: tasks.map(({ project, ref, title }) => ({ project, ref, title })) })) };
    },
    set(space, { mode, threads }) {
      if ((mode !== undefined && !modes.includes(mode)) || (threads !== undefined && !(Number.isInteger(threads) && threads >= 1 && threads <= MOST)))
        fail(400, "Invalid caretaker setting.");
      sql.run`INSERT INTO tet_care (spaceId,mode,threads) VALUES (${space.id},${mode ?? "off"},${threads ?? null}) ON CONFLICT(spaceId) DO UPDATE SET
        mode=COALESCE(${mode ?? null},mode),threads=COALESCE(excluded.threads,threads),rest=IIF(${mode ?? null} IS NULL,rest,0)`;
      changed();
      void check();
    },
    // A round that waits for a slow computer ends by itself. Closing does not wait for it.
    close() {
      controller.abort();
      clearTimeout(timer);
    },
  };
}

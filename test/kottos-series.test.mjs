// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildSeries, countReruns, formatSeries, listAttempts, productFiles, readTasks } from "../kottos/series.mjs";
import { addCorrections, importReports, importSessions, readJournal, startTrial } from "../kottos/trials.mjs";

const SINCE = Date.parse("2026-01-01T00:00:00Z");
const at = minutes => new Date(SINCE + minutes * 60_000).toISOString();

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "kottos-v03-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

// A machine with Kottos that ran the given copies.
const kottos = sessions => async (command, args) => command.startsWith("kottos")
  ? JSON.stringify({ sessions: sessions.map(({ instance: _, ...session }) => ({ profile_name: "nostreka", state: "closed", log_path: `${session.id}.log`, ...session })) })
  : args.slice(2).map(log => JSON.stringify(sessions.find(({ id }) => `${id}.log` === log).instance ?? null)).join("\n");
const session = (id, start, end, branch, revision, outcome = "passed", more = {}) => ({ id, owner: `${branch} on laptop`, outcome,
  created_at: at(start), ready_at: at(start + 0.2), closed_at: at(end), instance: { origin: "http://127.0.0.1:1",
    test_package: { revision: `pkg-${revision}`, base_commit: revision, changed_files: [], inputs_sha256: `in-${revision}` } }, ...more });
const report = (revision, more = {}) => ({ version: 1, result: "passed", coverage: "covered_partial", uncovered_areas: [], build_mode: "full_package",
  head_commit: revision, uncommitted: false, stage: "finished", client: "web (Chromium)", ran_on: "user@host",
  package: { test_revision: `pkg-${revision}`, inputs_sha256: `in-${revision}` }, scenarios: [{ id: "S1", result: "passed", seconds: 40 }],
  change_test: { result: "not_provided" }, timings_sec: { build: 30, start: 11, cleanup: 1 }, cache: { image: "hit", build: "warm" },
  queue_sec: { build_lock: 0, session_slot: 0 }, ...more });
const trial = (id, start, end, branch, own) => ({ id, started_at: at(start), finished_at: end && at(end), branch, head_commit: own?.head_commit ?? null,
  sessions: [], report: own ?? null });
const pull = (number, more = {}) => ({ number, repository: "o/r", url: `https://github.com/o/r/pull/${number}`, title: `Change ${number}`, body: "",
  created_at: at(number), merged_at: null, closed_at: null, branch: `b${number}`, head: `final${number}`, commits: [], files: ["client/view/a.js"], ...more });
const series = (options, more) => buildSeries({ since: SINCE, until: SINCE + 1000 * 3_600_000, compare: async () => null, attempts: [], ...options, ...more });

test("reading the sessions again adds nothing, and a running copy waits for its end", async t => {
  const dir = tempDir(t);
  const sessions = [session("ses_1", 1, 2, "b1", "aaa"), session("ses_2", 3, null, "b1", "aaa", undefined, { state: "ready", closed_at: undefined }),
    session("ses_3", 3, 4, "x", "aaa", "passed", { profile_name: "other" })];
  const run = kottos(sessions);
  assert.deepEqual(await importSessions({ host: "user@host", dir, run }), { added: 1, known: 1 });
  assert.deepEqual(await importSessions({ host: "user@host", dir, run }), { added: 0, known: 1 });
  sessions[1].state = "closed";
  assert.deepEqual(await importSessions({ host: "user@host", dir, run }), { added: 1, known: 2 });
  assert.equal(readJournal(dir).sessions[0].package.inputs_sha256, "in-aaa");
});

test("a report, its copy and its session are one attempt", async t => {
  const dir = tempDir(t);
  const old = report("aaa");
  for (const key of ["stage", "client", "cache", "queue_sec"]) delete old[key];
  write(join(dir, "one/report.json"), old);
  cpSync(join(dir, "one"), join(dir, "two"), { recursive: true });
  utimesSync(join(dir, "two/report.json"), new Date(at(500)), new Date(at(500)));
  write(join(dir, "ci/report.json"), { version: 1, scenarios: [] });
  const journal = join(dir, "journal");
  assert.deepEqual(importReports([dir], { dir: journal }), { added: 1, known: 1 });
  assert.equal(readJournal(journal).trials[0].finished_at, at(500), "the oldest copy counts, in any order");
  // The files are newer than the sessions, so only the length of the run is left to tell them apart.
  await importSessions({ host: "user@host", dir: journal, run: kottos([session("ses_1", 1, 1.9, "b1", "aaa"), session("ses_2", 5, 9, "b1", "aaa")]) });
  const attempts = listAttempts(readJournal(journal));
  assert.deepEqual(attempts.map(({ kind, branch, sessions }) => [kind, branch, sessions.map(({ id }) => id)]).sort(),
    [["check", "b1", ["ses_1"]], ["session", "b1", ["ses_2"]]]);
  assert.deepEqual([attempts[0].started_at, attempts[0].finished_at], [at(0.5), at(1.9)], "the time of the session, not of a copy");

  // Two equal sessions could both be it. Then the report is named, but not counted.
  await importSessions({ host: "user@host", dir: journal, run: kottos([session("ses_3", 11, 11.9, "b1", "aaa")]) });
  const { changes, possible_duplicates } = await series({ pulls: [pull(1)], attempts: listAttempts(readJournal(journal)) });
  assert.equal(changes[0].attempts.length, 3);
  assert.equal(possible_duplicates.length, 1);
});

test("checks at the same time, local ones and killed ones all leave a record", async t => {
  const dir = tempDir(t), source = join(dir, "source"), journal = join(dir, "journal");
  mkdirSync(source);
  const git = (...args) => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "work");
  git("remote", "add", "origin", "https://name:hidden@example.com/o/r.git");
  write(join(source, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-qm", "a");
  write(join(source, "a.txt"), "changed");
  const trials = await Promise.all([1, 2].map(() => startTrial({ source, dir: journal })));
  trials[0].addSession("ses_1");
  const own = { ...report("aaa"), ran_on: undefined, artifacts: dir };
  own.trial = trials[0].finish();
  trials[0].save(own);
  // SIGKILL leaves no chance to write anything.
  const url = new URL("../kottos/trials.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `const { startTrial } = await import(${JSON.stringify(url)}); await startTrial(${JSON.stringify({ source, dir: journal })}); console.log("on"); setInterval(() => {}, 1000);`]);
  await new Promise(done => child.stdout.once("data", done));
  child.kill("SIGKILL");
  const { trials: saved } = readJournal(journal);
  assert.equal(saved.length, 3);
  assert.deepEqual(listAttempts(readJournal(journal)).map(({ result }) => result).sort(), ["passed", "unfinished", "unfinished"]);
  for (const { branch, repository, snapshot } of saved) {
    assert.deepEqual([branch, repository], ["work", "o/r"]);
    assert.equal(git("show", `${snapshot}:a.txt`), "changed", "the uncommitted files can still be compared later");
  }
  assert.ok(!readdirSync(join(journal, "trials")).some(id => /hidden/.test(readFileSync(join(journal, "trials", id, "trial.json"), "utf8"))));
  // The report names its trial, so reading its file again finds the same one.
  write(join(dir, "again/report.json"), own);
  assert.deepEqual(importReports([join(dir, "again")], { dir: journal }), { added: 0, known: 1 });
});

test("the series takes every product change in order, also a rejected or untested one", async () => {
  assert.deepEqual(productFiles(["host/tests/a.rs", "client/a.test.mjs", "kottos/a.mjs", "build-seszat.sh", "tet/a.mjs"]), ["tet/a.mjs"]);
  const pulls = [pull(3), pull(1, { closed_at: at(30) }), pull(2, { files: ["kottos/check.mjs"] }), pull(4), pull(5, { branch: "b1" })];
  const attempts = listAttempts({ sessions: [], trials: [
    trial("t1", 0.5, 2, "b1", report("aaa")),
    trial("t2", 40, 42, "b1", report("bbb")), // The branch name came back after #1 was closed.
    trial("t3", 41, 43, "nobody", report("ccc")),
  ] });
  const result = await series({ pulls, attempts, limit: 3 });
  assert.deepEqual(result.changes.map(({ pr, state, results }) => [pr.split("/").at(-1), state, results]),
    [["1", "rejected", { passed: 1 }], ["3", "open", {}], ["4", "open", {}]]);
  assert.deepEqual(result.skipped.map(({ number }) => number), [2]);
  assert.deepEqual(result.attempts_outside.map(({ id }) => id), ["t2", "t3"]);
  assert.match(formatSeries(result), /\| \[#3\].*\| none \| not_run, none \|/);
});

test("a result counts for the final revision only while the product files are the same", async () => {
  const attempts = listAttempts({ sessions: [], trials: ["final1", "main", "old", "gone"].map((revision, i) =>
    trial(`t${i}`, i * 10, i * 10 + 1, "b1", report(revision, { change_test: { result: "verified" } }))) });
  const differs = { main: ["tet/other.mjs"], old: ["client/view/a.js"], gone: null };
  const { changes: [row] } = await series({ pulls: [pull(1)], attempts, compare: async revision => differs[revision] });
  assert.deepEqual(row.attempts.map(({ revision_state }) => revision_state), ["exact", "equivalent", "older", "none"]);
  assert.deepEqual([row.change_test.id, row.change_test.revision_state, row.human.why_not_needed], ["t1", "equivalent", "change_test"]);
  attempts.find(({ id }) => id === "t1").change_test = "failed";
  const { changes: [failed] } = await series({ pulls: [pull(1)], attempts, compare: async revision => differs[revision] });
  assert.deepEqual([failed.change_test.result, failed.human.why_not_needed], ["failed", null]);
});

test("each repeat has one reason", () => {
  const attempt = (start, inputs, result, more) => ({ started_at: at(start), finished_at: at(start + 1), inputs, result, test_sha256: "t", ...more });
  const counts = list => Object.fromEntries(Object.entries(countReruns(list)).filter(([, value]) => value));
  assert.deepEqual(counts([attempt(0, "a", "failed"), attempt(2, "b", "passed")]), { agent: 1 });
  assert.deepEqual(counts([attempt(0, "a", "failed"), attempt(2, "a", "passed")]), { flake_candidates: 1 });
  assert.deepEqual(counts([attempt(0, "a", "failed", { cause: "flake" }), attempt(2, "a", "passed")]), { flake_confirmed: 1 });
  assert.deepEqual(counts([attempt(0, "a", "failed", { cause: "infra" }), attempt(2, "a", "passed")]), { infra: 1 });
  assert.deepEqual(counts([attempt(0, "a", "error", { stage: "connection" }), attempt(2, "a", "passed")]), { infra: 1 });
  assert.deepEqual(counts([attempt(0, "a", "interrupted"), attempt(2, "a", "passed")]), { after_interruption: 1 });
  assert.deepEqual(counts([attempt(0, "a", "failed"), attempt(2, "a", "passed", { test_sha256: "u" })]), { test_maintenance: 1 });
  assert.deepEqual(counts([attempt(0, "a", "passed"), attempt(2, "a", "passed")]), { same_input: 1 });
  assert.deepEqual(counts([attempt(0, "a", "passed"), attempt(0.5, "a", "passed")]), { parallel: 1 });
});

test("no request, an unknown and a confirmed zero stay apart, and one correction covers many changes", async t => {
  const dir = tempDir(t);
  const url = number => `https://github.com/o/r/pull/${number}`;
  let id = 0;
  const event = (task, minutes, diff, more = {}) => ({ event_id: ++id, issue_uid: task, issue_short_id: task, project_name: "p", type: "issue.metadata_updated", created_at: at(minutes),
    payload: { diff: Object.fromEntries(Object.entries(diff).map(([key, to]) => [key, { from: null, to }])) }, ...more });
  const delivery = (...numbers) => ({ "nostreka.delivery": { pulls: numbers.map(number => ({ url: url(number), places: ["web", "phone"], releasedAt: at(60), version: "v1" })) } });
  const events = [
    event("aa", 5, delivery(1)),
    event("bb", 5, delivery(2, 3)), // One task, two pull requests.
    event("bb", 6, { "nostreka.reviews": { [url(2)]: { head: "h1", verdict: "faults", text: "private words" } } }),
    event("bb", 70, { "nostreka.now": { state: "accept", text: "Gotowe, private words.", next: "Sprawdź na telefonie." } }),
    event("bb", 71, { "nostreka.now": { state: "accept", text: "Poprawiony opis." } }),
    event("bb", 80, {}, { type: "issue.closed", payload: {} }),
    event("bb", 90, { "nostreka.now": { state: "working", back: "regression", text: "x" } }),
    event("aa", 95, { "nostreka.now": "text from an older version" }),
  ];
  const tasks = readTasks(events);
  const pulls = [1, 2, 3, 4].map(number => pull(number, { merged_at: at(20), closed_at: at(20) }));
  const read = more => series({ pulls, tasks, corrections: readJournal(dir).corrections, ...more });

  const before = await read();
  assert.deepEqual(before.changes.map(({ human }) => human.rounds_state), ["no_request", "no_request", "unknown", "unknown"]);
  assert.deepEqual(before.changes[2].human.requests.map(({ reason, clients, result }) => [reason, clients, result]), [["acceptance", ["phone"], "accepted"]]);
  assert.deepEqual(before.changes.map(({ fixes }) => fixes.reviewed_with_faults), [0, 1, 0, null]);
  assert.deepEqual(before.changes.map(({ late_defects }) => late_defects), [0, 0, 1, null]);
  assert.deepEqual(before.summary.without_manual_check, { confirmed: 0, regression_unknown: 0, at_most: 4 });
  assert.deepEqual(before.summary.human_minutes, { known: null, missing: 4 });
  assert.doesNotMatch(JSON.stringify(before), /private words/);
  // Before the end of the 72 hours nobody can say that there were no late defects.
  assert.equal((await read({ until: SINCE + 3 * 3_600_000 })).changes[0].late_defects, null);
  assert.equal((await read({ tasks: null })).changes[0].human.rounds_state, "unknown");

  addCorrections({ changes: { 1: { rounds: 0 }, 2: { rounds: 2, minutes: 8, minutes_kind: "measured" }, 3: { rounds: 1 } } }, { dir });
  assert.throws(() => addCorrections({ changes: { 4: { rounds: 0 }, 5: { rounds: -1 } } }, { dir }), /Nothing was saved\. 5: wrong rounds/);
  await new Promise(done => setTimeout(done, 5));
  addCorrections({ changes: { 2: { note: "On the phone." }, 3: { rounds: null } } }, { dir });
  const after = await read();
  assert.deepEqual(after.changes.map(({ human }) => [human.rounds_state, human.time.minutes]), [["confirmed_zero", 0], ["counted", 8], ["unknown", null], ["unknown", null]]);
  assert.deepEqual(after.summary.without_manual_check, { confirmed: 1, regression_unknown: 0, at_most: 3 });
  assert.deepEqual(after.summary.human_minutes, { known: 8, missing: 2 });
});

const release = (number, minutes, more = {}) => ({ ref: `p#${number}`, uid: `t${number}`, faults: new Map(), requests: [], returns: [],
  pulls: new Map([[`https://github.com/o/r/pull/${number}`, { places: ["web"], releasedAt: at(minutes), version: "v1" }]]), ...more });
const HOUR = 60;

test("a confirmed zero counts only when a regression is ruled out too", async () => {
  const pulls = [1, 2, 3, 4].map(number => pull(number, { merged_at: at(20), closed_at: at(20) }));
  const back = [{ at: at(2 * HOUR), kind: "regression", clients: [] }];
  const tasks = [release(1, HOUR), release(2, HOUR, { returns: back }), release(4, HOUR)]; // #3 was never released.
  const changes = { 1: { rounds: 0 }, 2: { rounds: 0 }, 3: { rounds: 0 }, 4: { rounds: 0, escaped_regression: 1 } };
  const { summary, changes: rows } = await series({ pulls, tasks, corrections: { changes } });
  assert.deepEqual(rows.map(({ escaped_regression }) => escaped_regression), [0, null, null, 1]);
  assert.deepEqual(summary.without_manual_check, { confirmed: 1, regression_unknown: 2, at_most: 3 });
});

test("only a defect inside the 72 hours after the release is a late one", async () => {
  const pulls = [pull(1, { merged_at: at(20), closed_at: at(20) }),
    pull(2, { body: "Reverts o/r#1", closed_at: at(3 * HOUR) }), // Rejected, so nothing was reverted.
    pull(3, { body: "Reverts #1", merged_at: at(5 * HOUR), closed_at: at(5 * HOUR) })];
  const read = async (returns, own = pulls) => (await series({ pulls: own, tasks: [release(1, HOUR, { returns: returns.map(minutes => ({ at: at(minutes), kind: "regression", clients: [] })) })] })).changes[0];
  const all = await read([30, 2 * HOUR, 100 * HOUR]);
  assert.equal(all.late_defects, 2);
  assert.deepEqual(all.late_defect_signals.map(({ late }) => late), [false, true, false, true]);
  const afterwards = await read([100 * HOUR], pulls.slice(0, 2));
  assert.deepEqual([afterwards.late_defects, afterwards.escaped_regression, afterwards.late_defect_signals.length], [0, 0, 1]);
  // Found between the merge and the release: not late, but nobody has said yet whether the tests missed it.
  const early = await read([30], pulls.slice(0, 2));
  assert.deepEqual([early.late_defects, early.escaped_regression], [0, null]);
});

test("each client has its own release time, and a named computer counts as the computer", async () => {
  const destinations = [{ place: "laptop", kind: "installed", at: at(10 * HOUR), version: "v2" }, { place: "web", kind: "deployed", at: at(HOUR), version: "v2" }];
  const task = (...own) => ({ ...release(1, 0), returns: [{ at: at(75 * HOUR), kind: "regression", clients: ["web"] }],
    pulls: new Map([["https://github.com/o/r/pull/1", Object.assign({ places: ["web", "laptop"], destinations, version: "v2" }, ...own)]]) });
  const read = async own => (await series({ pulls: [pull(1, { merged_at: at(20), closed_at: at(20) })], tasks: [task(own)] })).changes[0];
  const done = await read({ releasedAt: at(11 * HOUR) });
  assert.deepEqual(done.clients.affected, ["computer", "web"]);
  assert.deepEqual(done.releases.map(({ client, at }) => [client, at]), [["web", at(HOUR)], ["computer", at(10 * HOUR)]]);
  assert.deepEqual(done.late_defect_signals.map(({ late }) => late), [false]); // After the window of the web, inside the one of the computer.
  // The installation is still missing, so only what the release requires says that the place is a computer.
  const partly = await read({ destinations: destinations.slice(1), publication: { required: [{ place: "laptop", kind: "installed" }] } });
  assert.deepEqual([partly.clients.affected, partly.releases], [["computer", "web"], []]);
});

test("both copies of a fix have their own build, wait and start, and are one attempt", async () => {
  const copy = (build, build_lock, start, image, cache) => ({ build_mode: "full_package", ran_on: "user@host", stage: "finished",
    timings_sec: { build, start, cleanup: 1 }, queue_sec: { build_lock, session_slot: 0 }, cache: { image, build: cache } });
  const fix = before => report("final1", { ...copy(50, 20, 11, "hit", "warm"), change_test: { result: "verified", before: { result: "failed", seconds: 2, ...before }, after: { result: "passed", seconds: 3 } } });
  const read = async before => series({ pulls: [pull(1)], attempts: listAttempts({ sessions: [], trials: [trial("t1", 1, 5, "b1", fix(before))] }) });
  const { changes: [row], summary } = await read(copy(40, 10, 13, "miss", "cold"));
  assert.equal(row.attempts.length, 1);
  assert.deepEqual(row.agent_sec.build, { known: 60, missing: 0 });
  assert.deepEqual(row.waiting_sec, { build_lock: { known: 30, missing: 0 }, session_slot: { known: 0, missing: 0 } });
  assert.deepEqual(row.agent_sec.start, { known: 24, missing: 0 });
  assert.deepEqual([summary.start_sec.cached.count, summary.start_sec.other.count, summary.builds.warm, summary.builds.cold], [1, 1, 1, 1]);
  // Without the wait of one copy, its build time stays whole and the gap is visible.
  const { changes: [partly] } = await read({ ...copy(40, null, 13, "hit", null) });
  assert.deepEqual([partly.agent_sec.build, partly.waiting_sec.build_lock], [{ known: 70, missing: 0 }, { known: 20, missing: 1 }]);
  // A build that failed has no start that could be missing.
  const { changes: [broken] } = await read({ build_mode: "full_package", stage: "build", timings_sec: {}, queue_sec: { build_lock: null, session_slot: null }, cache: { image: null, build: null } });
  assert.deepEqual([broken.agent_sec.build, broken.agent_sec.start], [{ known: 30, missing: 1 }, { known: 11, missing: 0 }]);
});

test("a planned test checks no client, and a change without a started copy was not tried", async () => {
  const planned = { scenarios: [{ id: "S1", result: "not_run" }], timings_sec: {}, client: undefined, ran_on: undefined };
  const trials = [
    trial("t1", 1, 2, "b1", report("a", { ...planned, result: "error", stage: undefined, build_mode: null, package: null })), // No browser.
    trial("t2", 2, 3, "b2", report("b", { ...planned, result: "error", stage: "build" })),
    trial("t3", 3, 4, "b3", report("c", { ...planned, result: "uncovered", build_mode: null, package: null, scenarios: [] })),
    trial("t4", 4, 5, "b4", report("d", { ...planned, result: "error", stage: "tests", timings_sec: { start: 11 }, client: "web (Chromium)" })),
    trial("t5", 5, 6, "b5", report("e")),
    { ...trial("t6", 6, null, "b6"), sessions: ["ses_1"] }, // Killed after its copy had started.
  ];
  const { changes, summary } = await series({ pulls: [1, 2, 3, 4, 5, 6].map(number => pull(number)), attempts: listAttempts({ sessions: [], trials }) });
  assert.deepEqual(changes.map(({ clients }) => clients.checked.join()), ["", "", "", "", "web", ""]);
  assert.deepEqual(changes.map(({ results }) => Object.keys(results).join()), ["error", "error", "uncovered", "error", "passed", "unfinished"]);
  assert.equal(summary.tried, 3);
});

test("a trial that nobody asked for keeps its client, reason and result", async t => {
  const dir = tempDir(t);
  addCorrections({ changes: { 1: { rounds: 1, minutes: 4, minutes_kind: "measured", client: "phone", reason: "the phone was not tested", result: "failed" } } }, { dir });
  assert.throws(() => addCorrections({ changes: { 1: { result: "fine" } } }, { dir }), /wrong result/);
  const result = await series({ pulls: [pull(1)], tasks: [], corrections: readJournal(dir).corrections });
  const { requests, rounds_state, client, reason, result: outcome } = result.changes[0].human;
  assert.deepEqual([requests, rounds_state, client, reason, outcome], [[], "counted", "phone", "the phone was not tested", "failed"]);
  assert.match(formatSeries(result), /\| 1 \(4 min, phone, failed\) \|/);
});

test("an attempt goes to the pull request of its branch and repository, and a doubtful one to nobody", async () => {
  const shared = { sha: "c0ffee1234", at: at(0) };
  const pulls = [pull(1, { commits: [shared] }), pull(2, { commits: [shared, { sha: "beef567890", at: at(1) }] })];
  const own = (id, branch, head, repository) => ({ ...trial(id, 5, 6, branch, report(head)), repository });
  const trials = [own("t1", "b2", shared.sha, "O/R"), own("t2", null, shared.sha, "o/r"), own("t3", null, "beef567890"), own("t4", "b1", "x", "o/other")];
  const read = async corrections => {
    const { changes, attempts_outside } = await series({ pulls, attempts: listAttempts({ sessions: [], trials, corrections }) });
    return [changes.map(({ attempts }) => attempts.map(({ id }) => id).join()), attempts_outside.map(({ id, reason }) => `${id} ${reason}`)];
  };
  const [assigned, outside] = await read();
  assert.deepEqual(assigned, ["", "t1,t3"]);
  assert.deepEqual(outside, ["t2 fits #1 and #2, so a correction has to name one", "t4 ran in o/other"]);
  assert.deepEqual((await read({ attempts: { t2: { pull: 1 } } }))[0], ["t2", "t1,t3"]);
});

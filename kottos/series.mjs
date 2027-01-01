// SPDX-License-Identifier: MPL-2.0
// Joins the journal of trials.mjs with the pull requests on GitHub and, where Nostreka Tasks is in use, with the
// requests to a person, reviews and releases of their tasks. `null` always means "not measured", never zero.
import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { planCheck } from "./check.mjs";
import { addCorrections, importReports, importSessions, journalDir, readJournal, testSeconds } from "./trials.mjs";

const execFileAsync = promisify(execFile);
const HOURS = 3_600_000;
const time = value => value ? Date.parse(value) : NaN;
const round = value => Math.round(value * 100) / 100;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** The changed files that can change what the product does. */
export function productFiles(files) {
  const skipped = new Set(planCheck(files).areas.filter(({ coverage }) => coverage === "not_needed").flatMap(area => area.files));
  return files.filter(file => /^(client|web|tet|host|shared)\//.test(file) && !skipped.has(file));
}

const packageKey = (pkg, overlay) => pkg?.inputs_sha256 || pkg?.release_commit ? `${pkg.inputs_sha256 ?? pkg.release_commit}+${overlay ?? ""}` : null;
const near = (a, b, limit) => Math.abs(a - b) <= limit;

/** What one copy of a check cost. A check of a fix has two, the other one without the change. */
const copyCost = ({ build_mode = null, stage = null, ran_on = null, timings_sec = {}, queue_sec = {}, cache = {} }) =>
  ({ build_mode, stage, ran_on, timings_sec, queue_sec, cache: { image: cache.image ?? null, build: cache.build ?? null } });
/** The copies that a check at least began to prepare. A killed check leaves one that nobody measured. */
const copiesOf = report => report ? [report, report.change_test?.before].filter(copy => copy?.build_mode).map(copyCost) : [copyCost({})];
/** The tests that really ran, not only the planned ones. */
const ranTest = ({ scenarios = [], change_test = {} }) =>
  [...scenarios, ...["before", "after", "positive", "negative"].map(name => change_test[name])].some(test => test?.result && test.result !== "not_run");

/**
 * One entry for every attempt to test something. A check and the copies it opened are one attempt,
 * and a copy that somebody opened without check.mjs is one of its own.
 */
export function listAttempts({ trials, sessions, corrections = { attempts: {} } }) {
  const free = new Map(sessions.map(session => [session.id, session]));
  const take = ids => ids.flatMap(id => { const session = free.get(id); free.delete(id); return session ?? []; });
  const attempts = trials.map(trial => {
    const { report } = trial;
    const ids = new Set([...trial.sessions ?? [], report?.session_id, report?.change_test?.before?.session_id].filter(Boolean));
    return { trial, report, own: take([...ids]), ids, opened: ids.size > 0 };
  });
  // Older reports don't name their session. The package and the time do, or its duration when the file was copied later.
  for (const attempt of attempts) {
    const { trial, report } = attempt;
    if (attempt.ids.size || !report?.ran_on) continue;
    const { test_revision, release_commit, overlay_sha256 } = report.package ?? {};
    const same = session => (test_revision ? session.package?.test_revision === test_revision : release_commit && session.package?.release_commit === release_commit)
      && (!overlay_sha256 || !session.overlay_sha256 || session.overlay_files.join() === report.package.overlay_files.join());
    const candidates = [...free.values()].filter(same);
    // The copy without the change is another session.
    const { before: _, ...change_test } = report.change_test ?? {};
    const tests = testSeconds({ scenarios: report.scenarios, change_test }).reduce((a, b) => a + b, 0) * 1000;
    const byTime = candidates.filter(({ closed_at }) => near(time(closed_at), time(trial.finished_at), 60_000));
    const byLength = candidates.filter(({ ready_at, closed_at }) => near(time(closed_at) - time(ready_at), tests, 5_000));
    const [found] = byTime.length === 1 ? byTime : byLength.length === 1 ? byLength : [];
    if (found) {
      attempt.own = take([found.id]);
      // The session has the real time, the file maybe only that of a copy.
      attempt.trial = { ...trial, started_at: new Date(time(found.created_at) - (report.timings_sec?.build ?? 0) * 1000).toISOString(), finished_at: found.closed_at };
    }
    else attempt.doubtful = candidates.length > 0;
  }
  const result = attempts.map(({ trial, report, own, opened, doubtful }) => {
    const failed = report?.change_test?.before?.stage && report.stage === "finished" && report.change_test.before.stage !== "finished"
      ? report.change_test.before : report;
    const pkg = report?.package;
    const session = own.find(({ package: ran }) => pkg?.test_revision ? ran?.test_revision === pkg.test_revision : ran?.release_commit && ran.release_commit === pkg?.release_commit);
    const copies = copiesOf(report), tested = Boolean(report && ranTest(report));
    return {
      id: trial.id, kind: "check", repository: trial.repository ?? null, copy_started: opened || tested || copies.some(({ timings_sec }) => Number.isFinite(timings_sec.start)), started_at: trial.started_at, finished_at: trial.finished_at, computer: trial.computer ?? own[0]?.computer ?? null,
      branch: trial.branch ?? own[0]?.branch ?? null, head: trial.head_commit ?? report?.head_commit ?? null,
      // A test package is a commit with the uncommitted files too.
      // When the files changed during the check, only the package still says what was tested.
      revision: report?.freshness?.status === "stale" ? pkg?.test_revision ?? null : report?.uncommitted === false ? report.head_commit : trial.snapshot ?? pkg?.test_revision ?? null,
      result: report?.result ?? "unfinished", stage: failed?.stage ?? null, reason: (failed?.error ?? report?.error)?.split("\n")[0] ?? null,
      cleanup: report?.cleanup_result ?? null, coverage: report?.coverage ?? null, uncovered_areas: report?.uncovered_areas ?? [],
      build_mode: report?.build_mode ?? null, ran_on: report?.ran_on ?? null, client: tested ? report.client ?? "web (Chromium)" : null,
      scenarios: Object.fromEntries((report?.scenarios ?? []).map(({ id, result }) => [id, result])),
      change_test: report?.change_test?.result ?? "not_provided", test_sha256: report?.change_test?.sha256 ?? null,
      inputs: packageKey({ ...session?.package, ...pkg }, pkg?.overlay_sha256), copies,
      tests_sec: report ? round(testSeconds(report).reduce((a, b) => a + b, 0)) : null,
      sessions: own.map(({ id, outcome }) => ({ id, outcome })), ...(doubtful ? { possible_duplicate: true } : {}),
    };
  });
  for (const session of free.values()) {
    const pkg = session.package;
    result.push({
      id: session.id, kind: "session", repository: null, copy_started: Boolean(session.ready_at), started_at: session.created_at, finished_at: session.closed_at, computer: session.computer,
      branch: session.branch, head: pkg?.base_commit ?? null,
      revision: pkg?.test_revision ? pkg.changed_files.length ? pkg.test_revision : pkg.base_commit : null,
      result: { passed: "passed", failed: "failed", canceled: "interrupted" }[session.outcome] ?? "unknown", stage: null, reason: null, cleanup: null,
      coverage: null, uncovered_areas: [], build_mode: pkg?.test_revision ? "full_package" : session.overlay_sha256 ? "overlay" : "package",
      ran_on: session.host, client: null, scenarios: {}, change_test: "not_provided", test_sha256: null, inputs: packageKey(pkg, session.overlay_sha256),
      copies: [copyCost({ build_mode: pkg?.test_revision ? "full_package" : session.overlay_sha256 ? "overlay" : "package", ran_on: session.host })], tests_sec: null,
      host_start_sec: session.ready_at ? round((time(session.ready_at) - time(session.created_at)) / 1000) : null,
      open_sec: session.closed_at ? round((time(session.closed_at) - time(session.created_at)) / 1000) : null,
      sessions: [{ id: session.id, outcome: session.outcome }],
    });
  }
  for (const attempt of result) {
    for (const [name, value] of Object.entries(corrections.attempts[attempt.id] ?? {})) if (value !== null) attempt[name] = value;
    if (attempt.pull) delete attempt.possible_duplicate;
  }
  return result.sort((a, b) => time(a.started_at) - time(b.started_at) || a.id.localeCompare(b.id));
}

const isInfra = ({ cause, stage, reason }) => cause ? cause === "infra" : ["connection", "start"].includes(stage) || /No space left on device/i.test(reason ?? "");

/** Why each attempt of a change was repeated. Numbers of different kinds are never added up. */
export function countReruns(attempts) {
  const counts = { agent: 0, test_maintenance: 0, flake_candidates: 0, flake_confirmed: 0, infra: 0, after_interruption: 0, same_input: 0, same_failure: 0, unclear: 0, parallel: 0 };
  for (const [i, attempt] of attempts.entries()) {
    if (attempt.cause === "flake") counts.flake_confirmed++;
    const previous = attempts[i - 1];
    if (!previous) continue;
    if (time(attempt.started_at) < time(previous.finished_at)) { counts.parallel++; continue; }
    if (isInfra(previous)) counts.infra++;
    else if (["interrupted", "unfinished"].includes(previous.result) && attempt.inputs === previous.inputs) counts.after_interruption++;
    else if (!attempt.inputs || !previous.inputs) counts.unclear++;
    else if (attempt.inputs !== previous.inputs) counts.agent++;
    else if (attempt.test_sha256 && previous.test_sha256 && attempt.test_sha256 !== previous.test_sha256) counts.test_maintenance++;
    else if (previous.result === "passed") counts.same_input++;
    else if (previous.result === "failed" && attempt.result === "passed") { if (!previous.cause) counts.flake_candidates++; }
    else if (previous.result === "failed" && attempt.result === "failed") counts.same_failure++;
    else counts.unclear++;
  }
  return counts;
}

// The place where a person was asked to try something. The text itself is not kept.
const CLIENTS = { phone: /telefon|iphone|\bphone|android|mobil/i, computer: /komputer|\bdesktop|\bmac(os|book)?\b|\bcomputer/i, web: /\bweb|przeglądar|\bbrowser/i };
const clientsIn = ({ text, next }) => Object.keys(CLIENTS).filter(name => CLIENTS[name].test(`${text ?? ""} ${next ?? ""}`));

/** The clients of a delivery. A release tool names the computer where it installs, which is the client "computer" here. */
function deliveryClients({ places = [], destinations = [], publication } = {}) {
  const installed = new Set([...(publication?.required ?? []), ...destinations].filter(({ kind }) => kind === "installed").map(({ place }) => place));
  const client = place => installed.has(place) ? "computer" : place;
  const arrivals = new Map();
  for (const { place, at, version } of destinations.toSorted((a, b) => time(a.at) - time(b.at)))
    if (at && !arrivals.has(client(place))) arrivals.set(client(place), { at, version });
  return { clients: [...new Set(places.map(client))], arrivals };
}

/** Reads from the events of a Tasks project who was asked for what, what reviews found and what was released. */
export function readTasks(events, until = Infinity) {
  const tasks = new Map();
  for (const { issue_uid: uid, issue_short_id: ref, project_name: project, type, created_at: at, payload, event_id: id } of events) {
    if (!uid || time(at) > until) continue;
    if (!tasks.has(uid)) tasks.set(uid, { uid, ref: `${project}#${ref}`, pulls: new Map(), faults: new Map(), requests: [], returns: [], open: null });
    const task = tasks.get(uid);
    if (type === "issue.closed" && task.open) {
      Object.assign(task.open, { result: "accepted", answered_at: at });
      task.open = null;
    }
    const to = name => payload?.diff?.[name]?.to;
    for (const pull of to("nostreka.delivery")?.pulls ?? []) task.pulls.set(pull.url, { ...task.pulls.get(pull.url), ...pull });
    for (const url of Object.keys(to("nostreka.pulls") ?? {})) if (!task.pulls.has(url)) task.pulls.set(url, { url });
    for (const [url, review] of Object.entries(to("nostreka.reviews") ?? {})) {
      if (review?.verdict === "faults") task.faults.set(url, (task.faults.get(url) ?? new Set()).add(review.head));
    }
    const now = to("nostreka.now");
    if (!isObject(now) || !now.state) continue;
    const { state, reason, back } = now;
    const from = payload.diff["nostreka.now"].from;
    if (back && !(isObject(from) && from.back === back && from.state !== "check")) task.returns.push({ at, kind: back, clients: clientsIn(now) });
    const asks = state === "accept" ? "acceptance" : state === "decide" && reason === "hands" ? "hands" : null;
    if (asks) {
      if (!task.open) task.requests.push(task.open = { at, source: `nostreka://task/${uid}`, event: id, reason: asks, clients: clientsIn(now), result: "waiting", answered_at: null });
    } else if (task.open) {
      Object.assign(task.open, { result: back ? "returned" : state === "answered" ? "answered" : "withdrawn", answered_at: at });
      task.open = null;
    }
  }
  return [...tasks.values()].filter(({ pulls }) => pulls.size);
}

const sum = values => values.reduce((total, value) => total + value, 0);
/** A sum that says how many values are missing, so that nobody takes a part for the whole. */
const partial = values => {
  const known = values.filter(Number.isFinite);
  return { known: known.length ? round(sum(known)) : null, missing: values.length - known.length };
};

/** The seconds of one step in all copies that got that far. Older reports don't say how far they got. */
const stepTime = (copies, name) => partial(copies.filter(({ build_mode, stage, timings_sec }) => name in timings_sec || (name === "build"
  ? stage !== "package" && !["overlay", "package"].includes(build_mode)
  : !["package", "build", ...(name === "cleanup" ? ["start"] : [])].includes(stage)))
  // The wait for another build has its own sum. Where it was not measured, it is still in here.
  .map(({ timings_sec, queue_sec }) => name === "build" && Number.isFinite(timings_sec.build) ? Math.max(0, timings_sec.build - (queue_sec.build_lock ?? 0)) : timings_sec[name]));

/** The commit of a change that counts at `until`: the last one of its branch by then. */
const finalRevision = ({ head, commits, closed_at }, until) =>
  time(closed_at) <= until || !commits.length ? head : commits.findLast(({ at }) => time(at) <= until)?.sha ?? head;

/**
 * Builds the rows of a series. `pulls` are all pull requests from its start, `tasks` come from readTasks() or are null
 * when nobody read them, and `compare(revision, final)` lists the files that differ or gives null when it cannot tell.
 */
export async function buildSeries({ pulls, attempts, tasks = null, corrections = { changes: {} }, compare, since, until = Date.now(), limit = 20, observe = 72 }) {
  const ordered = pulls.filter(({ created_at }) => time(created_at) >= since && time(created_at) <= until)
    .sort((a, b) => time(a.created_at) - time(b.created_at) || a.number - b.number);
  const chosen = [], skipped = [];
  for (const pull of ordered) {
    if (chosen.length === limit) break;
    const product = productFiles(pull.files);
    if (product.length) chosen.push({ ...pull, product });
    else skipped.push({ number: pull.number, title: pull.title, reason: "changes no product file in client/, web/, tet/, host/ or shared/" });
  }

  // Every attempt belongs to one pull request at most. A branch name can come back after its pull request is closed.
  const assigned = new Map(chosen.map(({ number }) => [number, []])), others = [];
  for (const attempt of attempts) {
    if (time(attempt.started_at) > until) continue;
    const started = time(attempt.started_at);
    const elsewhere = ({ repository }) => attempt.repository && repository.toLowerCase() !== attempt.repository.toLowerCase();
    const same = attempt.pull ? ordered.filter(({ number }) => number === attempt.pull) : ordered.filter(pull => !elsewhere(pull));
    const isOpen = ({ closed_at }) => attempt.pull || !closed_at || time(closed_at) >= started;
    const onBranch = attempt.pull ? same : same.filter(({ branch }) => attempt.branch && attempt.branch === branch);
    // Pull requests that build on each other share commits, so only the branch can tell them apart.
    const onCommit = same.filter(({ commits }) => commits.some(({ sha }) => sha === attempt.head
      || (/^[0-9a-f]{7,40}$/.test(attempt.branch ?? "") && sha.startsWith(attempt.branch))));
    const branchPull = onBranch.find(isOpen), fitting = branchPull ? [branchPull] : onCommit.filter(isOpen);
    const pull = fitting.length === 1 ? fitting[0] : null;
    const closed = onBranch[0] ?? onCommit[0];
    if (pull && assigned.has(pull.number)) assigned.get(pull.number).push(attempt);
    else if (started >= since || fitting.length > 1) others.push({ id: attempt.id, kind: attempt.kind, started_at: attempt.started_at, branch: attempt.branch, result: attempt.result,
      reason: pull ? `#${pull.number} is not in the series` : fitting.length ? `fits ${fitting.map(({ number }) => `#${number}`).join(" and ")}, so a correction has to name one`
        : closed ? `#${closed.number} was closed before` : ordered.length && ordered.every(elsewhere) ? `ran in ${attempt.repository}` : "no pull request in this period" });
  }

  const urls = new Map(ordered.map(({ url, number, created_at }) => [url, { number, created_at }]));
  /** A task can have several pull requests. What happened on it counts once, for the last one opened by then. */
  const belongs = (task, at, number) => [...task.pulls.keys()].flatMap(url => urls.get(url) ?? [])
    .filter(({ created_at }) => time(created_at) <= time(at)).sort((a, b) => time(a.created_at) - time(b.created_at)).at(-1)?.number === number;

  const rows = [];
  for (const [index, pull] of chosen.entries()) {
    const { number, url, title, branch, product, created_at, merged_at, closed_at } = pull;
    const mine = assigned.get(number).filter(({ possible_duplicate }) => !possible_duplicate);
    const final = finalRevision(pull, until);
    for (const attempt of mine) {
      attempt.revision_state = "none";
      if (attempt.revision === final) attempt.revision_state = "exact";
      else if (attempt.revision) {
        const files = await compare(attempt.revision, final);
        if (files) attempt.revision_state = !productFiles(files).length ? "exact" : files.some(file => product.includes(file)) ? "older" : "equivalent";
      }
    }
    const onFinal = ({ revision_state }) => ["exact", "equivalent"].includes(revision_state);
    const tests = mine.filter(({ change_test }) => !["not_provided", "not_run"].includes(change_test));
    const tested = tests.findLast(onFinal) ?? tests.at(-1);
    const last = mine.at(-1);
    const verified = tested?.change_test === "verified" && onFinal(tested);
    const own = tasks?.filter(task => task.pulls.has(url)) ?? [];
    const delivery = own.map(task => task.pulls.get(url)).find(({ releasedAt }) => releasedAt) ?? own[0]?.pulls.get(url);
    const { clients, arrivals } = deliveryClients(delivery);
    const releases = delivery?.releasedAt && time(delivery.releasedAt) <= until ? clients.map(client => {
      const { at = delivery.releasedAt, version = delivery.version ?? null } = arrivals.get(client) ?? {};
      return { client, version, at, observed_until: new Date(time(at) + observe * HOURS).toISOString() };
    }) : [];
    const pick = name => own.flatMap(task => task[name].filter(({ at }) => belongs(task, at, number)));
    const requests = pick("requests"), returns = pick("returns");
    const fix = corrections.changes[number] ?? {};

    const signals = [
      ...returns.filter(({ kind, at }) => kind === "regression" && time(at) >= time(merged_at)).map(({ at, clients }) => ({ at, clients, kind: "returned as a regression" })),
      ...pulls.filter(later => later.number !== number && time(later.merged_at) <= until && new RegExp(`\\bReverts (${pull.repository})?#${number}\\b`).test(later.body ?? ""))
        .map(later => ({ at: later.merged_at, clients: [], kind: `reverted by #${later.number}` })),
    ].map(signal => {
      const named = releases.filter(({ client }) => signal.clients.includes(client));
      const late = (named.length ? named : releases).some(({ at, observed_until }) => time(signal.at) >= time(at) && time(signal.at) <= time(observed_until));
      return { ...signal, late };
    });
    const observed = releases.length > 0 && releases.every(({ observed_until }) => time(observed_until) <= until);
    const late = fix.late_defects ?? (observed ? signals.filter(signal => signal.late).length : null);
    // A defect found before the release is not late, but the tests may have missed it as well.
    const open = signals.some(({ at }) => !releases.length || releases.some(({ observed_until }) => time(at) <= time(observed_until)));
    const rounds = fix.rounds ?? null;
    const human = {
      requests: requests.map(({ event: _, ...request }) => request),
      // Nobody asking is not the same as a person saying that they tried nothing.
      rounds_state: rounds === 0 ? "confirmed_zero" : rounds ? "counted" : !tasks || !own.length || requests.length ? "unknown" : "no_request",
      rounds,
      time: rounds === 0 ? { minutes: 0, kind: "measured", source: fix.source ?? null }
        : { minutes: fix.minutes ?? null, kind: fix.minutes == null ? "unknown" : fix.minutes_kind, source: fix.source ?? null },
      client: fix.client ?? null, reason: fix.reason ?? null, result: fix.result ?? null,
      why_not_needed: rounds ? null : fix.why_not_needed ?? (verified ? "change_test" : null),
      maintenance_minutes: fix.maintenance_human_min ?? null,
    };
    const checks = mine.filter(({ kind }) => kind === "check");
    const copies = mine.flatMap(attempt => attempt.copies);
    rows.push({
      number: index + 1, pr: url, title, branch, tasks: own.map(({ ref, uid }) => ({ ref, uid })), created_at,
      state: time(merged_at) <= until ? "merged" : time(closed_at) <= until ? "rejected" : "open",
      final_revision: final,
      coverage: checks.findLast(({ coverage }) => coverage)?.coverage ?? null,
      last_attempt: last ? { id: last.id, result: last.result, revision_state: last.revision_state } : { id: null, result: "not_run", revision_state: "none" },
      change_test: tested ? { id: tested.id, result: tested.change_test, revision_state: tested.revision_state } : { id: null, result: "not_run", revision_state: "none" },
      attempts: mine,
      results: Object.fromEntries(["passed", "failed", "error", "interrupted", "unfinished", "unknown", "uncovered", "not_needed"]
        .map(result => [result, mine.filter(attempt => attempt.result === result).length]).filter(([, value]) => value)),
      clients: { affected: [...new Set([...clients, ...checks.flatMap(({ uncovered_areas }) => uncovered_areas.flatMap(area => ({ mobile: "phone", "desktop browser": "computer" })[area] ?? []))])].sort(),
        checked: mine.some(({ client }) => client) ? ["web"] : [] },
      agent_sec: { build: stepTime(copies, "build"), start: stepTime(copies, "start"), tests: partial(mine.filter(({ copy_started }) => copy_started).map(({ tests_sec }) => tests_sec)), cleanup: stepTime(copies, "cleanup"),
        open_sessions: partial(mine.filter(({ kind }) => kind === "session").map(({ open_sec }) => open_sec)) },
      waiting_sec: { build_lock: partial(copies.filter(({ build_mode }) => build_mode === "full_package").map(({ queue_sec }) => queue_sec.build_lock)),
        session_slot: partial(checks.flatMap(attempt => attempt.copies).filter(({ ran_on }) => ran_on).map(({ queue_sec }) => queue_sec.session_slot)) },
      maintenance_agent_minutes: fix.maintenance_agent_min ?? null,
      reruns: countReruns(mine.filter(({ result }) => !["uncovered", "not_needed"].includes(result))), human,
      fixes: { reviewed_with_faults: tasks && own.length ? new Set(own.flatMap(task => [...task.faults.get(url) ?? []])).size : null,
        returns: Object.fromEntries(Object.entries(Object.groupBy(returns, ({ kind }) => kind)).map(([kind, items]) => [kind, items.length])) },
      releases, late_defects: late, late_defect_signals: signals,
      escaped_regression: fix.escaped_regression ?? (late === 0 && !open ? 0 : null),
      note: fix.note ?? null,
    });
  }

  const zero = rows.filter(({ human }) => human.rounds_state === "confirmed_zero");
  const checkCopies = rows.flatMap(row => row.attempts).filter(({ kind }) => kind === "check").flatMap(({ copies }) => copies);
  const starts = checkCopies.filter(({ timings_sec }) => Number.isFinite(timings_sec.start));
  const stats = values => {
    const sorted = values.toSorted((a, b) => a - b), n = sorted.length;
    const middle = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
    return n ? { count: n, median: round(middle), p95: sorted[Math.ceil(0.95 * n) - 1], max: sorted[n - 1] } : { count: 0 };
  };
  return {
    version: 1, since: new Date(since).toISOString(), until: new Date(until).toISOString(), limit, complete: rows.length === limit,
    tasks_read: tasks !== null, changes: rows, skipped, attempts_outside: others,
    possible_duplicates: attempts.filter(({ possible_duplicate }) => possible_duplicate).map(({ id }) => id),
    summary: {
      tried: rows.filter(({ attempts: own }) => own.some(({ copy_started }) => copy_started)).length,
      change_test_on_final: rows.filter(({ change_test }) => change_test.result === "verified" && ["exact", "equivalent"].includes(change_test.revision_state)).length,
      without_manual_check: { confirmed: zero.filter(({ escaped_regression }) => escaped_regression === 0).length,
        regression_unknown: zero.filter(({ escaped_regression }) => escaped_regression === null).length,
        // Whatever is not known could still turn out to be zero.
        at_most: rows.filter(({ human, escaped_regression }) => human.rounds_state !== "counted" && !escaped_regression).length },
      human_minutes: partial(rows.map(({ human }) => human.time.kind === "measured" ? human.time.minutes : null)),
      human_minutes_upper_bound: partial(rows.filter(({ human }) => human.time.kind === "upper_bound").map(({ human }) => human.time.minutes)).known,
      human_maintenance_minutes: partial(rows.map(({ human }) => human.maintenance_minutes)),
      start_sec: { cached: stats(starts.filter(({ cache }) => cache.image === "hit").map(({ timings_sec }) => timings_sec.start)),
        other: stats(starts.filter(({ cache }) => cache.image !== "hit").map(({ timings_sec }) => timings_sec.start)),
        on_host: stats(rows.flatMap(row => row.attempts).map(({ host_start_sec }) => host_start_sec).filter(Number.isFinite)) },
      builds: Object.fromEntries(["reused", "warm", "cold", null].map(kind => [kind ?? "unknown",
        checkCopies.filter(({ build_mode, cache }) => build_mode === "full_package" && cache.build === kind).length])),
      reruns: Object.fromEntries(Object.keys(countReruns([])).map(name => [name, sum(rows.map(({ reruns }) => reruns[name]))])),
    },
  };
}

/** The series as a Markdown table with the gaps written out. */
export function formatSeries(series) {
  const part = ({ known, missing }) => known === null ? missing ? "not measured" : "none" : `${known}${missing ? ` (${missing} missing)` : ""}`;
  const { summary } = series;
  const starts = ({ count: n, median, p95, max }) => n ? `${n} starts, median ${median} s, p95 ${p95} s, max ${max} s` : "none";
  const cell = value => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
  const lines = [`# Trials of ${series.changes.length} changes`, "",
    `From ${series.since}, observed until ${series.until}.${series.complete ? "" : ` The series is not full yet (${series.changes.length} of ${series.limit}).`}`
      + `${series.tasks_read ? "" : " Tasks were not read, so requests, reviews and releases are unknown."}`, "",
    `- Tried: ${summary.tried} of ${series.changes.length}. Own test passed on the final revision: ${summary.change_test_on_final}.`,
    `- Without a manual check: ${summary.without_manual_check.confirmed} confirmed, ${summary.without_manual_check.regression_unknown} more with an unknown regression, at most ${summary.without_manual_check.at_most}.`,
    `- Minutes of a person: ${part(summary.human_minutes)}. Their maintenance: ${part(summary.human_maintenance_minutes)}.`,
    `- Start with the image in place: ${starts(summary.start_sec.cached)}. Other or unknown: ${starts(summary.start_sec.other)}. Measured on the host only: ${starts(summary.start_sec.on_host)}.`,
    `- Builds: ${Object.entries(summary.builds).map(([name, value]) => `${name} ${value}`).join(", ")}.`,
    `- Repeats: ${Object.entries(summary.reruns).map(([name, value]) => `${name} ${value}`).join(", ")}.`, "",
    "| No. | Change | State | Attempts | Last attempt | Own test | Manual rounds | Requests | Faults in review | Build / start / tests s | Waiting s | Late defects |",
    "|---:|---|---|---|---|---|---|---|---:|---|---|---|"];
  for (const row of series.changes) {
    const { human } = row;
    lines.push(`| ${[row.number, `[#${row.pr.split("/").at(-1)}](${row.pr}) ${row.tasks.map(({ ref }) => ref).join(", ")}`, row.state,
      Object.entries(row.results).map(([name, value]) => `${value} ${name}`).join(", ") || "none", `${row.last_attempt.result}, ${row.last_attempt.revision_state}`,
      `${row.change_test.result}, ${row.change_test.revision_state}`,
      { confirmed_zero: "0 confirmed", counted: `${human.rounds} (${[`${human.time.minutes ?? "?"} min`, human.client, human.result].filter(Boolean).join(", ")})`, no_request: "no request", unknown: "unknown" }[human.rounds_state],
      human.requests.map(({ reason, clients, result }) => `${reason}${clients.length ? ` (${clients.join(", ")})` : ""}: ${result}`).join("; ") || "none found",
      row.fixes.reviewed_with_faults ?? "unknown", `${part(row.agent_sec.build)} / ${part(row.agent_sec.start)} / ${part(row.agent_sec.tests)}`,
      part(row.waiting_sec.build_lock), row.late_defects ?? "not known yet"].map(cell).join(" | ")} |`);
  }
  const listed = (title, items) => items.length && lines.push("", `## ${title}`, "", ...items);
  listed("Skipped", series.skipped.map(({ number, title, reason }) => `- #${number} ${title}: ${reason}`));
  listed("Attempts outside the series", series.attempts_outside.map(({ id, branch, result, reason }) => `- \`${id}\` ${branch ?? "unknown branch"}, ${result}: ${reason}`));
  listed("Reports not counted, because one of several sessions may already be theirs", series.possible_duplicates.map(id => `- \`${id}\``));
  return lines.join("\n") + "\n";
}

const run = async (file, args) => (await execFileAsync(file, args, { maxBuffer: 512 * 1024 * 1024 })).stdout;

async function readPulls(repository, since) {
  const api = async path => JSON.parse(await run("gh", ["api", path]));
  const pages = async path => {
    const all = [];
    for (let page = 1; ; page++) {
      const items = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      all.push(...items);
      if (items.length < 100) return all;
    }
  };
  const found = [];
  for (let page = 1; ; page++) {
    const items = await api(`repos/${repository}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`);
    found.push(...items.filter(({ created_at }) => time(created_at) >= since));
    if (items.length < 100 || time(items.at(-1).created_at) < since) break;
  }
  const pulls = found.map(({ number, html_url, title, body, created_at, merged_at, closed_at, head }) =>
    ({ number, repository, url: html_url, title, body, created_at, merged_at, closed_at, branch: head.ref, head: head.sha }));
  const queue = [...pulls];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let pull; (pull = queue.pop());) {
      const [files, commits] = await Promise.all(["files", "commits"].map(part => pages(`repos/${repository}/pulls/${pull.number}/${part}`)));
      Object.assign(pull, { files: files.map(({ filename }) => filename), commits: commits.map(({ sha, commit }) => ({ sha, at: commit.committer.date })) });
    }
  }));
  return pulls;
}

async function readEvents(project) {
  // The history is long, but it is the only place that still knows when somebody was asked.
  const { projects } = JSON.parse(await run("ntsk", ["projects", "list", "--json"]));
  const found = projects.find(({ name }) => name === project);
  if (!found) throw new Error(`Tasks has no project ${project}.`);
  const events = [];
  for (let after = 0; ;) {
    const page = JSON.parse(await run("ntsk", ["events", "--project-id", String(found.id), "--limit", "1000", "--after", String(after), "--json"]));
    events.push(...page.events);
    if (!page.events.length || page.next_after_id === after) return events;
    after = page.next_after_id;
  }
}

function comparer(source) {
  const git = (...args) => run("git", ["-C", source, ...args]);
  const known = new Map();
  const has = sha => {
    if (!known.has(sha)) known.set(sha, git("cat-file", "-e", `${sha}^{commit}`).catch(() => git("fetch", "--quiet", "--no-tags", "origin", sha)).then(() => true, () => false));
    return known.get(sha);
  };
  return async (revision, final) => await has(revision) && await has(final)
    ? (await git("diff", "--name-only", "--no-renames", "-z", revision, final)).split("\0").filter(Boolean) : null;
}

const usage = `Usage:
  node kottos/series.mjs import [--host <ssh-destination> | --local] [--reports <dir>]...
  node kottos/series.mjs correct <file.json>
  node kottos/series.mjs report --since <UTC time> [--until <UTC time>] [--limit 20] [--repository owner/name] [--tasks <project>]... [--out <dir>]`;

async function main(args) {
  const { values, positionals: [command, file, ...rest] } = parseArgs({ args, allowPositionals: true, options: {
    host: { type: "string" }, local: { type: "boolean" }, reports: { type: "string", multiple: true }, since: { type: "string" }, until: { type: "string" },
    limit: { type: "string", default: "20" }, repository: { type: "string", default: "nostreka/nostreka" }, tasks: { type: "string", multiple: true }, out: { type: "string" },
  } });
  if (rest.length || (file && command !== "correct")) throw new Error(usage);
  if (command === "import" && (values.host || values.local || values.reports)) {
    const result = {};
    // Reports first, so that a trial never looks like a session without one.
    if (values.reports) result.reports = importReports(values.reports);
    if (values.host || values.local) result.sessions = await importSessions({ host: values.host ?? null });
    return console.log(JSON.stringify({ journal: journalDir(), ...result }));
  }
  if (command === "correct" && file) return addCorrections(JSON.parse(readFileSync(file, "utf8")));
  const since = time(values.since), until = values.until ? time(values.until) : Date.now(), limit = Number(values.limit);
  if (command !== "report" || Number.isNaN(since) || Number.isNaN(until) || !(Number.isInteger(limit) && limit > 0)) throw new Error(usage);
  const journal = readJournal();
  const [pulls, events] = await Promise.all([readPulls(values.repository, since), values.tasks ? Promise.all(values.tasks.map(readEvents)).then(lists => lists.flat()) : null]);
  const series = await buildSeries({ pulls, attempts: listAttempts(journal), tasks: events && readTasks(events, until), corrections: journal.corrections,
    compare: comparer(fileURLToPath(new URL("..", import.meta.url))), since, until, limit });
  const text = formatSeries(series);
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(resolve(values.out), "series.json"), JSON.stringify(series, null, 2) + "\n");
    writeFileSync(join(resolve(values.out), "series.md"), text);
  }
  console.log(text);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

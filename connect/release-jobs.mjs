// SPDX-License-Identifier: MPL-2.0
// Release jobs that the person's home may ask this computer for by name. The operator of this computer names them in
// userdata/secrets/release-jobs.json, together with the command that knows how. Only names, inputs and results leave here.
//
// `command run` gets { id, job, ...inputs } as JSON on standard input. `command show ID` prints what became of it as JSON
// with its `id`, `job`, `input` and `state`, and fails for an ID it doesn't know. The same ID never does finished work again, goes on after an
// interruption and is refused while it is at work.
import { execFile, spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { validPattern } from "../shared/delivery-patterns.mjs";
import { fail } from "../shared/seszat.mjs";

const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/, jobName = /^[a-z][a-z\d-]{0,63}$/, inputName = /^[a-z][A-Za-z\d_]{0,63}$/;
const states = ["done", "later", "held", "running"];
const simple = value => Number.isSafeInteger(value) || (typeof value === "string" && value.length <= 1000);
const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

export const validJob = name => typeof name === "string" && jobName.test(name);
export const validInputs = inputs => plain(inputs) && Object.keys(inputs).length <= 20 && Object.entries(inputs).every(([name, value]) =>
  inputName.test(name) && !["id", "job"].includes(name) && (simple(value) || (Array.isArray(value) && value.length <= 100 && value.every(simple))));

// When a job starts by itself: at these hours of this time zone. A `daily` one is done for the day once it has succeeded.
function validTime(row) {
  if (!plain(row) || !validJob(row.job) || !Array.isArray(row.hours) || !row.hours.length || !row.hours.every(hour => Number.isInteger(hour) && hour >= 0 && hour < 24)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: row.zone }); return typeof row.zone === "string"; } catch { return false; }
}

// Read each time, so a name taken off the list counts at once. A file that others can change allows nothing.
export function releaseJobs(home) {
  try {
    const file = join(home, "userdata/secrets/release-jobs.json"), info = lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022)) return { jobs: [] };
    const { command, jobs, pulls = [], timetable = [], schedule, project } = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(command) || !command.every(part => typeof part === "string") || !isAbsolute(command[0] ?? "") ||
        !Array.isArray(jobs) || !jobs.every(validJob) || !Array.isArray(pulls) || !pulls.every(validPattern) ||
        !Array.isArray(timetable) || !timetable.every(row => validTime(row) && jobs.includes(row.job))) return { jobs: [] };
    return { command, jobs: [...new Set(jobs)], ...(pulls.length && { pulls }), ...(timetable.length && { timetable }),
      ...(plain(schedule) && { schedule }), ...(typeof project === "string" && { project }) };
  } catch { return { jobs: [] }; }
}

// `settings` gives the command and the allowed names, and `patience` is how long a new request waits for an early refusal.
export function createReleaseJobs(db, settings, patience = 10_000) {
  db.exec("CREATE TABLE IF NOT EXISTS release_jobs (id TEXT PRIMARY KEY, request TEXT NOT NULL, refused INTEGER NOT NULL DEFAULT 0)");
  const sql = db.createTagStore();

  // The command keeps its own records, so an ID may belong to other work there. Its result is never taken for this one.
  async function show({ id, job, inputs }, { command }) {
    if (!command) return;
    let found;
    try {
      const { stdout } = await promisify(execFile)(command[0], [...command.slice(1), "show", id], { timeout: 30_000, maxBuffer: 1 << 20 });
      found = JSON.parse(stdout);
    } catch { return; }
    if (!states.includes(found?.state)) return;
    if (!isDeepStrictEqual([found.id, found.job, found.input], [id, job, inputs])) fail(409, "This request was already used for another job.");
    const { state, reason, result } = found;
    return { state, ...(typeof reason === "string" && { reason: reason.slice(0, 2500) }), ...(state === "done" && plain(result) && { result }) };
  }
  // "unconfirmed" means that nobody can say. Asking again with the same ID is safe then.
  const outcome = async (ask, config) => await show(ask, config) ??
    { state: sql.get`SELECT refused FROM release_jobs WHERE id=${ask.id}`?.refused ? "refused" : "unconfirmed" };

  // It outlives this process, because the channel that asked may close long before a release is out.
  const start = ({ command }, request) => new Promise(resolve => {
    const child = spawn(command[0], [...command.slice(1), "run"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(resolve, patience);
    child.once("error", () => { clearTimeout(timer); resolve(true); });
    child.once("exit", code => { clearTimeout(timer); resolve(code !== 0); });
    child.stdin.on("error", () => {});
    child.stdin.end(request);
    child.unref();
  });

  // `lookup` only says what became of an earlier request: null means that it never got here. `confirm` asks the home once
  // more whether the person still agrees, right before the job starts.
  return async ({ commandId: id, lookup, job, inputs, confirm }, signal) => {
    if (!uuid.test(id ?? "") || !validJob(job) || !validInputs(inputs)) fail(400, "Invalid release job.");
    const ask = { id, job, inputs }, config = settings(), request = JSON.stringify({ ...inputs, id, job });
    const sent = sql.get`SELECT request FROM release_jobs WHERE id=${id}`;
    if (sent && sent.request !== request) fail(409, "This request was already used for another job.");
    if (lookup) return sent ? outcome(ask, config) : null;
    if (!config.jobs.includes(job)) fail(403, "This computer doesn’t offer this job.");
    const before = await show(ask, config);
    if (sent && before?.state === "done") return before;
    if (await confirm?.() !== true) fail(403, "The person's consent could not be confirmed.");
    signal?.throwIfAborted();
    // The operator may have changed the list meanwhile. Nothing waits from here until the start.
    const current = settings();
    if (!current.jobs.includes(job) || !isDeepStrictEqual(current.command, config.command)) fail(403, "This computer doesn’t offer this job.");
    // Written before the job starts, so its answer can be read after a crash in between.
    sql.run`INSERT INTO release_jobs (id,request) VALUES (${id},${request}) ON CONFLICT (id) DO UPDATE SET refused=0`;
    const failed = await start(current, request);
    const known = await show(ask, current);
    if (known) return known;
    if (!failed) return { state: "unconfirmed" };
    if (db.isOpen) sql.run`UPDATE release_jobs SET refused=1 WHERE id=${id}`;
    return { state: "refused" };
  };
}

// What a home may know about it.
export function offered(home) {
  const { jobs, pulls, timetable, schedule, project } = releaseJobs(home);
  return { jobs, pulls, timetable, schedule, project };
}
export const localReleaseJobs = (db, home) => createReleaseJobs(db, () => releaseJobs(home));

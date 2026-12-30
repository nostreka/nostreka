// SPDX-License-Identifier: MPL-2.0
// Keeps a record of every run of check.mjs on this computer, also of one that was killed, and copies what
// Kottos knows about its sessions before it forgets them. series.mjs turns the records into a report.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { snapshot } from "./package.mjs";
import { onHost } from "./remote.mjs";

const exec = promisify(execFile);

export const journalDir = () => resolve(process.env.NOSTREKA_TRIALS
  || join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "nostreka-trials"));

const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const list = dir => existsSync(dir) ? readdirSync(dir).filter(name => !name.startsWith(".")).sort() : [];

// Checks run at the same time, so a reader must never see half a file.
function writeJson(file, value) {
  const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  renameSync(temp, file);
}

/** Records the start of a check. The record must never stop the check, so its errors are only shown. */
export async function startTrial({ source, host, dir = journalDir() }) {
  const started = new Date();
  const trial = { version: 1, id: `${started.toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`,
    computer: hostname(), started_at: started.toISOString(), finished_at: null, source: resolve(source),
    repository: null, branch: null, head_commit: null, snapshot: null, host: host ?? null, sessions: [] };
  const own = join(dir, "trials", trial.id);
  const attempt = run => {
    try { run(); } catch (error) { console.error(`The trial was not recorded: ${error.message}`); }
  };
  const git = async (...args) => (await exec("git", ["-C", source, ...args])).stdout.trim();
  // Before the slower steps, so that even an early kill leaves a trace.
  attempt(() => { mkdirSync(own, { recursive: true }); writeJson(join(own, "trial.json"), trial); });
  trial.branch = await git("symbolic-ref", "--short", "HEAD").catch(() => null);
  trial.head_commit = await git("rev-parse", "HEAD").catch(() => null);
  // Only the name. The address can hold a password.
  trial.repository = (await git("remote", "get-url", "origin").catch(() => "")).match(/([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1] ?? null;
  if (await git("status", "--porcelain").catch(() => "")) {
    // Names the uncommitted files, so that they can be compared with the final commit later.
    const temp = mkdtempSync(join(tmpdir(), "kottos-trial-"));
    try { trial.snapshot = (await snapshot(source, join(temp, "index"))).revision; } catch { /* Then the comparison stays unknown. */ }
    rmSync(temp, { recursive: true, force: true });
  }
  const write = () => attempt(() => writeJson(join(own, "trial.json"), trial));
  write();
  return {
    ...trial,
    addSession(id) { trial.sessions.push(id); write(); },
    finish() { trial.finished_at = new Date().toISOString(); return { ...trial }; },
    save(report) {
      attempt(() => {
        const { file, sha256 } = report.change_test ?? {};
        const kept = file && join(report.artifacts, `change-${basename(file)}`);
        if (sha256 && existsSync(kept)) copyFileSync(kept, join(own, basename(kept)));
        writeJson(join(own, "report.json"), report);
      });
      write();
    },
  };
}

// The line in the log of a session says what ran in it.
const IDENTITY = `for log; do grep -h -m1 '^{"origin"' "$log" || echo null; done`;

/** Saves the finished Nostreka sessions of a machine with Kottos, or of this one without `host`. Known ones stay as they are. */
export async function importSessions({ host = null, signal, dir = journalDir(), run }) {
  run ??= host ? (command, args) => onHost(host, command, args, { signal })
    : async (command, args) => (await exec("sh", ["-c", `${command} "$@"`, "sh", ...args], { signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const own = join(dir, "sessions");
  mkdirSync(own, { recursive: true });
  const { sessions } = JSON.parse(await run("kottos status --all --json", []));
  const fresh = sessions.filter(({ id, state, profile_name }) => profile_name === "nostreka"
    && ["closed", "expired", "failed"].includes(state) && /^\w+$/.test(id) && !existsSync(join(own, `${id}.json`)));
  if (!fresh.length) return { added: 0, known: list(own).length };
  const lines = (await run("sh -c", [IDENTITY, "sh", ...fresh.map(({ log_path }) => log_path)])).trim().split("\n");
  for (const [i, session] of fresh.entries()) {
    let instance = null;
    try { instance = JSON.parse(lines[i]); } catch { /* A cut line says nothing. */ }
    const { release, test_package: built, overlay } = instance ?? {};
    const [, branch, computer] = session.owner?.match(/^(.*) on (\S+)$/) ?? [];
    writeJson(join(own, `${session.id}.json`), {
      version: 1, id: session.id, host, branch: branch ?? null, computer: computer ?? null,
      created_at: session.created_at, ready_at: session.ready_at ?? null, closed_at: session.closed_at ?? null,
      state: session.state, outcome: session.outcome ?? null, kottos_version: session.kottos_version ?? null, image_id: session.image_id ?? null,
      package: built ? { test_revision: built.revision, base_commit: built.base_commit, changed_files: built.changed_files, inputs_sha256: built.inputs_sha256 }
        : release?.commit ? { release_build: release.build, release_commit: release.commit } : null,
      overlay_sha256: overlay?.sha256 ?? null, overlay_files: overlay?.changed_files ?? [],
      imported_at: new Date().toISOString(),
    });
  }
  return { added: fresh.length, known: list(own).length };
}

function* findReports(path, depth = 6) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat?.isFile()) { if (basename(path) === "report.json") yield path; return; }
  if (!stat || !depth) return;
  let entries = [];
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { /* Somebody else's directory. */ }
  for (const entry of entries) {
    if (entry.isDirectory() ? entry.name !== "node_modules" : entry.name === "report.json") yield* findReports(join(path, entry.name), depth - 1);
  }
}

/** All the time that a report knows about, in seconds. */
export const reportSeconds = report => [report, report.change_test?.before].filter(Boolean)
  .flatMap(copy => Object.values(copy.timings_sec ?? {})).concat(testSeconds(report)).reduce((sum, value) => sum + value, 0);

export const testSeconds = ({ scenarios = [], change_test = {} }) =>
  [...scenarios, ...["before", "after", "positive", "negative"].map(name => change_test[name] ?? {})].flatMap(({ seconds }) => seconds ?? []);

/** Saves reports of checks that ran before this journal or on another computer. The same report counts once, wherever its copies are. */
export function importReports(paths, { dir = journalDir() } = {}) {
  let added = 0, known = 0;
  for (const file of paths.flatMap(path => [...findReports(resolve(path))])) {
    let report;
    const bytes = readFileSync(file);
    try { report = JSON.parse(bytes); } catch { continue; }
    if (report?.version !== 1 || !("coverage" in report) || !("build_mode" in report)) continue; // Another tool wrote it.
    const id = report.trial?.id ?? `report-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;
    if (!/^[\w-]+$/.test(id)) continue;
    const own = join(dir, "trials", id);
    const finished = statSync(file).mtime;
    const exists = existsSync(join(own, "report.json"));
    if (exists) {
      known++;
      // The oldest copy is the closest to the run.
      const trial = readJson(join(own, "trial.json"));
      if (trial.time_source !== "file" || finished >= new Date(trial.finished_at)) continue;
    } else {
      added++;
    }
    mkdirSync(own, { recursive: true });
    writeJson(join(own, "trial.json"), report.trial ?? { version: 1, id, computer: null, repository: null, branch: null, snapshot: null,
      source: report.source ?? null, head_commit: report.head_commit ?? null, host: report.ran_on ?? null,
      sessions: [report.change_test?.before?.session_id, report.session_id].filter(Boolean),
      // An old report has no time of its own, and a copy of the file has a later one.
      time_source: "file", started_at: new Date(finished - reportSeconds(report) * 1000).toISOString(), finished_at: finished.toISOString() });
    if (!exists) writeJson(join(own, "report.json"), report);
  }
  return { added, known };
}

const count = value => Number.isInteger(value) && value >= 0;
const amount = value => Number.isFinite(value) && value >= 0;
const oneOf = (...values) => value => values.includes(value);
const text = value => typeof value === "string";
const CHANGE = { rounds: count, minutes: amount, minutes_kind: oneOf("measured", "upper_bound"), client: text, reason: text, result: oneOf("passed", "failed"), source: text, note: text,
  why_not_needed: oneOf("change_test", "other_evidence", "nobody_checked"), late_defects: count, escaped_regression: count,
  maintenance_human_min: amount, maintenance_agent_min: amount };
export const CAUSES = ["product", "test", "flake", "infra"];
const ATTEMPT = { cause: oneOf(...CAUSES), pull: value => count(value) && value > 0, note: text };

/** Adds what a person or an investigation found out later, for any number of changes at once. `null` takes a value back. */
export function addCorrections(corrections, { dir = journalDir() } = {}) {
  const { changes = {}, attempts = {}, ...rest } = corrections;
  const problems = Object.keys(rest).map(key => `unknown ${key}`);
  for (const [entries, fields, key] of [[changes, CHANGE, /^\d+$/], [attempts, ATTEMPT, /^[\w-]+$/]]) {
    for (const [id, values] of Object.entries(entries)) {
      if (!key.test(id)) problems.push(`${id} is no ${fields === CHANGE ? "pull request number" : "attempt"}`);
      for (const [name, value] of Object.entries(values)) {
        if (!Object.hasOwn(fields, name)) problems.push(`${id}: unknown ${name}`);
        else if (value !== null && !fields[name](value)) problems.push(`${id}: wrong ${name}`);
      }
      if (values.minutes != null && !values.minutes_kind) problems.push(`${id}: minutes need minutes_kind`);
    }
  }
  if (problems.length) throw new Error(`Nothing was saved. ${problems.join(". ")}.`);
  mkdirSync(join(dir, "corrections"), { recursive: true });
  const at = new Date().toISOString();
  writeJson(join(dir, "corrections", `${at.replace(/\D/g, "")}-${randomBytes(2).toString("hex")}.json`), { version: 1, at, changes, attempts });
}

/** Everything in the journal. Later corrections win, field by field. */
export function readJournal(dir = journalDir()) {
  const corrections = { changes: {}, attempts: {} };
  for (const name of list(join(dir, "corrections"))) {
    const entry = readJson(join(dir, "corrections", name));
    for (const part of ["changes", "attempts"]) {
      for (const [id, values] of Object.entries(entry[part])) corrections[part][id] = { ...corrections[part][id], ...values };
    }
  }
  return {
    trials: list(join(dir, "trials")).filter(id => existsSync(join(dir, "trials", id, "trial.json"))).map(id => {
      const report = join(dir, "trials", id, "report.json");
      return { ...readJson(join(dir, "trials", id, "trial.json")), report: existsSync(report) ? readJson(report) : null };
    }),
    sessions: list(join(dir, "sessions")).filter(name => name.endsWith(".json")).map(name => readJson(join(dir, "sessions", name))),
    corrections,
  };
}

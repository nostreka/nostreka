// SPDX-License-Identifier: MPL-2.0
// Checks a change before its pull request: chooses the scenarios for the changed files, runs them
// on the smallest package that contains the change and reports what stayed unverified.
// With --test it also runs the author's own test of the change (see change-test.mjs).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify, stripVTControlCharacters } from "node:util";
import { describeCase, judgeChange, loadChangeTest, runCase } from "./change-test.mjs";
import { openHostSession, runConversationSuite, startStandaloneNostreka } from "./conversation.mjs";
import { buildOnHost } from "./host-build.mjs";
import { inspectWorktreeChanges, isSupportedOverlayFile } from "./overlay.mjs";
import { buildTestPackage, readTestPackage } from "./package.mjs";
import { launchBrowser } from "./playwright.mjs";
import { prepareRelease, unpackRelease } from "./release.mjs";
import { importSessions, startTrial } from "./trials.mjs";

const execFileAsync = promisify(execFile);
const here = path => fileURLToPath(new URL(path, import.meta.url));

export const SCENARIO_NAMES = {
  s1: "a conversation and its history after a reload",
  s2: "stopping an answer and sending the next message",
  s3: "switching between Spaces",
  s4: "saving a document",
  s5: "the new task form on a narrow screen",
};
const ALL = Object.keys(SCENARIO_NAMES);

// The first matching rule wins. "partial": the scenarios exercise this area's basic flows, but
// do not verify the specific change. "none": no scenario reaches it.
// A file without a rule counts as "none", so new code never looks verified by accident.
const RULES = [
  { area: "agent rules and skills", coverage: "none", match: /^defaults\// },
  { area: "documentation, tests and release tools", coverage: "not_needed",
    match: /^(docs|test|updates|homebrew|arch|\.github)\/|^host\/tests\/|\.test\.m?js$|\.md$|^(LICENSE|TRADEMARK|NOTICE)|^\.git(ignore|attributes)$|^release\.sh$/ },
  { area: "test scenarios and their tools", coverage: "partial", scenarios: ALL, match: /^kottos\// },

  { area: "conversation", coverage: "partial", scenarios: ["s1", "s2"],
    match: /^client\/(transcript\.mjs|view\/(composer|conversation)\.jsx)$/ },
  { area: "conversation details", coverage: "partial", scenarios: ["s1", "s2"],
    match: /^client\/(t3\/|thread(-[a-z]+)?\.mjs$|view\/(composer|conversation|messages|message-fold|new-messages|markdown|rich-blocks|work|thread-status|thread-tabs)\.)|^tet\/(conversations|threads|thread-states)\.mjs$/ },
  { area: "Spaces", coverage: "partial", scenarios: ["s3"], match: /^client\/view\/(space-page|spaces)\.js$/ },
  { area: "Space documents", coverage: "partial", scenarios: ["s3", "s4"],
    match: /^client\/view\/(space-editor\.jsx|space-edit-session\.js|document\.jsx)$|^tet\/space-files\.mjs$/ },
  { area: "new task form", coverage: "partial", scenarios: ["s5"], match: /^client\/view\/task-create\.js$/ },
  { area: "Space details", coverage: "partial", scenarios: ["s3", "s4", "s5"],
    match: /^client\/view\/(space-(files|home|lines|links|path)|project|task-list|task-board|task-table|files|file-links|file-collection|document-links)\.(js|css)$|^client\/home\.mjs$|^shared\/spaces\.mjs$|^tet\/(kata|tasks|task-board|documents)\.mjs$/ },

  { area: "desktop browser", coverage: "none",
    match: /^(browser|patches)\/|^client\/view\/(index\.html|bridge\.js|file\.(html|js|css))$|^host\/macos\/|^seszat\/client\/|^(build|build-linux|build-macos|package|run)\.sh$|^(sources\.py|zen\.rev)$/ },
  { area: "web app shell", coverage: "partial", scenarios: ALL,
    match: /^client\/view\/(app|ui|controls|actions|content|panel|pages)\.|^client\/view\/view\.css$|^web\/|^overlay\/nostreka\/nostreka\.svg$|^overlay\/src\/zen\/(images\/tet-small\.svg|urlbar\/NostrekaTetAvatar\.sys\.mjs|tabs\/nostreka-tet\.css)$/ },
  { area: "desktop browser", coverage: "none", match: /^overlay\// },
  { area: "host, engine and packaging", coverage: "partial", scenarios: ALL,
    match: /^(host|seszat|tasks)\/|^client\/(package(-lock)?\.json|build-view\.js|(workspace|hosts|models|pages|routes|local-route)\.mjs)$|^shared\/(seszat|providers|transport|channel|control|remote|routes|parts|bridge)\.mjs$|^tet\/(main|service|model|assistant|tools)\.mjs$|^(build-seszat\.sh|ai-release\.mjs|Dockerfile(\.ai)?)$/ },
  { area: "Connect and pairing", coverage: "none", match: /^connect\// },
  { area: "other views of the web app", coverage: "none", match: /^client\/view\// },
  { area: "other services of Tet and the host", coverage: "none", match: /^(tet|shared|storage|client)\// },
];

// The phone calls these APIs or keeps adapted copies of these files (see AGENTS.md).
const MOBILE = /^(client|connect|shared|tet|web)\/[^/]+\.mjs$|^web\/page\/[^/]+\.js$|^client\/view\/(guidance-data|integration)\.js$|\/NostrekaConnect\.sys\.mjs$/;

/** Chooses scenarios for changed files. `uncovered` adds areas that only the author can know about. */
export function planCheck(files, { uncovered = [] } = {}) {
  const areas = new Map();
  const scenarios = new Set();
  let mobile = false;
  for (const file of files) {
    const { area, coverage, scenarios: own = [] } = RULES.find(({ match }) => match.test(file))
      ?? { area: "files without a rule in kottos/check.mjs", coverage: "none" };
    const key = `${area}\0${coverage}`;
    if (!areas.has(key)) areas.set(key, { area, coverage, scenarios: [], files: [] });
    const entry = areas.get(key);
    entry.files.push(file);
    entry.scenarios = ALL.filter(id => entry.scenarios.includes(id) || own.includes(id));
    for (const id of own) scenarios.add(id);
    if (coverage !== "not_needed" && MOBILE.test(file)) mobile = true;
  }
  const all = [...areas.values()];
  const missing = new Set(all.filter(({ coverage }) => coverage === "none").map(({ area }) => area));
  if (mobile) missing.add("mobile");
  for (const area of uncovered) missing.add(area);
  const relevant = all.filter(({ coverage }) => coverage !== "not_needed");
  const coverage = !relevant.length && !missing.size ? "not_needed"
    : !scenarios.size ? "uncovered"
    : "covered_partial";
  return { areas: all, scenarios: ALL.filter(id => scenarios.has(id)), coverage, uncovered_areas: [...missing] };
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// HEAD already identifies committed bytes. Include new files, modes and deletions, even a local
// edit that puts a file back to its contents at the merge base. Never follow a changed symlink.
function localDigest(source, files) {
  const entries = files.map(file => {
    // Git lists deleted children even when their old parent is now a link or a file.
    let path = source;
    const parts = file.split("/");
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return [file, "deleted"];
    }
    path = join(path, parts.at(-1));
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return [file, "deleted"];
    if (stat.isSymbolicLink()) return [file, "link", readlinkSync(path)];
    if (stat.isDirectory()) return [file, "directory"];
    if (!stat.isFile()) return [file, "special"];
    return [file, stat.mode & 0o111, sha256(readFileSync(path))];
  });
  return sha256(JSON.stringify(entries));
}

/** The files that differ from the point where the worktree left `base`, with uncommitted and new ones. */
export async function readChange(source, base, signal) {
  const git = async (...args) => (await execFileAsync("git", ["-C", source, ...args], { signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const list = text => text.split("\0").filter(Boolean);
  source = realpathSync((await git("rev-parse", "--show-toplevel")).trim());
  const start = (await git("merge-base", base, "HEAD").catch(error => {
    signal?.throwIfAborted();
    throw new Error(`Cannot compare with ${base}. Fetch it or choose another commit with --base. ${error.stderr ?? ""}`.trim());
  })).trim();
  const [head, tracked, added, status, local] = await Promise.all([
    git("rev-parse", "HEAD"),
    git("diff", "--name-only", "--no-renames", "-z", start),
    git("ls-files", "--others", "--exclude-standard", "-z"),
    git("status", "--porcelain"),
    git("diff", "--name-only", "--no-renames", "-z", "HEAD"),
  ]);
  return { source, base_commit: start, head_commit: head.trim(), uncommitted: status.trim() !== "",
    local_sha256: localDigest(source, [...new Set([...list(local), ...list(added)])].sort()),
    files: [...new Set([...list(tracked), ...list(added)])].sort() };
}

/** Compare an existing report without running its test or trusting the package revision as HEAD. */
export async function freshness(report, { source = report.source, base = report.base, test = report.change_test?.file } = {}) {
  if (!report.local_sha256 || !base) return { status: "unknown", reasons: ["missing source identity"] };
  if (report.freshness && report.freshness.status !== "current") return report.freshness;
  const reasons = [];
  try {
    const current = await readChange(source, base);
    for (const key of ["head_commit", "base_commit", "local_sha256"]) {
      if (current[key] !== report[key]) reasons.push(key);
    }
    if (test && (!existsSync(test) || sha256(readFileSync(test)) !== report.change_test?.sha256)) reasons.push("test_sha256");
  } catch (error) {
    return { status: "unknown", reasons: [...reasons, readable(error)] };
  }
  return { status: reasons.length ? "stale" : "current", reasons };
}

/** Picks the first package that shows the change: the release, an earlier test package, then a new one. */
async function choosePackage({ source, files, releaseDir, testPackage, signal }) {
  const release = join(releaseDir, "nostreka-ai");
  const productFiles = files.filter(file => !file.startsWith("kottos/"));
  const other = productFiles.filter(file => !isSupportedOverlayFile(file));
  let reason = `${other.slice(0, 3).join(", ")}${other.length > 3 ? ` and ${other.length - 3} more` : ""} cannot be replaced in a finished package`;
  if (!other.length) {
    try {
      if (!existsSync(release)) {
        await prepareRelease({ outDir: releaseDir, signal });
        await unpackRelease({ releaseDir, signal });
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.error(`The release is not available: ${error.message}`);
    }
    for (const [packageDir, name] of [[release, "the release"], [testPackage, "the earlier test package"]]) {
      if (!existsSync(packageDir)) continue;
      try {
        const expectedTestPackage = readTestPackage(packageDir);
        const releaseFile = join(packageDir, "release.json");
        const expectedRelease = !expectedTestPackage && existsSync(releaseFile) ? JSON.parse(readFileSync(releaseFile, "utf8")) : null;
        const { changedWebFiles, inputsDigest } = inspectWorktreeChanges(source, packageDir);
        if (!expectedTestPackage && !expectedRelease) throw new Error(`Missing release identity in ${packageDir}`);
        const identity = { packageDir, inputsDigest, expectedTestPackage, expectedRelease };
        // inputs.sha256 lacks some files of the web UI, so a changed product file always gets an overlay.
        return productFiles.length || changedWebFiles.length
          ? { variant: "overlay", ...identity, overlay: source, reason: `apart from the web UI, the worktree is the same as ${name}` }
          : { variant: "package", ...identity, reason: `the worktree is the same as ${name}` };
      } catch (error) {
        if (error.code !== "full_build_required") throw error;
      }
    }
    reason = "the worktree also differs from the finished packages outside the web UI, for example by newer commits of main";
  }
  return { variant: "full_package", packageDir: testPackage, reason };
}

const answers = origin => fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(5_000) }).then(({ ok }) => ok, () => false);
const readable = error => stripVTControlCharacters(String(error?.message ?? error)).trim().slice(0, 4000);
const seconds = since => Math.round((Date.now() - since) / 100) / 10;

/** Confirms the running copy matches the test package that was built or selected for this check. */
export function assertMatchingPackage(expected, actual, packageDir) {
  if (!expected) return;
  if (!actual) {
    throw new Error(`Expected test package ${expected.revision} (inputs ${expected.inputs_sha256}), but the running copy from ${packageDir} did not report a test package.`);
  }
  if (actual.revision !== expected.revision || actual.inputs_sha256 !== expected.inputs_sha256) {
    throw new Error(
      `Built test package ${expected.revision} (inputs ${expected.inputs_sha256}), `
      + `but the running copy used ${actual.revision} (inputs ${actual.inputs_sha256}). `
      + `Another check may have replaced ${packageDir}.`,
    );
  }
}

// The other machine cannot take the check. Anything else, such as a copy that does not start, is a result.
const HOST_UNAVAILABLE = new Set(["connection_failed", "remote_unavailable", "incompatible_protocol", "forwarding_refused", "busy", "build_unavailable", "ENOENT"]);

const defaults = {
  releaseDir: here(".release"), testPackage: here(".test/nostreka-ai"), openOnHost: openHostSession,
  buildPackage: buildTestPackage, buildThere: buildOnHost, startInstance: startStandaloneNostreka,
};

/**
 * Starts a clean copy with the sources of `source`, passes it to `use` and removes it again.
 * What it did goes to `record`. `use` returns whether everything passed on the copy.
 * `revision` names a commit to build here instead of the files in `source`, which then is its checkout.
 */
async function withCopy({ source, revision, repository = source, files, record, host, artifactsDir, signal,
  releaseDir, testPackage, openOnHost, buildPackage, buildThere, startInstance, onSession }, use) {
  let data, pkgTemp, instance, passed = false;
  record.timings_sec = {};
  // What was not measured stays null. Zero means that nobody had to wait.
  record.cache = { image: null, build: null };
  record.queue_sec = { build_lock: null, session_slot: null };
  record.stage = "package";
  try {
    let chosen = await choosePackage({ source, files, releaseDir, testPackage, signal });
    if (chosen.overlay && source !== repository) {
      // The base borrows the bundler. Git would not ignore this link, but it only reads the sources of a full build.
      const modules = join(repository, "client/node_modules");
      if (existsSync(modules)) symlinkSync(realpathSync(modules), join(source, "client/node_modules"));
      else chosen = { variant: "full_package", packageDir: testPackage, reason: "client/node_modules is not installed, so the web UI cannot be built alone" };
    }
    record.build_mode = chosen.variant;
    record.package = { reason: chosen.reason };
    let expectedTestPackage = chosen.expectedTestPackage ?? null;
    const unavailable = error => {
      if (signal?.aborted || !HOST_UNAVAILABLE.has(error.code)) throw error;
      record.host_unavailable = readable(error);
      record.host_unavailable_code = error.code;
      console.error(`Going on here instead. ${record.host_unavailable}`);
      // A machine that only lacks the tools for a build can still run the copy.
      if (error.code !== "build_unavailable") host = null;
    };
    const timed = async run => {
      record.stage = "build";
      const started = Date.now();
      const { build, reused: _, ...result } = await run();
      record.timings_sec.build = seconds(started);
      record.cache.build = build?.cache ?? null;
      record.queue_sec.build_lock = build?.lock_wait_sec ?? null;
      return result;
    };
    const buildHere = () => timed(() => buildPackage({ source: repository, revision, out: testPackage, signal }));
    let image = null;
    if (chosen.variant === "full_package") {
      console.error(`Building a full test package: ${chosen.reason}.`);
      if (host) {
        try {
          ({ image, ...expectedTestPackage } = await timed(() => buildThere({ host, source, signal })));
          record.built_on = host;
        } catch (error) {
          unavailable(error);
        }
      }
      if (!image) expectedTestPackage = await buildHere();
    }

    // What runs on the host was built from the same snapshot, so there is no package here.
    let runPackageDir = image ? null : chosen.packageDir;
    const keepPackage = async () => {
      if (!expectedTestPackage || !existsSync(chosen.packageDir)) return;
      assertMatchingPackage(expectedTestPackage, readTestPackage(chosen.packageDir), chosen.packageDir);
      pkgTemp = mkdtempSync(join(tmpdir(), "kottos-check-pkg-"));
      runPackageDir = join(pkgTemp, "nostreka-ai");
      await execFileAsync("cp", ["-a", "--reflink=auto", chosen.packageDir, runPackageDir], { signal });
      assertMatchingPackage(expectedTestPackage, readTestPackage(runPackageDir), chosen.packageDir);
      assertMatchingPackage(expectedTestPackage, readTestPackage(chosen.packageDir), chosen.packageDir);
    };
    if (!image) await keepPackage();

    data = mkdtempSync(join(tmpdir(), "kottos-check-"));
    record.stage = "start";
    let started = Date.now();
    if (host) {
      try {
        const opened = await openOnHost({ host, source, ...(image ? { image } : { packageDir: runPackageDir, overlay: chosen.overlay }), signal });
        record.session_id = opened.sessionId;
        onSession?.(opened.sessionId);
        record.cache.image = opened.imageSent ? "miss" : "hit";
        record.queue_sec.session_slot = 0; // Without a free place, Kottos refuses at once.
        record.ran_on = host;
        instance = { stop: async () => {
          record.client_result = passed ? "pass" : signal?.aborted ? "canceled" : "fail";
          const closed = await opened.close({ result: record.client_result });
          record.session_state = closed?.session?.state;
          if (record.session_state && !["closed", "expired"].includes(record.session_state)) {
            throw new Error(`Unexpected session state: ${record.session_state}`);
          }
        } };
        Object.assign(instance, await opened.readInstance(), { origin: opened.origin, remote: opened.remote, target: { host, session: opened.sessionId } });
      } catch (error) {
        if (instance) throw error;
        unavailable(error);
        if (image) {
          image = null;
          delete record.built_on;
          expectedTestPackage = await buildHere();
          runPackageDir = chosen.packageDir;
          await keepPackage();
          record.stage = "start";
          started = Date.now();
        }
      }
    }
    instance ??= await startInstance({ data, packageDir: runPackageDir, overlay: chosen.overlay, signal });
    record.client = "web (Chromium)";
    record.timings_sec.start = seconds(started);
    const { release, test_package: built, overlay } = instance;
    assertMatchingPackage(expectedTestPackage, built, runPackageDir);
    const assertUnchanged = () => {
      const expected = chosen.expectedRelease;
      if (expected && (built || expected.commit !== release.commit || expected.build !== release.build
        || sha256(readFileSync(join(runPackageDir, "inputs.sha256"))) !== chosen.inputsDigest)) {
        throw new Error("The running release differs from the one checked against the worktree.");
      }
      if (expectedTestPackage && runPackageDir && existsSync(runPackageDir))
        assertMatchingPackage(expectedTestPackage, readTestPackage(runPackageDir), runPackageDir);
    };
    assertUnchanged();
    Object.assign(record.package, built
      ? { test_revision: built.revision, base_commit: built.base_commit, inputs_sha256: built.inputs_sha256 }
      : { release_build: release.build, release_commit: release.commit, inputs_sha256: chosen.inputsDigest },
      overlay && { overlay_sha256: overlay.sha256, overlay_files: overlay.changed_files, unverified_files: overlay.unverified_files });

    record.stage = "tests";
    /** Runs one step and returns its result. A failure doesn't hide the other steps. */
    const step = async (name, run, resultOf = () => "failed") => {
      signal?.throwIfAborted();
      const began = Date.now();
      const outcome = { result: "passed" };
      try {
        await run();
      } catch (error) {
        // A lost connection says nothing about the change.
        if (instance.target && !signal?.aborted && !(await answers(instance.origin))) {
          record.stage = "connection";
          throw new Error(`The copy on ${host} stopped answering during ${name}, so the check is unfinished. ${readable(error)}`);
        }
        outcome.result = signal?.aborted ? "interrupted" : resultOf(error);
        outcome.error = readable(error);
      }
      outcome.seconds = seconds(began);
      return outcome;
    };
    passed = await use({ instance, packageDir: runPackageDir ?? undefined, step });
    signal?.throwIfAborted();
    assertUnchanged();
    record.stage = "finished";
  } catch (error) {
    passed = false;
    throw error;
  } finally {
    const closing = Date.now();
    if (instance) record.cleanup_result = "failed";
    await instance?.stop().catch(error => {
      if (!instance.target) throw error;
      record.cleanup = `The copy on ${host} was not closed. Kottos removes it when its time is up. ${readable(error)}`;
    });
    if (data) rmSync(data, { recursive: true, force: true });
    if (pkgTemp) rmSync(pkgTemp, { recursive: true, force: true });
    if (instance && !record.cleanup) record.cleanup_result = "completed";
    if (instance) record.timings_sec.cleanup = seconds(closing);
  }
}

/** Checks out the commit without the change next to the worktree and removes it again. */
async function withBase({ source, base_commit: commit }, use) {
  const temp = mkdtempSync(join(tmpdir(), "kottos-check-base-"));
  const dir = join(temp, "source");
  const git = (...args) => execFileAsync("git", ["-C", source, ...args], { maxBuffer: 64 * 1024 * 1024 });
  try {
    await git("worktree", "add", "--quiet", "--detach", dir, commit);
    return await use(dir);
  } finally {
    await git("worktree", "remove", "--force", dir).catch(() => {});
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Runs the whole check. It always returns a report, also after an error or an interruption. */
export async function checkChange({ source, base = "origin/main", artifactsDir, uncovered, test: testFile, signal,
  verifyBrowser = async () => (await launchBrowser({ handleSignals: false })).close(), ...options }) {
  const environment = { ...defaults, ...options, artifactsDir, signal };
  const change_test = testFile ? { result: "not_run", file: resolve(testFile) } : { result: "not_provided" };
  let change;
  try {
    change = await readChange(source, base, signal);
  } catch (error) {
    // Without the changed files nothing can be said about coverage.
    return { version: 1, result: signal?.aborted ? "interrupted" : "error", error: readable(signal?.aborted ? signal.reason : error),
      coverage: null, uncovered_areas: [], source: resolve(source), base, build_mode: null, package: null, areas: [], change_test, scenarios: [],
      timings_sec: {}, artifacts: artifactsDir };
  }
  const plan = planCheck(change.files, { uncovered });
  const { files, ...revision } = change;
  const report = {
    version: 1, base, result: null, coverage: plan.coverage, uncovered_areas: plan.uncovered_areas, ...revision,
    build_mode: null, package: null, areas: plan.areas, change_test,
    never_checked: ["desktop browser window", "native mobile app", "real models", "CI tests"],
    scenarios: plan.scenarios.map(id => ({ id: id.toUpperCase(), checks: SCENARIO_NAMES[id], result: "not_run" })),
    timings_sec: {}, artifacts: artifactsDir,
  };
  if (!plan.scenarios.length && !testFile) {
    report.result = plan.coverage;
    report.freshness = await freshness(report);
    return report;
  }

  try {
    const test = testFile && await loadChangeTest(change_test, artifactsDir);
    // Finds a missing browser before a build that can take minutes.
    await verifyBrowser();
    const relevant = plan.areas.filter(({ coverage }) => coverage !== "not_needed").flatMap(area => area.files);
    const runTest = async (name, { instance, packageDir, step }) => {
      console.error(`Test of the change, ${describeCase(name)}`);
      const outcome = await step("the test of the change", () => runCase({ test, name, instance, packageDir, artifactsDir, signal }),
        // Only an assertion speaks about the change. Anything else means that the test did not get that far.
        error => error?.code === "ERR_ASSERTION" ? "failed" : "error");
      Object.assign(change_test[name], outcome);
      return outcome.result === "passed";
    };

    await withCopy({ ...environment, source: change.source, files: relevant, record: report }, async copy => {
      let passed = true;
      // Before the scenarios, so that it finds the same clean copy as the run without the change.
      for (const name of test ? test.kind === "fix" ? ["after"] : ["positive", "negative"] : []) {
        passed = await runTest(name, copy) && passed;
      }
      // One after another, because they share the settings of the model provider.
      for (const scenario of report.scenarios) {
        console.error(`${scenario.id}: ${scenario.checks}`);
        Object.assign(scenario, await copy.step(scenario.id, () => runConversationSuite({ scenarios: [scenario.id],
          ...(copy.instance.target ?? { origin: copy.instance.origin, data: copy.instance.data }), packageDir: copy.packageDir, artifactsDir, signal })));
        passed &&= scenario.result === "passed";
      }
      return passed;
    });

    // While the change fails its own test, a comparison would only cost time.
    if (test?.kind === "fix" && change_test.after.result === "passed") {
      await withBase(change, dir => withCopy({ ...environment, source: dir, repository: change.source, revision: change.base_commit,
        files: relevant, record: change_test.before }, copy => runTest("before", copy)));
    }
    if (test) change_test.result = judgeChange(change_test);
    report.result = change_test.result === "error" ? "error"
      : report.scenarios.every(({ result }) => result === "passed") && ["verified", "not_provided"].includes(change_test.result) ? "passed" : "failed";
  } catch (error) {
    report.result = signal?.aborted ? "interrupted" : "error";
    report.error = readable(signal?.aborted ? signal.reason : error);
    if (change_test.kind) change_test.result = judgeChange(change_test);
  }
  report.freshness = await freshness(report);
  return report;
}

const RESULTS = {
  passed: "Everything that ran passed.",
  failed: "A scenario failed or the test of the change did not confirm it.",
  error: "The check could not finish.",
  interrupted: "The check was interrupted.",
  uncovered: "Nothing was run. No scenario covers this change.",
  not_needed: "Nothing was run. The change does not touch the product.",
};
const COVERAGE = {
  covered_partial: "the scenarios check basic flows only",
  uncovered: "no scenario covers the change",
  not_needed: "nothing to cover",
};

const CHANGE = {
  verified: { fix: "The same test failed without the change and passes with it.", feature: "The positive and the negative case passed." },
  failed: "The test of the change failed with the change.",
  not_reproduced: "The test also passes without the change, so it proves nothing about it.",
  error: "The test broke off before it could tell, so it says nothing about the change.",
  interrupted: "The test was interrupted.",
  not_run: "The test did not run to the end.",
  not_provided: "No test of the change was given (`--test`).",
};

function copyDetails(copy) {
  const lines = [];
  const pkg = copy.package;
  if (pkg?.test_revision) lines.push(`- Package commit: \`${pkg.test_revision}\`${pkg.base_commit ? ` (parent \`${pkg.base_commit}\`)` : ""}`);
  if (pkg?.inputs_sha256) lines.push(`- Package inputs SHA-256: \`${pkg.inputs_sha256}\``);
  if (pkg?.overlay_sha256) lines.push(`- Overlay SHA-256: \`${pkg.overlay_sha256}\``);
  if (copy.client) lines.push(`- Client: ${copy.client}`);
  if (copy.session_id) lines.push(`- Session: \`${copy.session_id}\`. Client declaration (close): ${copy.client_result ?? "unknown"}.`);
  if (copy.cleanup_result) lines.push(`- Cleanup: ${copy.cleanup_result}`);
  return lines;
}

/** The report as Markdown for a pull request or a task. */
export function formatReport(report) {
  const short = commit => commit?.slice(0, 12);
  if (!report.coverage) return [`## Kottos check: ${report.result}`, "",
    `${RESULTS[report.result]} The changed files are unknown, so nothing was chosen, run or verified.`, "",
    `- Error: ${report.error}`, "", `Evidence: \`${report.artifacts}\``, ""].join("\n");
  const change = report.change_test ?? { result: "not_provided" };
  const { status, reasons } = report.freshness ?? { status: "unknown", reasons: ["older report"] };
  const verified = change.result === "verified" && status === "current";
  const unverified = verified || report.coverage === "not_needed" ? "" : "; the change itself was not verified";
  const lines = [`## Kottos check: ${report.result}${status === "current" ? "" : ` (freshness ${status})`}`, "",
    `${RESULTS[report.result]} Coverage: \`${report.coverage}\`, ${COVERAGE[report.coverage]}${unverified}.`, "",
    `- Evidence: **${status}**${reasons.length ? ` (${reasons.join(", ")})` : ""}. Change assertions: ${change.result}.`,
    `- Change: \`${report.base_commit}..${report.head_commit}\`${report.uncommitted ? " with uncommitted changes" : ""}`];
  if (report.local_sha256) lines.push(`- Local changes SHA-256: \`${report.local_sha256}\``);
  if (change.sha256) lines.push(`- Test SHA-256: \`${change.sha256}\``);
  lines.push(...copyDetails(report));
  if (report.package) {
    const { reason, release_build, release_commit, test_revision, overlay_sha256 } = report.package;
    const base = test_revision ? `test package \`${short(test_revision)}\`` : release_commit ? `release build ${release_build} (\`${short(release_commit)}\`)` : "not started";
    lines.push(`- Variant: \`${report.build_mode}\`, ${base}${overlay_sha256 ? `, web UI \`${short(overlay_sha256)}\`` : ""}. Reason: ${reason}.`);
  }
  const why = report.host_unavailable && ` ${report.host_unavailable.split("\n")[0]}`;
  if (report.ran_on) lines.push(`- Ran on: \`${report.ran_on}\``);
  else if (why) lines.push(`- Ran on: this computer, because the other one was unavailable.${why}`);
  if (report.built_on) lines.push(`- Built on: \`${report.built_on}\``);
  else if (report.ran_on && why) lines.push(`- Built on: this computer, because the other one cannot build.${why}`);
  if (report.cleanup) lines.push(`- Left behind: ${report.cleanup.split("\n")[0]}`);
  const times = Object.entries(report.timings_sec).map(([name, value]) => `${name} ${value} s`);
  if (times.length) lines.push(`- Time: ${times.join(", ")}`);
  if (report.error) lines.push(`- Error: ${report.error.split("\n")[0]}`);

  if (change.result !== "not_provided") {
    const why = CHANGE[change.result];
    lines.push("", `### The change itself: ${change.result}${status === "current" ? "" : ` (historical, freshness ${status})`}`, "", why[change.kind] ?? why, "");
    if (change.criterion) lines.push(`Criterion: ${change.criterion}`, "");
    if (change.kind) {
      lines.push("| Test | Result | Time |", "|---|---|---|");
      const cases = change.kind === "fix" ? ["before", "after"] : ["positive", "negative"];
      for (const name of cases) {
        const { result, seconds } = change[name];
        lines.push(`| ${describeCase(name)} | ${result} | ${seconds === undefined ? "" : `${seconds} s`} |`);
      }
      for (const name of cases) if (change[name].error) lines.push("", `${describeCase(name)}: ${change[name].error.split(/\s*\n\s*/).join(" ").slice(0, 400)}`);
      const { before } = change;
      if (before?.package) {
        const { test_revision, release_build, overlay_sha256 } = before.package;
        lines.push("", `Without the change: \`${short(report.base_commit)}\`, \`${before.build_mode}\`, ${test_revision ? `test package \`${short(test_revision)}\`` : release_build ? `release build ${release_build}` : "not started"}`
          + `${overlay_sha256 ? `, web UI \`${short(overlay_sha256)}\`` : ""}, ran on ${before.ran_on ? `\`${before.ran_on}\`` : "this computer"}.${before.cleanup ? ` ${before.cleanup.split("\n")[0]}` : ""}`);
        lines.push(...copyDetails(before));
      }
    }
  }

  if (report.scenarios.length) {
    lines.push("", "| Scenario | Result | Time |", "|---|---|---|");
    for (const { id, checks, result, seconds } of report.scenarios)
      lines.push(`| ${id}: ${checks} | ${result} | ${seconds === undefined ? "" : `${seconds} s`} |`);
    for (const { id, error } of report.scenarios) if (error) lines.push("", `${id}: ${error.split("\n")[0].replace(`${id}: `, "")}`);
  }

  const names = files => files.slice(0, 5).map(file => `\`${file}\``).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  const entries = [];
  if (status !== "current" && change.result === "verified") {
    entries.push("- The current change. Repeat the test against the latest inputs.");
  } else if (verified) {
    entries.push("- The change beyond its criterion. The test shows only what it asserts.");
  } else if (change.result !== "not_provided") {
    entries.push(`- The change itself: ${change.result}. Passed scenarios do not make up for it.`);
  } else if (report.scenarios.length) {
    entries.push(`- The change itself: ${report.scenarios.map(({ id }) => id).join(", ")} only check basic flows and do not verify that the changed behavior works.`);
  }
  entries.push(...report.areas.filter(({ coverage }) => coverage === "none").map(({ area, files }) => `- No scenario: ${area} (${names(files)})`));
  for (const area of report.uncovered_areas.filter(area => !report.areas.some(entry => entry.area === area && entry.coverage === "none")))
    entries.push(area === "mobile" ? "- No scenario: mobile. The phone may use this API or a copy of this code. Check `nostreka/mobile`." : `- No scenario: ${area}`);
  for (const { area, files, scenarios } of report.areas.filter(({ coverage }) => coverage === "partial"))
    entries.push(`- Only a part: ${area} (${names(files)}), reached by ${scenarios.map(id => id.toUpperCase()).join(", ")}`);
  const pending = report.scenarios.filter(({ result }) => result === "not_run" || result === "interrupted");
  if (pending.length) entries.push(`- Not finished: ${pending.map(({ id }) => id).join(", ")}`);
  if (report.package?.unverified_files?.length) entries.push(`- Not compared with the release: ${names(report.package.unverified_files)}`);
  if (report.coverage !== "not_needed" || change.result !== "not_provided") {
    entries.push("- Never checked here: the desktop browser window, the native mobile app, real models and the tests that CI runs.");
    lines.push("", "### Not verified", "", ...entries);
  }
  lines.push("", `Evidence: \`${report.artifacts}\``, "");
  return lines.join("\n");
}

const usage = "Usage: node kottos/check.mjs [--freshness <report.json>] [--base <commit>] [--source <worktree>] [--test <file>] [--artifacts <dir>] [--host <ssh-destination>] [--uncovered <area>]...";

async function main(args) {
  const { values } = parseArgs({ args, options: {
    freshness: { type: "string" },
    base: { type: "string" },
    source: { type: "string" },
    artifacts: { type: "string" },
    host: { type: "string" },
    test: { type: "string" },
    uncovered: { type: "string", multiple: true },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(usage);
  if (values.freshness) {
    const report = JSON.parse(readFileSync(values.freshness, "utf8"));
    const result = await freshness(report, { source: here(".."), ...values });
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "current" ? 0 : 1;
    return;
  }
  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  const artifactsDir = values.artifacts ? resolve(values.artifacts) : mkdtempSync(join(tmpdir(), "kottos-check-report-"));
  mkdirSync(artifactsDir, { recursive: true });
  const source = values.source ?? here("..");
  const trial = await startTrial({ source, host: values.host });
  const report = await checkChange({ ...values, source, artifactsDir, signal: stopping.signal, onSession: trial.addSession });
  report.trial = trial.finish();
  const text = formatReport(report);
  writeFileSync(join(artifactsDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(artifactsDir, "report.md"), text);
  console.log(text);
  trial.save(report);
  // Copies that somebody opened there by hand leave no report. Kottos forgets them after a few days.
  if (report.ran_on && !stopping.signal.aborted)
    await importSessions({ host: report.ran_on, signal: AbortSignal.timeout(20_000) })
      .catch(error => console.error(`The sessions of ${report.ran_on} were not saved: ${readable(error)}`));
  process.exitCode = report.freshness?.status !== "current" ? 1 : { passed: 0, not_needed: 0, uncovered: 2 }[report.result] ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

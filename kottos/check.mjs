// SPDX-License-Identifier: MPL-2.0
// Checks a change before its pull request: chooses the scenarios for the changed files, runs them
// on the smallest package that contains the change and reports what stayed unverified.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify, stripVTControlCharacters } from "node:util";
import { openHostSession, runConversationSuite, startStandaloneNostreka } from "./conversation.mjs";
import { buildOnHost } from "./host-build.mjs";
import { inspectWorktreeChanges, isSupportedOverlayFile } from "./overlay.mjs";
import { buildTestPackage, readTestPackage } from "./package.mjs";
import { launchBrowser } from "./playwright.mjs";
import { prepareRelease, unpackRelease } from "./release.mjs";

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

/** The files that differ from the point where the worktree left `base`, with uncommitted and new ones. */
export async function readChange(source, base, signal) {
  const git = async (...args) => (await execFileAsync("git", ["-C", source, ...args], { signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const list = text => text.split("\0").filter(Boolean);
  source = realpathSync((await git("rev-parse", "--show-toplevel")).trim());
  const start = (await git("merge-base", base, "HEAD").catch(error => {
    signal?.throwIfAborted();
    throw new Error(`Cannot compare with ${base}. Fetch it or choose another commit with --base. ${error.stderr ?? ""}`.trim());
  })).trim();
  const [head, tracked, added, status] = await Promise.all([
    git("rev-parse", "HEAD"),
    git("diff", "--name-only", "--no-renames", "-z", start),
    git("ls-files", "--others", "--exclude-standard", "-z"),
    git("status", "--porcelain"),
  ]);
  return { source, base_commit: start, head_commit: head.trim(), uncommitted: status.trim() !== "",
    files: [...new Set([...list(tracked), ...list(added)])].sort() };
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
        const { changedWebFiles } = inspectWorktreeChanges(source, packageDir);
        // inputs.sha256 lacks some files of the web UI, so a changed product file always gets an overlay.
        return productFiles.length || changedWebFiles.length
          ? { variant: "overlay", packageDir, overlay: source, expectedTestPackage, reason: `apart from the web UI, the worktree is the same as ${name}` }
          : { variant: "package", packageDir, expectedTestPackage, reason: `the worktree is the same as ${name}` };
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

/** Runs the whole check. It always returns a report, also after an error or an interruption. */
export async function checkChange({ source, base = "origin/main", artifactsDir, uncovered, signal, host, openOnHost = openHostSession,
  releaseDir = here(".release"), testPackage = here(".test/nostreka-ai"),
  buildPackage = buildTestPackage, buildThere = buildOnHost, startInstance = startStandaloneNostreka,
  verifyBrowser = async () => (await launchBrowser()).close() }) {
  let change;
  try {
    change = await readChange(source, base, signal);
  } catch (error) {
    // Without the changed files nothing can be said about coverage.
    return { version: 1, result: signal?.aborted ? "interrupted" : "error", error: readable(signal?.aborted ? signal.reason : error),
      coverage: null, uncovered_areas: [], source: resolve(source), base, build_mode: null, package: null, areas: [], scenarios: [],
      timings_sec: {}, artifacts: artifactsDir };
  }
  const plan = planCheck(change.files, { uncovered });
  const { files, ...revision } = change;
  const report = {
    version: 1, result: null, coverage: plan.coverage, uncovered_areas: plan.uncovered_areas, ...revision,
    build_mode: null, package: null, areas: plan.areas,
    scenarios: plan.scenarios.map(id => ({ id: id.toUpperCase(), checks: SCENARIO_NAMES[id], result: "not_run" })),
    timings_sec: {}, artifacts: artifactsDir,
  };
  if (!plan.scenarios.length) {
    report.result = plan.coverage;
    return report;
  }

  let data, pkgTemp, instance;
  try {
    // Finds a missing browser before a build that can take minutes.
    await verifyBrowser();
    const relevant = plan.areas.filter(({ coverage }) => coverage !== "not_needed").flatMap(area => area.files);
    const chosen = await choosePackage({ source: change.source, files: relevant, releaseDir, testPackage, signal });
    report.build_mode = chosen.variant;
    report.package = { reason: chosen.reason };
    let expectedTestPackage = chosen.expectedTestPackage ?? null;
    const unavailable = error => {
      if (signal?.aborted || !HOST_UNAVAILABLE.has(error.code)) throw error;
      report.host_unavailable = readable(error);
      console.error(`Going on here instead. ${report.host_unavailable}`);
      // A machine that only lacks the tools for a build can still run the copy.
      if (error.code !== "build_unavailable") host = null;
    };
    const timed = async run => {
      const started = Date.now();
      const result = await run();
      report.timings_sec.build = seconds(started);
      return result;
    };
    const buildHere = () => timed(() => buildPackage({ source: change.source, out: testPackage, signal }));
    let image = null;
    if (chosen.variant === "full_package") {
      console.error(`Building a full test package: ${chosen.reason}.`);
      if (host) {
        try {
          ({ image, ...expectedTestPackage } = await timed(() => buildThere({ host, source: change.source, signal })));
          report.built_on = host;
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
    let started = Date.now();
    if (host) {
      try {
        const opened = await openOnHost({ host, source: change.source, ...(image ? { image } : { packageDir: runPackageDir, overlay: chosen.overlay }), signal });
        instance = { stop: () => opened.close({ result: report.result === "passed" ? "pass" : "fail" }) };
        Object.assign(instance, await opened.readInstance(), { origin: opened.origin, target: { host, session: opened.sessionId } });
        report.ran_on = host;
      } catch (error) {
        if (instance) throw error;
        unavailable(error);
        if (image) {
          image = null;
          delete report.built_on;
          expectedTestPackage = await buildHere();
          runPackageDir = chosen.packageDir;
          await keepPackage();
          started = Date.now();
        }
      }
    }
    instance ??= await startInstance({ data, packageDir: runPackageDir, overlay: chosen.overlay, signal });
    report.timings_sec.start = seconds(started);
    const { release, test_package: built, overlay } = instance;
    assertMatchingPackage(expectedTestPackage, built, runPackageDir);
    if (expectedTestPackage && runPackageDir && existsSync(runPackageDir)) {
      assertMatchingPackage(expectedTestPackage, readTestPackage(runPackageDir), runPackageDir);
    }
    Object.assign(report.package, built ? { test_revision: built.revision } : { release_build: release.build, release_commit: release.commit },
      overlay && { overlay_sha256: overlay.sha256, overlay_files: overlay.changed_files, unverified_files: overlay.unverified_files });

    // One after another, because they share the settings of the model provider. A failure doesn't hide the others.
    for (const scenario of report.scenarios) {
      signal?.throwIfAborted();
      const began = Date.now();
      console.error(`${scenario.id}: ${scenario.checks}`);
      try {
        await runConversationSuite({ scenarios: [scenario.id], ...(instance.target ?? { origin: instance.origin, data: instance.data }),
          packageDir: runPackageDir ?? undefined, artifactsDir, signal });
        scenario.result = "passed";
      } catch (error) {
        // A lost connection says nothing about the change.
        if (instance.target && !signal?.aborted && !(await answers(instance.origin))) {
          throw new Error(`The copy on ${host} stopped answering during ${scenario.id}, so the check is unfinished. ${readable(error)}`);
        }
        scenario.result = signal?.aborted ? "interrupted" : "failed";
        scenario.error = readable(error);
      }
      scenario.seconds = seconds(began);
    }
    signal?.throwIfAborted();
    if (expectedTestPackage && runPackageDir && existsSync(runPackageDir)) {
      assertMatchingPackage(expectedTestPackage, readTestPackage(runPackageDir), runPackageDir);
    }
    report.result = report.scenarios.every(({ result }) => result === "passed") ? "passed" : "failed";
  } catch (error) {
    report.result = signal?.aborted ? "interrupted" : "error";
    report.error = readable(signal?.aborted ? signal.reason : error);
  } finally {
    await instance?.stop().catch(error => {
      if (!instance.target) throw error;
      report.cleanup = `The copy on ${host} was not closed. Kottos removes it when its time is up. ${readable(error)}`;
    });
    if (data) rmSync(data, { recursive: true, force: true });
    if (pkgTemp) rmSync(pkgTemp, { recursive: true, force: true });
  }
  return report;
}

const RESULTS = {
  passed: "Every chosen scenario passed.",
  failed: "At least one scenario failed.",
  error: "The check could not finish.",
  interrupted: "The check was interrupted.",
  uncovered: "Nothing was run. No scenario covers this change.",
  not_needed: "Nothing was run. The change does not touch the product.",
};
const COVERAGE = {
  covered_partial: "the scenarios check basic flows only; the change itself was not verified",
  uncovered: "no scenario covers the change",
  not_needed: "nothing to cover",
};

/** The report as Markdown for a pull request or a task. */
export function formatReport(report) {
  const short = commit => commit?.slice(0, 12);
  if (!report.coverage) return [`## Kottos check: ${report.result}`, "",
    `${RESULTS[report.result]} The changed files are unknown, so nothing was chosen, run or verified.`, "",
    `- Error: ${report.error}`, "", `Evidence: \`${report.artifacts}\``, ""].join("\n");
  const lines = [`## Kottos check: ${report.result}`, "",
    `${RESULTS[report.result]} Coverage: \`${report.coverage}\`, ${COVERAGE[report.coverage]}.`, "",
    `- Change: \`${short(report.base_commit)}..${short(report.head_commit)}\`${report.uncommitted ? " with uncommitted changes" : ""}`];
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

  if (report.scenarios.length) {
    lines.push("", "| Scenario | Result | Time |", "|---|---|---|");
    for (const { id, checks, result, seconds } of report.scenarios)
      lines.push(`| ${id}: ${checks} | ${result} | ${seconds === undefined ? "" : `${seconds} s`} |`);
    for (const { id, error } of report.scenarios) if (error) lines.push("", `${id}: ${error.split("\n")[0].replace(`${id}: `, "")}`);
  }

  const names = files => files.slice(0, 5).map(file => `\`${file}\``).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  const entries = [];
  if (report.scenarios.length) {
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
  if (report.coverage !== "not_needed") {
    entries.push("- Never checked here: the desktop browser window, the native mobile app, real models and the tests that CI runs.");
    lines.push("", "### Not verified", "", ...entries);
  }
  lines.push("", `Evidence: \`${report.artifacts}\``, "");
  return lines.join("\n");
}

const usage = "Usage: node kottos/check.mjs [--base <commit>] [--source <worktree>] [--artifacts <dir>] [--host <ssh-destination>] [--uncovered <area>]...";

async function main(args) {
  const { values } = parseArgs({ args, options: {
    base: { type: "string", default: "origin/main" },
    source: { type: "string", default: here("..") },
    artifacts: { type: "string" },
    host: { type: "string" },
    uncovered: { type: "string", multiple: true },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(usage);
  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  const artifactsDir = values.artifacts ? resolve(values.artifacts) : mkdtempSync(join(tmpdir(), "kottos-check-report-"));
  mkdirSync(artifactsDir, { recursive: true });
  const report = await checkChange({ ...values, artifactsDir, signal: stopping.signal });
  const text = formatReport(report);
  writeFileSync(join(artifactsDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(artifactsDir, "report.md"), text);
  console.log(text);
  process.exitCode = { passed: 0, not_needed: 0, uncovered: 2 }[report.result] ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

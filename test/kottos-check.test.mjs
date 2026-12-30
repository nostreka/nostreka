// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertMatchingPackage, checkChange, formatReport, freshness, planCheck, readChange } from "../kottos/check.mjs";
import { judgeChange } from "../kottos/change-test.mjs";
import { inspectWorktreeChanges } from "../kottos/overlay.mjs";
import { loadPlaywright, resolveChromiumExecutable } from "../kottos/playwright.mjs";
import { makeOverlayWorktree } from "./fixtures/kottos-worktree.mjs";

const packageDir = process.env.NOSTREKA_AI_PACKAGE;
// The command records its runs, but not those of a test.
process.env.NOSTREKA_TRIALS = mkdtempSync(join(tmpdir(), "kottos-n12-trials-"));
test.after(() => rmSync(process.env.NOSTREKA_TRIALS, { recursive: true, force: true }));
const skip = !packageDir ? "Set NOSTREKA_AI_PACKAGE to an unpacked package."
  : await loadPlaywright().then(({ chromium }) => !resolveChromiumExecutable(chromium) && "No Chromium browser found.", error => error.message);

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `kottos-n12-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });

function write(dir, file, text) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function repository(dir, files) {
  git(dir, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}

const summary = files => {
  const { coverage, scenarios, uncovered_areas } = planCheck(files);
  return { coverage, scenarios: scenarios.join(" "), uncovered: uncovered_areas.join(", ") };
};

test("the changed files choose the scenarios and the coverage", () => {
  assert.deepEqual(summary(["client/view/task-create.js", "test/space-page.test.mjs"]), { coverage: "covered_partial", scenarios: "s5", uncovered: "" });
  assert.deepEqual(summary(["client/view/document.jsx", "client/view/space-page.js"]), { coverage: "covered_partial", scenarios: "s3 s4", uncovered: "" });
  assert.deepEqual(summary(["client/view/conversation.jsx", "client/view/usage.js"]),
    { coverage: "covered_partial", scenarios: "s1 s2", uncovered: "other views of the web app" });
  assert.deepEqual(summary(["tet/space-files.mjs"]), { coverage: "covered_partial", scenarios: "s3 s4", uncovered: "mobile" });
  assert.deepEqual(summary(["client/view/view.css"]), { coverage: "covered_partial", scenarios: "s1 s2 s3 s4 s5", uncovered: "" });
  assert.deepEqual(summary(["connect/pair.mjs"]), { coverage: "uncovered", scenarios: "", uncovered: "Connect and pairing, mobile" });
  assert.deepEqual(summary(["docs/a.html", "README.md"]), { coverage: "not_needed", scenarios: "", uncovered: "" });
  assert.deepEqual(summary(["brand-new/thing.mjs"]), { coverage: "uncovered", scenarios: "", uncovered: "files without a rule in kottos/check.mjs" });
});

test("passed scenarios never claim the change itself was verified", () => {
  const plan = planCheck(["client/view/document.jsx", "client/view/space-page.js"]);
  assert.equal(plan.coverage, "covered_partial");
  const text = formatReport({
    version: 1,
    result: "passed",
    coverage: plan.coverage,
    uncovered_areas: plan.uncovered_areas,
    base_commit: "a1b8d406aa700a251a16b31df706b6245a3a751c",
    head_commit: "9233fafef7909dd340b6597b913c3bf4afc0d99e",
    uncommitted: false,
    build_mode: "overlay",
    package: { reason: "apart from the web UI, the worktree is the same as the release", release_build: 2232, release_commit: "8fb8889b2ccf" },
    areas: plan.areas,
    scenarios: [
      { id: "S3", checks: "switching between Spaces", result: "passed", seconds: 13.9 },
      { id: "S4", checks: "saving a document", result: "passed", seconds: 5.8 },
    ],
    timings_sec: { start: 24 },
    artifacts: "/tmp/check-anchor",
  });
  assert.doesNotMatch(text, /covered_full|cover every changed area/i);
  assert.match(text, /the change itself was not verified/);
  assert.match(text, /\| S3: switching between Spaces \| passed \|/);
  assert.match(text, /\| S4: saving a document \| passed \|/);
  assert.match(text, /- The change itself: S3, S4 only check basic flows and do not verify that the changed behavior works\./);
  assert.match(text, /- Only a part: Space documents \(`client\/view\/document\.jsx`\)/);
  assert.match(text, /- Only a part: Spaces \(`client\/view\/space-page\.js`\)/);
});

test("only a test that failed without a fix and passes with it verifies the fix", () => {
  const fix = (before, after) => judgeChange({ kind: "fix", before: { result: before }, after: { result: after } });
  assert.equal(fix("failed", "passed"), "verified");
  assert.equal(fix("passed", "passed"), "not_reproduced");
  assert.equal(fix("error", "passed"), "error");
  assert.equal(fix("not_run", "failed"), "failed");
  assert.equal(fix("not_run", "passed"), "not_run");
  const feature = (positive, negative) => judgeChange({ kind: "feature", positive: { result: positive }, negative: { result: negative } });
  assert.equal(feature("passed", "passed"), "verified");
  assert.equal(feature("passed", "failed"), "failed");
  assert.equal(feature("passed", "not_run"), "not_run");
});

test("a test that cannot run is reported before anything is built", async t => {
  const dir = repository(tempDir(t, "own"), { "connect/pair.mjs": "1" });
  write(dir, "connect/pair.mjs", "2");
  const artifactsDir = tempDir(t, "art");
  const run = test => checkChange({ source: dir, base: "main", artifactsDir, test, verifyBrowser: () => assert.fail("went on") });
  write(artifactsDir, "half.mjs", "export const criterion = 'x'; export function positive() {}");
  for (const [file, message] of [["missing.mjs", /Cannot load the test/], ["half.mjs", /must export a criterion and either test\(\)/]]) {
    const report = await run(join(artifactsDir, file));
    assert.deepEqual([report.result, report.change_test.result], ["error", "not_run"]);
    assert.match(report.error, message);
    assert.match(formatReport(report), /### The change itself: not_run/);
  }
});

test("a mismatch between the built package and the running copy fails with an error", async t => {
  assertMatchingPackage(
    { revision: "aaaa1111", inputs_sha256: "1111" },
    { revision: "aaaa1111", inputs_sha256: "1111" },
    "/tmp/pkg",
  );
  assert.throws(
    () => assertMatchingPackage({ revision: "aaaa1111", inputs_sha256: "1111" }, null, "/tmp/pkg"),
    /did not report a test package/,
  );
  assert.throws(
    () => assertMatchingPackage({ revision: "aaaa1111", inputs_sha256: "1111" }, { revision: "bbbb2222", inputs_sha256: "2222" }, "/tmp/pkg"),
    /Built test package aaaa1111.*running copy used bbbb2222/,
  );

  const dir = repository(tempDir(t, "mismatch"), { "tet/space-files.mjs": "export const x = 1;\n" });
  write(dir, "tet/space-files.mjs", "export const x = 2;\n");
  let stopped = false;
  const report = await checkChange({
    source: dir,
    base: "main",
    artifactsDir: tempDir(t, "art"),
    testPackage: join(tempDir(t, "pkg"), "nostreka-ai"),
    verifyBrowser: async () => {},
    buildPackage: async () => ({ revision: "aaaa11111111", inputs_sha256: "1111" }),
    startInstance: async ({ data }) => ({
      origin: "http://127.0.0.1:1",
      data,
      release: {},
      test_package: { revision: "bbbb22222222", inputs_sha256: "2222" },
      stop: async () => { stopped = true; },
    }),
  });
  assert.equal(report.result, "error");
  assert.match(report.error, /Built test package aaaa11111111.*running copy used bbbb22222222/);
  assert.equal(stopped, true);
  assert.ok(report.scenarios.every(s => s.result === "not_run"));
});

test("a release replaced during startup cannot claim the selected inputs", async t => {
  const source = repository(tempDir(t, "source"), { "tet/main.mjs": "" });
  write(source, "kottos/check.mjs", "changed");
  const releaseDir = tempDir(t, "release");
  const pkg = join(releaseDir, "nostreka-ai");
  const inputs = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  tet/main.mjs\n";
  const selected = { build: 1, commit: "a" };
  for (const swap of ["release", "inputs"]) {
    write(pkg, "release.json", JSON.stringify(selected));
    write(pkg, "inputs.sha256", inputs);
    let stopped = false;
    const report = await checkChange({ source, base: "main", releaseDir, artifactsDir: tempDir(t, "art"),
      verifyBrowser() {},
      async startInstance() {
        const release = swap === "release" ? { build: 2, commit: "b" } : selected;
        write(pkg, "release.json", JSON.stringify(release));
        if (swap === "inputs") write(pkg, "inputs.sha256", inputs + "# replaced\n");
        return { release, origin: "http://127.0.0.1:1", stop: async () => { stopped = true; } };
      },
    });
    assert.equal(stopped, true);
    assert.equal(report.result, "error", swap);
    assert.match(report.error, /running release differs/);
    assert.ok(report.scenarios.every(s => s.result === "not_run"));
  }
});

test("replacing the shared test package after manifest read does not affect or pass the running check", async t => {
  const dir = repository(tempDir(t, "swap"), { "tet/space-files.mjs": "export const x = 1;\n" });
  write(dir, "tet/space-files.mjs", "export const x = 2;\n");
  const sharedPkg = join(tempDir(t, "shared-pkg"), "nostreka-ai");
  const manifestA = { version: 1, kind: "nostreka-test-package", revision: "aaaa11111111", inputs_sha256: "1111" };
  const manifestB = { version: 1, kind: "nostreka-test-package", revision: "bbbb22222222", inputs_sha256: "2222" };

  // Case 1: sharedPkg is replaced on disk during startInstance, while startInstance runs from its private copy.
  let runDirSeen = null;
  let manifestInRunDirAfterSwap = null;
  const isolated = await checkChange({
    source: dir,
    base: "main",
    artifactsDir: tempDir(t, "art1"),
    testPackage: sharedPkg,
    verifyBrowser: async () => {},
    buildPackage: async ({ out }) => {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "test-package.json"), JSON.stringify(manifestA) + "\n");
      writeFileSync(join(out, "marker.txt"), "from-A");
      return manifestA;
    },
    startInstance: async ({ data, packageDir }) => {
      runDirSeen = packageDir;
      // Simulate another parallel check.mjs replacing the shared testPackage during startup/seed().
      writeFileSync(join(sharedPkg, "test-package.json"), JSON.stringify(manifestB) + "\n");
      writeFileSync(join(sharedPkg, "marker.txt"), "from-B");
      manifestInRunDirAfterSwap = JSON.parse(readFileSync(join(packageDir, "test-package.json"), "utf8"));
      throw new Error("stop after verifying isolation");
    },
  });
  assert.equal(isolated.result, "error");
  assert.match(isolated.error, /stop after verifying isolation/);
  assert.notEqual(runDirSeen, sharedPkg, "checkChange should run from a private copy of the test package");
  assert.equal(manifestInRunDirAfterSwap.revision, manifestA.revision, "private copy must stay on package A after shared dir swaps to B");
  assert.equal(existsSync(runDirSeen), false, "private package copy should be cleaned up in finally");

  // Case 2: even if the running directory's manifest changes after startInstance read A and returns cached A,
  // checkChange re-checks the manifest on disk and fails instead of proceeding.
  const sharedPkg2 = join(tempDir(t, "shared-pkg2"), "nostreka-ai");
  let stopped = false;
  const stale = await checkChange({
    source: dir,
    base: "main",
    artifactsDir: tempDir(t, "art2"),
    testPackage: sharedPkg2,
    verifyBrowser: async () => {},
    buildPackage: async ({ out }) => {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "test-package.json"), JSON.stringify(manifestA) + "\n");
      return manifestA;
    },
    startInstance: async ({ data, packageDir }) => {
      const cachedBeforeSwap = JSON.parse(readFileSync(join(packageDir, "test-package.json"), "utf8"));
      writeFileSync(join(packageDir, "test-package.json"), JSON.stringify(manifestB) + "\n");
      return {
        origin: "http://127.0.0.1:1",
        data,
        release: {},
        test_package: cachedBeforeSwap,
        stop: async () => { stopped = true; },
      };
    },
  });
  assert.equal(stale.result, "error");
  assert.match(stale.error, /Built test package aaaa11111111.*running copy used bbbb22222222/);
  assert.equal(stopped, true);
  assert.ok(stale.scenarios.every(s => s.result === "not_run"));
});

test("a check on another machine falls back here, and a lost connection is no result", async t => {
  const dir = repository(tempDir(t, "host"), { "tet/space-files.mjs": "export const x = 1;\n" });
  write(dir, "tet/space-files.mjs", "export const x = 2;\n");
  const test_package = { revision: "aaaa11111111", inputs_sha256: "1111" };
  const run = (openOnHost, startInstance, signal) => checkChange({ signal,
    source: dir, base: "main", artifactsDir: tempDir(t, "art"), testPackage: join(tempDir(t, "pkg"), "nostreka-ai"),
    verifyBrowser: async () => {}, buildPackage: async () => test_package, host: "user@host", openOnHost, startInstance,
    buildThere: async () => { throw Object.assign(new Error("pnpm is missing"), { code: "build_unavailable" }); },
  });
  const failing = code => async () => { throw Object.assign(new Error(`kottos open on user@host failed: ${code}`), { code }); };

  const local = await run(failing("connection_failed"), failing("local start"));
  assert.match(local.error, /local start/);
  assert.equal(local.ran_on, undefined);
  assert.match(formatReport(local), /Ran on: this computer, because the other one was unavailable\. kottos open on user@host failed: connection_failed/);

  // A copy that does not start there is a result of the check, not a reason to try again here.
  const broken = await run(failing("start_failed"), () => assert.fail("started here"));
  assert.match(broken.error, /start_failed/);

  let closed;
  const lost = await run(async () => ({
    origin: "http://127.0.0.1:1", sessionId: "ses_1", readInstance: async () => ({ release: {}, test_package }),
    close: async options => { closed = options; throw new Error("no connection"); },
  }), () => assert.fail("started here"));
  assert.equal(lost.result, "error");
  assert.match(lost.error, /stopped answering during S3, so the check is unfinished/);
  assert.ok(lost.scenarios.every(s => s.result === "not_run"));
  assert.deepEqual(closed, { result: "fail" });
  assert.equal(lost.session_id, "ses_1");
  assert.equal(lost.client_result, "fail");
  assert.equal(lost.cleanup_result, "failed");
  assert.equal(lost.package.inputs_sha256, test_package.inputs_sha256);
  assert.match(formatReport(lost), /Ran on: `user@host`[^]*Left behind: The copy on user@host was not closed/);

  // An interruption is no failure of the change, also in the evidence of the session.
  const stopping = new AbortController();
  const stopped = await run(async () => ({
    origin: "http://127.0.0.1:1", sessionId: "ses_1",
    readInstance: async () => { stopping.abort(new Error("Interrupted by SIGTERM.")); return { release: {}, test_package }; },
    close: async options => { closed = options; },
  }), () => assert.fail("started here"), stopping.signal);
  assert.equal(stopped.result, "interrupted");
  assert.deepEqual(closed, { result: "canceled" });
  assert.equal(stopped.cleanup_result, "completed");
});

test("a full package is built on the other machine, and here only when that one is unavailable", async t => {
  const dir = repository(tempDir(t, "host-build"), { "tet/space-files.mjs": "export const x = 1;\n" });
  write(dir, "tet/space-files.mjs", "export const x = 2;\n");
  const test_package = { revision: "aaaa11111111", inputs_sha256: "1111" };
  const failing = (code, message = code) => async () => { throw Object.assign(new Error(message), { code }); };
  const steps = [];
  const run = ({ buildThere, openOnHost }) => {
    steps.length = 0;
    return checkChange({
      source: dir, base: "main", artifactsDir: tempDir(t, "art"), testPackage: join(tempDir(t, "pkg"), "nostreka-ai"),
      verifyBrowser: async () => {}, host: "user@host",
      buildThere: async options => { steps.push("build there"); return buildThere(options); },
      openOnHost: async options => { steps.push(`open ${options.image ?? "package"} there`); assert.equal(options.source, dir); return openOnHost(options); },
      buildPackage: async () => { steps.push("build here"); return test_package; },
      startInstance: async () => { steps.push("start here"); throw new Error("enough"); },
    });
  };
  const there = async () => ({ image: "sha256:abc", ...test_package });

  const built = await run({ buildThere: there, openOnHost: failing("start_failed") });
  assert.deepEqual(steps, ["build there", "open sha256:abc there"]);
  assert.match(built.error, /start_failed/);
  assert.match(formatReport(built), /Built on: `user@host`/);

  const broken = await run({ buildThere: failing(undefined, "error[E0308]: mismatched types") });
  assert.deepEqual(steps, ["build there"]);
  assert.match(broken.error, /mismatched types/);

  await run({ buildThere: failing("build_unavailable"), openOnHost: failing("busy") });
  assert.deepEqual(steps, ["build there", "build here", "open package there", "start here"]);

  const away = await run({ buildThere: failing("connection_failed") });
  assert.deepEqual(steps, ["build there", "build here", "start here"]);
  assert.match(formatReport(away), /Ran on: this computer, because the other one was unavailable\. connection_failed/);

  const full = await run({ buildThere: there, openOnHost: failing("busy") });
  assert.deepEqual(steps, ["build there", "open sha256:abc there", "build here", "start here"]);
  assert.equal(full.built_on, undefined);
});

test("the author can add an area that the files don't show", () => {
  const { coverage, uncovered_areas } = planCheck(["client/view/task-create.js"], { uncovered: ["mobile"] });
  assert.deepEqual([coverage, uncovered_areas], ["covered_partial", ["mobile"]]);
});

test("the change has committed, uncommitted, new and deleted files, but no newer ones of the base", async t => {
  const dir = repository(tempDir(t, "git"), { "a.txt": "a", "b.txt": "b", "c.txt": "c", ".gitignore": "ignored\n" });
  git(dir, "checkout", "-qb", "work");
  write(dir, "a.txt", "changed");
  git(dir, "commit", "-qam", "work");
  git(dir, "checkout", "-q", "main");
  write(dir, "newer.txt", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "newer");
  git(dir, "checkout", "-q", "work");
  write(dir, "b.txt", "changed");
  rmSync(join(dir, "c.txt"));
  write(dir, "zażółć new.txt", "new");
  write(dir, "ignored", "no");
  const change = await readChange(dir, "main");
  assert.deepEqual(change.files, ["a.txt", "b.txt", "c.txt", "zażółć new.txt"]);
  assert.equal(change.uncommitted, true);
  await assert.rejects(readChange(dir, "missing"), /Cannot compare with missing\..*--base/s);
});

test("a directory replaced by a symlink does not bring its target into the local digest", async t => {
  const source = repository(tempDir(t, "source"), { "dir/file": "tracked" });
  const outside = tempDir(t, "outside");
  write(outside, "file", "one");
  rmSync(join(source, "dir"), { recursive: true });
  symlinkSync(outside, join(source, "dir"));
  const first = await readChange(source, "main");
  write(outside, "file", "two");
  assert.equal((await readChange(source, "main")).local_sha256, first.local_sha256);
});

test("freshness checks the checkout and test independently of the synthetic package commit", async t => {
  const source = repository(tempDir(t, "source"), { "README.md": "base" });
  const artifactsDir = tempDir(t, "art");
  const run = () => checkChange({ source, artifactsDir, base: "main" });
  const clean = await run();
  assert.equal(clean.freshness.status, "current");
  assert.equal(clean.uncommitted, false);
  clean.package = { test_revision: "synthetic", base_commit: clean.head_commit };
  assert.equal((await freshness(clean)).status, "current");
  assert.equal((await freshness({ version: 1 })).status, "unknown");
  git(source, "checkout", "-qb", "work");
  git(source, "commit", "--allow-empty", "-qm", "same files");
  assert.deepEqual(await freshness(clean), { status: "stale", reasons: ["head_commit"] });
  write(source, "README.md", "first");
  write(source, "new.md", "one");
  const dirty = await run();
  write(source, "new.md", "two");
  assert.deepEqual(await freshness(dirty), { status: "stale", reasons: ["local_sha256"] });
  write(source, "new.md", "one");
  write(source, "README.md", "second");
  const report = join(artifactsDir, "report.json");
  writeFileSync(report, JSON.stringify(dirty));
  const cli = spawnSync(process.execPath, [new URL("../kottos/check.mjs", import.meta.url).pathname,
    "--source", source, "--freshness", report], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.deepEqual(JSON.parse(cli.stdout), { status: "stale", reasons: ["local_sha256"] });

  const file = join(artifactsDir, "own.mjs");
  writeFileSync(file, `export const criterion = "x"; export function test() {}`);
  const changed = await checkChange({ source, artifactsDir, base: "main", test: file, verifyBrowser() {
    writeFileSync(file, "// edited during the check");
    throw new Error("stop before build");
  } });
  assert.match(changed.change_test.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(changed.freshness, { status: "stale", reasons: ["test_sha256"] });
  assert.match(formatReport(changed), /Evidence: [*][*]stale/);
});

test("a close declaration cannot verify a change, even after passing scenarios", async t => {
  const source = repository(tempDir(t, "source"), { "README.md": "base" });
  const report = await checkChange({ source, base: "main", artifactsDir: tempDir(t, "art") });
  Object.assign(report, { result: "passed", coverage: "covered_partial", session_id: "ses_1",
    client_result: "pass", cleanup_result: "failed", scenarios: [{ id: "S5", checks: "web", result: "passed" }] });
  const text = formatReport(report);
  assert.match(text, /Client declaration .*pass/);
  assert.match(text, /Cleanup: failed/);
  assert.match(text, /Change assertions: not_provided/);
  assert.match(text, /the change itself was not verified/);
  assert.ok(report.never_checked.includes("native mobile app"));
});

test("a change without a scenario runs nothing and says so", async t => {
  const dir = repository(tempDir(t, "git"), { "connect/pair.mjs": "1" });
  write(dir, "connect/pair.mjs", "2");
  const report = await checkChange({ source: dir, base: "main", artifactsDir: dir });
  assert.deepEqual([report.result, report.build_mode, report.scenarios], ["uncovered", null, []]);
  const text = formatReport(report);
  assert.match(text, /Nothing was run\. No scenario covers this change\./);
  assert.match(text, /No scenario: Connect and pairing \(`connect\/pair\.mjs`\)/);
});

test("an unreadable change still leaves both reports and claims no coverage", async t => {
  const dir = repository(tempDir(t, "git"), { "a.txt": "a" });
  const artifacts = join(tempDir(t, "art"), "report");
  const { status, stdout } = spawnSync(process.execPath, [new URL("../kottos/check.mjs", import.meta.url).pathname,
    "--source", dir, "--artifacts", artifacts], { encoding: "utf8" });
  assert.equal(status, 1);
  const report = JSON.parse(readFileSync(join(artifacts, "report.json"), "utf8"));
  assert.deepEqual([report.result, report.coverage, report.scenarios], ["error", null, []]);
  assert.match(report.error, /Cannot compare with origin\/main/);
  assert.equal(readFileSync(join(artifacts, "report.md"), "utf8") + "\n", stdout);
  assert.match(stdout, /Cannot compare with origin\/main/);

  const interrupted = await checkChange({ source: dir, base: "main", artifactsDir: artifacts, signal: AbortSignal.abort(new Error("Interrupted by SIGINT.")) });
  assert.deepEqual([interrupted.result, interrupted.error, interrupted.coverage], ["interrupted", "Interrupted by SIGINT.", null]);
});

// Checks a change of one file on the package under test, which takes the place of the earlier test package.
async function checkWebChange(t, file, css, changeTest) {
  const dir = makeOverlayWorktree(tempDir(t, "wt"), packageDir);
  try { inspectWorktreeChanges(dir, packageDir); } catch (error) {
    if (error.code !== "full_build_required") throw error;
    return t.skip("NOSTREKA_AI_PACKAGE was built from other sources.");
  }
  git(dir, "init", "-q", "-b", "main");
  write(dir, ".git/info/exclude", "client/node_modules\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  write(dir, file, readFileSync(join(dir, file), "utf8") + css);
  const artifactsDir = tempDir(t, "art");
  // A release from other sources, so the check has to go on to the test package.
  const releaseDir = tempDir(t, "release");
  write(releaseDir, "nostreka-ai/inputs.sha256", `${"0".repeat(64)}  tet/main.mjs\n`);
  let test;
  if (changeTest) write(artifactsDir, "own.mjs", changeTest), test = join(artifactsDir, "own.mjs");
  const report = await checkChange({ source: dir, base: "main", artifactsDir, releaseDir, testPackage: packageDir, test });
  assert.equal(git(dir, "worktree", "list").trim().split("\n").length, 1, "the checkout of the base is gone");
  return report;
}

// Reads a style that the change sets, so it fails on the base with an assertion.
const readsStyle = `import assert from "node:assert/strict";
export const criterion = "The web app has the new rule.";
export async function test({ page }) {
  await page.evaluate(() => { const node = document.createElement("i"); node.className = "kottos-own-test"; document.body.append(node); });
  assert.equal(await page.locator(".kottos-own-test").evaluate(node => getComputedStyle(node).zIndex), "7");
}`;

test("web changes run on an overlay", { skip, timeout: 240_000, concurrency: true }, t => Promise.all([
  t.test("a failed scenario doesn't hide the others", async t => {
    const report = await checkWebChange(t, "client/view/space-home.css", "\n.new-space-task { min-width: 520px; }\n.kottos-own-test { z-index: 7; }\n", readsStyle);
    if (!report) return;
    assert.deepEqual([report.result, report.build_mode], ["failed", "overlay"], report.error);
    const { result, before, after } = report.change_test;
    assert.deepEqual([result, before.result, after.result], ["verified", "failed", "passed"], before.error);
    assert.equal(before.build_mode, "overlay");
    assert.equal(report.freshness.status, "current");
    for (const copy of [before, report]) {
      assert.match(copy.package.inputs_sha256, /^[0-9a-f]{64}$/);
      assert.match(copy.package.overlay_sha256, /^[0-9a-f]{64}$/);
      assert.equal(copy.cleanup_result, "completed");
    }
    for (const name of ["before", "after"]) assert.ok(existsSync(join(report.artifacts, `change-${name}-trace.zip`)));
    assert.deepEqual(report.package.overlay_files, ["client/view/space-home.css"]);
    assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]), [["S3", "passed"], ["S4", "passed"], ["S5", "failed"]]);
    assert.match(report.scenarios[2].error, /outside the 390×844 screen/);
    assert.ok(existsSync(join(report.artifacts, "s5-trace.zip")));
  }),
  t.test("green scenarios don't make up for a test that broke off", async t => {
    const report = await checkWebChange(t, "client/view/space-page.js", "\n", `export const criterion = "x";
export async function positive({ page }) { await page.locator("#missing").click({ timeout: 100 }); }
export async function negative() {}`);
    if (!report) return;
    assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]), [["S3", "passed"]], report.error);
    assert.deepEqual([report.result, report.change_test.result, report.change_test.positive.result, report.change_test.negative.result],
      ["error", "error", "error", "passed"]);
  }),
  t.test("also when inputs.sha256 lacks the only changed file", async t => {
    const file = "overlay/src/zen/tabs/nostreka-tet.css";
    const report = await checkWebChange(t, file, "\n.new-space-task { min-width: 520px; }\n");
    if (!report) return;
    assert.equal(report.build_mode, "overlay", report.error);
    assert.ok(report.package.unverified_files.includes(file));
    // The rule in this file breaks S5, so the change really was in the copy.
    assert.deepEqual(report.scenarios.map(({ id, result }) => [id, result]),
      [["S1", "passed"], ["S2", "passed"], ["S3", "passed"], ["S4", "passed"], ["S5", "failed"]]);
  }),
]));

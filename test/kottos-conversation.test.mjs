// SPDX-License-Identifier: MPL-2.0
// Automated Playwright conversation tests (N05): unit checks, standalone S1/S2,
// intentional regression detection (reload message loss & post-stop leak), and Kottos mode.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  assertS1History,
  assertS2History,
  buildProviderConfig,
  openHostSession,
  openKottosSession,
  parseCliArgs,
  runConversationSuite,
  runScenarioS1,
  runScenarioS2,
  S1_PROMPT,
  S1_REPLY,
  S2_FOLLOWUP_PROMPT,
  S2_FOLLOWUP_REPLY,
  S2_LONG_PROMPT,
  startStandaloneNostreka,
} from "../kottos/conversation.mjs";
import { approveRequest, writeProviderConfig } from "../kottos/remote.mjs";
import { launchBrowser, loadPlaywright, resolveChromiumExecutable } from "../kottos/playwright.mjs";

const conversationScript = fileURLToPath(new URL("../kottos/conversation.mjs", import.meta.url));

const root = process.env.NOSTREKA_AI_PACKAGE;

async function detectBrowserSkipReason() {
  if (!root) return "Set NOSTREKA_AI_PACKAGE to an unpacked package.";
  try {
    const pw = await loadPlaywright();
    const bin = resolveChromiumExecutable(pw.chromium);
    if (!bin) return 'No Chromium browser found. Run "npx --prefix kottos playwright install chromium".';
    return false;
  } catch (error) {
    return error.message;
  }
}

function detectKottosBin() {
  if (process.env.KOTTOS_BIN && existsSync(process.env.KOTTOS_BIN)) return process.env.KOTTOS_BIN;
  const check = spawnSync("kottos", ["version"], { encoding: "utf8" });
  return check.status === 0 ? "kottos" : null;
}

const browserSkipReason = await detectBrowserSkipReason();
const browserOptions = { skip: browserSkipReason, timeout: 180_000 };

function tempDir(t, prefix = "kottos-n05-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function processes(data) {
  return readdirSync("/proc").filter(pid => {
    try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes("HOME=" + data); }
    catch { return false; }
  });
}

async function assertNoProcesses(data) {
  for (let i = 0; i < 100 && processes(data).length; i++) await delay(100);
  assert.deepEqual(processes(data), []);
}

function assertValidZip(path) {
  assert.ok(existsSync(path), `Expected trace archive at ${path}`);
  const stat = statSync(path);
  assert.ok(stat.size > 100, `Expected non-empty trace archive at ${path}, got ${stat.size} bytes`);
  const header = readFileSync(path).subarray(0, 2).toString("ascii");
  assert.equal(header, "PK", `Expected ZIP magic header in ${path}`);
}

function assertValidPng(path) {
  assert.ok(existsSync(path), `Expected screenshot at ${path}`);
  const stat = statSync(path);
  assert.ok(stat.size > 100, `Expected non-empty screenshot at ${path}, got ${stat.size} bytes`);
  const magic = readFileSync(path).subarray(0, 8);
  assert.deepEqual([...magic], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `Expected PNG magic header in ${path}`);
}

test("CLI argument parsing and provider config defaults", () => {
  const def = parseCliArgs([]);
  assert.equal(def.help, false);
  assert.deepEqual(def.scenarios, ["s1", "s2", "s3", "s4", "s5"]);
  assert.equal(def.kottosBin, undefined);
  assert.equal(def.injectReloadMessageLoss, false);

  const custom = parseCliArgs(["--scenario", "s1", "--with-kottos", "--inject-reload-loss"]);
  assert.deepEqual(custom.scenarios, ["s1"]);
  assert.equal(custom.kottosBin, "kottos");
  assert.equal(custom.injectReloadMessageLoss, true);

  assert.throws(
    () => parseCliArgs(["--origin", "http://127.0.0.1:12345"]),
    /--origin requires --data/,
  );

  assert.equal(parseCliArgs(["--overlay", "."]).overlay, ".");

  const withPkg = parseCliArgs(["--with-kottos", "--package", "/tmp/custom-nostreka-ai"]);
  assert.equal(withPkg.kottosBin, "kottos");
  assert.equal(withPkg.packageDir, "/tmp/custom-nostreka-ai");

  const cfg = buildProviderConfig({ s2LeakAfterInterrupt: 2 });
  assert.equal(cfg.rules.length, 3);
  assert.equal(cfg.rules[0].match, S1_PROMPT);
  assert.equal(cfg.rules[0].text, S1_REPLY);
  assert.equal(cfg.rules[1].match, S2_LONG_PROMPT);
  assert.equal(cfg.rules[1].leakAfterInterrupt, 2);
  assert.equal(cfg.rules[2].match, S2_FOLLOWUP_PROMPT);
  assert.equal(cfg.rules[2].text, S2_FOLLOWUP_REPLY);
});

test("runConversationSuite rejects --origin without --data and honors AbortSignal", async t => {
  await assert.rejects(
    () => runConversationSuite({ origin: "http://127.0.0.1:12345" }),
    /--origin requires --data/,
  );
  await assert.rejects(
    () => runConversationSuite({ origin: "http://127.0.0.1:12345", data: "/tmp", overlay: "." }),
    /cannot be used with --origin/,
  );

  const aborted = new AbortController();
  aborted.abort(new Error("Interrupted by SIGTERM."));
  await assert.rejects(
    () => runConversationSuite({ signal: aborted.signal }),
    /Interrupted by SIGTERM/,
  );
  await assert.rejects(
    () => openKottosSession({ kottosBin: "/nonexistent-kottos", signal: aborted.signal }),
    /Interrupted by SIGTERM/,
  );

  // Verify openKottosSession terminates a slow kottos open immediately on abort.
  const dir = tempDir(t, "kottos-n05-abort-");
  const fakeKottos = join(dir, "fake-kottos.sh");
  writeFileSync(fakeKottos, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const midAbort = new AbortController();
  const started = Date.now();
  setTimeout(() => midAbort.abort(new Error("Interrupted by SIGINT.")), 150);
  await assert.rejects(
    () => openKottosSession({ kottosBin: fakeKottos, signal: midAbort.signal }),
    /Interrupted by SIGINT/,
  );
  assert.ok(Date.now() - started < 5_000, "openKottosSession should abort promptly on signal");
});

test("openKottosSession uses the requested --package instead of the release", async t => {
  const dir = tempDir(t, "kottos-n12-pkg-");
  const recordPath = join(dir, "recorded.json");
  const fakeKottos = join(dir, "fake-kottos.mjs");
  writeFileSync(fakeKottos, [
    `#!${process.execPath}`,
    'import { readFileSync, writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'const profilePath = args[1];',
    'const policyIdx = args.indexOf("--policy");',
    'const policyPath = policyIdx >= 0 ? args[policyIdx + 1] : null;',
    `writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
    "  args, profilePath, profile: JSON.parse(readFileSync(profilePath, 'utf8')),",
    "  policyPath, policy: policyPath ? JSON.parse(readFileSync(policyPath, 'utf8')) : null,",
    "}));",
    `console.log(JSON.stringify({ session: { id: "s1", endpoint: "http://127.0.0.1:9999", volume_dir: ${JSON.stringify(dir)} } }));`,
    "",
  ].join("\n"), { mode: 0o755 });

  const defaultPkg = fileURLToPath(new URL("../kottos/.release/nostreka-ai", import.meta.url));
  const testPkg = fileURLToPath(new URL("../kottos/.test/nostreka-ai", import.meta.url));
  const customPkg = join(dir, "custom-nostreka-ai");
  const nostrekaPath = fileURLToPath(new URL("../kottos/nostreka.mjs", import.meta.url));

  await openKottosSession({ kottosBin: fakeKottos, packageDir: defaultPkg });
  let recorded = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(recorded.profilePath, fileURLToPath(new URL("../kottos/kottos.profile.json", import.meta.url)));

  await openKottosSession({ kottosBin: fakeKottos, packageDir: testPkg });
  recorded = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(recorded.profilePath, fileURLToPath(new URL("../kottos/kottos.test.profile.json", import.meta.url)));

  await openKottosSession({ kottosBin: fakeKottos, packageDir: customPkg });
  recorded = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.deepEqual(recorded.profile.command, [join(customPkg, "node"), nostrekaPath, "run", "--package", customPkg]);
  assert.ok(recorded.profile.permissions.files.some(f => f.path === customPkg && f.access === "read"));
  if (recorded.policyPath) {
    assert.notEqual(join(recorded.profilePath, ".."), join(recorded.policyPath, ".."), "temporary policy must sit outside the profile directory");
  }
  assert.equal(existsSync(recorded.profilePath), false, "temporary profile should be cleaned up after kottos open");
});

test("a copy on another machine gets its image, provider answers and approval over SSH", async t => {
  const dir = tempDir(t, "kottos-n10-");
  const log = join(dir, "kottos.jsonl");
  const kottos = join(dir, "kottos.mjs");
  // Like the real one, it answers with paths of the host. This "host" is a directory with a space and a quote.
  const hostDir = join(dir, "it's a host");
  const workDir = join(hostDir, "image"), data = join(hostDir, "volume");
  mkdirSync(join(workDir, ".release/nostreka-ai"), { recursive: true });
  mkdirSync(data);
  writeFileSync(kottos, `#!${process.execPath}
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const files = args[1] === "add" ? [...readdirSync(args[2]), ...readdirSync(join(args[2], ".release/nostreka-ai"))].sort() : undefined;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, files }) + "\\n");
console.log(JSON.stringify(files ? { image: { id: "sha256:abc" } }
  : { session: { id: "ses_1", endpoint: "http://127.0.0.1:9", volume_dir: ${JSON.stringify(data)}, work_dir: ${JSON.stringify(workDir)} } }));
`, { mode: 0o755 });
  writeFileSync(join(workDir, ".release/nostreka-ai/node"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${hostDir}/approved"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "ssh"), '#!/bin/sh\nfor line; do :; done\nexec sh -c "$line"\n', { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const target = { kottosBin: kottos, host: "user@host" };

  const release = await openHostSession(target);
  const [[...open]] = calls().map(c => c.args);
  assert.match(open.splice(open.indexOf("--owner"), 2)[1], /^\S+ on \S+$/);
  assert.deepEqual(open, ["open", "nostreka@latest", "--host", "user@host", "--json"]);
  await openHostSession({ ...target, session: "ses_1" });
  assert.deepEqual(calls()[1].args, ["connect", "ses_1", "--host", "user@host", "--json"]);

  const packageDir = join(dir, "package");
  mkdirSync(packageDir);
  writeFileSync(join(packageDir, "nostreka-ai"), "");
  await openHostSession({ ...target, packageDir });
  assert.deepEqual(calls()[2].files, [".release", "kottos.profile.json", "nostreka-ai", "nostreka.mjs", "overlay.mjs", "package.mjs", "provider.mjs"]);
  assert.equal(calls()[3].args[1], "nostreka@sha256:abc");

  // Each copy names the branch that is tested, not the one whose helpers run.
  for (const branch of ["fix/one", "fix/two"]) {
    const source = join(dir, branch);
    execFileSync("git", ["init", "-q", "-b", branch, source]);
    await openHostSession({ ...target, image: "sha256:abc", source });
    const { args } = calls().at(-1);
    assert.equal(args[args.indexOf("--owner") + 1].split(" on ")[0], branch);
  }

  await writeProviderConfig(release, { rules: [{ match: "Zażółć" }] });
  assert.deepEqual(JSON.parse(readFileSync(join(data, "provider-config.json"), "utf8")), { rules: [{ match: "Zażółć" }] });
  await approveRequest(release, "ABC", { timeout: 5_000 });
  assert.deepEqual(readFileSync(join(hostDir, "approved"), "utf8").trim().split("\n"),
    [join(workDir, "nostreka.mjs"), "web", "--data", data, "approve", "ABC"]);
  rmSync(data, { recursive: true });
  await assert.rejects(() => writeProviderConfig(release, {}), /A command on user@host failed: .*provider-config/);

  await assert.rejects(() => runConversationSuite({ session: "ses_1" }), /--session requires --host/);
  await assert.rejects(() => runConversationSuite({ host: "h", data: "/tmp" }), /--host cannot be used with/);
  await assert.rejects(() => runConversationSuite({ host: "h", session: "s", overlay: "." }), /cannot be used with --session/);
});

test("CLI terminates promptly on SIGTERM while waiting on kottos open", browserOptions, async t => {
  const dir = tempDir(t, "kottos-n05-sigterm-");
  const fakeKottos = join(dir, "fake-kottos.sh");
  const marker = join(dir, "started");
  writeFileSync(fakeKottos, `#!/bin/sh\ntouch "${marker}"\nexec sleep 30\n`, { mode: 0o755 });

  const child = spawn(process.execPath, [conversationScript, "--kottos-bin", fakeKottos, "--artifacts", join(dir, "art")], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const done = once(child, "exit");

  const deadline = Date.now() + 15_000;
  while (!existsSync(marker) && Date.now() < deadline) await delay(50);
  assert.ok(existsSync(marker), `fake kottos never started: ${stderr}`);

  const sentAt = Date.now();
  child.kill("SIGTERM");
  const [code] = await done;
  assert.equal(code, 1);
  assert.match(stderr, /Interrupted by SIGTERM/);
  assert.ok(Date.now() - sentAt < 5_000, `CLI took too long to exit after SIGTERM (${Date.now() - sentAt}ms)`);
});

test("S1 and S2 history assertions detect missing messages, wrong order, and post-stop growth", () => {
  assertS1History([
    { role: "user", text: S1_PROMPT, streaming: false },
    { role: "assistant", text: S1_REPLY, streaming: false },
  ], { phase: "unit" });

  assert.throws(
    () => assertS1History([{ role: "user", text: S1_PROMPT, streaming: false }], { phase: "after reload" }),
    /S1 \(after reload\): assistant reply "Pong S1-001" missing/,
  );

  assert.throws(
    () => assertS1History([
      { role: "assistant", text: S1_REPLY, streaming: false },
      { role: "user", text: S1_PROMPT, streaming: false },
    ], { phase: "after reload" }),
    /must precede assistant reply/,
  );

  assertS2History([
    { role: "user", text: S2_LONG_PROMPT, streaming: false },
    { role: "assistant", text: "CHUNK-01\n\nCHUNK-02", streaming: false },
    { role: "user", text: S2_FOLLOWUP_PROMPT, streaming: false },
    { role: "assistant", text: S2_FOLLOWUP_REPLY, streaming: false },
  ], { phase: "unit", expectedStoppedText: "CHUNK-01\n\nCHUNK-02" });

  assert.throws(
    () => assertS2History([
      { role: "user", text: S2_LONG_PROMPT, streaming: false },
      { role: "assistant", text: "CHUNK-01\n\nCHUNK-02\n\nLEAK-01", streaming: false },
      { role: "user", text: S2_FOLLOWUP_PROMPT, streaming: false },
      { role: "assistant", text: S2_FOLLOWUP_REPLY, streaming: false },
    ], { phase: "after reload", expectedStoppedText: "CHUNK-01\n\nCHUNK-02" }),
    /interrupted reply changed/,
  );
});

test("S1 and S2 pass standalone without Kottos, preserve traces, and clean up processes", browserOptions, async t => {
  const data = tempDir(t, "kottos-n05-data-");
  const artifacts = tempDir(t, "kottos-n05-art-");

  const instance = await startStandaloneNostreka({ data, packageDir: root });
  t.after(() => instance.stop());

  const browser = await launchBrowser();
  t.after(() => browser.close());

  const s1 = await runScenarioS1({
    browser,
    origin: instance.origin,
    data: instance.data,
    packageDir: root,
    artifactsDir: artifacts,
  });
  assert.equal(s1.ok, true);
  assertValidZip(s1.trace);
  assertValidPng(s1.screenshot);

  const s2 = await runScenarioS2({
    browser,
    origin: instance.origin,
    data: instance.data,
    packageDir: root,
    artifactsDir: artifacts,
  });
  assert.equal(s2.ok, true);
  assertValidZip(s2.trace);
  assertValidPng(s2.screenshot);

  await instance.stop();
  await assertNoProcesses(data);
});

test("intentional regressions fail S1 (reload message loss) and S2 (post-stop leak) while preserving traces", browserOptions, async t => {
  const data = tempDir(t, "kottos-n05-reg-data-");
  const artifacts = tempDir(t, "kottos-n05-reg-art-");

  const instance = await startStandaloneNostreka({ data, packageDir: root });
  t.after(() => instance.stop());

  const browser = await launchBrowser();
  t.after(() => browser.close());

  await assert.rejects(
    () => runScenarioS1({
      browser,
      origin: instance.origin,
      data: instance.data,
      packageDir: root,
      artifactsDir: artifacts,
      injectReloadMessageLoss: true,
    }),
    /S1 \(after reload\): assistant reply "Pong S1-001" missing/,
  );
  assertValidZip(join(artifacts, "s1-trace.zip"));
  assertValidPng(join(artifacts, "s1-after-reload.png"));

  await assert.rejects(
    () => runScenarioS2({
      browser,
      origin: instance.origin,
      data: instance.data,
      packageDir: root,
      artifactsDir: artifacts,
      providerConfig: buildProviderConfig({ s2LeakAfterInterrupt: 2 }),
    }),
    /S2 \(after Stop\): (content grew after Stop|leaked post-interrupt chunks detected)/,
  );
  assertValidZip(join(artifacts, "s2-trace.zip"));
  assertValidPng(join(artifacts, "s2-after-reload.png"));

  await instance.stop();
  await assertNoProcesses(data);
});

const kottosBin = detectKottosBin();
const kottosOptions = {
  skip: browserSkipReason || (!kottosBin && "Install kottos in PATH or set KOTTOS_BIN to run Kottos integration test."),
  timeout: 180_000,
};

test("every scenario passes through Kottos and attaches traces and screenshots to session evidence", kottosOptions, async t => {
  const stateDir = tempDir(t, "kottos-n05-state-");
  const artifacts = tempDir(t, "kottos-n05-kart-");

  const summary = await runConversationSuite({
    packageDir: root,
    artifactsDir: artifacts,
    kottosBin,
    kottosStateDir: stateDir,
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.mode, "kottos");
  assert.equal(summary.results.length, 5);
  assert.equal(summary.kottos?.session?.outcome, "passed");

  const sessionId = summary.kottos.session.id;
  const evidence = JSON.parse(execFileSync(kottosBin, ["evidence", sessionId, "--state-dir", stateDir, "--json"], {
    encoding: "utf8",
  }));
  assert.equal(evidence.ok, true);
  assert.equal(evidence.evidence.outcome, "passed");
  const names = evidence.evidence.artifacts.map(a => a.name).sort();
  assert.deepEqual(names, [
    "s1-after-reload.png", "s1-trace.zip", "s2-after-reload.png", "s2-trace.zip", "s3-after-switch.png", "s3-trace.zip",
    "s4-after-reload.png", "s4-trace.zip", "s5-after-reload.png", "s5-form.png", "s5-trace.zip",
    ...(existsSync(join(root, "test-package.json")) ? ["test-package.json"] : []),
  ]);
});

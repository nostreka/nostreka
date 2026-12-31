// SPDX-License-Identifier: MPL-2.0
// Automated Playwright conversation scenarios (S1: send + reload history; S2: stop + follow-up)
// and the command that runs every scenario, with Kottos or without it. S3 to S5 are in spaces.mjs.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  approveBrowserSession,
  launchBrowser,
  readTimelineMessages,
  sendMessage,
  startThreadInSpace,
  waitForAssistantComplete,
  waitForCondition,
  withTracedPage,
} from "./playwright.mjs";
import { buildOnHost } from "./host-build.mjs";
import { buildWebOverlay, isPrebuiltOverlayBundle } from "./overlay.mjs";
import { IMAGE_FILES, promotedBuild } from "./promote.mjs";
import { onHost, writeProviderConfig } from "./remote.mjs";
import { runScenarioS3, runScenarioS4, runScenarioS5 } from "./spaces.mjs";

const execFileAsync = promisify(execFile);
const kottosDir = fileURLToPath(new URL(".", import.meta.url));
const nostrekaScript = fileURLToPath(new URL("nostreka.mjs", import.meta.url));
const defaultPackageDir = fileURLToPath(new URL(".release/nostreka-ai", import.meta.url));
const testPackageDir = fileURLToPath(new URL(".test/nostreka-ai", import.meta.url));
const defaultProfilePath = fileURLToPath(new URL("kottos.profile.json", import.meta.url));
const testProfilePath = fileURLToPath(new URL("kottos.test.profile.json", import.meta.url));

export const S1_PROMPT = "Ping S1-001";
export const S1_REPLY = "Pong S1-001";
export const S2_LONG_PROMPT = "Długa odpowiedź S2-A";
export const S2_FOLLOWUP_PROMPT = "Krótka odpowiedź S2-B";
export const S2_FOLLOWUP_REPLY = "Odpowiedź S2-B gotowa";

/** Deterministic provider rules matching N01/N05 scenarios S1 and S2. */
export function buildProviderConfig({ s2LeakAfterInterrupt = 0, s2Chunks = 15, s2DelayMs = 200 } = {}) {
  return {
    rules: [
      {
        match: S1_PROMPT,
        mode: "stream",
        text: S1_REPLY,
        chunks: 4,
        delayMs: 25,
      },
      {
        match: S2_LONG_PROMPT,
        mode: "stream",
        numbered: true,
        chunks: s2Chunks,
        delayMs: s2DelayMs,
        chunkPrefix: "CHUNK-",
        leakAfterInterrupt: s2LeakAfterInterrupt,
      },
      {
        match: S2_FOLLOWUP_PROMPT,
        mode: "stream",
        text: S2_FOLLOWUP_REPLY,
        chunks: 4,
        delayMs: 25,
      },
    ],
  };
}

/** Verifies S1 timeline invariants before and after reload. */
export function assertS1History(messages, { phase, prompt = S1_PROMPT, reply = S1_REPLY } = {}) {
  const userIdx = messages.findIndex(m => m.role === "user" && m.text.includes(prompt));
  const assistantIdx = messages.findIndex(m => m.role === "assistant" && m.text.includes(reply));
  assert.ok(userIdx >= 0, `S1 (${phase}): user message "${prompt}" missing from timeline. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistantIdx >= 0, `S1 (${phase}): assistant reply "${reply}" missing from timeline. Saw: ${JSON.stringify(messages)}`);
  assert.ok(userIdx < assistantIdx, `S1 (${phase}): user message must precede assistant reply (user=${userIdx}, assistant=${assistantIdx}).`);
  assert.equal(messages[assistantIdx].streaming, false, `S1 (${phase}): assistant reply must finish streaming.`);
}

/** Verifies S2 timeline invariants for the stopped turn and follow-up turn. */
export function assertS2History(messages, {
  phase,
  longPrompt = S2_LONG_PROMPT,
  followupPrompt = S2_FOLLOWUP_PROMPT,
  followupReply = S2_FOLLOWUP_REPLY,
  expectedStoppedText,
} = {}) {
  const user1 = messages.findIndex(m => m.role === "user" && m.text.includes(longPrompt));
  const assistant1 = messages.findIndex((m, idx) => idx > user1 && m.role === "assistant");
  const user2 = messages.findIndex((m, idx) => idx > assistant1 && m.role === "user" && m.text.includes(followupPrompt));
  const assistant2 = messages.findIndex((m, idx) => idx > user2 && m.role === "assistant" && m.text.includes(followupReply));
  assert.ok(user1 >= 0, `S2 (${phase}): first user message "${longPrompt}" missing. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistant1 > user1, `S2 (${phase}): interrupted assistant message missing after first user message. Saw: ${JSON.stringify(messages)}`);
  assert.ok(user2 > assistant1, `S2 (${phase}): follow-up user message "${followupPrompt}" missing after interrupted turn. Saw: ${JSON.stringify(messages)}`);
  assert.ok(assistant2 > user2, `S2 (${phase}): follow-up assistant reply "${followupReply}" missing after follow-up message. Saw: ${JSON.stringify(messages)}`);
  if (expectedStoppedText) {
    assert.equal(
      messages[assistant1].text,
      expectedStoppedText,
      `S2 (${phase}): interrupted reply changed from expected stopped text.`,
    );
  }
  assert.equal(messages[assistant2].streaming, false, `S2 (${phase}): follow-up assistant reply must finish streaming.`);
}

/** S1: Create a thread in Projekt Alfa, send a message, verify streamed reply and reload persistence. */
export async function runScenarioS1({
  browser,
  origin,
  data,
  packageDir = defaultPackageDir,
  remote,
  artifactsDir,
  spaceName = "Projekt Alfa",
  providerConfig = buildProviderConfig(),
  injectReloadMessageLoss = false,
  timeout = 45_000,
  signal,
}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  mkdirSync(artifactsDir, { recursive: true });
  await writeProviderConfig({ data, remote }, providerConfig);

  const trace = join(artifactsDir, "s1-trace.zip");
  const screenshot = join(artifactsDir, "s1-after-reload.png");

  const details = await withTracedPage(browser, {
    tracePath: trace,
    screenshotPath: screenshot,
  }, async page => {
    await approveBrowserSession(page, { origin, data, packageDir, remote, timeout });
    await startThreadInSpace(page, spaceName, S1_PROMPT, { timeout });

    const beforeReload = await waitForAssistantComplete(page, {
      assistantIndex: 0,
      expectedText: S1_REPLY,
      timeout,
      signal,
    });
    assertS1History(beforeReload, { phase: "before reload" });

    // Optional intentional regression injection: strip the last assistant message on reload.
    if (injectReloadMessageLoss) {
      const isTargetReply = msg => msg?.role === "assistant" && String(msg.text ?? "").includes(S1_REPLY);
      const stripReply = node => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node.messages)) {
          node.messages = node.messages.filter(m => !isTargetReply(m));
        }
        if (Array.isArray(node.rows)) {
          node.rows = node.rows.filter(entry => !(Array.isArray(entry) && isTargetReply(entry[1]?.set)));
        }
        for (const value of Object.values(node)) {
          if (value && typeof value === "object") stripReply(value);
        }
      };
      await page.route(/\/api\/(open|poll)$/, async route => {
        try {
          const response = await route.fetch();
          const body = await response.json();
          stripReply(body);
          await route.fulfill({ response, json: body });
        } catch {
          // Ignore long-poll requests aborted when the page or context closes.
        }
      });
    }

    await page.reload({ waitUntil: "domcontentloaded", timeout });
    await page.locator("#desk").waitFor({ state: "visible", timeout });
    await page.locator("[data-timeline-root]").waitFor({ state: "visible", timeout });

    // Wait until at least one timeline message renders after reload (so we don't race initial hydration).
    const afterReload = await waitForCondition("timeline messages after reload", async () => {
      const messages = await readTimelineMessages(page);
      return messages.length > 0 ? messages : null;
    }, timeout, signal);

    assertS1History(afterReload, { phase: "after reload" });

    const activeThreadButton = page.locator('#recent button[aria-current="page"]').first();
    await activeThreadButton.waitFor({ state: "visible", timeout });
    const activeThreadTitle = (await activeThreadButton.innerText()).trim();

    return {
      messagesBeforeReload: beforeReload.length,
      messagesAfterReload: afterReload.length,
      activeThreadTitle,
    };
  });

  return {
    scenario: "S1",
    ok: true,
    durationMs: Date.now() - startedAt,
    trace,
    screenshot,
    ...details,
  };
}

/** S2: Start a slow stream, click Stop mid-stream, assert no post-stop growth, send follow-up and reload. */
export async function runScenarioS2({
  browser,
  origin,
  data,
  packageDir = defaultPackageDir,
  remote,
  artifactsDir,
  spaceName = "Projekt Alfa",
  providerConfig = buildProviderConfig(),
  settleMs = 1500,
  timeout = 45_000,
  signal,
}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  mkdirSync(artifactsDir, { recursive: true });
  await writeProviderConfig({ data, remote }, providerConfig);

  const trace = join(artifactsDir, "s2-trace.zip");
  const screenshot = join(artifactsDir, "s2-after-reload.png");

  const details = await withTracedPage(browser, {
    tracePath: trace,
    screenshotPath: screenshot,
  }, async page => {
    await approveBrowserSession(page, { origin, data, packageDir, remote, timeout });
    await startThreadInSpace(page, spaceName, S2_LONG_PROMPT, { timeout });

    // Wait until streaming has visibly started (CHUNK-01 present) and Stop button is actionable.
    await waitForCondition("first streamed chunk CHUNK-01 and Stop button", async () => {
      const messages = await readTimelineMessages(page);
      const firstAssistant = messages.find(m => m.role === "assistant");
      const stopVisible = await page.locator("[data-composer-stop]").isVisible().catch(() => false);
      return Boolean(firstAssistant?.text.includes("CHUNK-01") && stopVisible);
    }, timeout, signal);

    await page.locator("[data-composer-stop]").click();

    // Wait until Stop lands (Stop button disappears).
    await page.locator("[data-composer-stop]").waitFor({ state: "hidden", timeout });

    const rightAfterStop = await readTimelineMessages(page);
    const stoppedAssistant = rightAfterStop.find(m => m.role === "assistant");
    assert.ok(stoppedAssistant && stoppedAssistant.text.includes("CHUNK-01"),
      `S2 (after Stop): expected partial reply containing CHUNK-01. Saw: ${JSON.stringify(rightAfterStop)}`);
    assert.ok(!stoppedAssistant.text.includes("CHUNK-15"),
      `S2 (after Stop): stream finished before Stop took effect (saw CHUNK-15).`);
    const stoppedText = stoppedAssistant.text;

    // Wait longer than multiple chunk intervals and assert no late chunks are appended.
    await delay(settleMs, undefined, { signal });
    const afterSettle = await readTimelineMessages(page);
    const settledAssistant = afterSettle.find(m => m.role === "assistant");
    assert.ok(settledAssistant, "S2 (after settle): interrupted assistant message disappeared.");
    assert.equal(
      settledAssistant.text,
      stoppedText,
      `S2 (after Stop): content grew after Stop! Before (${stoppedText.length} chars): ${JSON.stringify(stoppedText)} vs After (${settledAssistant.text.length} chars): ${JSON.stringify(settledAssistant.text)}`,
    );
    assert.ok(!settledAssistant.text.includes("LEAK-"),
      `S2 (after Stop): leaked post-interrupt chunks detected: ${JSON.stringify(settledAssistant.text)}`);

    // Send a follow-up message in the same thread.
    await sendMessage(page, S2_FOLLOWUP_PROMPT, { timeout });
    const beforeReload = await waitForAssistantComplete(page, {
      assistantIndex: 1,
      expectedText: S2_FOLLOWUP_REPLY,
      timeout,
      signal,
    });
    assertS2History(beforeReload, { phase: "before reload", expectedStoppedText: stoppedText });

    // Reload and verify both turns remain in order.
    await page.reload({ waitUntil: "domcontentloaded", timeout });
    await page.locator("#desk").waitFor({ state: "visible", timeout });
    const afterReload = await waitForCondition("both turns after reload", async () => {
      const messages = await readTimelineMessages(page);
      return messages.length >= 4 ? messages : null;
    }, timeout, signal);
    assertS2History(afterReload, { phase: "after reload", expectedStoppedText: stoppedText });

    return {
      stoppedText,
      messagesAfterReload: afterReload.length,
    };
  });

  return {
    scenario: "S2",
    ok: true,
    durationMs: Date.now() - startedAt,
    trace,
    screenshot,
    ...details,
  };
}

const SCENARIOS = { s1: runScenarioS1, s2: runScenarioS2, s3: runScenarioS3, s4: runScenarioS4, s5: runScenarioS5 };

/** Starts a clean Nostreka instance directly via kottos/nostreka.mjs (without Kottos). */
export async function startStandaloneNostreka({ data, packageDir = defaultPackageDir, overlay, signal }) {
  const args = [nostrekaScript, "run", "--data", resolve(data), "--package", resolve(packageDir)];
  if (overlay) args.push("--overlay", resolve(overlay));
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const done = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await done;
    }
  };
  if (signal) signal.addEventListener("abort", () => { child.kill("SIGTERM"); }, { once: true });

  const [line] = await Promise.race([
    once(child.stdout, "data"),
    done.then(() => { throw new Error(`kottos/nostreka.mjs exited early:\n${stderr}`); }),
  ]);
  const instance = JSON.parse(String(line));
  return { ...instance, stop };
}

function defaultUserPolicyPath() {
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configDir, "kottos", "policy.json");
}

const canonical = path => {
  const abs = resolve(path);
  try { return realpathSync(abs); } catch { return abs; }
};

function resolveKottosProfile({ profile, packageDir, policy }) {
  if (profile) {
    return { profilePath: resolve(profile), policyPath: policy ? resolve(policy) : undefined, cleanup: () => {} };
  }
  const pkg = canonical(packageDir || defaultPackageDir);
  if (pkg === canonical(defaultPackageDir)) {
    return { profilePath: defaultProfilePath, policyPath: policy ? resolve(policy) : undefined, cleanup: () => {} };
  }
  if (pkg === canonical(testPackageDir)) {
    return { profilePath: testProfilePath, policyPath: policy ? resolve(policy) : undefined, cleanup: () => {} };
  }
  const tempDir = mkdtempSync(join(tmpdir(), "kottos-profile-"));
  const profileDir = join(tempDir, "profile");
  mkdirSync(profileDir, { recursive: true });
  const baseProfile = JSON.parse(readFileSync(defaultProfilePath, "utf8"));
  const resolvedKottosDir = canonical(kottosDir);
  const files = [
    { path: resolvedKottosDir, access: "read" },
    { path: pkg, access: "read" },
  ];
  const customProfile = {
    ...baseProfile,
    command: [join(pkg, "node"), canonical(nostrekaScript), "run", "--package", pkg],
    permissions: {
      ...baseProfile.permissions,
      files,
    },
  };
  const profilePath = join(profileDir, "kottos.profile.json");
  writeFileSync(profilePath, JSON.stringify(customProfile, null, 2) + "\n");
  let policyPath = policy ? resolve(policy) : undefined;
  if (!policyPath && !existsSync(defaultUserPolicyPath())) {
    policyPath = join(tempDir, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ version: 1, files }, null, 2) + "\n");
  }
  return {
    profilePath,
    policyPath,
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  };
}

/** Opens a Nostreka session through the Kottos CLI and returns a handle that attaches evidence on close. */
export async function openKottosSession({
  kottosBin = "kottos",
  profile,
  packageDir,
  policy,
  stateDir,
  overlay,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const resolved = resolveKottosProfile({ profile, packageDir, policy });
  const args = ["open", resolved.profilePath, "--json"];
  if (resolved.policyPath) args.push("--policy", resolved.policyPath);
  if (stateDir) args.push("--state-dir", resolve(stateDir));
  if (overlay) args.push("--overlay", resolve(overlay));
  let stdout;
  try {
    ({ stdout } = await execFileAsync(kottosBin, args, { env: process.env, timeout: 150_000, signal }));
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`kottos open failed: ${detail || error.message}`);
  } finally {
    resolved.cleanup();
  }
  const parsed = JSON.parse(stdout);
  const session = parsed.session ?? parsed;
  const sessionId = session.id ?? session.session_id;
  const origin = session.endpoint || session.url || (session.port ? `http://${session.host || "127.0.0.1"}:${session.port}` : null);
  const data = session.volume_dir;
  if (!sessionId || !origin || !data) throw new Error(`Unexpected kottos open output: ${stdout}`);

  return {
    sessionId,
    origin,
    data,
    artifactsDir: session.artifacts_dir,
    session,
    async close({ result = "pass", screenshots = [], artifacts = [] } = {}) {
      const closeArgs = ["close", sessionId, "--result", result, "--json"];
      if (stateDir) closeArgs.push("--state-dir", resolve(stateDir));
      for (const s of screenshots) if (s && existsSync(s)) closeArgs.push("--screenshot", resolve(s));
      for (const a of artifacts) if (a && existsSync(a)) closeArgs.push("--artifact", resolve(a));
      const { stdout: closeOut } = await execFileAsync(kottosBin, closeArgs, { env: process.env, timeout: 60_000 });
      return JSON.parse(closeOut);
    },
  };
}

/** Tells whose copy it is on a machine that many worktrees share: the branch and the computer. */
async function sessionOwner(worktree) {
  const git = async (...args) => (await execFileAsync("git", ["-C", worktree, ...args])).stdout.trim();
  const branch = await git("symbolic-ref", "--short", "HEAD").catch(() => git("rev-parse", "--short", "HEAD")).catch(() => "unknown");
  return `${branch} on ${hostname()}`;
}

/** Runs kottos for a copy on another machine. Paths in its answers belong to that machine. */
async function kottosOnHost(kottosBin, host, args, signal) {
  try {
    const { stdout } = await execFileAsync(kottosBin, [...args, "--host", host, "--json"], { timeout: 300_000, signal });
    return JSON.parse(stdout);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    let failure;
    try { ({ error: failure } = JSON.parse(error.stdout)); } catch { /* Kottos is missing or was killed. */ }
    throw Object.assign(new Error(`kottos ${args[0]} on ${host} failed: ${failure?.message ?? (error.stderr?.trim() || error.message)}`), { code: failure?.code ?? error.code });
  }
}

/**
 * Opens a copy on another machine, or connects to one that already runs there (`session`).
 * The default package runs from the host's own nostreka@latest. Any other package is sent there first,
 * and so is the default one when an overlay was made for it and the host has another release.
 * `build` is a worktree to build there instead, and `image` one that was built there before.
 * `source` is the worktree that the copy tests, for its name in `kottos status`.
 */
export async function openHostSession({ kottosBin = "kottos", host, session: existing, packageDir = defaultPackageDir, overlay, build, image: built, source = build ?? overlay ?? kottosDir, signal }) {
  signal?.throwIfAborted();
  if (overlay && (build || built)) throw new Error("A package that was built on the host already has the web UI of its worktree.");
  const run = (...args) => kottosOnHost(kottosBin, host, args, signal);
  const temp = mkdtempSync(join(tmpdir(), "kottos-host-"));
  let session, imageSent = false;
  try {
    if (existing) {
      ({ session } = await run("connect", existing));
    } else {
      let ref = "nostreka@latest";
      const builtFor = overlay && JSON.parse(readFileSync(join(packageDir, "release.json"), "utf8"))?.build;
      if (build) built = (await buildOnHost({ host, source: build, signal })).image;
      if (built) ref = `nostreka@${built}`;
      else if (canonical(packageDir) !== canonical(defaultPackageDir) || (overlay && (await promotedBuild(run))?.build !== builtFor)) {
        const image = join(temp, "image");
        cpSync(canonical(packageDir), join(image, ".release/nostreka-ai"), {
          recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
        });
        for (const file of IMAGE_FILES) copyFileSync(join(kottosDir, file), join(image, file));
        ref = `nostreka@${(await run("image", "add", image)).image.id}`;
        imageSent = true;
      }
      const args = ["open", ref, "--owner", await sessionOwner(source)];
      if (overlay) {
        // Only the built web UI travels, not the worktree with its dependencies and private files.
        let bundle = resolve(overlay);
        if (!isPrebuiltOverlayBundle(bundle)) {
          bundle = join(temp, "overlay");
          await buildWebOverlay({ source: overlay, root: canonical(packageDir), out: bundle, signal });
        }
        args.push("--overlay", bundle);
      }
      ({ session } = await run(...args));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return {
    sessionId: session.id,
    imageSent,
    origin: session.endpoint,
    data: session.volume_dir,
    remote: { host, workDir: session.work_dir },
    session,
    /** What nostreka.mjs reported about the copy: its release, test package and overlay. */
    readInstance: async () => JSON.parse(await onHost(host, "cat", [join(session.volume_dir, "instance.json")], { signal })),
    async close({ result = "pass", screenshots = [], artifacts = [] } = {}) {
      return kottosOnHost(kottosBin, host, [
        "close", session.id, "--result", result,
        ...screenshots.flatMap(path => ["--screenshot", resolve(path)]),
        ...artifacts.flatMap(path => ["--artifact", resolve(path)]),
      ]);
    },
  };
}

/** Runs the requested scenarios against a fresh or existing Nostreka instance. */
export async function runConversationSuite({
  scenarios = Object.keys(SCENARIOS),
  origin,
  data,
  packageDir = defaultPackageDir,
  artifactsDir,
  kottosBin,
  kottosPolicy,
  kottosStateDir,
  kottosProfile,
  host,
  session,
  executablePath,
  overlay,
  providerConfig,
  injectReloadMessageLoss = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (origin && !data) {
    throw new Error("--origin requires --data <dir> so browser approvals and provider config target the same instance.");
  }
  if (session && !host) throw new Error("--session requires --host.");
  if (host && (origin || data || kottosPolicy || kottosStateDir)) {
    throw new Error("--host cannot be used with --origin, --data, --kottos-policy or --kottos-state-dir.");
  }
  if (session && overlay) throw new Error("--overlay starts a new copy, so it cannot be used with --session.");
  if (origin && overlay) throw new Error("--overlay starts a new copy, so it cannot be used with --origin.");
  const selected = scenarios.map(s => s.toLowerCase());
  for (const s of selected) {
    if (!Object.hasOwn(SCENARIOS, s)) throw new Error(`Unknown scenario "${s}". Expected ${Object.keys(SCENARIOS).join(", ")}, or all.`);
  }

  const outDir = artifactsDir ? resolve(artifactsDir) : mkdtempSync(join(tmpdir(), "kottos-n05-artifacts-"));
  mkdirSync(outDir, { recursive: true });

  const browser = await launchBrowser({ executablePath, handleSignals: !signal });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const evidence = () => {
    const files = readdirSync(outDir).filter(f => selected.includes(f.split("-")[0])).map(f => join(outDir, f));
    return { screenshots: files.filter(f => f.endsWith(".png")), artifacts: files.filter(f => f.endsWith("-trace.zip")) };
  };
  const results = [];
  let kottosSession = null;
  let standalone = null;
  let tempData = null;

  try {
    signal?.throwIfAborted();
    let targetOrigin = origin;
    let targetData = data;
    let remote;

    if (host) {
      const opened = await openHostSession({ kottosBin, host, session, packageDir, overlay, signal });
      if (!session) kottosSession = opened;
      ({ origin: targetOrigin, data: targetData, remote } = opened);
    } else if (kottosBin) {
      kottosSession = await openKottosSession({
        kottosBin,
        profile: kottosProfile,
        packageDir,
        policy: kottosPolicy,
        stateDir: kottosStateDir,
        overlay,
        signal,
      });
      targetOrigin = kottosSession.origin;
      targetData = kottosSession.data;
    } else if (!targetOrigin) {
      tempData = data ? resolve(data) : mkdtempSync(join(tmpdir(), "kottos-n05-data-"));
      standalone = await startStandaloneNostreka({ data: tempData, packageDir, overlay, signal });
      targetOrigin = standalone.origin;
      targetData = standalone.data;
    }

    for (const s of selected) {
      signal?.throwIfAborted();
      results.push(await SCENARIOS[s]({
        browser,
        origin: targetOrigin,
        data: targetData,
        packageDir,
        remote,
        artifactsDir: outDir,
        providerConfig,
        injectReloadMessageLoss,
        signal,
      }));
    }

    let kottosClose = null;
    if (kottosSession) {
      kottosClose = await kottosSession.close({
        result: "pass",
        ...evidence(),
      });
      kottosSession = null;
    }

    return {
      ok: true,
      mode: session || origin ? "attached" : host || kottosBin ? "kottos" : "standalone",
      ...(host ? { host } : {}),
      artifactsDir: outDir,
      results,
      ...(kottosClose ? { kottos: kottosClose } : {}),
    };
  } catch (error) {
    if (kottosSession) {
      await kottosSession.close({ result: signal?.aborted ? "canceled" : "fail", ...evidence() }).catch(() => {});
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
    if (standalone) await standalone.stop().catch(() => {});
    if (tempData && !data) rmSync(tempData, { recursive: true, force: true });
  }
}

const usage = `Usage:
  node kottos/conversation.mjs [--scenario s1,s2,s3,s4,s5|all] [--artifacts <dir>] [--package <dir>] [--overlay <dir>]
                               [--origin <url> --data <dir>]
                               [--host <ssh-destination> [--session <id>]]
                               [--with-kottos] [--kottos-bin <path>] [--kottos-policy <file>] [--kottos-state-dir <dir>]
                               [--provider-config <file>] [--inject-reload-loss]`;

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      scenario: { type: "string", default: "all" },
      artifacts: { type: "string" },
      package: { type: "string", default: process.env.NOSTREKA_AI_PACKAGE || defaultPackageDir },
      overlay: { type: "string" },
      origin: { type: "string" },
      data: { type: "string" },
      host: { type: "string" },
      session: { type: "string" },
      "with-kottos": { type: "boolean", default: false },
      "kottos-bin": { type: "string" },
      "kottos-policy": { type: "string" },
      "kottos-state-dir": { type: "string" },
      "provider-config": { type: "string" },
      "inject-reload-loss": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new Error(usage);
  if (values.origin && !values.data) {
    throw new Error("--origin requires --data <dir> so browser approvals and provider config target the same instance.");
  }
  const scenarios = values.scenario === "all"
    ? Object.keys(SCENARIOS)
    : values.scenario.split(",").map(s => s.trim()).filter(Boolean);
  const kottosBin = values["kottos-bin"] || (values["with-kottos"] ? "kottos" : undefined);
  const providerConfig = values["provider-config"]
    ? JSON.parse(readFileSync(resolve(values["provider-config"]), "utf8"))
    : undefined;
  return {
    help: false,
    scenarios,
    artifactsDir: values.artifacts,
    packageDir: values.package,
    overlay: values.overlay,
    origin: values.origin,
    data: values.data,
    host: values.host,
    session: values.session,
    kottosBin,
    kottosPolicy: values["kottos-policy"],
    kottosStateDir: values["kottos-state-dir"],
    providerConfig,
    injectReloadMessageLoss: values["inject-reload-loss"],
  };
}

async function main(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(usage);
    return;
  }
  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  }
  const summary = await runConversationSuite({ ...opts, signal: stopping.signal });
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

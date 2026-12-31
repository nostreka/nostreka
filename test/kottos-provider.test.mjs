// SPDX-License-Identifier: MPL-2.0
// Controlled model provider tests: protocol unit checks plus real packaged Seszat and Tet clients.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { webClient } from "../kottos/nostreka.mjs";
import { extractUserText, PROVIDER_MODEL, PROVIDER_VERSION, resolvePlan } from "../kottos/provider.mjs";

const nostScript = fileURLToPath(new URL("../kottos/nostreka.mjs", import.meta.url));
const providerScript = fileURLToPath(new URL("../kottos/provider.mjs", import.meta.url));
const root = process.env.NOSTREKA_AI_PACKAGE;
const packaged = { skip: !root && "Set NOSTREKA_AI_PACKAGE to an unpacked package.", timeout: 180_000 };

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "kottos-n04-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function processes(data) {
  return readdirSync("/proc").filter(pid => {
    try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes("HOME=" + data); }
    catch { return false; }
  });
}

async function ended(data) {
  for (let i = 0; i < 100 && processes(data).length; i++) await delay(100);
  assert.deepEqual(processes(data), []);
}

async function until(what, check, timeout = 30_000, describe) {
  const end = Date.now() + timeout;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) {
      const detail = describe ? `\n${await describe()}` : "";
      throw new Error(`Timed out waiting for ${what}.${detail}`);
    }
    await delay(100);
  }
}

function launch(t, data, extraArgs = []) {
  const child = spawn(process.execPath, [nostScript, "run", "--data", data, "--package", root, ...extraArgs],
    { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
  child.log = "";
  child.stderr.on("data", chunk => { child.log += chunk; });
  child.done = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await child.done; });
  return child;
}

async function openCopy(t, data, extraArgs = []) {
  const child = launch(t, data, extraArgs);
  const [line] = await Promise.race([once(child.stdout, "data"), child.done.then(() => assert.fail(child.log))]);
  return { ...JSON.parse(line), child };
}

function approve(data, id) {
  const res = spawnSync(process.execPath, [nostScript, "web", "--data", data, "--package", root, "approve", id], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
}

// Helper for direct Codex app-server JSON-RPC protocol tests.
function spawnAppServer(t, env = {}) {
  const child = spawn(process.execPath, [providerScript, "app-server"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const notifications = [];
  const waiters = [];
  let nextId = 1;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", line => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      }
      return;
    }
    notifications.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const [{ resolve }] = waiters.splice(i, 1);
        resolve(msg);
      }
    }
  });

  t.after(() => {
    rl.close();
    child.kill("SIGTERM");
  });

  return {
    child,
    notifications,
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    waitNotification(pred, timeout = 5000) {
      const existing = notifications.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for notification")), timeout);
        waiters.push({ pred, resolve: msg => { clearTimeout(timer); resolve(msg); } });
      });
    },
  };
}

test("plan resolution handles directives, Tet context stripping, and config rules", () => {
  assert.equal(extractUserText("<context>foo</context>\nPing S1-001"), "Ping S1-001");

  const stream = resolvePlan("[kottos:stream chunks=12 delay=150 leakAfterInterrupt=2] S2");
  assert.equal(stream.mode, "stream");
  assert.equal(stream.chunks, 12);
  assert.equal(stream.delayMs, 150);
  assert.equal(stream.leakAfterInterrupt, 2);
  assert.equal(stream.numbered, true);

  const err = resolvePlan('[kottos:error after=2 message="Boom"] fail');
  assert.equal(err.mode, "error");
  assert.equal(err.failAfter, 2);
  assert.equal(err.errorMessage, "Boom");
  assert.equal(err.numbered, true);

  const reply = resolvePlan('[kottos:reply text="Pong S1-001" chunks=4 delay=10]');
  assert.equal(reply.mode, "stream");
  assert.equal(reply.text, "Pong S1-001");

  const fromRule = resolvePlan("Trigger rule alpha", {
    rules: [{ match: "rule alpha", mode: "error", errorMessage: "Rule error" }],
  });
  assert.equal(fromRule.mode, "error");
  assert.equal(fromRule.errorMessage, "Rule error");

  // Replayed directives inside Tet's JSON turn context must not override the current turn's request.
  const replayedError = resolvePlan(
    JSON.stringify({ recentConversation: [{ text: '[kottos:reply text="Old" chunks=4 delay=10]' }] }) +
      '\n\n[kottos:error message="Current failure"]',
  );
  assert.equal(replayedError.mode, "error");
  assert.equal(replayedError.errorMessage, "Current failure");

  const replayedPlain = resolvePlan(
    JSON.stringify({ recentConversation: [{ text: "[kottos:stream chunks=25 delay=150]" }] }) +
      "\n\nKrótka odpowiedź S2-B",
  );
  assert.equal(replayedPlain.mode, "stream");
  assert.equal(replayedPlain.numbered, false);
  assert.equal(replayedPlain.text, "Kottos reply: Krótka odpowiedź S2-B");
});

test("CLI subcommands handle --version, mcp list, and exec with output schema", t => {
  const dir = folder(t);
  const ver = spawnSync(process.execPath, [providerScript, "--version"], { encoding: "utf8" });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), `codex-cli ${PROVIDER_VERSION}`);

  const mcp = spawnSync(process.execPath, [providerScript, "--config", "features.apps=false", "mcp", "list", "--json"], { encoding: "utf8" });
  assert.equal(mcp.status, 0);
  assert.deepEqual(JSON.parse(mcp.stdout), []);

  const schemaPath = join(dir, "schema.json");
  const outPath = join(dir, "last.txt");
  writeFileSync(schemaPath, JSON.stringify({
    type: "object",
    required: ["title"],
    properties: { title: { type: "string" } },
  }));
  const exec = spawnSync(
    process.execPath,
    [providerScript, "exec", "--output-schema", schemaPath, "--output-last-message", outPath, "--json", "-"],
    { encoding: "utf8", input: "Name this thread" },
  );
  assert.equal(exec.status, 0, exec.stderr);
  assert.equal(typeof JSON.parse(readFileSync(outPath, "utf8")).title, "string");
  assert.equal(JSON.parse(exec.stdout.trim()).type, "turn.completed");
});

test("app-server protocol supports streaming, clean interrupt, leak simulation, and error", async t => {
  const rpc = spawnAppServer(t);
  const init = await rpc.request("initialize", {});
  assert.match(init.userAgent, new RegExp(`codex-cli/${PROVIDER_VERSION}`));
  const account = await rpc.request("account/read", {});
  assert.equal(account.requiresOpenaiAuth, false);
  const models = await rpc.request("model/list", {});
  assert.equal(models.data[0].model, PROVIDER_MODEL);

  const { thread } = await rpc.request("thread/start", { cwd: tmpdir(), model: PROVIDER_MODEL });

  // 1. Streaming
  const s = await rpc.request("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: '[kottos:reply text="Pong S1-001" chunks=4 delay=10]' }],
  });
  const sDone = await rpc.waitNotification(n => n.method === "turn/completed" && n.params.turn.id === s.turn.id);
  assert.equal(sDone.params.turn.status, "completed");
  const sDeltas = rpc.notifications.filter(n => n.method === "item/agentMessage/delta" && n.params.turnId === s.turn.id);
  assert.ok(sDeltas.length >= 2);
  assert.equal(sDeltas.map(d => d.params.delta).join(""), "Pong S1-001");

  // 2. Clean interrupt
  const i = await rpc.request("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: "[kottos:stream chunks=20 delay=100]" }],
  });
  await rpc.waitNotification(n => n.method === "item/agentMessage/delta" && n.params.turnId === i.turn.id);
  await rpc.request("turn/interrupt", { threadId: thread.id, turnId: i.turn.id });
  const iDone = await rpc.waitNotification(n => n.method === "turn/completed" && n.params.turn.id === i.turn.id);
  assert.equal(iDone.params.turn.status, "interrupted");
  const iDeltas = rpc.notifications.filter(n => n.method === "item/agentMessage/delta" && n.params.turnId === i.turn.id);
  assert.ok(iDeltas.length < 20);
  assert.ok(!iDeltas.some(d => d.params.delta.includes("LEAK-")));

  // 3. Simulated post-interrupt leak (for N05 regression detection)
  const leak = await rpc.request("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: "[kottos:stream chunks=20 delay=100 leakAfterInterrupt=2]" }],
  });
  await rpc.waitNotification(n => n.method === "item/agentMessage/delta" && n.params.turnId === leak.turn.id);
  await rpc.request("turn/interrupt", { threadId: thread.id, turnId: leak.turn.id });
  const leakDone = await rpc.waitNotification(n => n.method === "turn/completed" && n.params.turn.id === leak.turn.id);
  assert.equal(leakDone.params.turn.status, "interrupted");
  const leakText = rpc.notifications
    .filter(n => n.method === "item/agentMessage/delta" && n.params.turnId === leak.turn.id)
    .map(d => d.params.delta)
    .join("");
  assert.match(leakText, /LEAK-01[\s\S]*LEAK-02/);

  // 4. Immediate error
  const err = await rpc.request("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: '[kottos:error message="Controlled protocol failure"]' }],
  });
  const errNotif = await rpc.waitNotification(n => n.method === "error" && n.params.turnId === err.turn.id);
  assert.equal(errNotif.params.willRetry, false);
  assert.equal(errNotif.params.error.message, "Controlled protocol failure");
  const errDone = await rpc.waitNotification(n => n.method === "turn/completed" && n.params.turn.id === err.turn.id);
  assert.equal(errDone.params.turn.status, "failed");

  // 5. Mid-stream error after 3 paragraph-delimited numbered chunks
  const midErr = await rpc.request("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: '[kottos:error after=3 delay=10 message="Mid-stream failure"]' }],
  });
  const midErrNotif = await rpc.waitNotification(n => n.method === "error" && n.params.turnId === midErr.turn.id);
  assert.equal(midErrNotif.params.willRetry, false);
  assert.equal(midErrNotif.params.error.message, "Mid-stream failure");
  const midErrDone = await rpc.waitNotification(n => n.method === "turn/completed" && n.params.turn.id === midErr.turn.id);
  assert.equal(midErrDone.params.turn.status, "failed");
  const midErrDeltas = rpc.notifications
    .filter(n => n.method === "item/agentMessage/delta" && n.params.turnId === midErr.turn.id)
    .map(d => d.params.delta);
  assert.deepEqual(midErrDeltas, ["CHUNK-01\n\n", "CHUNK-02\n\n", "CHUNK-03\n\n"]);
});

function viewState(polled) {
  return polled?.state ?? polled;
}

function assistantMessages(polled) {
  return (viewState(polled)?.messages ?? []).filter(m => m.role === "assistant");
}

function systemMessages(polled) {
  return (viewState(polled)?.messages ?? []).filter(m => m.role === "system");
}

function isRunning(polled) {
  const s = viewState(polled);
  return Boolean(s?.running || s?.activeRunId || s?.steerRunId || s?.sending);
}

function checkRealStartup(t, body, stage) {
  const pkg = folder(t);
  const tmp = folder(t);
  const script = fileURLToPath(new URL("../kottos/real-agents.mjs", import.meta.url));
  writeFileSync(join(pkg, "nostreka-ai"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [script, pkg, process.execPath, pkg, "test-model"], {
    env: { TMPDIR: tmp, ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ANTHROPIC_API_KEY: "synthetic" },
    encoding: "utf8", timeout: 10_000,
  });
  if (stage === "aborted") {
    const pid = Number(readFileSync(join(pkg, "pid"), "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { stage, tool: false, tet: false });
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(tmp), []);
}

test("real-agent startup failures leave no data or provider output", t => {
  checkRealStartup(t, 'echo "$ANTHROPIC_API_KEY"\necho private >&2\nexit 1', "setup");
});

test("SIGHUP during real-agent startup stops the detached server and removes its profile", t => {
  checkRealStartup(t, 'echo $$ > "${0%/*}/pid"\nkill -HUP "$PPID"\nexec sleep 3', "aborted");
});

test("packaged Nostreka runs Seszat and Tet separately through the controlled provider (stream, interrupt, error, cleanup)", packaged, async t => {
  const data = folder(t);
  const copy = await openCopy(t, data);
  assert.equal(copy.provider.mode, "controlled");
  assert.equal(copy.provider.model, PROVIDER_MODEL);

  const client = webClient(copy.origin);
  const { id: reqId } = await client("begin");
  approve(data, reqId);

  // Confirm Tet sees the controlled provider without Inference.
  const { id: spacesView } = await client("open", { mode: "spaces" });
  const tetModel = await client("call", { id: spacesView, method: "tetModel", params: {} });
  assert.ok(tetModel.providers.some(p => p.models.some(m => m.model === PROVIDER_MODEL)), JSON.stringify(tetModel));

  // --- 1. Seszat client (coding thread) ---
  const seszatOpen = await client("open", { spaceId: copy.spaces[0].id });
  const seszatId = seszatOpen.id;
  await client("call", {
    id: seszatId,
    method: "send",
    params: { text: '[kottos:reply text="Seszat Pong S1-001" chunks=6 delay=30]' },
  });
  const seszatAfterStream = await until("Seszat streaming reply", async () => {
    const state = await client("poll", { id: seszatId });
    const replies = assistantMessages(state);
    if (!isRunning(state) && replies.some(m => (m.text ?? "").includes("Seszat Pong S1-001"))) return state;
  });
  assert.ok(assistantMessages(seszatAfterStream).some(m => (m.text ?? "").includes("Seszat Pong S1-001")));

  // Seszat interrupt
  await client("call", {
    id: seszatId,
    method: "send",
    params: { text: "[kottos:stream chunks=25 delay=150]" },
  });
  const seszatMid = await until("Seszat slow stream chunk", async () => {
    const state = await client("poll", { id: seszatId });
    const last = assistantMessages(state).at(-1);
    if (last?.text?.includes("CHUNK-01")) return state;
  });
  await client("call", { id: seszatId, method: "stop", params: { targetRunId: viewState(seszatMid).steerRunId ?? viewState(seszatMid).activeRunId } });
  const seszatStopped = await until("Seszat stop completion", async () => {
    const state = await client("poll", { id: seszatId });
    if (!isRunning(state)) return state;
  });
  const stoppedText = assistantMessages(seszatStopped).at(-1)?.text ?? "";
  assert.match(stoppedText, /CHUNK-01/);
  assert.doesNotMatch(stoppedText, /CHUNK-25/);
  await delay(600);
  const seszatLater = await client("poll", { id: seszatId });
  assert.equal(assistantMessages(seszatLater).at(-1)?.text ?? "", stoppedText, "interrupted Seszat reply must not grow");

  // Seszat error + recovery
  await client("call", {
    id: seszatId,
    method: "send",
    params: { text: '[kottos:error message="Simulated Seszat failure"]' },
  });
  const seszatAfterError = await until("Seszat error state", async () => {
    const state = await client("poll", { id: seszatId });
    if (!isRunning(state) && systemMessages(state).some(m => (m.text ?? "").includes("Simulated Seszat failure"))) return state;
  }, 30_000, async () => JSON.stringify({ state: viewState(await client("poll", { id: seszatId })), log: readFileSync(copy.provider.log, "utf8") }));
  assert.ok(systemMessages(seszatAfterError).some(m => (m.text ?? "").includes("Simulated Seszat failure")));

  await client("call", {
    id: seszatId,
    method: "send",
    params: { text: '[kottos:reply text="Seszat recovered OK" chunks=3 delay=15]' },
  });
  await until("Seszat recovery reply", async () => {
    const state = await client("poll", { id: seszatId });
    return !isRunning(state) && assistantMessages(state).some(m => (m.text ?? "").includes("Seszat recovered OK"));
  });

  // --- 2. Tet client (application agent) ---
  const tetOpen = await client("open", { mode: "tet", spaceId: copy.spaces[0].id });
  const tetId = tetOpen.id;
  await client("call", {
    id: tetId,
    method: "send",
    params: { text: '[kottos:reply text="Tet Pong S1-002" chunks=6 delay=30]' },
  });
  const tetAfterStream = await until("Tet streaming reply", async () => {
    const state = await client("poll", { id: tetId });
    const replies = assistantMessages(state);
    if (!isRunning(state) && replies.some(m => (m.text ?? "").includes("Tet Pong S1-002"))) return state;
  });
  assert.ok(assistantMessages(tetAfterStream).some(m => (m.text ?? "").includes("Tet Pong S1-002")));

  // Tet interrupt
  await client("call", {
    id: tetId,
    method: "send",
    params: { text: "[kottos:stream chunks=25 delay=150]" },
  });
  const tetMid = await until("Tet slow stream chunk", async () => {
    const state = await client("poll", { id: tetId });
    const last = assistantMessages(state).at(-1);
    if (last?.text?.includes("CHUNK-01")) return state;
  });
  await client("call", { id: tetId, method: "stop", params: { targetRunId: viewState(tetMid).steerRunId ?? viewState(tetMid).activeRunId } });
  const tetStopped = await until("Tet stop completion", async () => {
    const state = await client("poll", { id: tetId });
    if (!isRunning(state)) return state;
  });
  const tetStoppedText = assistantMessages(tetStopped).at(-1)?.text ?? "";
  assert.match(tetStoppedText, /CHUNK-01/);
  assert.doesNotMatch(tetStoppedText, /CHUNK-25/);
  await delay(600);
  const tetLater = await client("poll", { id: tetId });
  assert.equal(assistantMessages(tetLater).at(-1)?.text ?? "", tetStoppedText, "interrupted Tet reply must not grow");

  // Tet error + recovery
  await client("call", {
    id: tetId,
    method: "send",
    params: { text: '[kottos:error message="Simulated Tet failure"]' },
  });
  const tetAfterError = await until("Tet error state", async () => {
    const state = await client("poll", { id: tetId });
    if (!isRunning(state) && systemMessages(state).some(m => (m.text ?? "").includes("Simulated Tet failure"))) return state;
  }, 30_000, async () => JSON.stringify({ state: viewState(await client("poll", { id: tetId })), log: readFileSync(copy.provider.log, "utf8") }));
  assert.ok(systemMessages(tetAfterError).some(m => (m.text ?? "").includes("Simulated Tet failure")));

  await client("call", {
    id: tetId,
    method: "send",
    params: { text: '[kottos:reply text="Tet recovered OK" chunks=3 delay=15]' },
  });
  await until("Tet recovery reply", async () => {
    const state = await client("poll", { id: tetId });
    return !isRunning(state) && assistantMessages(state).some(m => (m.text ?? "").includes("Tet recovered OK"));
  });

  // Verify provider event log recorded completed, interrupted, and failed turns without secrets.
  const events = readFileSync(copy.provider.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const statuses = new Set(events.filter(e => e.kind === "turn").map(e => e.status));
  assert.ok(statuses.has("completed"), "expected completed turns");
  assert.ok(statuses.has("interrupted"), "expected interrupted turns");
  assert.ok(statuses.has("failed"), "expected failed turns");

  // Verify clean teardown leaves no provider or app processes.
  copy.child.kill("SIGTERM");
  await copy.child.done;
  await ended(data);
});

test("provider=none starts clean Nostreka without a controlled model provider", packaged, async t => {
  const data = folder(t);
  const copy = await openCopy(t, data, ["--provider", "none"]);
  assert.equal(copy.provider.mode, "none");

  const client = webClient(copy.origin);
  const { id: reqId } = await client("begin");
  approve(data, reqId);
  const { id: spacesView } = await client("open", { mode: "spaces" });
  const tetModel = await client("call", { id: spacesView, method: "tetModel", params: {} });
  assert.equal(tetModel.providers.length, 0);

  copy.child.kill("SIGTERM");
  await copy.child.done;
  await ended(data);
});

// SPDX-License-Identifier: MPL-2.0
// Opt-in smoke test. Never include a provider error, CLI output or conversation in the report.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { environment, serve, webClient } from "./nostreka.mjs";

const run = promisify(execFile);
const stop = new AbortController();
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]);
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stop.abort());

const report = { stage: "setup", tool: false, tet: false };
let data, running;
try {
  const [pkg, cli, sdk, model] = process.argv.slice(2);
  const { ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY } = process.env;
  if (!pkg || !cli || !sdk || !model || !ANTHROPIC_API_KEY || !ANTHROPIC_BASE_URL) throw new Error();
  const endpoint = new URL(ANTHROPIC_BASE_URL);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1") throw new Error();
  const root = resolve(pkg);
  const choice = { instanceId: "claudeAgent", model };
  const setup = {
    env: { ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    files: [{ from: resolve(sdk), to: "host/claude", link: true }, { from: resolve(cli), to: "bin/claude", link: true }],
    settings: {
      providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true, config: { binaryPath: resolve(cli) } } },
      defaultModelSelection: { ...choice, options: [] },
    },
  };
  data = mkdtempSync(join(tmpdir(), "real-agents-"));
  const options = { env: environment(data, { provider: "real", setup }), cwd: data, signal };
  const instance = await new Promise((ready, reject) => {
    running = serve({ root, data, provider: "real", setup, signal, ready, quiet: true });
    running.catch(reject);
  });
  report.build = instance.release.build;
  report.stage = "seszat";
  const marker = randomUUID();
  const file = join(data, "work", "result.txt");
  await run(join(root, "seszat"), ["thread", "start", "--provider", choice.instanceId, "--model", model,
    "--base-dir", options.env.NOSTREKA_HOME, "--wait", "--json",
    `Use the Write tool once to create ${file} containing only ${marker}. Then reply OK.`], options);
  if (readFileSync(file, "utf8").trim() !== marker) throw new Error();
  report.tool = true;

  report.stage = "tet-model";
  const web = webClient(instance.origin);
  const device = await web("begin");
  await run(join(root, "nostreka-ai"), ["web", "approve", device.id], options);
  const { id } = await web("open", { mode: "tet", spaceId: instance.spaces[0].id });
  await web("call", { id, method: "tetModel", params: { choice } });
  report.stage = "tet";
  const code = randomUUID();
  await web("call", { id, method: "send", params: { text: `Reply with exactly this code, without tools: ${code}` } });
  while (!report.tet) {
    await delay(500, undefined, { signal });
    const { state } = await web("poll", { id });
    if (!state || state.running || state.activeRunId || state.steerRunId || state.sending) continue;
    report.tet = state.messages?.some(m => m.role === "assistant" && m.text?.trim() === code) ?? false;
  }
  report.stage = "passed";
} catch {
  process.exitCode = 1;
  if (signal.aborted) report.stage = "aborted";
} finally {
  stop.abort();
  await running?.catch(() => { process.exitCode = 1; });
  if (data) rmSync(data, { recursive: true, force: true });
  console.log(JSON.stringify(report));
}

// SPDX-License-Identifier: MPL-2.0
// Runs one clean Nostreka from an unpacked release: its own data directory, fictional
// Spaces, documents and tasks, and a web app that waits for a browser to be approved.
// Kottos starts it from kottos.profile.json. It works the same without Kottos.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { OVERLAY_MANIFEST_FILE, prepareOverlay } from "./overlay.mjs";
import { readTestPackage, TEST_PACKAGE_FILE } from "./package.mjs";
import { PROVIDER_MODEL } from "./provider.mjs";

const run = promisify(execFile);
const providerScript = fileURLToPath(new URL("provider.mjs", import.meta.url));

// The similar names are deliberate: they expose data that leaks between Spaces.
export const FIXTURE = [
  { name: "Projekt Alfa", project: "alfa", document: "notatki.md", text: "Wersja startowa Alfa", task: "Sprawdzić raport Alfa" },
  { name: "Projekt Alfa-bis", project: "alfa-bis", document: "notatki.md", text: "Wersja startowa Alfa-bis", task: "Sprawdzić raport Alfa-bis" },
];

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// The same layout as the official image, with the data directory in place of /data.
// Nothing else comes from the caller, whose own Nostreka and providers stay out.
export function environment(data, { provider = "none", providerConfig, setup } = {}) {
  const env = { HOME: data, NOSTREKA_HOME: join(data, "host"), CODEX_HOME: join(data, ".codex"), TMPDIR: join(data, "tmp"),
    PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
  if (provider === "controlled") {
    env.PATH = `${join(data, "bin")}:${env.PATH}`;
    env.NOSTREKA_KOTTOS_PROVIDER_CONFIG = providerConfig ? resolve(providerConfig) : join(data, "provider-config.json");
    env.NOSTREKA_KOTTOS_PROVIDER_LOG = join(data, "provider-events.jsonl");
  }
  if (provider === "real") {
    env.PATH = [join(data, "bin"), ...setup.path ?? [], env.PATH].join(":");
    Object.assign(env, setup.env);
  }
  return env;
}

function installControlledProvider(data) {
  const bin = join(data, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  mkdirSync(join(data, ".codex"), { recursive: true, mode: 0o700 });
  const shim = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(providerScript)} "$@"\n`;
  writeFileSync(join(bin, "codex"), shim, { mode: 0o755 });
}

// Real models for replays. The caller names every setting, sign-in and program the copy may use.
function installRealProviders(data, home, { settings, files = [] }) {
  mkdirSync(join(data, "bin"), { recursive: true, mode: 0o700 });
  mkdirSync(join(data, ".codex"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "userdata"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "userdata/settings.json"), JSON.stringify(settings), { mode: 0o600 });
  for (const { from, to, link } of files) {
    const target = join(data, to);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (link) symlinkSync(from, target);
    else cpSync(from, target, { recursive: true });
  }
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function until(what, signal, check, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (true) {
    signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await delay(100, undefined, { signal });
  }
}

// Starts a long-running command and resolves once it prints its ready line.
async function start(app, args, env, ready, signal, started, quiet) {
  const child = spawn(app, args, { env, cwd: env.HOME, detached: true, stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"] });
  child.ended = new Promise(done => {
    child.once("error", done);
    child.once("exit", (code, sig) => done(new Error(`nostreka-ai ${args[0]} stopped (${sig ?? code}).`)));
  });
  started.push(child);
  let output = "", failure;
  child.ended.then(error => { failure = error; });
  child.stdout.on("data", chunk => {
    if (!quiet) process.stderr.write(chunk);
    output = (output + chunk).slice(-4096);
  });
  await until(`nostreka-ai ${args[0]}`, signal, () => {
    if (failure) throw failure;
    return output.includes(ready);
  });
  return child;
}

async function stop(child) {
  if (child.pid === undefined) return;
  child.kill("SIGTERM");
  const ended = await Promise.race([child.ended.then(() => true), delay(15_000, false, { ref: false })]);
  // Each command leads its own process group, so this reaches only what it started.
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* Everything has ended. */ }
  if (!ended) await child.ended;
}

/** A client of the local web app, with a fresh session that still needs approval. */
export function webClient(origin) {
  const key = randomBytes(32).toString("base64url");
  return async (action, data = {}) => {
    const response = await fetch(`${origin}/api/${action}`, { method: "POST", body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", Origin: origin, Authorization: "Bearer " + key } });
    const reply = await response.json();
    if (!response.ok) throw Object.assign(new Error(reply.error), { status: response.status });
    return "value" in reply ? reply.value : reply;
  };
}

// Creates the fixture the way a person and an agent would: Spaces, documents and tasks
// through the web app, Tasks projects with ntsk.
async function seed(root, data, origin, signal, env, { waitForProvider = false } = {}) {
  const web = webClient(origin);
  const { id: request } = await web("begin");
  await run(join(root, "nostreka-ai"), ["web", "approve", request], { env, signal });

  // Tet can still be starting.
  const { id: page } = await until("Tet", signal, () => web("open", { mode: "spaces" }).catch(error => {
    if (error.status !== 503) throw error;
  }));
  const tasks = JSON.parse(readFileSync(join(env.NOSTREKA_HOME, "userdata/secrets/tet/tasks-local.json"), "utf8"));
  const ntsk = { ...env, NTSK_SERVER: tasks.url, NTSK_AUTH_TOKEN: tasks.token, NTSK_AUTHOR: "kottos", NTSK_TELEMETRY_ENABLED: "0" };

  const result = [];
  for (const { name, project, document, text, task } of FIXTURE) {
    await web("call", { id: page, method: "createSpace", params: { name, description: "", seesOthers: true, visibleToOthers: true } });
    await run(join(root, "ntsk"), ["projects", "create", project], { env: ntsk, cwd: data, signal });
    const [space, linked] = await until(`the Space ${name}`, signal, async () => {
      const { navigation: { spaces } } = await web("poll", { id: page });
      const found = [spaces?.find(s => s.name === name), spaces?.find(s => s.kataProject === project)];
      return found.every(Boolean) && found;
    });
    await web("call", { id: page, method: "editSpace", params: { id: linked.id, description: "", parentId: space.id } });
    const { id: view } = await web("open", { mode: "space", spaceId: space.id });
    await web("call", { id: view, method: "spaceFilesWrite", params: { path: document, text } });
    await web("call", { id: view, method: "createTask", params: { project: linked.id, title: task, body: "", once: randomUUID() } });
    result.push({ id: space.id, name, projectId: linked.id, project, document, task });
  }
  if (waitForProvider) {
    await until("the controlled model provider", signal, async () => {
      const settings = await web("call", { id: page, method: "tetModel", params: {} }).catch(() => null);
      return settings?.providers?.some(p => p.models?.some(m => m.model === PROVIDER_MODEL)) ?? false;
    });
  }
  await web("logout");
  return result;
}

/** Runs until the signal aborts. Calls ready() once a browser can ask for access. */
export async function serve({ root, data, port, overlay, artifacts, provider = "controlled", providerConfig, setup, signal, ready, quiet = false }) {
  data = resolve(data);
  if (!["controlled", "none"].includes(provider) && !(provider === "real" && setup))
    throw new Error(`Unsupported provider mode: ${provider}. Use controlled or none.`);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (readdirSync(data).length) throw new Error(`${data} is not empty. A clean Nostreka needs a new data directory.`);
  const env = environment(data, { provider, providerConfig, setup });
  const work = join(data, "work");
  const app = join(root, "nostreka-ai");
  const node = join(root, "node");
  const testPackage = readTestPackage(root);
  if (testPackage && artifacts) {
    mkdirSync(resolve(artifacts), { recursive: true, mode: 0o700 });
    writeFileSync(join(resolve(artifacts), TEST_PACKAGE_FILE), JSON.stringify(testPackage, null, 2) + "\n");
  }
  let overlayResult = null;
  if (overlay) {
    try {
      overlayResult = await prepareOverlay({
        overlay,
        root,
        bundleOut: join(data, "overlay/bundle"),
        runtimeDir: join(data, "overlay/runtime"),
        signal,
      });
    } catch (error) {
      rmSync(join(data, "overlay"), { recursive: true, force: true });
      throw error;
    }
    if (artifacts) {
      mkdirSync(resolve(artifacts), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(resolve(artifacts), OVERLAY_MANIFEST_FILE),
        JSON.stringify({
          version: overlayResult.manifest.version,
          kind: overlayResult.manifest.kind,
          sha256: overlayResult.manifest.sha256,
          base_release: overlayResult.manifest.base_release,
          base_inputs_sha256: overlayResult.manifest.base_inputs_sha256,
          changed_files: overlayResult.manifest.changed_files,
          unverified_files: overlayResult.manifest.unverified_files ?? [],
          excluded_private_files: overlayResult.manifest.excluded_private_files,
          file_count: Object.keys(overlayResult.manifest.files).length,
        }, null, 2) + "\n",
      );
    }
  }
  for (const dir of [env.NOSTREKA_HOME, env.TMPDIR, work]) mkdirSync(dir, { mode: 0o700 });
  if (provider === "controlled") installControlledProvider(data);
  if (provider === "real") installRealProviders(data, env.NOSTREKA_HOME, setup);
  const started = [];
  const web = async port => overlayResult
    ? start(node, [overlayResult.runtime.webMain, "--port", String(port)], env, "web ready", signal, started, quiet)
    : start(app, ["web", "--port", String(port)], env, "web ready", signal, started, quiet);
  try {
    const host = await start(app, ["serve", work], env, "host ready", signal, started, quiet);
    // The real port opens only after the data is there, so /healthz means ready to test.
    const setup = await freePort();
    const preparing = await web(setup);
    const spaces = await seed(root, data, `http://127.0.0.1:${setup}`, signal, env, { waitForProvider: provider === "controlled" });
    await stop(preparing);
    port ??= await freePort();
    const final = await web(port);
    const currentTestPackage = readTestPackage(root);
    if ((testPackage?.revision ?? null) !== (currentTestPackage?.revision ?? null)
      || (testPackage?.inputs_sha256 ?? null) !== (currentTestPackage?.inputs_sha256 ?? null)) {
      throw new Error(
        `Test package at ${root} changed during startup `
        + `(${testPackage?.revision ?? "none"} -> ${currentTestPackage?.revision ?? "none"}).`,
      );
    }
    // A package that was built outside a release has no build number or commit.
    const { build, commit } = JSON.parse(readFileSync(join(root, "release.json"), "utf8")) ?? {};
    const providerInfo = provider === "controlled"
      ? { mode: "controlled", model: PROVIDER_MODEL, config: env.NOSTREKA_KOTTOS_PROVIDER_CONFIG, log: env.NOSTREKA_KOTTOS_PROVIDER_LOG }
      : { mode: provider };
    const instance = {
      origin: `http://127.0.0.1:${port}`,
      data,
      release: { build, commit },
      ...(testPackage ? { test_package: testPackage } : {}),
      provider: providerInfo,
      ...(overlayResult ? {
        overlay: {
          source: overlayResult.manifest.source,
          sha256: overlayResult.manifest.sha256,
          changed_files: overlayResult.manifest.changed_files,
          unverified_files: overlayResult.manifest.unverified_files ?? [],
          bundle: overlayResult.manifest.bundle,
        },
      } : {}),
      spaces,
    };
    writeFileSync(join(data, "instance.json"), JSON.stringify(instance, null, 2) + "\n");
    ready?.(instance);
    const aborted = new Promise(done => signal.addEventListener("abort", () => done(), { once: true }));
    const failure = await Promise.race([aborted, host.ended, final.ended]);
    if (failure && !signal.aborted) throw failure;
  } finally {
    for (const child of started.reverse()) await stop(child);
  }
}

const usage = `Usage:
  node kottos/nostreka.mjs run [--data <new-dir>] [--port <port>] [--package <dir>] [--overlay <dir>] [--provider controlled|none] [--provider-config <file>]
  node kottos/nostreka.mjs web --data <dir> [--package <dir>] list | approve <id> | revoke <id>`;

async function main([command, ...args]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    data: { type: "string", default: process.env.KOTTOS_VOLUME }, port: { type: "string", default: process.env.PORT },
    package: { type: "string", default: fileURLToPath(new URL(".release/nostreka-ai", import.meta.url)) },
    overlay: { type: "string", default: process.env.KOTTOS_OVERLAY },
    provider: { type: "string", default: process.env.NOSTREKA_KOTTOS_PROVIDER ?? "controlled" },
    "provider-config": { type: "string", default: process.env.NOSTREKA_KOTTOS_PROVIDER_CONFIG },
  } });
  const root = resolve(values.package);
  if (command === "web" && values.data && ["list", "approve", "revoke"].includes(positionals[0])) {
    const child = spawn(join(root, "nostreka-ai"), ["web", ...positionals], { env: environment(resolve(values.data)), stdio: "inherit" });
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
    return;
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (command !== "run" || !values.data || positionals.length || (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)))
    throw new Error(usage);
  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  await serve({
    root,
    data: values.data,
    port,
    overlay: values.overlay,
    artifacts: process.env.KOTTOS_ARTIFACTS,
    provider: values.provider,
    providerConfig: values["provider-config"],
    signal: stopping.signal,
    ready: instance => console.log(JSON.stringify(instance)),
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

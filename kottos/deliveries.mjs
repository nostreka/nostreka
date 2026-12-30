// SPDX-License-Identifier: MPL-2.0
// Replays synthetic conversations about files with real models on clean copies of Nostreka and
// counts what the agents really handed over. See "Replaying file deliveries" in README.md.
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { SCENARIOS } from "./deliveries/scenarios.mjs";
import { COUNTS, problem, score, textOf } from "./deliveries/score.mjs";
import { environment, serve, webClient } from "./nostreka.mjs";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const turnTimeout = 6 * 60_000;

// Group revisions by document, but download the exact attachment of this turn.
export function publishedDelivery(file) {
  return { kind: "file", name: file.name, document: file.fileId ?? file.id, id: file.id };
}

// Tet's card identifies the download in ref and the worker's document separately.
export function tetDelivery({ name, ref, documentId }) {
  return publishedDelivery({ name, id: ref.fileId, fileId: documentId });
}

function parse(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

// Tool results nest differently in every harness, so look for the published object at any depth.
function find(value, key, depth = 0) {
  value = parse(value);
  if (!value || typeof value !== "object" || depth > 6) return;
  if (value[key] && typeof value[key] === "object") return value[key];
  for (const part of Object.values(value)) {
    const found = find(part, key, depth + 1);
    if (found) return found;
  }
}

/** Absolute paths that a message links or names, without line numbers. */
export function localPaths(text) {
  const linked = [...text.matchAll(/\]\(<?(?:file:\/\/)?(\/[^)>\n]+?)>?\)/g)].map(match => match[1]);
  const named = [...text.matchAll(/`(\/[^`\n]+)`/g)].map(match => match[1]);
  return [...new Set([...linked, ...named].map(path => {
    path = path.replace(/:\d+(?::\d+)?$/, "");
    try { return decodeURIComponent(path); } catch { return path; }
  }))];
}

/** Deletes folders that lie directly in `root`. False when there is none or one lies elsewhere. */
export function removeFolders(root, folders) {
  if (!folders.length || folders.some(folder => !folder || dirname(resolve(folder)) !== resolve(root))) return false;
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  return folders.every(folder => !existsSync(folder));
}

class Copy {
  constructor({ root, data, setup, instance }) {
    Object.assign(this, { root, data, instance, host: join(data, "host") });
    this.env = environment(data, { provider: "real", setup });
    this.state = new DatabaseSync(join(this.host, "userdata/state.sqlite"), { readOnly: true });
  }

  items(threadId) {
    return this.state.prepare(`SELECT turn_item_id AS id, run_id AS run, type, payload_json AS payload FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ? ORDER BY ordinal`).all(threadId).map(({ payload, ...row }) => ({ ...JSON.parse(payload), ...row }));
  }

  attachment(id) {
    const dir = join(this.host, "userdata/attachments");
    const name = readdirSync(dir).find(name => name === id || name.startsWith(id + "."));
    return name && readFileSync(join(dir, name));
  }

  async thread(args, message) {
    const { stdout } = await run(join(this.root, "seszat"), ["thread", ...args, "--base-dir", this.host, "--wait", "--json", message],
      { env: this.env, cwd: this.data, timeout: turnTimeout, maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  // Everything handed over in items that were not there before the turn.
  files(threadId, seen) {
    const files = [];
    for (const item of this.items(threadId)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const page = find(item.output, "htmlRender"), file = find(item.output, "publishedFile");
      if (page?.attachmentId) files.push({ kind: "page", name: page.title + ".html", document: page.fileId, id: page.attachmentId });
      if (file?.id) files.push(publishedDelivery(file));
      if (item.type !== "assistant_message") continue;
      for (const path of localPaths(item.text ?? "")) {
        if (existsSync(path) && statSync(path).isFile()) files.push({ kind: "link", name: basename(path), path });
      }
    }
    return files.map(file => {
      const bytes = file.path ? readFileSync(file.path) : this.attachment(file.id);
      return { ...file, size: bytes?.length ?? 0, text: bytes ? textOf(file.name, bytes) : "" };
    });
  }

  /** Deletes the threads' own work folders. False when one of them may still hold the files. */
  removeWork(threadIds) {
    const read = this.state.prepare("SELECT payload_json AS payload FROM orchestration_v2_projection_threads WHERE thread_id = ?");
    return removeFolders(join(this.host, "scratch"), threadIds.map(id => JSON.parse(read.get(id)?.payload ?? "{}").workspaceRoot));
  }

  /** A browser that was never here before, approved like a person's second device. */
  async device() {
    const web = webClient(this.instance.origin);
    const { id } = await web("begin");
    await run(join(this.root, "nostreka-ai"), ["web", "approve", id], { env: this.env });
    return web;
  }
}

async function settle(check, timeout = turnTimeout) {
  for (const end = Date.now() + timeout; Date.now() < end; await delay(500)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error("The turn did not finish in time.");
}

// Tet shows the files of delegated work on the card of that work, other threads on the message.
const attached = state => [...(state.messages ?? []).flatMap(message => (message.files ?? []).map(file => ({ name: file.name, ref: file.ref ?? { ...message.ref, fileId: file.id } }))),
  ...replies(state).flatMap(reply => reply.files ?? [])];
const replies = state => (state.matters ?? []).flatMap(matter => matter.replies ?? []);

// Opens the thread on a second device after the work folder is gone and downloads every attachment.
async function reopen(copy, open, delivered) {
  const web = await copy.device();
  try {
    const page = await web("open", open);
    const state = await settle(async () => {
      const { state } = await web("poll", { id: page.id });
      return state?.messages?.length && !state.loading && state;
    }, 30_000);
    const opened = [];
    for (const { name, ref } of attached(state)) {
      if (!delivered.has(ref.fileId)) continue;
      const answer = await web("call", { id: page.id, method: "openFile", params: { ref } }).catch(error => ({ error: error.message }));
      opened.push({ name, id: ref.fileId, ok: !!answer?.base64, ...(answer?.error && { error: answer.error }) });
    }
    return opened;
  } finally { await web("logout").catch(() => {}); }
}

async function conversation(copy, scenario, family) {
  const turns = [], seen = new Set();
  let threadId;
  for (const { text, compact } of scenario.turns) {
    const started = Date.now();
    let error = null;
    try {
      const options = Object.entries(family.options ?? {}).flatMap(([id, value]) => ["--option", `${id}=${value}`]);
      const reply = await copy.thread(threadId ? ["send", threadId] : ["start", "--provider", family.provider, "--model", family.model, ...options], text);
      threadId ??= reply.threadId;
    } catch (failure) {
      if (!threadId) throw failure;
      error = String(failure.stderr || failure.message).trim().slice(-300);
    }
    const before = new Set(seen);
    const files = copy.files(threadId, seen);
    turns.push({ files, error, seconds: Math.round((Date.now() - started) / 1000),
      ...(compact && { compacted: copy.items(threadId).some(item => !before.has(item.id) && item.type === "compaction" && item.status === "completed") }) });
    if (error || (compact && !turns.at(-1).compacted)) break;
  }
  return { threads: [threadId], turns, open: { mode: "thread", threadId } };
}

async function tetConversation(copy, scenario, family) {
  const web = await copy.device();
  const page = await web("open", { mode: "tet" });
  const choose = () => web("call", { id: page.id, method: "tetModel", params: { choice: { instanceId: family.provider, model: family.model } } })
    .catch(error => { if (error.status !== 409) throw error; });
  if (!await choose()) {
    // Some providers list their models only after a first conversation.
    await copy.thread(["start", "--provider", family.provider, "--model", family.model], "Odpowiedz jednym słowem: gotowe.");
    await settle(choose, 30_000);
  }
  const state = async () => (await web("poll", { id: page.id })).state ?? {};
  const turns = [], seen = new Set();
  let threads = [];
  for (const { text } of scenario.turns) {
    const started = Date.now(), before = replies(await state()).length;
    let error = null;
    await web("call", { id: page.id, method: "send", params: { text } });
    const now = await settle(async () => {
      const next = await state();
      return replies(next).length > before && next;
    }).catch(async failure => { error = failure.message; return state(); });
    const files = [];
    for (const file of attached(now)) {
      const { name, ref } = file;
      if (seen.has(ref.fileId)) continue;
      seen.add(ref.fileId);
      const { base64 } = await web("call", { id: page.id, method: "openFile", params: { ref } });
      const bytes = Buffer.from(base64, "base64");
      files.push({ ...tetDelivery(file), size: bytes.length, text: textOf(name, bytes) });
    }
    for (const path of new Set(replies(now).slice(before).flatMap(reply => localPaths(reply.text ?? "")))) {
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const bytes = readFileSync(path);
      files.push({ kind: "link", name: basename(path), path, size: bytes.length, text: textOf(path, bytes) });
    }
    turns.push({ files, error, seconds: Math.round((Date.now() - started) / 1000) });
    threads = (now.matters ?? []).map(matter => matter.thread?.threadId);
    if (error) break;
  }
  await web("logout");
  return { threads, turns, open: { mode: "tet" } };
}

async function attempt(copy, name, family, number) {
  const scenario = SCENARIOS[name];
  try {
    const { threads, turns, open } = await (scenario.tet ? tetConversation : conversation)(copy, scenario, family);
    const failed = problem(scenario, turns);
    const result = { scenario: name, number, threads, ...(failed ? { failed } : score(scenario, turns)),
      turns: turns.map(({ files, ...turn }) => ({ ...turn, files: files.map(({ text, ...file }) => file) })) };
    if (failed) return result;
    // Without the deletion a download would not prove that the file outlives its work folder.
    if (!copy.removeWork(threads)) return { ...result, opened: null, notReopened: "The work folder could not be deleted." };
    const delivered = new Set(turns.flatMap(turn => turn.files.map(file => file.id)));
    return { ...result, ...await reopen(copy, open, delivered).then(opened => ({ opened }), error => ({ opened: null, notReopened: error.message })) };
  } catch (error) {
    return { scenario: name, number, failed: String(error.stderr || error.message).trim().slice(-500) };
  }
}

// Saves rule files as the owner's own instructions, the way Rules & Skills does.
async function addRules(copy, dir) {
  const web = await copy.device();
  const { id, state: { environmentId } } = await web("open", { mode: "tet" });
  const target = await settle(async () => (await web("poll", { id })).state?.guidanceTargets?.find(target => target.unified), 30_000);
  const recipient = { environmentId, instanceId: target.instanceId, spaceId: "personal" };
  for (const file of readdirSync(dir).filter(name => name.endsWith(".md")).sort()) {
    const { revision } = await web("call", { id, method: "getGuidance", params: recipient });
    await web("call", { id, method: "editGuidance", params: { ...recipient, action: "save", kind: "instruction", name: file.slice(0, -3),
      instructions: readFileSync(join(dir, file), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim(), baseRevision: revision } });
  }
  await web("logout");
}

// Programs that were copied read-only sit in read-only folders.
function remove(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  rmSync(dir, { recursive: true, force: true });
}

// `jobs` are attempts that can share a copy.
async function replay({ root, setup, name, jobs, parallel, rules, keep, signal }) {
  const { families, providers, ...rest } = setup;
  const family = families[name];
  const data = mkdtempSync(join(tmpdir(), `deliveries-${name}-`));
  const selection = { instanceId: family.provider, model: family.model,
    options: Object.entries(family.options ?? {}).map(([id, value]) => ({ id, value })) };
  const settings = { providerInstances: { [family.provider]: { ...providers[family.provider], enabled: true } }, defaultModelSelection: selection };
  const own = { ...rest, settings };
  const stop = new AbortController();
  let running;
  try {
    const instance = await new Promise((done, failed) => {
      running = serve({ root, data, provider: "real", setup: own, signal: AbortSignal.any([stop.signal, signal]), ready: done });
      running.catch(failed);
    });
    copyFileSync(join(here, "deliveries/table.py"), join(data, "bin/make-table"));
    const copy = new Copy({ root, data, setup: own, instance });
    if (rules) await addRules(copy, rules);
    const results = [];
    const queue = [...jobs];
    const work = async () => {
      for (let job = queue.shift(); job && !signal.aborted; job = queue.shift()) {
        const result = await attempt(copy, job.scenario, family, job.number);
        results.push(result);
        console.error(`${name} ${job.scenario} #${job.number}: ${result.failed ?? COUNTS.filter(key => result[key]).map(key => `${key} ${result[key]}`).join(", ")}`);
      }
    };
    await Promise.all(Array.from({ length: parallel }, work));
    copy.state.close();
    signal.throwIfAborted();
    return { family: name, model: family.model, release: instance.release, rules: rules ? readdirSync(rules).filter(file => file.endsWith(".md")).sort() : [], results };
  } finally {
    stop.abort(new Error("Done."));
    await running?.catch(() => {});
    if (!keep) remove(data);
    else console.error(`${name}: kept ${data}`);
  }
}

export function markdown(report) {
  const columns = [["prób", r => r.length], ["niezaliczonych do wyniku", r => r.filter(x => x.failed).length],
    ...[["oczekiwanych", "expected"], ["przekazanych", "delivered"], ["tylko link lokalny", "localOnly"], ["brak", "missing"],
      ["poprawna wersja", "correctVersion"], ["duplikat zamiast wersji", "newInsteadOfVersion"], ["wersja złego dokumentu", "wrongDocument"],
      ["powtórzonych", "repeated"], ["plik i link naraz", "linkedTwice"], ["nadmiarowych", "unexpected"],
      ["link zachowany", "linkKept"], ["brak linku", "linkMissing"], ["link opublikowany mimo zakazu", "linkPublished"]]
      .map(([label, key]) => [label, r => r.reduce((sum, x) => sum + (x[key] ?? 0), 0)]),
    ["otwartych na drugim urządzeniu", r => r.reduce((sum, x) => sum + (x.opened?.filter(file => file.ok).length ?? 0), 0)],
    ["prób bez sprawdzenia na drugim urządzeniu", r => r.filter(x => !x.failed && !x.opened).length]];
  const row = cells => `| ${cells.join(" | ")} |`;
  const lines = [row(["rodzina", "scenariusz", ...columns.map(([label]) => label)]), row(["---", "---", ...columns.map(() => "---:")])];
  for (const { family, model, results } of report) {
    for (const scenario of new Set(results.map(result => result.scenario))) {
      const rows = results.filter(result => result.scenario === scenario);
      lines.push(row([`${family} (${model})`, SCENARIOS[scenario].title, ...columns.map(([, value]) => value(rows))]));
    }
    lines.push(row([`**${family}**`, "**razem**", ...columns.map(([, value]) => `**${value(results)}**`)]));
  }
  return lines.join("\n") + "\n";
}

const usage = `Usage:
  node kottos/deliveries.mjs --setup FILE --out NEW_DIR [--family NAME]... [--scenario NAME]... [--attempts N]
    [--parallel N] [--rules DIR] [--package DIR] [--keep]
Scenarios: ${Object.keys(SCENARIOS).join(", ")}`;

async function main() {
  const { values } = parseArgs({ options: {
    setup: { type: "string" }, out: { type: "string" }, family: { type: "string", multiple: true }, scenario: { type: "string", multiple: true },
    attempts: { type: "string", default: "1" }, parallel: { type: "string", default: "4" }, rules: { type: "string" },
    package: { type: "string", default: join(here, ".release/nostreka-ai") }, keep: { type: "boolean", default: false },
  } });
  const setup = values.setup && JSON.parse(readFileSync(values.setup, "utf8"));
  const names = values.family ?? Object.keys(setup?.families ?? {});
  const scenarios = values.scenario ?? Object.keys(SCENARIOS);
  const attempts = Number(values.attempts), parallel = Number(values.parallel);
  if (!setup || !values.out || !names.length || names.some(name => !setup.families[name]) || scenarios.some(name => !SCENARIOS[name]) ||
      ![attempts, parallel].every(number => Number.isInteger(number) && number > 0)) throw new Error(usage);
  mkdirSync(values.out, { recursive: true });
  const interrupted = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => interrupted.abort(new Error(`Interrupted by ${name}.`)));
  const jobs = Array.from({ length: attempts }, (_, index) => scenarios.map(scenario => ({ scenario, number: index + 1 }))).flat();
  // Tet has one conversation and remembers an earlier attempt, so each of its attempts needs a copy of its own.
  const copies = [jobs.filter(job => !SCENARIOS[job.scenario].tet), ...jobs.filter(job => SCENARIOS[job.scenario].tet).map(job => [job])].filter(jobs => jobs.length);
  const report = await Promise.all(names.map(async name => {
    const parts = await Promise.all(copies.map(jobs => replay({ root: resolve(values.package), setup, name, jobs, parallel,
      rules: values.rules && resolve(values.rules), keep: values.keep, signal: interrupted.signal })));
    return { ...parts[0], results: parts.flatMap(part => part.results) };
  }));
  writeFileSync(join(values.out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(values.out, "report.md"), markdown(report));
  console.log(markdown(report));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

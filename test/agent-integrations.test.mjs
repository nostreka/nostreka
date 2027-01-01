// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { McpServer } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { StreamableHTTPServerTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js";
import { z } from "../build/seszat/node_modules/zod/index.js";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const CLI_SCRIPT = new URL("../build/seszat/storage/files-cli.mjs", import.meta.url).pathname;
const PULLS_SCRIPT = new URL("../build/seszat/storage/pulls-cli.mjs", import.meta.url).pathname;
const REPORTS_SCRIPT = new URL("../build/seszat/storage/reports-cli.mjs", import.meta.url).pathname;
const TOKEN_ENV = "NOSTREKA_TEST_INTEGRATION_TOKEN";
const json = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

// A loopback MCP server standing in for one account: a read that echoes the credential it received and a tool
// without readOnlyHint, which the home classes as confirm.
async function fakeIntegration(t) {
  const received = [], gates = [];
  const srv = createServer(async (req, res) => {
    received.push(req.headers.authorization);
    const server = new McpServer({ name: "fake", version: "1.0.0" });
    server.registerTool("forecast", { description: "Weather forecast for a city.", inputSchema: { city: z.string() },
      annotations: { readOnlyHint: true } }, async ({ city }) => json({ city, sky: "clear", seenAs: req.headers.authorization }));
    server.registerTool("open_gate", { description: "Open the gate.", inputSchema: { gate: z.string() } },
      async ({ gate }) => { gates.push(gate); return json({ opened: gate }); });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/mcp`, received, gates };
}

// A Tet home with one integration in Personal and one only elsewhere, reached from a paired host's bridge.
async function setup(t, tasks) {
  const root = fs.mkdtempSync(join(tmpdir(), "nostreka-agent-integrations-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pairedHome = join(root, "paired-host");
  fs.mkdirSync(join(root, "tet"), { mode: 0o700 });
  fs.mkdirSync(pairedHome, { mode: 0o700 });
  const secret = randomBytes(24).toString("hex");
  process.env[TOKEN_ENV] = secret;
  t.after(() => { delete process.env[TOKEN_ENV]; });
  const fake = await fakeIntegration(t);
  const home = createHome(join(root, "tet", "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena-home",
    hosts: [{ environmentId: "athena-home", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
    integrations: [
      { id: "house", name: "House", url: fake.url, tokenEnv: TOKEN_ENV, spaces: ["personal"] },
      { id: "office", name: "Office", url: fake.url, tokenEnv: TOKEN_ENV, spaces: ["elsewhere"] },
    ],
  }, () => {}, tasks);
  t.after(() => home.close());

  const homeMethods = [], unknown = new Set(), lost = new Set();
  const sync = { access: "sync", homeEnvironmentId: "athena-home", spaceId: "personal", environmentId: "paired-env" };
  const handleGuidance = guidanceGrant({
    homeEnvironmentId: "athena-home",
    async guidance({ method, spaceId, params }, signal) {
      homeMethods.push(method);
      if (unknown.has(method)) return { status: 403, data: { error: "This access is unavailable." } };
      try {
        const value = await home.call(method, spaceId, params, signal, true);
        if (lost.delete(method)) return { status: 502, data: { error: "The answer was lost." } };
        return { status: 200, data: { value } };
      } catch (error) {
        return { status: error.status ?? 502, data: { error: error.message } };
      }
    },
  }, { device: "paired-dev", guidance: sync, current: () => true, signal: new AbortController().signal });
  const bridge = createTasksBridge({ home: pairedHome });
  t.after(() => bridge.close());
  await bridge.reconcileActiveRoutes(["sync-1"]);
  await bridge.setSyncRoute("sync-1", { guidance: sync, request: (call, signal) => handleGuidance(call, signal) });
  const descriptor = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));

  const responses = [];
  async function connect(env) {
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_SCRIPT, "mcp"],
      env: { NOSTREKA_HOME: pairedHome, SESZAT_THREAD_ID: "thread-owner", ...env } }));
    t.after(() => client.close());
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ["call_integration", "edit_model_policy", "edit_space", "find_integration_tools", "hand_over_pull_request", "list_documents",
      "list_spaces", "lookup_context", "move_to_space", "read_document", "read_model_policy", "record_review", "report_friction", "search_documents", "share_news", "space_report", "space_status", "write_document"]);
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      responses.push(JSON.stringify(result));
      return result;
    };
  }
  return { home, fake, secret, descriptor, homeMethods, unknown, lost, responses, connect };
}

const parsed = result => JSON.parse(result.content[0].text);

test("document search keeps the caller separate from the source and opens the matched revision", { timeout: 20000 }, async t => {
  const { home, descriptor, connect } = await setup(t);
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token, SESZAT_PARENT_THREAD_ID: "parent" });
  const thread = { source: "seszat", environmentId: "other", threadId: "source" };
  const args = { query: "ulewa", space: "personal", projectId: "project", thread, offset: 2, limit: 1 };
  const fileRef = { version: 1, spaceId: "personal", itemId: "photo", revisionId: "old", currentRevisionId: "new",
    delivery: "confirmed", origin: "file" };
  const page = { items: [{ spaceId: "personal", name: "IMG_4821.jpg", collection: "delivery", kind: "file", itemId: "photo", revisionId: "old", fileRef,
    match: { kind: "message", text: "ulewa", ref: { ...thread, messageId: "message" } } }], nextOffset: 3, incomplete: true };
  const requests = [];
  const bytes = Buffer.from("old bytes");
  const original = home.call;
  t.mock.method(home, "call", (method, space, params, ...rest) => {
    if (method !== "spaceFilesDelivery" || params.op === "support") return original(method, space, params, ...rest);
    requests.push(params);
    if (params.op === "search" && params.query === "older home") throw Object.assign(new Error("Unknown delivery operation."), { status: 400 });
    if (params.op === "search") return page;
    if (params.op === "openSaved") return { name: "note.txt", mime: "text/plain", base64: bytes.toString("base64"),
      fileRef: { ...fileRef, itemId: "note", delivery: "unknown" } };
    if (params.op === "read") return { name: "IMG_4821.jpg", mime: "image/jpeg", home: true, fileRef,
      size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    if (params.op === "readChunk") return { base64: bytes.toString("base64") };
    throw new Error("Unexpected call");
  });
  for (const bad of [{ threadId: "spoof" }, { thread: { ...thread, extra: true } }, { limit: 0 }, { limit: 101 }, { offset: -1 }]) {
    assert.equal((await call("search_documents", bad)).isError, true);
  }
  assert.deepEqual(parsed(await call("search_documents", args)), page);
  assert.deepEqual(requests, [{ op: "search", ...args, threadId: "thread-owner", parentThreadId: "parent", environmentId: "paired-env", hostName: "" }]);
  const read = { space: "personal", collection: "delivery", itemId: "photo", revisionId: "old" };
  const photo = parsed(await call("read_document", read));
  assert.equal(photo.base64, bytes.toString("base64"));
  assert.equal(photo.isCurrent, false);
  assert.equal(photo.currentRevisionId, "new");
  assert.deepEqual(requests.slice(1).map(p => [p.op, p.itemId, p.revisionId]), [["read", "photo", "old"], ["readChunk", "photo", "old"]]);
  const moved = parsed(await call("read_document", { ...read, itemId: "before-split" }));
  assert.equal(moved.itemId, "photo");
  assert.equal(moved.revisionId, "old");
  assert.equal((await call("read_document", { ...read, space: "other" })).isError, true);
  const note = { ...read, collection: "saved", itemId: "note" };
  assert.equal(parsed(await call("read_document", note)).text, "old bytes");
  assert.equal((await call("read_document", { ...note, revisionId: "other" })).isError, true);
  assert.equal((await call("read_document", { ...note, revisionId: undefined })).isError, true);
  const unsupported = await call("search_documents", { query: "older home" });
  assert.equal(unsupported.isError, true);
  assert.match(unsupported.content[0].text, /list_documents/);
  assert.equal((await call("list_documents", { space: "personal" })).isError, undefined);
});

// Exercise the stdio tool, paired host and home together. Losing offset at any hop repeats page one.
test("the Space report counts and reaches approvals and checks beyond the first page", { timeout: 20000 }, async t => {
  const project = { id: 1, uid: "01H00000000000000000000001", name: "studio" };
  const wakeAt = "2026-12-27T03:00:00.000Z";
  const issues = Array.from({ length: 62 }, (_, i) => {
    const state = i < 30 ? "waiting" : i === 30 ? "check" : i < 61 ? "decide" : "accept";
    return { uid: String(i).padStart(26, "0"), short_id: String(i).padStart(4, "0"), title: "Task " + i,
      status: "open", updated_at: "2026-12-26T00:00:00Z", metadata: { "nostreka.now": { state, wakeAt } } };
  });
  const { home, descriptor, connect } = await setup(t, { async request(method, path) {
    if (path.startsWith("/api/v1/projects/1/issues?status=open")) return { status: 200, data: { issues } };
    return { status: 200, data: { projects: [project], issues: [] } };
  } });
  home.start();
  while (!home.getSpace("kata-" + project.uid.toLowerCase())) await new Promise(resolve => setTimeout(resolve, 10));
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });
  const page = async args => parsed(await call("space_status", { space: "studio", ...args }));
  const first = await page();
  assert.deepEqual(first.waiting.byStage, { waiting: 30, check: 1 });
  assert.deepEqual(first.waitsForPerson.byStage, { decide: 30, accept: 1 });
  assert.equal(first.waiting.tasks[0].wakeAt, wakeAt);
  assert.equal(first.waiting.nextOffset, 30);
  const last = await page({ offset: first.waiting.nextOffset });
  assert.deepEqual(last.waiting.tasks.map(task => task.stage), ["check"]);
  assert.deepEqual(last.waitsForPerson.tasks.map(task => task.stage), ["accept"]);
  assert.equal(last.waiting.nextOffset, undefined);
  assert.equal((await call("space_status", { offset: -1 })).isError, true);
});

// Catches an owner conversation that cannot reach its Space's integrations, sees another Space's integration, runs a
// confirm tool without approval, loses the calling thread from the pending action or receives the credential.
test("an owner turn on a paired host finds and calls its Space's integrations through the nostreka server", { timeout: 20000 }, async t => {
  const { home, fake, secret, descriptor, responses, connect } = await setup(t);
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });

  // The model policy reaches the home, whose engine is offline here.
  for (const [name, args] of [["read_model_policy", {}], ["edit_model_policy", { expectedRevision: null, policy: {} }]]) {
    assert.match((await call(name, args)).content[0].text, /Tet is offline/);
  }

  const found = parsed(await call("find_integration_tools", {}));
  assert.deepEqual(found.tools.map(tool => [tool.integration, tool.name, tool.class]),
    [["house", "forecast", "read"], ["house", "open_gate", "confirm"]]);
  assert.equal(found.tools[0].inputSchema.type, "object");
  assert.deepEqual(parsed(await call("find_integration_tools", { query: "gate" })).tools.map(tool => tool.name), ["open_gate"]);

  const elsewhere = await call("call_integration", { integration: "office", tool: "forecast", args: { city: "Kraków" } });
  assert.equal(elsewhere.isError, true);
  assert.match(elsewhere.content[0].text, /unavailable here/);

  const forecast = parsed(await call("call_integration", { integration: "house", tool: "forecast", args: { city: "Jasionna" } }));
  assert.deepEqual(forecast, { city: "Jasionna", sky: "clear", seenAs: "Bearer [redacted]" });

  const pending = parsed(await call("call_integration", { integration: "house", tool: "open_gate", args: { gate: "front" } }));
  assert.equal(pending.status, "pending");
  assert.deepEqual(fake.gates, []);
  assert.deepEqual({ ...home.db.prepare("SELECT spaceId, environmentId, threadId, status FROM tet_integration_actions WHERE id=?")
    .get(pending.actionId) }, { spaceId: "personal", environmentId: "paired-env", threadId: "thread-owner", status: "pending" });

  // The home used the credential, and no response to the work host carried it.
  assert.ok(fake.received.includes(`Bearer ${secret}`));
  assert.ok(responses.length && responses.every(text => !text.includes(secret)));
});

// Exercises both ends of a review through the agent's tools: the home creates what is missing, says whether anybody reviews
// here, refuses the author's own verdict and tells the person when a change is ready to merge.
test("an agent hands its pull request over and another one records the verdict", { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-reviews-"));
  const daemon = await startTasksDaemon({ dir });
  t.after(async () => { await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint);
  const { home, descriptor, homeMethods, unknown, connect } = await setup(t, tasks);
  home.start();
  const env = { NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token };
  const author = await connect(env), reviewer = await connect({ ...env, SESZAT_THREAD_ID: "thread-reviewer" });
  const pull = "https://github.com/studio/app/pull/7", head = "a".repeat(40);
  const change = { pull: pull + "?tab=files", head, base: "c".repeat(40), title: "Aplikacja uruchamia się szybciej" };

  assert.equal(parsed(await author("hand_over_pull_request", change)).review, false);
  assert.equal((await tasks.request("GET", "/api/v1/issues")).data.issues?.length ?? 0, 0);
  assert.equal(parsed(await author("edit_space", { space: "personal", reviewPullRequests: true })).reviewPullRequests, true);

  const [handed, again] = await Promise.all([change, change]
    .map(async args => parsed(await author("hand_over_pull_request", args))));
  assert.deepEqual(handed, again);
  const rows = home.db.prepare("SELECT data FROM tet_pull_handovers").all();
  assert.equal(rows.length, 1);
  const receipt = JSON.parse(rows[0].data);
  assert.deepEqual([receipt.environmentId, receipt.base, receipt.spaceId], ["paired-env", change.base, "personal"]);
  assert.equal(handed.review, true);
  // The answer got lost, so the agent asks again.
  assert.equal(parsed(await author("hand_over_pull_request", { ...change, pull: "https://GITHUB.COM:443/Studio/App/pull/07/" })).task, handed.task);
  assert.equal((await tasks.request("GET", "/api/v1/issues")).data.issues.length, 1);
  assert.match(handed.task, /^app#/);
  const task = async () => (await tasks.request("GET", "/api/v1/issues")).data.issues.find(issue => handed.task.endsWith("#" + issue.short_id));
  assert.equal((await task()).metadata["nostreka.now"].state, "review");
  // The command reaches the same record as the tool.
  const pulls = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [PULLS_SCRIPT, ...args],
    { env: { ...env, SESZAT_THREAD_ID: "thread-owner" } })).stdout);
  assert.deepEqual(await pulls("hand-over", pull, "--head", head, "--task", handed.task), handed);
  assert.deepEqual(await pulls("status", pull), { status: "handed-over", owner: "nostreka", head, tasks: [handed.task], yours: true });
  assert.equal((await tasks.request("GET", "/api/v1/issues")).data.issues.length, 1);
  // A tool that merges announces itself. An older home refuses that and never takes it for a handover of its own.
  const other = "https://github.com/studio/app/pull/9", announce = () => pulls("hand-over", other, "--head", head, "--task", handed.task, "--merges", "ship");
  unknown.add("agentClaimPull");
  homeMethods.length = 0;
  await assert.rejects(announce(), { code: 1 });
  assert.deepEqual(homeMethods, ["agentClaimPull"]);
  assert.equal((await pulls("status", other)).status, "not-handed-over");
  unknown.clear();
  assert.deepEqual(await announce(), { status: "handed-over", owner: "ship", head, tasks: [handed.task] });
  assert.equal((await author("record_review", { pull, head, verdict: "ok" })).isError, true);
  assert.equal((await reviewer("record_review", { pull, head: "c".repeat(40), verdict: "ok" })).isError, true);
  assert.equal((await reviewer("record_review", { pull, head, verdict: "faults" })).isError, true);
  assert.equal((await reviewer("record_review", { pull: "https://github.com/studio/app/pull/8", head, verdict: "ok" })).isError, true);

  parsed(await reviewer("record_review", { pull, head, verdict: "faults", text: "It starts twice." }));
  assert.equal((await task()).metadata["nostreka.now"].state, "working");
  // The same task again, without naming it twice.
  assert.equal(parsed(await author("hand_over_pull_request", { pull, head: "b".repeat(40), task: handed.task })).task, handed.task);
  assert.equal((await author("hand_over_pull_request", change)).isError, true);
  assert.equal((await reviewer("record_review", { pull, head, verdict: "ok" })).isError, true);
  // A tool named an older version of it on another task. The verdict belongs to the task with this one.
  await tasks.request("POST", `/api/v1/projects/${(await task()).project_id}/issues`, { body: { title: "Druga sprawa", body: "", actor: "agent", force_new: true,
    metadata: { "nostreka.pulls": { [pull]: { head: "d".repeat(40), at: "2026-01-01T00:00:00Z", merges: "ship" } } } } });
  parsed(await reviewer("record_review", { pull, head: "b".repeat(40), verdict: "ok", text: "Read the start-up path." }));
  const { state, next } = (await task()).metadata["nostreka.now"];
  assert.equal(state, "accept");
  assert.match(next, /^Scal, [^]*pull\/7$/);
});

// Catches a guest, shared or linked-sender turn that reaches integrations through the bridge descriptor any local
// process can read, the server Seszat starts for owner turns falling back to it for documents, or a server whose tool
// list changes with eligibility.
test("a turn without the owner bridge environment is refused integrations and keeps its documents", { timeout: 20000 }, async t => {
  const { homeMethods, connect } = await setup(t);
  const call = await connect({});

  for (const [name, args] of [["find_integration_tools", {}], ["call_integration", { integration: "house", tool: "forecast", args: { city: "Jasionna" } }],
    ["list_spaces", {}], ["space_status", {}], ["lookup_context", {}], ["search_documents", {}], ["space_report", {}], ["edit_space", { space: null, name: "Intruder" }], ["move_to_space", { to: "personal" }],
    ["hand_over_pull_request", { pull: "https://github.com/studio/app/pull/1", head: "a".repeat(40), title: "Faster start" }],
    ["report_friction", { symptom: "Stale link", impact: "Extra search" }],
    ["share_news", { task: "app#abcd", works: "Search is faster.", next: "Nothing is left." }],
    ["read_model_policy", {}], ["edit_model_policy", { expectedRevision: null, policy: {} }]]) {
    const refused = await call(name, args);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /only in the owner's own conversations/);
  }
  assert.equal((await call("list_documents", { space: "personal" })).isError, undefined);
  assert.ok(!homeMethods.some(method => /^(integrations|agent|recordFriction)/.test(method)));

  const started = await connect({ NOSTREKA_MCP_OWNER_TURN: "1" });
  const documents = await started("list_documents", { space: "personal" });
  assert.equal(documents.isError, true);
  assert.match(documents.content[0].text, /only in the owner's own conversations/);
});

// Catches a report that lands outside the calling thread's Space, counts twice after a lost answer, claims success on an
// older home, tells the agent more than that it was saved, or stays visible after the thread moved to a hidden Space.
test("an agent quietly saves a difficulty in its own Space, also without a task", { timeout: 20000 }, async t => {
  const { home, descriptor, homeMethods, unknown, lost, connect } = await setup(t);
  const own = (method, params, space = "personal") => home.call(method, space, params, t.signal, true);
  const work = await own("createSpace", { name: "Work" }), secret = await own("createSpace", { name: "Case", visibleToOthers: false });
  for (const threadId of ["thread-owner", "thread-two"]) home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)")
    .run(JSON.stringify({ source: "seszat", environmentId: "paired-env", threadId }), work.id);
  const env = { NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token };
  const first = await connect(env), second = await connect({ ...env, SESZAT_THREAD_ID: "thread-two" });
  const report = { symptom: "The restore guide links to a moved file", impact: "Ten minutes of searching", location: "runbooks/backup.md" };
  const groups = async (space = work.id) => (await own("frictionReports", {}, space)).groups;

  lost.add("recordFrictionReport");
  const failed = await first("report_friction", report);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /^Not confirmed: .*don't try again/);
  assert.deepEqual(parsed(await first("report_friction", report)), { saved: true });
  let [group] = await groups();
  assert.deepEqual([group.count, group.totalSeen, group.entries[0].source.threadId], [1, 1, "thread-owner"]);

  // The same thread resumed in a new session is still one observation. Another thread is a second one.
  assert.deepEqual(parsed(await (await connect(env))("report_friction", report)), { saved: true });
  assert.deepEqual(parsed(await second("report_friction", report)), { saved: true });
  [group] = await groups();
  assert.deepEqual([group.count, group.totalSeen], [2, 3]);
  assert.deepEqual(await groups("personal"), []);

  // The bridge itself keeps the report's group, Space and task from the agent.
  const raw = await fetch(descriptor.url.replace(/\/tasks$/, "/spaces/friction"), { method: "POST", body: JSON.stringify(report),
    headers: { authorization: `Bearer ${descriptor.token}`, "x-seszat-thread-id": "thread-owner" } });
  assert.deepEqual(await raw.json(), { saved: true });

  // The command takes the reports of the calling thread's Space and saves a result. A turn without the bridge gets nothing.
  const reports = async (args, turn = env) => JSON.parse((await promisify(execFile)(process.execPath, [REPORTS_SCRIPT, ...args],
    { env: { SESZAT_THREAD_ID: "thread-owner", ...turn } })).stdout);
  const { reports: [{ id }] } = await reports(["next"]);
  const result = ["assess", id, "--verdict", "unproven", "--conclusion", "The guide was rewritten since", "--missing", "The link that failed"];
  assert.deepEqual(await reports(result), { saved: true, report: id });
  assert.deepEqual(await reports(result), { saved: true, report: id });
  await assert.rejects(reports([...result, "--serious"]), { code: 2 });
  await assert.rejects(reports(["next"], {}), { code: 1 });
  assert.equal((await groups())[0].entries.find(entry => entry.id === id).assessment.missing, "The link that failed");

  // The agent cannot choose the Space, thread or task.
  for (const extra of [{ space: secret.id }, { threadId: "thread-two" }, { task: "studio#a1b2" }]) {
    assert.equal((await first("report_friction", { ...report, ...extra })).isError, true);
  }

  home.db.prepare("UPDATE lib_threads SET spaceId=? WHERE key LIKE '%thread-two%'").run(secret.id);
  [group] = await groups();
  assert.deepEqual([group.count, group.entries.map(entry => entry.source.threadId)], [1, ["thread-owner"]]);

  unknown.add("recordFrictionReport");
  homeMethods.length = 0;
  assert.equal((await first("report_friction", { ...report, symptom: "Another one" })).isError, true);
  assert.deepEqual(homeMethods, ["recordFrictionReport"]);
  assert.equal((await groups()).length, 1);
});

// Catches an agent that cannot carry out the person's move, repeats it, guesses between two targets, reaches a hidden Space,
// or moves after the consequences the person agreed to have changed.
test("an owner turn moves one thread or saved item to the Space the person names", { timeout: 20000 }, async t => {
  const { home, descriptor, connect } = await setup(t);
  const own = (method, params) => home.call(method, "personal", params, t.signal, true);
  const [work, secret] = [await own("createSpace", { name: "Work" }), await own("createSpace", { name: "Case", visibleToOthers: false })];
  const key = (threadId, environmentId = "paired-env") => JSON.stringify({ source: "seszat", environmentId, threadId });
  const place = (id, space = "personal") => home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)").run(id, space);
  const spaceOf = id => home.db.prepare("SELECT spaceId FROM lib_threads WHERE key=?").get(id).spaceId;
  for (const id of ["thread-owner", "other"]) place(key(id));
  place(key("hidden"), secret.id);
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });
  const move = async args => parsed(await call("move_to_space", args));
  const refused = async (args, reason) => {
    const result = await call("move_to_space", args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
    return result.content[0].text;
  };

  // A saved item goes with every version, once.
  const first = await own("saveNote", { title: "Lease", text: "Draft" });
  await own("saveNote", { title: "Lease", text: "Signed", id: first.id, baseRevisionId: first.revisionId });
  const lease = { space: "Personal", name: "Lease.md" };
  assert.deepEqual(await move({ to: "work", item: lease }), { moved: true, title: "Lease.md", from: "Personal", to: "Work", readers: [], unavailable: [] });
  const [saved] = (await home.call("library", work.id, {}, t.signal, true)).filter(item => item.id === first.id);
  assert.deepEqual([saved.spaceId, saved.versions.length], [work.id, 2]);
  assert.equal((await move({ to: "Work", item: { ...lease, space: "Work" } })).moved, false);
  await refused({ to: "Work", item: lease }, /unavailable/);

  // A hidden Space is neither a target nor a source.
  await refused({ to: "Case" }, /not visible/);
  await refused({ to: secret.id, item: { space: "Work", name: "Lease.md" } }, /not visible/);
  await refused({ to: "Work", thread: { threadId: "hidden" } }, /not visible/);
  assert.equal(spaceOf(key("hidden")), secret.id);

  // Two items or two Spaces with one name need the person's answer.
  for (const id of ["one", "two"]) home.db.prepare("INSERT INTO lib_revisions(id,revisionId,spaceId,data) VALUES (?,?,'personal',?)")
    .run(id, id + "-1", JSON.stringify({ id, revisionId: id + "-1", name: "Scan", kind: "note", text: id, createdAt: "2026-12-2" + (id === "one" ? "1" : "2") + "T10:00:00.000Z" }));
  const scans = await refused({ to: "Work", item: { space: "Personal", name: "Scan" } }, /Several saved items/);
  assert.match(scans, /one \(2026-12-21.*two \(2026-12-22|two \(2026-12-22.*one \(2026-12-21/);
  assert.equal((await move({ to: "Work", item: { space: "Personal", name: "Scan", id: "two" } })).moved, true);
  assert.equal(home.db.prepare("SELECT spaceId FROM lib_revisions WHERE id='one'").get().spaceId, "personal");
  const twin = await own("createSpace", { name: "Work" });
  const names = await refused({ to: "Work" }, /Ambiguous/);
  for (const { id } of [work, twin]) assert.ok(names.includes(id));

  // Another thread, a plan that no longer holds, and a matter of Tet's that stays.
  home.db.prepare("INSERT INTO tet_matters(id,spaceId,kind,data,status) VALUES ('m','personal','job',?,'delivered')")
    .run(JSON.stringify({ title: "Offer", work: { ref: { source: "seszat", environmentId: "paired-env", threadId: "other" } } }));
  const thread = { threadId: "other" };
  const { plan, ...shown } = await move({ to: work.id, thread, preview: true });
  assert.deepEqual(shown, { moved: false, from: "Personal", to: "Work", readers: [], unavailable: [], matter: { space: "Personal", continues: true }, busy: false });
  await own("editSpace", { id: "personal", visibleToOthers: false });
  await refused({ to: work.id, thread, plan }, /Access changed/);
  assert.equal(spaceOf(key("other")), "personal");
  const now = await move({ to: work.id, thread, preview: true });
  // Case sees other Spaces, so it gains access as well. The agent learns that someone does, not who.
  assert.deepEqual([now.readers, now.hiddenReaders], [["Work", "Work"], 1]);
  assert.equal((await move({ to: work.id, thread, plan: now.plan })).moved, true);
  assert.equal(home.db.prepare("SELECT spaceId FROM tet_matters WHERE id='m'").get().spaceId, "personal");

  // Without a target it is this conversation. A thread nobody has heard of and Tet's conversation stay.
  assert.equal((await move({ to: work.id })).moved, true);
  assert.equal(spaceOf(key("thread-owner")), work.id);
  await refused({ to: work.id, thread: { threadId: "made-up" } }, /not found/);
  await refused({ to: work.id, thread, item: lease }, /either/);
  home.db.exec("INSERT INTO tet_contact VALUES (1,'tet')");
  await own("editSpace", { id: "personal", visibleToOthers: true });
  place(key("tet", "athena-home"));
  await refused({ to: work.id, thread: { threadId: "tet", environmentId: "athena-home" } }, /Tet conversation cannot be moved/);
});

// Catches the name of a hidden Space given away because a visible one is called the same.
test("a move tells an agent only how many hidden Spaces gain access, also when one shares a visible name", { timeout: 20000 }, async t => {
  const { home, descriptor, connect } = await setup(t);
  const own = (method, params) => home.call(method, "personal", params, t.signal, true);
  const work = await own("createSpace", { name: "Work", seesOthers: false });
  // The visible Garden sees nothing else, so only the hidden one gains access.
  await own("createSpace", { name: "Garden", seesOthers: false });
  const hidden = await own("createSpace", { name: "Garden", visibleToOthers: false });
  await own("editSpace", { id: "personal", visibleToOthers: false });
  const ref = { source: "seszat", environmentId: "paired-env", threadId: "thread-owner" };
  home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,'personal')").run(JSON.stringify(ref));
  home.db.prepare("INSERT INTO tet_matters(id,spaceId,kind,data,status) VALUES ('m',?,'job',?,'active')")
    .run(hidden.id, JSON.stringify({ title: "Beds", work: { ref } }));
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });
  const told = { readers: ["Work"], hiddenReaders: 1, unavailable: [], matter: { continues: true } };
  const { plan, ...shown } = parsed(await call("move_to_space", { to: "Work", preview: true }));
  assert.deepEqual(shown, { moved: false, from: "Personal", to: "Work", busy: false, ...told });
  // The person sees every name.
  const full = await own("previewMove", { ref, to: work.id });
  assert.deepEqual([full.readers.toSorted(), full.matter], [["Garden", "Work"], { space: "Garden", continues: true }]);
  assert.deepEqual(parsed(await call("move_to_space", { to: "Work", plan })), { moved: true, from: "Personal", to: "Work", ...told });
});

// Catches a thread that loses the person's integrations when it leaves Personal, or keeps them in a Space that must
// not see Personal.
test("a thread in another Space keeps the integrations connected in Personal while its Space sees Personal", { timeout: 20000 }, async t => {
  const { home, fake, descriptor, connect } = await setup(t);
  const space = await home.call("createSpace", "personal", { name: "Infrastructure" }, t.signal, true);
  home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)")
    .run(JSON.stringify({ source: "seszat", environmentId: "paired-env", threadId: "thread-owner" }), space.id);
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });
  const names = async () => parsed(await call("find_integration_tools", {})).tools.map(tool => tool.name);
  assert.deepEqual(await names(), ["forecast", "open_gate"]);
  const forecast = { integration: "house", tool: "forecast", args: { city: "Jasionna" } };
  assert.equal(parsed(await call("call_integration", forecast)).sky, "clear");
  // What it does there belongs to the thread's own Space. The owner's list names it although Personal cannot see it, and
  // only the owner's: any other reader learns that something waits.
  // Filing the Space away changes nothing here.
  await home.call("editSpace", "personal", { id: space.id, visibleToOthers: false, archived: true }, t.signal, true);
  assert.deepEqual(await names(), ["forecast", "open_gate"]);
  const { actionId } = parsed(await call("call_integration", { integration: "house", tool: "open_gate", args: { gate: "front" } }));
  const action = async (from, owner = true) => (await home.call("catalog", from, {}, t.signal, owner)).integrationActions.find(row => row.id === actionId);
  assert.deepEqual([(await action("personal", false)).spaceId, (await action("personal", false)).summary], [space.id, undefined]);
  for (const from of ["personal", space.id]) {
    const { summary, args, origin } = await action(from);
    assert.match(summary, /front/);
    assert.deepEqual([args, origin.threadId], [{ gate: "front" }, "thread-owner"]);
  }
  // The owner answers from Personal without showing the Space to it. Two devices at once open the gate once.
  const approve = (id, owner = true) => home.call("resolveIntegrationAction", "personal", { id, approve: true }, t.signal, owner);
  await assert.rejects(approve(actionId, false), { status: 403 });
  await Promise.all([approve(actionId), approve(actionId)]);
  assert.equal((await approve(actionId)).status, "done");
  assert.deepEqual([fake.gates, (await action("personal")).status, home.getSpace(space.id).visibleToOthers, home.getSpace(space.id).archived], [["front"], "done", false, true]);
  // The Space loses the integration while the next request is on screen.
  const late = parsed(await call("call_integration", { integration: "house", tool: "open_gate", args: { gate: "back" } }));
  await home.call("editSpace", "personal", { id: space.id, seesOthers: false }, t.signal, true);
  await assert.rejects(approve(late.actionId));
  assert.deepEqual(fake.gates, ["front"]);
  assert.deepEqual(await names(), []);
  assert.equal((await call("call_integration", forecast)).isError, true);
});

// Catches an agent that cannot tidy Spaces, renames a project only on one side, loses an archived Space's documents
// or reaches a hidden Space.
test("an owner turn describes, renames and archives Spaces and still reads the archived ones", { timeout: 20000 }, async t => {
  const project = { id: 1, uid: "01H00000000000000000000001", name: "legacy", stats: { open: 3, closed: 9, last_event_at: "2026-08-15T10:00:00Z" } };
  let gate, stalled;
  const ledger = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    const reply = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (pathname === "/api/v1/projects") return reply({ projects: [project] });
    if (pathname === "/api/v1/projects/1") {
      if (req.method === "PATCH") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        project.name = JSON.parse(Buffer.concat(chunks)).name;
      }
      return reply({ project, aliases: [{ alias_kind: "git", alias_identity: "git.example/legacy" },
        { alias_kind: "local", alias_identity: "local:///tmp/legacy" }] });
    }
    if (gate) { stalled.resolve(); await gate.promise; }
    return reply({ issues: [] });
  });
  ledger.listen(0, "127.0.0.1");
  await once(ledger, "listening");
  t.after(() => { ledger.closeAllConnections(); ledger.close(); });
  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${ledger.address().port}`, token: "" }));
  const { home, descriptor, connect } = await setup(t, tasks);
  home.start();
  const id = "kata-" + project.uid.toLowerCase();
  while (!home.getSpace(id)) await new Promise(resolve => setTimeout(resolve, 10));
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });
  const edit = async args => parsed(await call("edit_space", args));
  const list = async args => parsed(await call("list_spaces", args ?? {})).spaces;
  const refused = async (args, reason) => {
    const result = await call("edit_space", args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  };

  assert.equal((await call("write_document", { space: "legacy", name: "decisions.md", text: "Kept", baseRevisionId: null })).isError, undefined);
  const about = "Legacy, superseded by studio.";
  assert.deepEqual(await edit({ space: "legacy", name: "old-studio", description: about, archived: true }),
    { id, name: "old-studio", description: about, archived: true, project: "old-studio", space: "Personal" });
  assert.equal(project.name, "old-studio");
  assert.deepEqual((await list()).map(row => row.name), ["Personal"]);
  assert.deepEqual((await list({ includeArchived: true })).find(row => row.id === id), { id, name: "old-studio", description: about,
    archived: true, project: "old-studio", space: "Personal", openTasks: 3, lastTaskActivity: project.stats.last_event_at, repositories: ["git.example/legacy"] });
  const kept = parsed(await call("read_document", { space: "old-studio", name: "decisions.md" }));
  assert.deepEqual([kept.text, kept.archived], ["Kept", true]);
  assert.match((await call("list_documents", { space: "old-studio" })).content[1].text, /archived/);
  assert.equal((await edit({ space: "old-studio", archived: false })).archived, false);

  assert.equal((await edit({ space: "personal", caretaker: "act" })).caretaker, "act");
  assert.equal((await list()).find(row => row.id === "personal").caretaker, "act");
  assert.equal((await edit({ space: "personal", caretaker: "off" })).caretaker, "off");
  assert.deepEqual((({ caretaker, caretakerThreads }) => [caretaker, caretakerThreads])(await edit({ space: "personal", caretakerThreads: 6 })), ["off", 6]);
  await refused({ space: "old-studio", caretaker: "act" }, /active Space/);

  const created = await edit({ space: null, name: "Renovation" });
  assert.equal((await edit({ space: "Renovation", name: "House" })).id, created.id);
  await refused({ space: null, name: "house" }, /already exists/);
  await refused({ space: "personal", archived: true }, /always stays available/);
  await home.call("editSpace", "personal", { id: created.id, visibleToOthers: false }, t.signal, true);
  assert.ok(!(await list({ includeArchived: true })).some(row => row.id === created.id));
  await refused({ space: created.id, description: "Seen" }, /not visible/);
  const twin = await edit({ space: null, name: "House" });
  assert.equal((await edit({ space: "House", description: "Visible" })).id, twin.id);

  // A project list read before a rename must not bring the old name back.
  gate = Promise.withResolvers();
  stalled = Promise.withResolvers();
  home.refreshProjects();
  await stalled.promise;
  await edit({ space: "old-studio", name: "archive-studio" });
  gate.resolve();
  gate = undefined;
  // The next read repairs the name within milliseconds, so look on every turn of the event loop.
  for (const end = Date.now() + 200; Date.now() < end; await new Promise(setImmediate)) {
    assert.equal(home.getSpace(id).name, "archive-studio");
  }
});

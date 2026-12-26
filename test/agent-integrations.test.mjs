// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { McpServer } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { StreamableHTTPServerTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js";
import { z } from "../build/seszat/node_modules/zod/index.js";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient } from "../build/seszat/tet/tasks.mjs";

const CLI_SCRIPT = new URL("../build/seszat/storage/files-cli.mjs", import.meta.url).pathname;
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

  const homeMethods = [];
  const sync = { access: "sync", homeEnvironmentId: "athena-home", spaceId: "personal", environmentId: "paired-env" };
  const handleGuidance = guidanceGrant({
    homeEnvironmentId: "athena-home",
    async guidance({ method, spaceId, params }, signal) {
      homeMethods.push(method);
      try {
        return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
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
    assert.deepEqual(names, ["call_integration", "edit_model_policy", "edit_space", "find_integration_tools", "list_documents",
      "list_spaces", "move_to_space", "read_document", "read_model_policy", "space_status", "write_document"]);
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      responses.push(JSON.stringify(result));
      return result;
    };
  }
  return { home, fake, secret, descriptor, homeMethods, responses, connect };
}

const parsed = result => JSON.parse(result.content[0].text);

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

// Catches a guest, shared or linked-sender turn that reaches integrations through the bridge descriptor any local
// process can read, the server Seszat starts for owner turns falling back to it for documents, or a server whose tool
// list changes with eligibility.
test("a turn without the owner bridge environment is refused integrations and keeps its documents", { timeout: 20000 }, async t => {
  const { homeMethods, connect } = await setup(t);
  const call = await connect({});

  for (const [name, args] of [["find_integration_tools", {}], ["call_integration", { integration: "house", tool: "forecast", args: { city: "Jasionna" } }],
    ["list_spaces", {}], ["space_status", {}], ["edit_space", { space: null, name: "Intruder" }], ["move_to_space", { to: "personal" }],
    ["read_model_policy", {}], ["edit_model_policy", { expectedRevision: null, policy: {} }]]) {
    const refused = await call(name, args);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /only in the owner's own conversations/);
  }
  assert.equal((await call("list_documents", { space: "personal" })).isError, undefined);
  assert.ok(!homeMethods.some(method => /^(integrations|agent)/.test(method)));

  const started = await connect({ NOSTREKA_MCP_OWNER_TURN: "1" });
  const documents = await started("list_documents", { space: "personal" });
  assert.equal(documents.isError, true);
  assert.match(documents.content[0].text, /only in the owner's own conversations/);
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

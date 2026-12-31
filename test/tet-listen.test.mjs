// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { migrateTetDatabase, migrateWorkDatabase } from "../host/migrate/tet.mjs";
import { issue, revoke } from "../build/seszat/tet/devices.mjs";

const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;
const secret = () => randomBytes(32).toString("base64url");
const json = { "content-type": "application/json" };

// Pass requests to the contact that main gives Connect, including its real owner-method allowlist.
const bridge = `import { workHosts as open } from "${new URL("../build/seszat/tet/work-hosts.mjs", import.meta.url)}?real";
  export function workHosts(file, home, changed, connect, ...rest) {
    process.on("message", async input => process.send(await connect.request(input, AbortSignal.timeout(5000))));
    process.channel.unref();
    return open(file, home, changed, connect, ...rest);
  }`;

// Return every readable thread as a match, without downloading a model.
const vectors = `import { listThreads } from "${new URL("../build/seszat/tet/lineage.mjs", import.meta.url)}";
  export function createEmbeddings(db, { home }) {
    return { async sync() {}, async close() {}, async search(space, query, readable) {
      const threads = await listThreads(home);
      return threads.map(({ id }) => ({ ref: { source: "seszat", environmentId: home.environmentId, threadId: id, messageId: "match" } }))
        .filter(({ ref }) => readable(ref));
    } };
  }`;

// Stands in for Seszat in the Tet process.
const engine = `import { registerHooks } from "node:module";
  const source = ${JSON.stringify(`
    export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
      const state = { phase: "connected", environmentId, generation: 1,
        serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
      return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
        async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
        async rpc() { throw new Error("Not in this test."); },
        async getDescriptor() { return { environmentId }; },
        async getSessionState() { return { authenticated: true, scopes: ["orchestration:read"] }; },
        threads: { async list() { return JSON.parse(process.env.TEST_THREADS).map(id => ({ id, title: "Test job" })); },
          async getSnapshot(id) { return { projection: { thread: { id }, runs: [], messages: [{ text: "private body" }] } }; },
          async *subscribeList() {}, async *subscribe() {} } };
    }`)};
  if (process.send) {
    const replacements = new Map([["./work-hosts.mjs", ${JSON.stringify(bridge)}], ["./embeddings.mjs", ${JSON.stringify(vectors)}]]);
    registerHooks({ resolve: (name, context, next) =>
      replacements.has(name) && context.parentURL.endsWith("/tet/service.mjs")
        ? { url: "data:text/javascript," + encodeURIComponent(replacements.get(name)), shortCircuit: true } : next(name, context) });
  }
  registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
    ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(name, context) });`;

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function launch(t, { listen, tetOnly, files = false, config: extra, threads = [], root = mkdtempSync(join(tmpdir(), "nostreka-listen-")) }) {
  const dir = join(root, "tet");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const socket = join(dir, "tet.sock"), file = join(dir, "config.json"), descriptor = join(dir, "tasks-local.json");
  const device = secret(), documents = secret(), tasks = secret();
  writeFileSync(file, JSON.stringify({ owner: "local:home", homeEnvironmentId: "home", socket, tetOnly, connect: true,
    connectFile: join(root, "connect.json"), devices: [device],
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: secret() } }],
    ...extra }), { mode: 0o600 });
  const credentials = {};
  for (const [key, value] of Object.entries({ NOSTREKA_DOCUMENTS_MCP_TOKEN: documents, NOSTREKA_TASKS_TOKEN: tasks })) {
    if (files) {
      const path = join(dir, key);
      writeFileSync(path, value + "\n", { mode: 0o600 });
      credentials[`NOSTREKA_TET_FILE_${key}`] = path;
    } else credentials[key] = value;
  }
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(engine), main, file], {
    env: { PATH: process.env.PATH, HOME: root, TEST_THREADS: JSON.stringify(threads), NOSTREKA_HOME: root, NOSTREKA_TET_DATA_ROOT: root, ...credentials,
      ...(listen !== undefined && { NOSTREKA_TET_LISTEN: listen }) },
    stdio: ["ignore", "pipe", "pipe", ...(extra?.mergedEngineId ? ["ipc"] : [])],
  });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const exited = new Promise(resolve => child.once("close", resolve));
  const ready = new Promise(resolve => child.stdout.on("data", data => { if (`${data}`.includes("Tet is listening.")) resolve(true); }));
  t.after(async () => {
    child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, stop: () => { child.kill(); return exited; }, socket, file, descriptor, device, documents, tasks, errors: () => errors,
    async request(method, params = {}, spaceId = "personal", expected = 200) {
      const pending = once(child, "message", { signal: AbortSignal.timeout(10000) });
      child.send({ method, params, spaceId });
      const [{ status, data }] = await pending;
      assert.equal(status, expected, `${method}: ${data.error ?? status}`);
      return data.value;
    },
    started: Promise.race([ready, exited.then(() => false)]) };
}

function send(target, token, method, path, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ ...target, method, path, agent: false,
      headers: { ...(token && { authorization: "Bearer " + token }), ...(body && json), ...headers } }, async res => {
      const text = Buffer.concat(await res.toArray()).toString();
      resolve({ status: res.statusCode, text });
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
}
const call = (target, token, method, params = {}) =>
  send(target, token, "POST", "/call", { body: { method, spaceId: "personal", params } });
const tools = (target, token) => send(target, token, "POST", "/mcp", {
  headers: { accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
const ledger = (target, token, headers) => send(target, token, "GET", "/tasks/api/v1/projects", { headers });

for (const tetOnly of [false, true]) {
  test(`a ${tetOnly ? "dedicated" : "combined"} home checks its installed guidance before listening`, { timeout: 60_000 }, async t => {
    const root = mkdtempSync("/tmp/managed-listen-");
    for (const dir of ["rules", "skills"]) mkdirSync(join(root, "managed", dir), { recursive: true });
    writeFileSync(join(root, "managed/rules/test.md"), "Installed");
    const home = launch(t, { tetOnly, root });
    assert.ok(await home.started, home.errors());
    const status = JSON.parse(readFileSync(join(root, "managed-status.json")));
    assert.equal(status.state, "accepted");
    assert.equal(status.entryCount, 1);
  });

  // Catches a listener that gives a device the owner's rights on the socket, a token accepted on another route,
  // and a local bridge that stops or starts taking the tokens of the listener.
  test(`the listener of a ${tetOnly ? "dedicated" : "combined"} home keeps each grant to its own route`, { timeout: 60_000 }, async t => {
    const port = await freePort();
    const home = launch(t, { tetOnly, files: !tetOnly, listen: `127.0.0.1:${port}` });
    assert.ok(await home.started, home.errors());
    const tcp = { host: "127.0.0.1", port }, socket = { socketPath: home.socket };
    const paired = await issue({ config: home.file, url: "https://home.example", tag: "a".repeat(32) });
    const { device, documents, tasks } = home;

    assert.equal((await ledger(tcp, tasks)).status, 200);
    for (const token of [undefined, secret(), device, paired.token, documents]) assert.equal((await ledger(tcp, token)).status, 401);
    assert.equal((await ledger(tcp, tasks, { origin: "https://example.com" })).status, 401);
    assert.equal((await send(tcp, tasks, "GET", "/tasks/api/v1/tokens")).status, 403);

    const listed = await tools(tcp, documents);
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(JSON.parse(listed.text).result.tools.map(tool => tool.name).sort(), ["list_documents", "read_document", "write_document"]);
    for (const token of [undefined, secret(), device, paired.token, tasks]) assert.equal((await tools(tcp, token)).status, 401);

    for (const token of [device, paired.token]) {
      const catalog = await call(tcp, token, "catalog");
      assert.equal(catalog.status, 200);
      assert.equal(JSON.parse(catalog.text).value.tetOnly, tetOnly);
      const local = await call(tcp, token, "preparePost", { kind: "work", commandId: randomUUID() });
      assert.equal(local.status, tetOnly ? 403 : 200);
    }
    for (const token of [undefined, secret(), documents, tasks]) assert.equal((await call(tcp, token, "catalog")).status, 401);
    // Only the local key on the private socket speaks for the owner.
    assert.equal((await call(socket, device, "getGuidance")).status, 200);
    for (const [target, token] of [[tcp, device], [tcp, paired.token], [socket, paired.token]]) {
      for (const method of ["getGuidance", "tasksProxy", "integrationsCall", "agentListSpaces"]) {
        assert.equal((await call(target, token, method)).status, 403, method);
      }
    }
    for (const path of ["/spaces/list", "/integrations/find", "/models/read"]) {
      assert.equal((await send(tcp, device, "POST", path, { body: {} })).status, 400, path);
      for (const token of [documents, tasks]) assert.equal((await send(tcp, token, "POST", path, { body: {} })).status, 401, path);
    }

    assert.equal(existsSync(home.descriptor), !tetOnly);
    if (!tetOnly) {
      const { url, token } = JSON.parse(readFileSync(home.descriptor, "utf8"));
      const bridge = { host: "127.0.0.1", port: Number(new URL(url).port) };
      assert.notEqual(bridge.port, port);
      assert.equal((await ledger(bridge, token)).status, 200);
      assert.equal((await tools(bridge, token)).status, 200);
      for (const other of [device, paired.token, documents, tasks]) {
        assert.equal((await ledger(bridge, other)).status, 401);
        assert.equal((await tools(bridge, other)).status, 401);
      }
      for (const request of [ledger, tools]) assert.equal((await request(tcp, token)).status, 401);
      assert.equal((await call(tcp, token, "catalog")).status, 401);
    }

    await revoke({ config: home.file, tag: paired.tag });
    assert.equal((await call(tcp, paired.token, "catalog")).status, 401);
  });
}

test("a dedicated home explicitly disables delivery on its private bridge until shutdown", async t => {
  const home = launch(t, { tetOnly: true });
  assert.ok(await home.started, home.errors());
  const descriptor = join(home.root, "tet", "deliveries-local.json");
  assert.ok(existsSync(descriptor));
  assert.equal(existsSync(home.descriptor), false);
  const { url, token } = JSON.parse(readFileSync(descriptor, "utf8"));
  const bridge = { host: "127.0.0.1", port: Number(new URL(url).port) };
  const path = "/files/deliveries";
  const support = await send(bridge, token, "GET", path);
  assert.equal(support.status, 200);
  assert.deepEqual(JSON.parse(support.text), { enabled: false, deliveries: [] });
  assert.equal((await send(bridge, home.device, "GET", path)).status, 401);
  assert.equal((await send(bridge, token, "PUT", path + "/operation-1?name=file.pdf&mime=application/pdf")).status, 404);
  assert.equal((await ledger(bridge, token)).status, 404);
  assert.equal((await tools(bridge, token)).status, 404);
  assert.equal((await send(bridge, token, "GET", "/files/content")).status, 404);
  await home.stop();
  assert.equal(existsSync(descriptor), false);
});

// A device paired before the move keeps its original contact identity and can still be revoked.
test("a dedicated contact keeps its grants when its threads move onto the work engine", { timeout: 60_000 }, async t => {
  const first = launch(t, { tetOnly: true, config: { connectFile: undefined } });
  assert.ok(await first.started, first.errors());
  const paired = await issue({ config: first.file, url: "https://home.example", tag: "a".repeat(32) });
  await first.stop();
  const ref = { source: "seszat", environmentId: "work", threadId: "private" };
  const path = join(first.root, "tet/tet.sqlite");
  {
    using db = new DatabaseSync(path);
    db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,'personal')").run(JSON.stringify(ref));
  }
  migrateTetDatabase(path, "home", "work");
  const port = await freePort();
  const home = launch(t, { root: first.root, listen: `127.0.0.1:${port}`, tetOnly: false, config: {
    connectFile: undefined, mergedEngineId: "work",
    hosts: [{ environmentId: "work", name: "Work", url: "http://127.0.0.1:1", auth: { type: "bearer", token: secret() } }],
  } });
  assert.ok(await home.started, home.errors());
  const tcp = { host: "127.0.0.1", port };
  const identity = await call(tcp, paired.token, "identity");
  assert.equal(identity.status, 200);
  assert.deepEqual(JSON.parse(identity.text).value, { owner: "local:home", homeEnvironmentId: "home" });
  for (const target of [tcp, { socketPath: home.socket }]) {
    const request = (method, params) => call(target, paired.token, method, params);
    const catalog = await request("catalog", { threads: [ref] });
    assert.equal(catalog.status, 200);
    const { tetOnly, assignments } = JSON.parse(catalog.text).value;
    assert.equal(tetOnly, true);
    assert.deepEqual(assignments, [{ ref, spaceId: "personal" }]);
    const panel = await request("panel");
    assert.equal(panel.status, 200);
    assert.deepEqual(JSON.parse(panel.text).value.workHosts, []);
    assert.equal((await request("preparePost", { kind: "tet", commandId: randomUUID() })).status, 200);
    for (const [method, params] of [["startWork", {}], ["startWork", { targetEnvironmentId: "work" }],
      ["continueArchive", {}], ["preparePost", { kind: "work" }],
      ["preparePost", { kind: "archive" }], ["postOutcome", { kind: "work" }], ["reference", { ref }],
      ["openFile", { ref }], ["stopWork", { ref }], ["steerWork", { ref }], ["stopWork", { id: "local" }],
      ["steerWork", { id: "local", ref: { ...ref, environmentId: "remote" } }]]) {
      const result = await request(method, { commandId: randomUUID(), ...params });
      assert.equal(result.status, 403, method);
    }
  }
  assert.equal((await ledger(tcp, home.tasks)).status, 200);
  assert.equal((await tools(tcp, home.documents)).status, 200);
  await revoke({ config: home.file, tag: paired.tag });
  assert.equal((await call(tcp, paired.token, "catalog")).status, 401);
});

test("Connect keeps placements and adopted jobs across a merge without granting engine access", { timeout: 90000 }, async t => {
  const first = launch(t, { tetOnly: true, config: { connectFile: undefined } });
  assert.ok(await first.started, first.errors());
  await first.stop();
  const { root } = first, path = join(root, "tet/tet.sqlite"), jobs = join(root, "work.sqlite");
  migrateTetDatabase(path, "home", "work");
  const contact = secret(), agent = secret();
  for (const [file, operator] of [["tet/connect.json", contact], ["seszat.json", agent]]) {
    using db = new DatabaseSync(join(root, file + ".fleet.sqlite"));
    db.exec("CREATE TABLE routes(id,operator,retired); CREATE TABLE blocked(id)");
    db.prepare("INSERT INTO routes VALUES('tools',?,0)").run(operator);
  }
  {
    using db = new DatabaseSync(jobs);
    db.exec("CREATE TABLE jobs(grantId,commandId,space,threadId,messageId)");
    db.prepare("INSERT INTO jobs VALUES('tools',?,'personal','adopted',NULL)").run(randomUUID());
  }
  assert.equal(migrateWorkDatabase(path, jobs, "work", contact, agent).imported, 1);
  const start = threads => launch(t, { root, threads, tetOnly: false, config: {
    connectFile: undefined, mergedEngineId: "work",
    hosts: [{ environmentId: "work", name: "Work", url: "http://127.0.0.1:1", auth: { type: "bearer", token: secret() } }],
  } });
  const before = start(["adopted"]);
  assert.ok(await before.started, before.errors());
  const { id } = await before.request("createSpace", { name: "Studio" });
  const ref = await before.request("reserve", { environmentId: "work" }, id);
  await before.stop();
  {
    using db = new DatabaseSync(path);
    const archived = { source: "backup", environmentId: "previous", threadId: "archive" };
    db.prepare("INSERT INTO lib_threads(key,spaceId,info,continuation) VALUES(?,?,?,?)")
      .run(JSON.stringify(archived), id, JSON.stringify({ ref: archived }), JSON.stringify(ref));
    db.prepare("INSERT INTO tet_delivery_grants VALUES('existing',?,'github.com/studio/app','main',?)")
      .run(id, JSON.stringify({ environmentId: "work", actions: { merge: "2026-03-28T19:00:00Z" } }));
  }
  const after = start(["adopted", ref.threadId, "unassigned"]);
  assert.ok(await after.started, after.errors());
  const { request } = after;
  const placement = async () => (await request("catalog")).assignments.find(row => row.ref.threadId === ref.threadId).spaceId;
  assert.equal(await placement(), id);
  assert.deepEqual((await request("catalog")).history[0].live, ref);
  const guidance = await request("contactMemory", { workPreview: ref }, id);
  assert.ok(Array.isArray(guidance.entries));
  await request("contactMemory", { workPreview: { ...ref, threadId: "unassigned" } }, id, 403);
  const matches = await request("similarThreads", { query: "studio" }, id);
  assert.deepEqual(matches.refs.find(row => row.threadId === ref.threadId), { ...ref, messageId: "match" });
  const handoff = await request("reserve", { environmentId: "laptop", handoffFrom: ref }, id);
  assert.equal((await request("catalog")).handoffs[0].handoffId, handoff.handoffId);
  assert.equal(await request("finishHandoff", { ...handoff, handoffFrom: ref, arrived: false }, id), true);
  const move = { ref, to: "personal" };
  const plan = await request("previewMove", move, id);
  assert.deepEqual(Object.keys(plan).sort(), ["busy", "preview", "readers", "unavailable"]);
  const result = await request("move", { ...move, preview: plan.preview }, id);
  assert.deepEqual(Object.keys(result).sort(), ["preview", "readers", "unavailable", "undo"]);
  assert.equal(await placement(), "personal");
  const panel = await request("panel");
  assert.deepEqual(panel.jobs.map(job => [job.ref.threadId, job.status]), [["adopted", "idle"]]);
  await request("startWork", { targetEnvironmentId: "work" }, id, 403);
  await request("reference", { ref }, "personal", 403);
  const local = { environmentId: "work", repository: "github.com/studio/app" };
  await request("delivery", { look: local }, id, 403);
  await request("delivery", { add: local }, id, 403);
  const change = { id: "existing", action: "merge", on: false };
  assert.deepEqual((await request("delivery", { change }, id)).grants[0].actions, []);
  await request("delivery", { change: { ...change, on: true } }, id, 403);
  assert.deepEqual((await request("delivery", { remove: change.id }, id)).grants, []);
});

// Catches a combined home that opens its listener to the network, and a dedicated one that no longer can in its container.
test("only a dedicated home listens beyond loopback", { timeout: 60_000 }, async t => {
  const port = await freePort();
  const refused = [
    { listen: `0.0.0.0:${port}` },
    { listen: `0.0.0.0:${port}`, tetOnly: "true" },
    ...[false, true].flatMap(tetOnly => [`[::]:${port}`, `192.168.1.2:${port}`, "127.0.0.1:65536"].map(listen => ({ tetOnly, listen }))),
    ...[false, true].map(tetOnly => ({ tetOnly, listen: `127.0.0.1:${port}`, config: { socket: undefined, port } })),
  ];
  await Promise.all(refused.map(async options => {
    const home = launch(t, options);
    assert.equal(await home.started, false, JSON.stringify(options));
    assert.match(home.errors(), /NOSTREKA_TET_LISTEN requires/, JSON.stringify(options));
  }));
  const home = launch(t, { tetOnly: true, listen: `0.0.0.0:${port}` });
  assert.ok(await home.started, home.errors());
  assert.equal((await send({ host: "127.0.0.1", port }, undefined, "GET", "/healthz")).status, 200);
});

// Catches a home that never delivers on the computer it shares with the work, although its operator named a tool there.
test("a home merged with its work computer uses the operator's delivery tool there, and nothing else", { timeout: 60000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), "nostreka-own-tool-")), root = join(base, "userdata/secrets"), log = join(base, "log");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const first = launch(t, { root, tetOnly: true, config: { connectFile: undefined } });
  assert.ok(await first.started, first.errors());
  await first.stop();
  migrateTetDatabase(join(root, "tet/tet.sqlite"), "home", "work");
  const tool = join(base, "tool.mjs");
  writeFileSync(tool, `import fs from "node:fs";
const [log, action, id] = process.argv.slice(2), file = log + "." + id;
if (action === "show") { if (!fs.existsSync(file)) process.exit(1); process.stdout.write(fs.readFileSync(file)); }
else {
  const ask = JSON.parse(fs.readFileSync(0, "utf8"));
  if (action === "pull") process.stdout.write(JSON.stringify({ account: "ada", accountId: "ada", base: "main", branches: ["main"] }));
  else {
    const { id, job, ...input } = ask;
    fs.appendFileSync(log, job + " " + input.reason + "\\n");
    fs.writeFileSync(log + "." + id, JSON.stringify({ id, job, input, state: "done", result: {} }));
  }
}`);
  writeFileSync(join(root, "release-jobs.json"), JSON.stringify({ command: [process.execPath, tool, log], jobs: ["train"], pulls: ["git.example/*"],
    timetable: [{ job: "train", zone: "UTC", hours: [0] }] }), { mode: 0o600 });
  const home = launch(t, { root, tetOnly: false, config: { connectFile: undefined, mergedEngineId: "work",
    hosts: [{ environmentId: "work", name: "Work", url: "http://127.0.0.1:1", auth: { type: "bearer", token: secret() } }] } });
  assert.ok(await home.started, home.errors());
  const { request } = home;
  const { id } = await request("createSpace", { name: "Studio" });
  const own = { environmentId: "work" };
  assert.deepEqual((await request("delivery", { look: own }, id)).repositories, ["git.example/*"]);
  await request("delivery", { look: { ...own, repository: "github.com/studio/app" } }, id, 403);
  const target = await request("delivery", { look: { ...own, repository: "git.example/*" } }, id);
  assert.deepEqual(target.actions, ["merge", "update", "retry", "timetable"]);
  const { grants: [grant] } = await request("delivery", { add: { ...own, repository: "git.example/*", base: "main", accountId: "ada", actions: ["merge"] } }, id);
  assert.deepEqual([grant.ready, grant.supported], [true, ["merge", "update", "retry", "timetable"]]);
  const allow = on => request("delivery", { change: { id: grant.id, action: "timetable", on } }, id);
  await allow(true);
  {
    // Somebody asks for a release now, as an agent does through the bridge of this computer.
    using db = new DatabaseSync(join(root, "tet/tet.sqlite"));
    db.exec("INSERT INTO tet_timetable (environmentId,job,slot,asked) VALUES ('work','train',NULL,'now') ON CONFLICT DO UPDATE SET asked='now'");
  }
  await allow(false);
  assert.equal(existsSync(log), false);
  await allow(true);
  for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise(next => setTimeout(next, 50));
  assert.equal(readFileSync(log, "utf8"), "train now\n");
});

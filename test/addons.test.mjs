// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as openSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { serveWork } from "../build/seszat/connect/work.mjs";
import { addonRoutes } from "../build/seszat/shared/addons.mjs";
import { followed } from "../build/seszat/shared/followed.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { notificationWindow } from "../build/seszat/shared/notify.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { addonState, tetFace } from "../build/seszat/tet/addon-state.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";

const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;
const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const shell = fields => ({ title: "Thread", lineage: {}, status: "running", activeRunId: "run", activityRunStatus: "running", latestRunId: "run",
  latestRunStartedAt: ago(40), latestRunCompletedAt: null, updatedAt: ago(1), pendingRuntimeRequest: null, pendingBackgroundTasks: [],
  settledOverride: null, ...fields });
const ended = fields => shell({ activeRunId: null, activityRunStatus: null, latestRunCompletedAt: ago(5), ...fields });
const asking = fields => shell({ pendingRuntimeRequest: { id: "r-" + fields.id, kind: "user_input", createdAt: ago(2) }, ...fields });
const question = (threadId, text) => ({ thread: { id: threadId },
  runtimeRequests: [{ id: "r-" + threadId, kind: "user_input", status: "pending", createdAt: ago(2), responseCapability: { type: "message" } }],
  turnItems: [{ threadId, type: "user_input_request", requestId: "r-" + threadId, questions: [{ id: "q", question: text }] }] });

async function until(check) {
  for (const end = Date.now() + 10_000; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out.");
    await delay(20);
  }
}

// Stands in for Seszat in the Tet process. Both computers show the threads that this test writes to a file.
const engine = `import { registerHooks } from "node:module";
  const source = ${JSON.stringify(`
    import { readFileSync } from "node:fs";
    const read = () => JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"));
    export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
      const state = { phase: "connected", environmentId, generation: 1,
        serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
      return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
        async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
        async rpc() { throw new Error("Not in this test."); },
        shell: { async *subscribe({ signal }) {
          for (let last; !signal.aborted; await new Promise(resolve => setTimeout(resolve, 20))) {
            const text = JSON.stringify(read()[environmentId]);
            if (text !== last) yield { state: { snapshot: { threads: JSON.parse(last = text) } } };
          }
        } },
        threads: { async list() { return read()[environmentId]; }, async *subscribeList() {}, async *subscribe() {},
          async getSnapshot(id) { return { projection: read().projections[id] }; } } };
    }`)};
  registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
    ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(name, context) });`;

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "nostreka-addons-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function replace(file, value) {
  writeFileSync(file + ".new", JSON.stringify(value), { mode: 0o600 });
  renameSync(file + ".new", file);
}
// What the supervisor writes for the add-ons it runs.
function supervisor(file) {
  const entries = {};
  return {
    run(name, access) {
      const token = randomBytes(32).toString("base64url");
      entries[name] = { digest: createHash("sha256").update(token).digest("hex"), access };
      replace(file, entries);
      return token;
    },
    stop(name) { delete entries[name]; replace(file, entries); },
  };
}
const get = (origin, path, token, headers) => fetch(origin + path, { headers: { authorization: "Bearer " + token, ...headers } });
async function stream(origin, token) {
  const response = await get(origin, "/addon/events", token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const seen = { states: [], comments: 0, closed: false, get last() { return this.states.at(-1); } };
  void (async () => {
    let text = "";
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const parts = (text += chunk).split("\n\n");
        text = parts.pop();
        for (const part of parts) part.startsWith(":") ? seen.comments++ : seen.states.push(JSON.parse(part.replace(/^data: /, "")));
      }
    } catch { /* The bridge dropped it. */ }
    seen.closed = true;
  })();
  return seen;
}

async function pairedBridge(t, home, request) {
  const bridge = createTasksBridge({ home });
  t.after(() => bridge.close());
  const guidance = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" };
  await bridge.reconcileActiveRoutes(["sync"]);
  const connect = () => bridge.setSyncRoute("sync", { guidance,
    request: guidanceGrant({ homeEnvironmentId: "home", guidance: request }, { device: "laptop", guidance, current: () => true, signal: t.signal }) });
  await connect();
  return { bridge, connect, drop: () => bridge.setSyncRoute("sync", null) };
}

async function startHome(t, threads) {
  const root = folder(t), dir = join(root, "userdata/secrets/tet"), paired = join(root, "paired");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(join(paired, "userdata/secrets"), { recursive: true, mode: 0o700 });
  const file = join(root, "threads.json"), list = () => replace(file, threads);
  list();
  const key = randomBytes(32).toString("base64url"), socket = join(dir, "tet.sock");
  const host = (environmentId, name) => ({ environmentId, name, url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomBytes(32).toString("base64url") } });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ owner: "local:home", homeEnvironmentId: "home", socket, devices: [key],
    quietHours: { start: "00:00", end: "00:00", timeZone: "UTC" }, hosts: [host("home", "Desk"), host("laptop", "Laptop")] }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(engine), main, join(dir, "config.json")],
    { env: { PATH: process.env.PATH, HOME: root, NOSTREKA_HOME: root, TEST_THREADS: file }, stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const stop = async () => {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once("exit", resolve));
  };
  t.after(stop);
  const descriptor = join(dir, "tasks-local.json");
  await until(() => {
    assert.equal(child.exitCode, null, errors);
    return existsSync(descriptor);
  });
  const call = (method, params = {}, spaceId = "personal", signal) => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: socket, path: "/call", method: "POST", signal,
      headers: { authorization: "Bearer " + key, "content-type": "application/json" } }, async res => {
      const { value, error } = JSON.parse(Buffer.concat(await res.toArray()));
      if (error) reject(Object.assign(new Error(error), { status: res.statusCode }));
      else resolve(value);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ method, spaceId, params }));
  });
  const { bridge } = await pairedBridge(t, paired, async ({ method, spaceId, params }, signal) => {
    try { return { status: 200, data: { value: await call(method, params, spaceId, signal) } }; }
    catch (error) { return { status: error.status ?? 503, data: { error: error.message } }; }
  });
  const read = path => {
    const { url, token } = JSON.parse(readFileSync(path, "utf8"));
    return { origin: url.slice(0, -"/tasks".length), own: token };
  };
  return { call, list, stop, bridges: {
    home: { ...read(descriptor), supervisor: supervisor(join(root, "userdata/secrets/addons.json")) },
    paired: { ...read(bridge.descriptorPath), supervisor: supervisor(join(paired, "userdata/secrets/addons.json")) },
  } };
}

// Catches an add-on that reaches more than its access, one that goes on after it was switched off, a hidden Space or
// another person's thread in the state, and a question that never reaches the other computer or stays after its answer.
test("both bridges give add-ons the same live state and nothing else", { timeout: 60_000 }, async t => {
  const threads = {
    home: [
      shell({ id: "works", title: "Build" }),
      ended({ id: "failed", title: "Deploy", status: "failed" }),
      ended({ id: "seen", title: "Read already", status: "completed", lastVisitedAt: ago(1) }),
      shell({ id: "guest", title: "Guest's own", ownerSubject: "guest" }),
      shell({ id: "tet", title: "Tet", applicationAgent: { agentId: "tet" } }),
    ],
    laptop: [ended({ id: "done", title: "Report", status: "completed" })],
    projections: { asks: question("asks", "Which colour?\u0007 " + "x".repeat(400)) },
  };
  const { call, list, stop, bridges } = await startHome(t, threads);
  const hidden = await call("createSpace", { name: "Hidden", visibleToOthers: false });
  const { threadId: secret } = await call("reserve", { environmentId: "laptop" }, hidden.id);
  threads.laptop.push(asking({ id: secret, title: "Secret plan" }));
  threads.projections[secret] = question(secret, "Secret question?");
  list();

  const all = ["threads:read", "tet:read"], streams = {};
  for (const [name, { origin, own, supervisor }] of Object.entries(bridges)) {
    assert.equal((await get(origin, "/addon/state", "unknown")).status, 401, name);
    const token = supervisor.run("screen", all), narrow = supervisor.run("lamp", ["tet:read"]);
    // The bridge's own token and an add-on's token open different things.
    assert.equal((await get(origin, "/addon/state", own)).status, 401);
    assert.notEqual((await get(origin, "/spaces/list", own)).status, 401);
    for (const path of ["/tasks/api/v1/projects", "/files/spaces", "/files/list", "/integrations/find", "/spaces/list", "/models/policy", "/mcp"]) {
      assert.equal((await get(origin, path, token)).status, 401, path);
    }
    for (const headers of [{ origin: "https://site.example" }, { "sec-fetch-site": "same-origin" }]) {
      const status = await new Promise(resolve => httpRequest(origin + "/addon/state",
        { headers: { authorization: "Bearer " + token, ...headers } }, res => { res.resume(); resolve(res.statusCode); }).end());
      assert.equal(status, 401);
    }
    assert.equal((await get(origin, "/addon/other", token)).status, 404);
    assert.equal((await fetch(origin + "/addon/state", { method: "POST", headers: { authorization: "Bearer " + token } })).status, 405);

    const state = await until(async () => {
      const value = await (await get(origin, "/addon/state", token)).json();
      return value.threads?.length === 4 && value.threads.some(row => row.status === "waiting") && value;
    });
    if (process.env.SHOW_STATE) console.log(JSON.stringify(state, null, 2));
    assert.deepEqual([state.version, state.quiet, state.away, state.tet], [1, false, [], { face: "idle" }]);
    const rows = Object.fromEntries(state.threads.map(({ id, since, startedAt, ...row }) => [id, row]));
    assert.deepEqual(rows, {
      works: { title: "Build", space: "Personal", computer: "Desk", status: "working" },
      failed: { title: "Deploy", space: "Personal", computer: "Desk", status: "failed" },
      [secret]: { space: "Hidden", computer: "Laptop", status: "waiting" },
      done: { title: "Report", space: "Personal", computer: "Laptop", status: "finished" },
    });
    assert.ok(state.threads.every(row => Date.parse(row.since) && Date.parse(row.startedAt)));
    assert.doesNotMatch(JSON.stringify(state), /Secret|Guest/);

    assert.deepEqual(Object.keys(await (await get(origin, "/addon/state", narrow)).json()).sort(), ["away", "quiet", "tet", "version"]);
    streams[name] = { all: await stream(origin, token), narrow: await stream(origin, narrow) };
  }

  await until(() => Object.values(streams).every(({ all, narrow }) => all.last && narrow.last));
  threads.home.push(asking({ id: "asks", title: "Paint" }));
  list();
  const asks = ({ all }) => all.last.threads.find(row => row.id === "asks" && row.status === "waiting");
  await until(() => Object.values(streams).every(asks));
  for (const stream of Object.values(streams)) {
    const { title, question } = asks(stream);
    assert.equal(title, "Paint");
    assert.match(question, /^Which colour\?  x+…$/);
    assert.ok(Buffer.byteLength(question) <= 300);
  }
  // Answered: the agent goes on.
  threads.home[threads.home.length - 1] = shell({ id: "asks", title: "Paint" });
  list();
  await until(() => Object.values(streams).every(({ all }) => all.last.threads.find(row => row.id === "asks")?.status === "working"));
  for (const { all, narrow } of Object.values(streams)) {
    assert.ok(!all.last.threads.some(row => row.question));
    const sent = all.states.map(state => JSON.stringify(state));
    assert.ok(sent.every((text, i) => text !== sent[i - 1]), "only changes are sent");
    // Threads are none of its business, not even that they changed.
    assert.equal(narrow.states.length, 1);
  }

  // Less access, or none, ends the stream. The other add-on goes on.
  for (const [name, { origin, supervisor }] of Object.entries(bridges)) {
    const { all, narrow } = streams[name], next = supervisor.run("lamp", ["tet:read"]);
    await until(() => narrow.closed);
    assert.equal(all.closed, false);
    supervisor.stop("lamp");
    assert.equal((await get(origin, "/addon/state", next)).status, 401);
  }
  const { origin, supervisor: paired } = bridges.paired, token = paired.run("late", all);
  await stop();
  await until(() => streams.home.all.closed && streams.paired.all.closed);
  assert.equal((await get(origin, "/addon/state", token)).status, 503);
  assert.equal((await get(origin, "/addon/events", token)).status, 503);
});

// Hosts and the home update at different times, and an add-on must not take that for a refusal of its token.
test("an older or absent home is a plain 503, and several add-ons are one request to the home", { timeout: 20_000 }, async t => {
  const home = folder(t);
  mkdirSync(join(home, "userdata/secrets"), { recursive: true });
  let older = true, calls = 0, change;
  const source = followed((signal, publish) => { change = publish; publish({ version: 1, threads: [], tet: { face: "idle" }, quiet: false, away: [] }); });
  t.after(source.stop);
  const { bridge, connect, drop } = await pairedBridge(t, home, async ({ params }, signal) => {
    if (older) return { status: 403, data: { error: "Guidance access unavailable." } };
    calls++;
    return { status: 200, data: { value: await source.read(params.after, signal) } };
  });
  const origin = () => JSON.parse(readFileSync(bridge.descriptorPath, "utf8")).url.slice(0, -"/tasks".length);
  const token = supervisor(join(home, "userdata/secrets/addons.json")).run("screen", ["threads:read"]);
  for (const path of ["/addon/state", "/addon/events"]) {
    const response = await get(origin(), path, token);
    assert.deepEqual([response.status, await response.json()], [503, { error: "Tet home is unavailable." }]);
  }
  older = false;
  const streams = await Promise.all([1, 2, 3].map(() => stream(origin(), token)));
  await until(() => streams.every(row => row.last));
  // The one that brought the state and the one that waits for the next.
  assert.equal(calls, 2);
  change({ version: 1, threads: [], tet: { face: "asking" }, quiet: false, away: ["Laptop"] });
  await until(() => streams.every(row => row.last.away.length));
  assert.equal(calls, 3);
  assert.ok(streams.every(row => row.states.length === 2 && !row.last.tet));
  await bridge.reconcileActiveRoutes(["sync", "other"]);
  await drop();
  source.stop();
  await until(() => streams.every(row => row.closed));
  assert.equal((await get(origin(), "/addon/state", token)).status, 503);
  await connect();
  assert.equal((await get(origin(), "/addon/state", token)).status, 200);
});

const empty = { version: 1, threads: [], quiet: false, away: [] };
async function serveRoutes(t, options) {
  const file = join(folder(t), "addons.json"), token = supervisor(file).run("screen", ["threads:read"]), responses = [];
  const handle = addonRoutes({ file, ...options });
  const server = createServer((request, response) => { responses.push(response); void handle(request, response); }).listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await until(() => server.listening);
  return { origin: `http://127.0.0.1:${server.address().port}`, port: server.address().port, token, responses };
}

// An add-on drops a connection that says nothing for a minute, so a quiet stream must not look like a dead one.
test("a quiet stream keeps saying that it is alive", { timeout: 10_000 }, async t => {
  const source = followed((signal, publish) => publish(empty));
  t.after(source.stop);
  const { origin, token } = await serveRoutes(t, { read: source.read, beat: 20 });
  const quiet = await stream(origin, token);
  await until(() => quiet.comments > 2);
  assert.deepEqual([quiet.states.length, quiet.closed], [1, false]);
});

// A write after the end is an unhandled error, which took the whole bridge down with everybody's Tasks and files.
test("a slow reader does not take the bridge down when the home drops", { timeout: 10_000 }, async t => {
  let lose, value = { ...empty, away: ["x".repeat(16 * 1024 * 1024)] };
  const read = async after => after ? new Promise((_, reject) => { lose = reject; }) : { version: "1", value };
  const { origin, port, token, responses } = await serveRoutes(t, { read, beat: 10 });
  const slow = openSocket(port, "127.0.0.1").pause();
  t.after(() => slow.destroy());
  slow.write(`GET /addon/events HTTP/1.1\r\nHost: bridge\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  await until(() => lose && responses[0].writableNeedDrain);
  lose(new Error("Tet home is offline."));
  await until(() => responses[0].writableEnded);
  await delay(50);
  // Another add-on is back before the slow one has read what was left for it.
  value = empty;
  const back = await stream(origin, token);
  await until(() => back.last && back.comments > 2);
  let ending = "";
  slow.on("data", chunk => { ending = (ending + chunk).slice(-20); }).resume();
  await until(() => responses[0].closed && ending.endsWith("0\r\n\r\n"));
  const { comments } = back;
  await until(() => back.comments > comments + 2);
  assert.deepEqual([back.states.length, back.closed], [1, false]);
});

// Tasks and files share the channel to the home. While they fill it, the screen must not say that the home is offline.
test("a busy channel is asked again, but not forever", { timeout: 10_000 }, async t => {
  let busy = 2, calls = 0, change;
  const source = followed((signal, publish) => { change = publish; publish(empty); });
  t.after(source.stop);
  const { origin, token } = await serveRoutes(t, { pause: 5, async read(after, signal) {
    calls++;
    if (busy-- > 0) throw Object.assign(new Error("Too many concurrent requests."), { status: 429 });
    return source.read(after, signal);
  } });
  assert.equal((await get(origin, "/addon/state", token)).status, 200);
  assert.equal(calls, 3);
  const open = await stream(origin, token);
  await until(() => open.last);
  busy = 2;
  change({ ...empty, quiet: true });
  await until(() => open.last.quiet);
  await until(() => busy < 0);
  assert.equal(open.closed, false);
  busy = Infinity;
  change(empty);
  await until(() => open.closed);
  assert.equal((await get(origin, "/addon/state", token)).status, 503);
});

// Only the sync grant of the owner's own computer asks for the state. A phone, a web session, an editor or a shared entry does not.
test("no other grant reaches the state", async t => {
  let asked = 0;
  const request = async () => { asked++; return { status: 200, data: { value: {} } }; };
  const tet = { homeEnvironmentId: "home", guidance: request }, call = { method: "addonState", spaceId: "personal", params: {} };
  const scope = { homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" };
  const editor = guidanceGrant(tet, { device: "phone", guidance: { ...scope, access: "edit" }, current: () => true, signal: t.signal });
  const others = [editor,
    guidanceGrant(tet, { device: "guest", guidance: { ...scope, access: "use", instanceId: "i", driver: "codex", entryIds: ["e"] }, current: () => true, signal: t.signal }),
    guidanceGrant(tet, { device: "host", guidance: { ...scope, access: "import", sourceId: "s" }, current: () => true, signal: t.signal }),
    homeGrant({ owner: "owner", homeEnvironmentId: "home", request }).request,
    homeGrant({ owner: "owner", homeEnvironmentId: "home", request }, true, editor).request];
  for (const grant of others) assert.equal((await grant(call, t.signal)).status, 403);
  assert.equal(asked, 0);
  // The home refuses by itself too: a Tet device is not the owner's own request.
  const home = createHome(":memory:", { owner: "owner", homeEnvironmentId: "home",
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "synthetic" } }] });
  t.after(() => home.close());
  await assert.rejects(home.call("addonState", "personal", {}, t.signal), { status: 403 });
});

// Catches a computer reached through Connect whose question arrives late or without its words, and an older or
// sleeping one that looks as if nothing happened there.
test("a paired computer reports its changes, and one that cannot is away", { timeout: 20_000 }, async t => {
  const readers = new Map(), home = { environmentId: "home", ready: true, tetOnly: true, name: "Home" };
  let open, down, show, wakes = 0;
  const work = workHosts(null, home, () => { state?.wake(); }, null, null, null, null, (up, lost) => { [open, down] = [up, lost]; }, { readers });
  const spaces = [{ id: "personal", name: "Personal", visibleToOthers: true }];
  const state = addonState({ home, readers, settle: 10, patience: 1000, quiet: () => true, tet: () => ({ running: true, topic: "📅", waiting: true }),
    lib: { spaces: () => spaces, spaceOf: () => "personal" },
    label(rows) { wakes++; for (const row of rows) if (row.ref.threadId === "helper") row.helper = {}; } });
  const thread = asking({ id: "asks", title: "Paint" }), updates = [];
  let rows = [thread, asking({ id: "helper", title: "For Tet" }), shell({ id: "guest", ownerSubject: "guest" })];
  const client = {
    getState: async () => ({ phase: "connected", environmentId: "work", generation: 1 }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"], permissions: ["orchestration:read"] }),
    getDescriptor: async () => ({ environmentId: "work" }), getConfig: async () => ({ environment: {} }),
    shell: { async *subscribe({ signal }) {
      yield { item: { kind: "snapshot", snapshot: { threads: rows } }, state: { snapshot: { threads: rows } } };
      while (!signal.aborted) {
        await new Promise(resolve => { updates.push(resolve); signal.addEventListener("abort", resolve, { once: true }); });
        if (!signal.aborted) yield { item: { kind: "other" }, state: { snapshot: { threads: rows } } };
      }
    } },
    threads: { list: async () => rows, getSnapshot: async id => ({ projection: question(id, "Which colour?") }) },
  };
  show = next => { rows = next; for (const wake of updates.splice(0)) wake(); };
  const server = { onclose() {}, async send(data) { device.onmessage(JSON.parse(JSON.stringify(data))); } };
  const device = { async send(data) { server.onmessage(data); }, close() {} };
  serveWork(server, ":memory:", "grant", { client, ready: true, environmentId: "work", name: "Hephaistos" });
  t.after(() => { state.stop(); work.close(); server.onclose(); });
  const route = { id: "work", host: "work", side: "device", service: "tools" };
  await open(route, device, () => true);
  await open({ ...route, id: "old", host: "old" }, { close() {}, send({ id, action }) {
    this.onmessage(action === "hello" ? { id, value: { environmentId: "old", name: "Draugr", result: 3, history: 1 } } : { id, status: 400 });
  } }, () => true);

  let { version, value } = await state.read(undefined, t.signal);
  assert.deepEqual([value.away, value.quiet, value.tet], [["Draugr"], true, { face: "asking", topic: "📅" }]);
  assert.deepEqual(value.threads, [{ id: "asks", title: "Paint", space: "Personal", computer: "Hephaistos", status: "waiting",
    question: "Which colour?", since: thread.pendingRuntimeRequest.createdAt, startedAt: thread.latestRunStartedAt }]);
  const next = async check => {
    do ({ version, value = value } = await state.read(version, t.signal)); while (!check(value));
  };
  show([{ ...thread, pendingRuntimeRequest: null }]);
  await next(({ threads: [row] }) => row.status === "working" && !("question" in row));
  // Nothing new for anybody: the title of a thread that Tet runs is not in the state.
  const before = wakes;
  state.wake();
  state.wake();
  await until(() => wakes > before);
  await delay(50);
  assert.equal(wakes, before + 1);
  down(route, false);
  await next(({ away, threads }) => away.join() === "Draugr,Hephaistos" && !threads.length);
});

// A work host installs its update while its channel rests, so the home never sees it go away.
test("a computer updated while its channel rests leaves away, and its old results end by themselves", { timeout: 10_000 }, async t => {
  const readers = new Map(), home = { environmentId: "home", ready: true, tetOnly: true, name: "Home" };
  let open;
  const work = workHosts(null, home, () => state.wake(), null, null, null, null, up => { open = up; }, { readers });
  const state = addonState({ home, readers, settle: 10, quiet: () => false, tet: () => ({}), label() {},
    lib: { spaces: () => [{ id: "personal", name: "Personal", visibleToOthers: true }], spaceOf: () => "personal" } });
  t.after(() => { state.stop(); work.close(); });
  const connect = (hello, threads) => open({ id: "draugr", host: "draugr", side: "device", service: "tools" }, { close() {},
    send({ id, action, after }) {
      if (action === "hello") this.onmessage({ id, value: { environmentId: "draugr", name: "Draugr", result: 3, history: 1, ...hello } });
      else if (action === "historyThreads") this.onmessage({ id, value: [] });
      else if (action === "threadStates" && !after) this.onmessage({ id, value: { version: "1", value: threads } });
    } }, () => true);
  await connect();
  const { config } = readers.get("draugr");
  let { version, value } = await state.read(undefined, t.signal);
  assert.deepEqual(value.away, ["Draugr"]);

  const since = new Date(Date.now() - notificationWindow + 1000).toISOString();
  await connect({ threadStates: true }, ["waiting", "failed", "finished"].map(status => ({ id: status, title: status, status, since })));
  assert.equal(readers.get("draugr").config, config, "the reader looks unchanged");
  const listed = () => value.threads.map(row => row.id).join();
  ({ version, value } = await state.read(version, t.signal));
  assert.deepEqual([value.away, listed()], [[], "failed,finished,waiting"]);
  // A week has passed. The computer itself has nothing new to say.
  await delay(1100);
  state.wake();
  ({ version, value } = await state.read(version, t.signal));
  assert.equal(listed(), "waiting");
});

test("Tet's face follows the order of its avatar", () => {
  const faces = [{ offline: true, waiting: true }, { waiting: true, running: true }, { running: true, topic: "🔎" }, { running: true }, { job: "🛠️" },
    { failed: "run", unread: 2 }, { unread: 2 }, {}].map(tetFace);
  assert.deepEqual(faces, [{ face: "offline" }, { face: "asking" }, { face: "working", topic: "🔎" }, { face: "thinking" }, { face: "working", topic: "🛠️" },
    { face: "trouble" }, { face: "message" }, { face: "idle" }]);
});

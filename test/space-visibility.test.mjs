// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";

const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;

// Stands in for Seszat in the Tet process. Each host lists the threads this test writes to a file.
function engine() {
  return `import { registerHooks } from "node:module";
    const source = ${JSON.stringify(`
      import { readFileSync } from "node:fs";
      export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
        const state = { phase: "connected", environmentId, generation: 1,
          serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
        return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
          async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
          async rpc() { throw new Error("Not in this test."); },
          threads: { async list() { return JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId]; },
            async *subscribeList() {}, async *subscribe() {} } };
      }`)};
    registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
      ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(name, context) });`;
}

async function startHome(t) {
  const root = mkdtempSync(join(tmpdir(), "nostreka-visibility-"));
  const dir = join(root, "tet"), paired = join(root, "paired");
  for (const path of [dir, paired]) mkdirSync(path, { mode: 0o700 });
  const threads = { home: [], laptop: [] }, file = join(root, "threads.json");
  const list = () => writeFileSync(file, JSON.stringify(threads));
  list();
  const key = randomBytes(32).toString("base64url"), socket = join(dir, "tet.sock");
  const host = environmentId => ({ environmentId, name: environmentId, url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomBytes(32).toString("base64url") } });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ owner: "local:home", homeEnvironmentId: "home", socket, devices: [key],
    hosts: [host("home"), host("laptop")] }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(engine()), main, join(dir, "config.json")],
    { env: { PATH: process.env.PATH, HOME: root, NOSTREKA_HOME: root, TEST_THREADS: file }, stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  t.after(async () => {
    child.kill();
    if (child.exitCode === null) await new Promise(resolve => child.once("exit", resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const descriptor = join(dir, "tasks-local.json");
  while (!existsSync(descriptor)) {
    assert.equal(child.exitCode, null, errors);
    await delay(20);
  }
  const call = (method, params = {}, spaceId = "personal") => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: socket, path: "/call", method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" } }, async res => {
      const { value, error } = JSON.parse(Buffer.concat(await res.toArray()));
      if (error) reject(Object.assign(new Error(error), { status: res.statusCode }));
      else resolve(value);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ method, spaceId, params }));
  });

  // A paired computer reaches the same home through its sync grant.
  const bridge = createTasksBridge({ home: paired });
  t.after(() => bridge.close());
  const guidance = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" };
  const stop = new AbortController();
  t.after(() => stop.abort());
  await bridge.reconcileActiveRoutes(["sync"]);
  await bridge.setSyncRoute("sync", { guidance,
    request: guidanceGrant({ homeEnvironmentId: "home", async guidance({ method, spaceId, params }) {
      try { return { status: 200, data: { value: await call(method, params, spaceId) } }; }
      catch (error) { return { status: error.status, data: { error: error.message } }; }
    } }, { device: "laptop", guidance, current: () => true, signal: stop.signal }) });
  const agents = path => {
    const { url, token } = JSON.parse(readFileSync(path, "utf8"));
    const origin = url.slice(0, -"/tasks".length);
    return threadId => async (method, route, { body, ...query } = {}) => {
      const res = await fetch(origin + route + "?" + new URLSearchParams(query), { method, body,
        headers: { authorization: "Bearer " + token, "x-seszat-thread-id": threadId } });
      return { status: res.status, revision: res.headers.get("x-nostreka-revision"), text: await res.text() };
    };
  };
  return { call, dir, threads, list, hosts: { home: agents(descriptor), laptop: agents(bridge.descriptorPath) } };
}

// Catches a switch that stops only searching, a running conversation or subagent that keeps the access it had, a new
// subagent taken for a conversation in Personal, and a visible Space that skips the revision check.
test("agents use files across Spaces only while both switches allow it", { timeout: 60_000 }, async t => {
  const { call, dir, threads, list, hosts } = await startHome(t);
  const a = await call("createSpace", { name: "Alpha" }), b = await call("createSpace", { name: "Beta" });
  assert.deepEqual([a.seesOthers, a.visibleToOthers], [true, true]);
  const spaces = { personal: "personal", a: a.id, b: b.id };
  const set = (id, changes) => call("editSpace", { id, ...changes });

  for (const [environmentId, connect] of Object.entries(hosts)) {
    const agent = {};
    for (const [name, spaceId] of Object.entries(spaces)) {
      const { threadId } = await call("reserve", { environmentId }, spaceId);
      threads[environmentId].push({ id: threadId, title: name });
      agent[name] = connect(threadId);
    }
    list();
    const put = (from, space, path, body, baseRevisionId = "null") => from("PUT", "/files/content", { space, path, baseRevisionId, body });
    for (const space of Object.values(spaces)) assert.equal((await put(agent.personal, space, `${environmentId}.md`, "Kept " + space)).status, 200);
    const read = (from, space) => from("GET", "/files/content", { space, path: `${environmentId}.md` });

    async function uses(from, space) {
      assert.equal((await read(from, space)).text, "Kept " + space);
      const listed = JSON.parse((await from("GET", "/files/list", { space })).text).entries.map(row => row.name);
      assert.ok(listed.includes(`${environmentId}.md`));
      const first = JSON.parse((await put(from, space, "draft.md", "One")).text);
      assert.equal((await put(from, space, "draft.md", "Lost", "stale")).status, 409);
      const second = JSON.parse((await put(from, space, "draft.md", "Two", first.revisionId)).text);
      const move = revision => from("POST", "/files/move", { body: JSON.stringify({ space, from: "draft.md", to: "final.md", baseRevisionId: revision }) });
      assert.equal((await move(first.revisionId)).status, 409);
      assert.equal((await move(second.revisionId)).status, 200);
      const { revision, text } = await from("GET", "/files/content", { space, path: "final.md" });
      assert.equal(text, "Two");
      assert.equal((await from("DELETE", "/files/content", { space, path: "final.md", baseRevisionId: "stale" })).status, 409);
      assert.equal((await from("DELETE", "/files/content", { space, path: "final.md", baseRevisionId: revision })).status, 200);
      assert.match((await from("GET", "/files/spaces")).text, new RegExp(space));
    }
    async function refused(from, space) {
      const folder = space === "personal" ? "Personal" : space === a.id ? "Alpha" : "Beta";
      const { revision } = await read(agent[space === "personal" ? "personal" : space === a.id ? "a" : "b"], space);
      const path = `${environmentId}.md`;
      for (const result of [await read(from, space), await from("GET", "/files/list", { space }), await from("GET", "/files/stat", { space, path }),
        await put(from, space, "new.md", "Leaked"), await put(from, space, path, "Leaked", revision),
        await from("POST", "/files/mkdir", { body: JSON.stringify({ space, path: "new" }) }),
        await from("POST", "/files/move", { body: JSON.stringify({ space, from: path, to: "new.md", baseRevisionId: revision }) }),
        await from("DELETE", "/files/content", { space, path, baseRevisionId: revision })]) {
        assert.equal(result.status, 403, result.text);
        assert.doesNotMatch(result.text, /Kept/);
      }
      assert.doesNotMatch((await from("GET", "/files/spaces")).text, new RegExp(space));
      assert.equal(readFileSync(join(dir, "spaces", folder, path), "utf8"), "Kept " + space);
      assert.ok(!existsSync(join(dir, "spaces", folder, "new.md")));
    }

    // A subagent that asks before the home has heard of it still works in the Space of its parent.
    const helper = parent => {
      const id = `helper-${environmentId}-${threads[environmentId].length}`;
      threads[environmentId].push({ id, title: "Helper", lineage: { relationshipToParent: "subagent",
        parentThreadId: threads[environmentId].find(row => row.title === parent).id } });
      list();
      return connect(id);
    };
    const running = helper("a");
    for (const [from, to] of [["a", "b"], ["b", "a"], ["a", "personal"], ["personal", "b"]]) await uses(agent[from], spaces[to]);
    await uses(running, b.id);

    // The same conversations go on after each change. Only the direction that was switched off ends.
    await set(a.id, { seesOthers: false });
    for (const from of [agent.a, running, helper("a")]) {
      await refused(from, b.id);
      await refused(from, "personal");
      await uses(from, a.id);
    }
    await uses(agent.b, a.id);
    await set(a.id, { seesOthers: true, visibleToOthers: false });
    for (const from of [agent.b, helper("b"), agent.personal]) await refused(from, a.id);
    for (const from of [agent.a, running]) await uses(from, b.id);
    await set("personal", { seesOthers: false });
    await refused(agent.personal, b.id);
    await uses(agent.b, "personal");
    await set("personal", { seesOthers: true });
    await set(a.id, { visibleToOthers: true });
    await uses(agent.b, a.id);
  }
});

// Catches an upload that began while the Space was visible and appears there after the person hid it, also when another
// Space has taken its name since.
test("a Space hidden during an upload does not get the file", { timeout: 30_000 }, async t => {
  const { call, dir, threads, list, hosts } = await startHome(t);
  const hidden = await call("createSpace", { name: "Alpha" });
  const { threadId } = await call("reserve", { environmentId: "home" });
  threads.home.push({ id: threadId });
  list();
  const { url, token } = JSON.parse(readFileSync(join(dir, "tasks-local.json"), "utf8"));
  const response = Promise.withResolvers();
  const req = httpRequest(url.replace("/tasks", "/files/content") + "?" + new URLSearchParams({ space: "Alpha", path: "late.md" }),
    { method: "PUT", headers: { authorization: "Bearer " + token, "x-seszat-thread-id": threadId } }, response.resolve);
  req.on("error", response.reject);
  req.write("First half");
  await delay(200);
  await call("editSpace", { id: hidden.id, name: "Old", visibleToOthers: false });
  await call("createSpace", { name: "Alpha" });
  req.end(", second half");
  assert.equal((await response.promise).statusCode, 403);
  assert.ok(!existsSync(join(dir, "spaces", "Alpha", "late.md")));
  assert.equal((await hosts.home(threadId)("GET", "/files/list", { space: hidden.id })).status, 403);
});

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
          threads: { async getSnapshot(id) { return { projection: { thread: { id }, runs: [], messages: [] } }; },
            async list() {
              // As in the real SDK, a time is an object.
              const time = at => at && { toJSON: () => at };
              return JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId]
                .map(row => ({ ...row, createdAt: time(row.createdAt), updatedAt: time(row.updatedAt) }));
            },
            async getTurnUsage({ threadIds }) {
              if (environmentId === "laptop") throw new Error("Unknown request.");
              const rows = JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8")).home.filter(row => row.usage && threadIds.includes(row.id));
              return Object.fromEntries(rows.map(row => [row.id, row.usage]));
            },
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
    return threadId => async (method, route, { body, type, ...query } = {}) => {
      const res = await fetch(origin + route + "?" + new URLSearchParams(query), { method, body,
        headers: { authorization: "Bearer " + token, "x-seszat-thread-id": threadId, ...(type && { "content-type": type }) } });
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

// Catches a report that tells about threads of another Space, loses the subagents or passes an unreadable computer for idle.
test("the report of a Space counts its own threads and names what it could not read", { timeout: 60_000 }, async t => {
  const { call, threads, list, hosts } = await startHome(t);
  const { id: other } = await call("createSpace", { name: "Hidden" });
  await call("editSpace", { id: other, visibleToOthers: false });
  const at = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const usage = (from, to, role) => ({ ...(role && { role }), turns: [{ status: "completed", startedAt: at(from), completedAt: at(to), model: "m",
    usage: { usageStatus: "complete", inputTokens: 100, outputTokens: 10 } }] });
  const add = async (environmentId, spaceId, more) => {
    const { threadId } = await call("reserve", { environmentId }, spaceId);
    threads[environmentId].push({ id: threadId, title: "Work", createdAt: at(300), updatedAt: at(1), ...more });
    return threadId;
  };
  const mine = await add("home", "personal", { usage: usage(240, 120) });
  threads.home.push({ id: "child", title: "Look", createdAt: at(120), updatedAt: at(1), usage: usage(120, 60, "reviewer"),
    lineage: { relationshipToParent: "subagent", parentThreadId: mine } });
  const secret = await add("home", other, { usage: usage(240, 60) });
  const far = await add("laptop", "personal", {});
  list();
  const agent = hosts.home(mine);
  const post = async (path, body) => JSON.parse((await agent("POST", "/tasks/api/v1/projects" + path, { type: "application/json", body: JSON.stringify({ actor: "agent", ...body }) })).text);
  const { project } = await post("", { name: "studio" });
  const { issue } = await post(`/${project.id}/issues`, { title: "Tiles" });
  await post(`/${project.id}/issues/${issue.short_id}/metadata`, { patch: { "seszat.threads": [mine, secret, far], "nostreka.now": { state: "working" } } });
  const report = async (from, body) => JSON.parse((await from("POST", "/spaces/report", { body: JSON.stringify(body) })).text);
  let found;
  while (!(found = await report(agent, { space: "studio" })).work) await delay(50);
  assert.deepEqual([found.work.agentHours, found.work.byKind.leading.hours, found.work.byKind.review.hours], [3, 2, 1]);
  assert.deepEqual(found.mostWork.map(row => [row.task, row.hours, row.threads]), [[`studio#${issue.short_id}`, 3, 2]]);
  assert.deepEqual(found.coverage.threads, { read: 2, unread: 1, linkedButNotHere: 1 });
  assert.match((await report(agent, { space: other })).error, /not visible/);
  assert.match((await report(agent, { since: "2026-01-01", until: "2026-03-01" })).error, /31 days/);
});

test("local and paired conversations start cases without launching work", { timeout: 30000 }, async t => {
  const { call, threads, list, hosts } = await startHome(t);
  const post = async (from, path, body) => JSON.parse((await from("POST", "/tasks/api/v1/projects" + path,
    { type: "application/json", body: JSON.stringify({ actor: "agent", ...body }) })).text);
  const { project } = await post(hosts.home("setup"), "", { name: "plans" });
  const space = await call("createSpace", { name: "Cases" });
  const id = "kata-" + project.uid.toLowerCase();
  while (true) {
    try { await call("editSpace", { id, parentId: space.id }); break; }
    catch (error) { if (error.status !== 404) throw error; await delay(50); }
  }
  await call("caretaker", { mode: "care" }, space.id);
  for (const [environmentId, connect] of Object.entries(hosts)) {
    const { threadId } = await call("reserve", { environmentId }, space.id);
    threads[environmentId].push({ id: threadId, title: "Conversation", latestUserAuthoredMessageAt: new Date().toISOString() });
    list();
    const { issue } = await post(connect(threadId), `/${project.id}/issues`, { title: "Plan on " + environmentId });
    assert.deepEqual(issue.metadata?.["nostreka.caseOwner"], { threadId, environmentId });
    const path = `/${project.id}/issues`;
    const from = connect(threadId);
    const { issue: old } = await post(hosts.home("setup"), path, { title: "Existing task " + environmentId });
    assert.equal(old.metadata?.["nostreka.caseOwner"], undefined);
    await post(from, `${path}/${old.short_id}/actions/claim`, {});
    const { issue: part } = await post(from, path, { title: "New part " + environmentId });
    // Only the conversation that leads the case tells its news while it is open, whichever computer it is on.
    const news = async (sender, body) => JSON.parse((await sender("POST", "/spaces/news", { type: "application/json", body: JSON.stringify(body) })).text);
    const piece = { task: `plans#${part.short_id}`, works: "The plan works.", now: "Open it.", next: "Nothing is left." };
    const { threadId: other } = await call("reserve", { environmentId }, space.id);
    threads[environmentId].push({ id: other, title: "Worker" });
    list();
    assert.match((await news(connect(other), piece)).error, new RegExp(threadId + " leads this matter"));
    // Nobody has talked to Tet here yet, so the news stays with its sender.
    const told = await news(from, piece);
    assert.equal(told.status, "returned", JSON.stringify(told));
    threads[environmentId].find(row => row.id === threadId).settledAt = new Date().toISOString();
    list();
    assert.match((await news(connect(other), piece)).error, /Claim the task/);
    await post(connect(other), `${path}/${part.short_id}/actions/claim`, {});
    assert.equal((await news(connect(other), piece)).status, "returned");
    assert.equal((await news(connect(other), { withdraw: told.id })).error, "No such news from this conversation.");
    // Closing ends the claim. The thread that closed the task, or a part of the whole, still tells that it works.
    const { threadId: stranger } = await call("reserve", { environmentId }, space.id);
    threads[environmentId].push({ id: stranger, title: "Stranger" });
    list();
    const closed = await post(connect(other), `${path}/${part.short_id}/actions/close`, { reason: "done", message: "Everything works and was checked on production.",
      evidence: [{ type: "external", account: "Checked by hand on production." }] });
    assert.equal(closed.issue?.status, "closed", JSON.stringify(closed));
    for (const task of [`plans#${part.short_id}`, `plans#${old.short_id}`]) {
      assert.equal((await news(connect(other), { ...piece, task, works: "All of it works." })).status, "returned");
      assert.match((await news(connect(stranger), { ...piece, task })).error, /Claim the task/);
    }
    await post(connect(stranger), `${path}/${part.short_id}/actions/reopen`, {});
    await post(connect(stranger), `${path}/${part.short_id}/actions/claim`, {});
    assert.match((await news(connect(other), { ...piece, works: "Once more." })).error, /Claim the task/);
    delete threads[environmentId].find(row => row.id === threadId).settledAt;
    list();
    const details = JSON.parse((await from("GET", `/tasks/api/v1/projects${path}/${part.short_id}`)).text);
    assert.equal(details.links.find(link => link.type === "parent")?.to.uid, old.uid);
    assert.deepEqual(part.metadata?.["nostreka.caseOwner"], { threadId, environmentId });
    const { issue: automatic } = await post(from, path, { title: "Automatic " + environmentId, metadata: { "maintenance.key": "check" } });
    assert.equal(automatic.metadata["nostreka.involve"], "trust");
    assert.equal(automatic.metadata["nostreka.caseOwner"], undefined);
    assert.deepEqual((await call("caretaker", {}, space.id)).work, []);
  }
});

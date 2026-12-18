// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { connect } from "../build/seszat/web/host.mjs";

const config = { owner: "owner", homeEnvironmentId: "home", hosts: [
  { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
] };

// A web view with only a Tet grant must read the chosen project's frontier and close messages without exposing arbitrary MCP calls.
test("Kata projects open as read-only Spaces through the Tet grant", { timeout: 10000 }, async t => {
  const project = { uid: "01H00000000000000000000001", name: "studio" };
  const working = { ref: "abcd", title: "Work", owner: "agent" };
  const ready = { ref: "efgh", title: "Next" };
  const closed = { ref: "wxyz", title: "Done", status: "closed", body: "Details" };
  const token = process.env.TEST_KATA_BEARER = randomUUID();
  const tools = new Set(["kata.load_projects", "kata.load_issue_discovery", "kata.load_issue_lifecycle"]);
  function read(name, args) {
    if (name === "kata.load_projects") tools.add("kata.projects");
    if (name === "kata.load_issue_lifecycle") tools.add("kata.audit_closes");
    if (name === "kata.load_issue_discovery") for (const n of ["list", "show", "ready"]) tools.add("kata." + n);
    if (name.startsWith("kata.load_")) return { available: true };
    if (name === "kata.projects") return { projects: [project] };
    if (name === "kata.show" && args.ref === "studio#wxyz") return { project, issue: closed };
    if (args.project !== project.name) return;
    if (name === "kata.list" && args.status === "open") return { project, issues: [working, ready, { ref: "wait", title: "Blocked" }] };
    if (name === "kata.ready" && args.unowned) return { project, issues: [ready] };
    if (name === "kata.audit_closes") return { project, rows: [
      { issue: "wxyz", message: "Verified " + token }, { issue: "gone", message: "Deleted" },
    ] };
  }
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + token) return res.writeHead(405).end();
    const { method, params, id } = JSON.parse((await req.toArray()).join(""));
    if (id == null) return res.writeHead(202).end();
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "kata", version: "1" } } : method === "tools/list" ?
      { tools: [...tools].map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) } :
      params.name === "kata.show" && params.arguments.ref === "studio#gone" ?
      { isError: true, content: [{ type: "text", text: "404 issue_not_found: issue not found" }] } :
      { content: [], structuredContent: read(params.name, params.arguments) };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.TEST_KATA_BEARER; server.close(); });
  const changed = Promise.withResolvers();
  const home = createHome(":memory:", { ...config, integrations: [{ id: "tasks", name: "Tasks", taskSource: "kata",
    tokenEnv: "TEST_KATA_BEARER", url: "http://127.0.0.1:" + server.address().port + "/mcp" }] }, changed.resolve);
  t.after(() => home.close());
  home.start();
  await changed.promise;
  const { spaces } = await home.call("catalog", "personal", {}, t.signal);
  const space = spaces.find(s => s.kataProject === project.name);
  assert.ok(space?.seesOthers && space.visibleToOthers);
  const tet = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id, state } = await web.open(client, { mode: "space", spaceId: space.id });
  assert.equal(state.spaces.find(s => s.id === space.id).kataProject, project.name);
  const call = (method, params) => web.request(client, "call", { id, method, params }, t.signal);
  const tasks = await call("projectTasks");
  assert.deepEqual(tasks.inProgress, [working]);
  assert.deepEqual(tasks.ready.map(row => row.ref), ["efgh"]);
  assert.deepEqual(tasks.closed.map(row => row.message), ["Verified [redacted]"]);
  assert.equal((await call("projectTasks", { issue: "wxyz" })).body, "Details");
  await assert.rejects(call("projectTasks", { issue: "other#wxyz" }), { status: 400 });
  await assert.rejects(call("projectTasks", { issue: "gone" }), { status: 404 });
  await assert.rejects(call("library"), { status: 403 });
  delete process.env.TEST_KATA_BEARER;
  await assert.rejects(call("projectTasks"), { status: 502 });
});

// Ordinary Spaces must remain usable without configuring any task service.
test("a home without Kata keeps only its own Spaces", async t => {
  const home = createHome(":memory:", config);
  t.after(() => home.close());
  home.start();
  await home.call("createSpace", "personal", { name: "Local" }, t.signal);
  const { spaces } = await home.call("catalog", "personal", {}, t.signal);
  assert.deepEqual(spaces.map(s => s.name), ["Personal", "Local"]);
  assert.ok(spaces.every(s => !s.kataProject));
});

async function startKataHome(t, project, openHost) {
  const token = process.env.TEST_KATA_BEARER = randomUUID();
  const tools = new Set(["kata.load_projects"]);
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + token) return res.writeHead(405).end();
    const { method, params, id } = JSON.parse((await req.toArray()).join(""));
    if (id == null) return res.writeHead(202).end();
    if (method === "tools/call" && params.name === "kata.load_projects") tools.add("kata.projects");
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "kata", version: "1" } } : method === "tools/list" ?
      { tools: [...tools].map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) } :
      params.name === "kata.projects" ? { content: [], structuredContent: { projects: [project] } } :
      { content: [], structuredContent: { available: true } };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.TEST_KATA_BEARER; server.close(); });
  const ready = Promise.withResolvers();
  const home = createHome(":memory:", { ...config, integrations: [{ id: "tasks", name: "Tasks", taskSource: "kata",
    tokenEnv: "TEST_KATA_BEARER", url: "http://127.0.0.1:" + server.address().port + "/mcp" }] }, ready.resolve, openHost);
  t.after(() => home.close());
  home.start();
  await ready.promise;
  return home;
}

// A fresh projectless thread that attaches a Kata-bound repository must land in that project's Space,
// while a thread started from another Space stays in its chosen Space.
test("fresh projectless thread joins its project Space from an attached .kata.toml repo", { timeout: 10000 }, async t => {
  const repo = mkdtempSync(join(tmpdir(), "nostreka-kata-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, ".kata.toml"), 'version = 1\n\n[project]\nidentity = "github.com/example/studio"\nname     = "studio"\n');
  const project = { uid: "01H00000000000000000000002", name: "studio" };
  const attachments = new Map();
  const shells = new Map([
    ["fresh-empty", { id: "fresh-empty", projectId: null }],
    ["fresh-turn1", { id: "fresh-turn1", projectId: null, activeRunId: "run-1",
      latestVisibleMessage: { id: "m1", role: "user", text: "Fix bug", updatedAt: "2026-01-01T00:00:00Z" } }],
  ]);
  const snapshots = new Map([
    ["fresh-empty", { projection: { thread: { id: "fresh-empty", projectId: null }, runs: [], messages: [] } }],
    ["fresh-turn1", { projection: { thread: { id: "fresh-turn1", projectId: null },
      runs: [{ id: "run-1", status: "running" }],
      messages: [{ id: "m1", role: "user", text: "Fix bug" }] } }],
  ]);
  const home = await startKataHome(t, project, spec => ({
    ...spec, ready: true, denied: false, config: {}, close: async () => {},
    client: {
      threads: {
        list: async () => [...shells.values()],
        getSnapshot: async id => snapshots.get(id),
      },
      locations: {
        read: async id => ({ threadId: id, attachments: attachments.get(id) ?? [] }),
      },
    },
  }));
  const custom = await home.call("createSpace", "personal", { name: "Custom" }, t.signal);
  const reserved = await home.call("reserve", custom.id, { environmentId: "home" }, t.signal);
  shells.set(reserved.threadId, { id: reserved.threadId, projectId: null });
  snapshots.set(reserved.threadId, { projection: { thread: { id: reserved.threadId, projectId: null }, runs: [], messages: [] } });
  const attach = id => attachments.set(id, [{ attachment: { threadId: id, detachedAt: null }, location: { cwd: repo } }]);

  const threads = [...shells.keys()].map(threadId => ({ environmentId: "home", threadId }));
  const before = await home.call("catalog", "personal", { threads }, t.signal);
  const projectSpace = before.spaces.find(s => s.kataProject === "studio");
  assert.ok(projectSpace);
  assert.deepEqual(before.assignments.map(a => [a.ref.threadId, a.spaceId]), [[reserved.threadId, custom.id]]);

  attach("fresh-empty");
  attach("fresh-turn1");
  attach(reserved.threadId);
  const after = await home.call("catalog", "personal", { threads }, t.signal);
  const byThread = new Map(after.assignments.map(a => [a.ref.threadId, a.spaceId]));
  assert.equal(byThread.get("fresh-empty"), projectSpace.id);
  assert.equal(byThread.get("fresh-turn1"), projectSpace.id);
  assert.equal(byThread.get(reserved.threadId), custom.id);
});

// A thread that already has messages must never be moved automatically when attaching a repository.
test("thread with earlier messages stays in Personal after attaching a Kata-bound repo", { timeout: 10000 }, async t => {
  const repo = mkdtempSync(join(tmpdir(), "nostreka-kata-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, ".kata.toml"), 'version = 1\n\n[project]\nname = "studio"\n');
  const project = { uid: "01H00000000000000000000003", name: "studio" };
  const shells = new Map([
    ["idle-with-msg", { id: "idle-with-msg", projectId: null,
      latestVisibleMessage: { id: "m1", role: "user", text: "Earlier chat", updatedAt: "2026-01-01T00:00:00Z" } }],
    ["turn2-after-reply", { id: "turn2-after-reply", projectId: null, activeRunId: "run-2",
      latestRunCompletedAt: "2026-01-01T00:01:00Z",
      latestVisibleMessage: { id: "m3", role: "user", text: "Now open studio", updatedAt: "2026-01-01T00:02:00Z" } }],
  ]);
  const snapshots = new Map([
    ["idle-with-msg", { projection: { thread: { id: "idle-with-msg", projectId: null }, runs: [],
      messages: [{ id: "m1", role: "user", text: "Earlier chat" }] } }],
    ["turn2-after-reply", { projection: { thread: { id: "turn2-after-reply", projectId: null },
      runs: [{ id: "run-1", status: "completed", completedAt: "2026-01-01T00:01:00Z" }, { id: "run-2", status: "running" }],
      messages: [{ id: "m1", role: "user", text: "Hi" }, { id: "m2", role: "assistant", text: "Hello" }, { id: "m3", role: "user", text: "Now open studio" }] } }],
  ]);
  const home = await startKataHome(t, project, spec => ({
    ...spec, ready: true, denied: false, config: {}, close: async () => {},
    client: {
      threads: {
        list: async () => [...shells.values()],
        getSnapshot: async id => snapshots.get(id),
      },
      locations: {
        read: async id => ({ threadId: id, attachments: [{ attachment: { threadId: id, detachedAt: null }, location: { cwd: repo } }] }),
      },
    },
  }));
  const threads = [...shells.keys()].map(threadId => ({ environmentId: "home", threadId }));
  const { assignments } = await home.call("catalog", "personal", { threads }, t.signal);
  assert.deepEqual(assignments, []);
});

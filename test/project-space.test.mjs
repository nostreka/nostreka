// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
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

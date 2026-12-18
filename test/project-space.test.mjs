// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { connect } from "../build/seszat/web/host.mjs";
import { portalNavigation, waitingRows } from "../build/seszat/web/page/exchange.js";

const config = { owner: "owner", homeEnvironmentId: "home", hosts: [
  { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
] };

// A stale agent write must not overwrite the revision shown by a read-only project tab through the Tet grant.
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
    if (name === "kata.list" && args.status === "open" && args.labels?.join() === "needs-decision") {
      return { projects: [project], issues: [{ ...working, qualified_ref: project.name + "#" + working.ref }] };
    }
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
  assert.deepEqual(web.navigation().decisions, [{ spaceId: space.id, issue: working.ref, title: working.title }]);
  const call = (method, params) => web.request(client, "call", { id, method, params }, t.signal);
  const tasks = await call("projectTasks");
  assert.deepEqual(tasks.inProgress, [working]);
  assert.deepEqual(tasks.ready.map(row => row.ref), ["efgh"]);
  assert.deepEqual(tasks.closed.map(row => row.message), ["Verified [redacted]"]);
  assert.equal((await call("projectTasks", { issue: "wxyz" })).body, "Details");
  await assert.rejects(call("projectTasks", { issue: "other#wxyz" }), { status: 400 });
  await assert.rejects(call("projectTasks", { issue: "gone" }), { status: 404 });
  await assert.rejects(call("library"), { status: 403 });
  const write = (name, text, baseRevisionId = null) =>
    home.documentTool("write_document", { space: project.name, name, text, baseRevisionId });
  const html = write("brief.html", "<h1>Preview</h1>");
  const first = write("decisions.md", "# Decisions");
  const latest = write("decisions.md", "# Decisions\n\n[Brief](brief.html)", first.revisionId);
  assert.throws(() => write("decisions.md", "Stale", first.revisionId), { status: 409 });
  assert.throws(() => write("decisions.md", "Duplicate"), { status: 409 });
  assert.deepEqual(await call("projectDocuments"), [latest, html]);
  assert.equal((await call("projectDocuments", { name: latest.name })).revisionId, latest.revisionId);
  assert.equal((await call("projectDocuments", first)).text, "# Decisions");
  assert.equal((await call("projectDocuments", html)).text, "<h1>Preview</h1>");
  await assert.rejects(call("write_document", latest), { status: 403 });
  await home.call("editSpace", space.id, { ...space, visibleToOthers: false }, t.signal);
  const hidden = await home.call("catalog", "personal", {}, t.signal);
  assert.equal(hidden.decisions.length, 1);
  assert.equal(hidden.decisions[0].title, undefined);
  delete process.env.TEST_KATA_BEARER;
  await assert.rejects(call("projectTasks"), { status: 502 });
});

// A relayed question must not count twice or linger after an answer on the worker.
test("pending threads and Kata decisions share one list across Spaces", () => {
  const ref = threadId => ({ environmentId: "host", threadId });
  const a = { ...ref("a"), title: "Question", waiting: true };
  const b = { ...ref("b"), title: "Private approval", waiting: true };
  const host = { route: {}, nav: { environments: [], threads: [a, b, { ...ref("done") }] } };
  const nav = { home: true, spaces: [{ id: "work" }, { id: "hidden", visibleToOthers: false }],
    assignments: [{ ref: a, spaceId: "work" }, { ref: b, spaceId: "hidden" }],
    decisions: [{ spaceId: "work", issue: "abcd", title: "Choose" }],
    waitingJobs: [{ ...ref("a"), spaceId: "work", title: "Also relayed by Tet" }] };
  const rows = () => waitingRows(portalNavigation([host], [{ nav, route: {} }], new Map()));
  assert.deepEqual(rows().map(row => row.title), ["Question", undefined, "Choose"]);
  a.waiting = false;
  assert.deepEqual(rows().map(row => row.threadId ?? row.issue), ["b", "abcd"]);
  assert.equal(rows()[0].environmentId, "host");
  host.nav.threads = [];
  assert.equal(rows()[0].tet, true);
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

// Neither a direct search nor a memory answer may include a project after its visibility changes.
test("project document passages respect Space access, including during generation", async () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const id = "kata-studio", space = "studio", name = "decisions.md";
  lib.linkProjects([{ id, name: space }]);
  const text = "# Decisions\n\nChoose sandstone for the lobby.";
  const documents = lib.documents(id);
  const old = documents.write({ name, text: "Obsolete limestone plan", baseRevisionId: null });
  const { revisionId } = documents.write({ name, text, baseRevisionId: old.revisionId });
  documents.write({ name: "preview.html", text: "<h1>Atrium</h1>", baseRevisionId: null });
  let hide = false;
  const home = { environmentId: "home", ready: true,
    config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: { rpc(_, { prompt, outputSchema }) {
      if (outputSchema.properties.queries) return { output: { queries: ["sandstone"] } };
      assert.ok(prompt.includes("sandstone for the lobby"));
      if (hide) lib.updateSpace(id, { visibleToOthers: false });
      return { output: { answer: "Sandstone", citations: [1] } };
    } } };
  const memory = createMemory({ lib, home, hosts: new Map([["home", home]]) });
  const search = reader => memory.search(reader, "sandstone", { visibleThreads: [] });
  const ask = () => memory.ask("personal", "Which material?", { visibleThreads: [] });
  assert.deepEqual((await memory.search("personal", "limestone", { visibleThreads: [] })).hits, []);
  const [hit] = (await search("personal")).hits;
  assert.equal(hit.title, "decisions.md:3");
  assert.equal(hit.ref.messageId, revisionId);
  assert.deepEqual((await ask()).citations, [hit]);
  hide = true;
  await assert.rejects(ask(), /sources changed/);
  assert.deepEqual((await search("personal")).hits, []);
  assert.deepEqual((await ask()).citations, []);
  assert.deepEqual((await memory.search("personal", "atrium", { visibleThreads: [] })).hits, []);
  const [html] = (await memory.search(id, "atrium", { visibleThreads: [] })).hits;
  assert.equal(html.title, "preview.html:1");
  assert.match(html.text, /Atrium/);
  assert.deepEqual((await search(id)).hits, [hit]);
  lib.updateSpace(id, { visibleToOthers: true });
  lib.updateSpace("personal", { seesOthers: false });
  assert.deepEqual((await search("personal")).hits, []);
});

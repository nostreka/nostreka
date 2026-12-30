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
import { createTasksClient, isAllowedTasksRoute, proxyTasksRequest } from "../build/seszat/tet/tasks.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { connect } from "../build/seszat/web/host.mjs";
import { portalNavigation, waitingRows } from "../build/seszat/web/page/exchange.js";

const config = { owner: "owner", homeEnvironmentId: "home", hosts: [
  { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
] };

// A stale agent write must not overwrite the revision shown by a read-only project tab through the Tet grant.
test("Tasks projects open as read-only Spaces through the Tet grant", { timeout: 10000 }, async t => {
  const project = { id: 1, uid: "01H00000000000000000000001", name: "studio" };
  const working = { uid: "01H00000000000000000000011", project_id: 1, project_uid: project.uid, project_name: project.name, short_id: "abcd", title: "Work", owner: "agent", status: "open" };
  const ready = { uid: "01H00000000000000000000012", project_id: 1, project_uid: project.uid, project_name: project.name, short_id: "efgh", title: "Next", status: "open" };
  const closed = { uid: "01H00000000000000000000013", project_id: 1, project_uid: project.uid, project_name: project.name, short_id: "wxyz", title: "Done", status: "closed", body: "Details" };
  let activeToken = randomUUID();
  const server = createServer((req, res) => {
    if (!activeToken || req.headers.authorization !== "Bearer " + activeToken) return res.writeHead(401).end();
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && url.pathname === "/api/v1/projects") return json(200, { projects: [project] });
    if (req.method === "GET" && url.pathname === "/api/v1/issues") {
      if (url.searchParams.get("label") === "needs-decision") return json(200, { issues: [working] });
      if (url.searchParams.get("meta") === "seszat.threads") return json(200, { issues: [] });
      return json(200, { issues: [] });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/projects/1/issues") {
      return json(200, { issues: [working, ready, { uid: "01H00000000000000000000014", project_id: 1, short_id: "wait", title: "Blocked", status: "open" }] });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/projects/1/ready") {
      return json(200, { issues: [ready] });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/audit/closes") {
      return json(200, { rows: [
        { issue: "wxyz", message: "Verified " + activeToken }, { issue: "gone", message: "Deleted" },
      ] });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/projects/1/issues/wxyz") {
      return json(200, { issue: closed, comments: [], links: [], labels: [] });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/projects/1/issues/gone") {
      return json(404, { error: "issue_not_found" });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: activeToken }));
  const changed = Promise.withResolvers();
  const home = createHome(":memory:", config, changed.resolve, tasks);
  t.after(() => home.close());
  home.start();
  await changed.promise;
  const { spaces } = await home.call("catalog", "personal", {}, t.signal);
  const space = spaces.find(s => s.kataProject === project.name);
  assert.equal(space?.id, "kata-" + project.uid.toLowerCase());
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
  assert.deepEqual(web.navigation().decisions, [{ spaceId: space.id, issue: working.short_id, title: working.title }]);
  const call = (method, params) => web.request(client, "call", { id, method, params }, t.signal);
  const tasksView = await call("projectTasks");
  assert.deepEqual(tasksView.inProgress, [{ ref: "abcd", title: "Work", owner: "agent" }]);
  assert.deepEqual(tasksView.ready.map(row => row.ref), ["efgh"]);
  assert.deepEqual(tasksView.closed.map(row => row.message), ["Verified [redacted]"]);
  assert.equal((await call("projectTasks", { issue: "wxyz" })).body, "Details");
  await assert.rejects(call("projectTasks", { issue: "other#wxyz" }), { status: 400 });
  await assert.rejects(call("projectTasks", { issue: "gone" }), { status: 404 });
  await home.call("saveNote", "personal", { title: "Elsewhere", text: "Not about this project" }, t.signal);
  assert.deepEqual(await call("library"), []);
  const write = (name, text, baseRevisionId = null) =>
    home.documentTool("write_document", { space: project.name, name, text, baseRevisionId }, t.signal);
  const html = await write("brief.html", "<h1>Preview</h1>");
  const first = await write("decisions.md", "# Decisions");
  const latest = await write("decisions.md", "# Decisions\n\n[Brief](brief.html)", first.revisionId);
  await assert.rejects(() => write("decisions.md", "Stale", first.revisionId), { status: 409 });
  await assert.rejects(() => write("decisions.md", "Duplicate"), { status: 409 });
  assert.deepEqual(await call("projectDocuments"), [latest, html].map(row => ({
    ...row, fileRef: { version: 1, spaceId: space.id, itemId: row.itemId, revisionId: row.revisionId,
      currentRevisionId: row.revisionId, origin: "file", delivery: "unknown" },
  })));
  assert.equal((await call("projectDocuments", { name: latest.name })).revisionId, latest.revisionId);
  assert.equal((await call("projectDocuments", first)).text, "# Decisions");
  assert.equal((await call("projectDocuments", html)).text, "<h1>Preview</h1>");
  await assert.rejects(call("write_document", latest), { status: 403 });
  // A project follows the switches of the Space that holds it, and an older client cannot set them on the project.
  await assert.rejects(home.call("editSpace", space.id, { ...space, visibleToOthers: false }, t.signal), { status: 409 });
  const studio = await home.call("createSpace", "personal", { name: "Studio", visibleToOthers: false }, t.signal);
  await home.call("editSpace", "personal", { id: space.id, parentId: studio.id }, t.signal);
  const hidden = await home.call("catalog", "personal", {}, t.signal);
  assert.equal(hidden.fileRefVersion, 1);
  assert.equal(hidden.decisions.length, 1);
  assert.equal(hidden.decisions[0].title, undefined);
  // The owner's own list says what to decide. The switches stay as they are.
  const owned = await home.call("catalog", "personal", {}, t.signal, true);
  assert.deepEqual(owned.decisions.map(row => [row.spaceId, row.title]), [[space.id, working.title]]);
  assert.equal(owned.taskLinks?.find(row => row.spaceId === space.id)?.title, undefined);
  activeToken = "";
  await assert.rejects(call("projectTasks"), { status: 502 });
});

// Catches regressions where the /tasks/ proxy forwards privileged daemon routes or fails to strip client auth and enforce route/size bounds.
test("tasks proxy allowlists ordinary ledger routes and rejects admin, web session and federation routes", { timeout: 10000 }, async t => {
  const internalToken = randomUUID();
  const seen = [];
  const daemon = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, leaked: internalToken }));
  });
  daemon.listen(0, "127.0.0.1");
  await once(daemon, "listening");
  t.after(() => daemon.close());

  let projectMutations = 0;
  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${daemon.address().port}`, token: internalToken }));
  const proxy = createServer((req, res) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    void proxyTasksRequest(req, res, tasks, {
      signal: controller.signal,
      onProjectMutation: () => { projectMutations += 1; },
    }).catch(err => {
      if (!res.writableEnded) res.writeHead(err.status ?? 502, { "content-type": "application/json" }).end(JSON.stringify({ error: err.message }));
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const base = `http://127.0.0.1:${proxy.address().port}`;

  // Privileged routes and traversal attempts must be rejected before reaching the daemon.
  for (const [method, path] of [
    ["GET", "/tasks/api/v1/tokens"],
    ["POST", "/tasks/api/v1/tokens"],
    ["POST", "/tasks/api/v1/ui/session/local"],
    ["GET", "/tasks/api/v1/ui/daemons"],
    ["GET", "/tasks/api/v1/federation/status"],
    ["POST", "/tasks/api/v1/projects/1/federation/enable"],
    ["POST", "/tasks/api/v1/projects/1/actions/purge"],
    ["POST", "/tasks/api/v1/projects/1/imports"],
    ["POST", "/tasks/api/v1/projects/1/actions/rewrite-author"],
    ["GET", "/tasks/api/v1/connectors"],
    ["POST", "/tasks/api/v1/projects/1/issue-sync/github/enable"],
    ["GET", "/tasks/api/v1/projects/1/..%2ftokens"],
    ["GET", "/tasks/openapi.yaml"],
    ["GET", "/tasks/debug/pprof/"],
  ]) {
    const res = await fetch(base + path, { method });
    assert.equal(res.status, 403, `${method} ${path} should be rejected`);
  }
  assert.equal(seen.length, 0);

  // Ordinary ledger routes pass with internal bearer swapped, cookies stripped, internal secret redacted, and project mutation hook fired.
  assert.equal(isAllowedTasksRoute("POST", "/api/v1/projects/1/issues/abcd/actions/close"), true);
  assert.equal(isAllowedTasksRoute("GET", "/api/v1/events/stream"), true);
  const created = await fetch(base + "/tasks/api/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "session=secret", authorization: "Bearer caller-token" },
    body: JSON.stringify({ name: "demo", actor: "worker-a" }),
  });
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { ok: true, leaked: "[redacted]" });
  assert.equal(projectMutations, 1);
  assert.equal(seen[0].auth, "Bearer " + internalToken);
  assert.equal(seen[0].cookie, undefined);
  assert.equal(JSON.parse(seen[0].body).actor, "worker-a");

  // Oversized request payloads are rejected with 413.
  const tooLarge = await fetch(base + "/tasks/api/v1/projects/1/issues", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(1024 * 1024 + 16),
  });
  assert.equal(tooLarge.status, 413);
});

test("an empty task ledger keeps existing Spaces intact", async t => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify(url.pathname === "/api/v1/projects" ? { projects: [] } : { issues: [] }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: "" }));
  const home = createHome(":memory:", config, () => {}, tasks);
  t.after(() => home.close());
  await home.call("createSpace", "personal", { name: "Local" }, t.signal);
  home.start();
  await new Promise(resolve => setTimeout(resolve, 100));
  const { spaces } = await home.call("catalog", "personal", {}, t.signal);
  assert.deepEqual(spaces.map(s => s.name), ["Personal", "Local"]);
  assert.ok(spaces.every(s => !s.kataProject));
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
  assert.deepEqual(rows().map(row => row.title), ["Question", "Private approval", "Choose"]);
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
  const hidden = lib.createSpace({ name: "Private", visibleToOthers: false });
  let hide = false;
  const home = { environmentId: "home", ready: true,
    model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: { rpc(_, { prompt, outputSchema }) {
      if (outputSchema.properties.queries) return { output: { queries: ["sandstone"] } };
      assert.ok(prompt.includes("sandstone for the lobby"));
      if (hide) lib.updateSpace(id, { parentId: hidden.id });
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
  const [html] = (await memory.search(hidden.id, "atrium", { visibleThreads: [] })).hits;
  assert.equal(html.title, "preview.html:1");
  assert.match(html.text, /Atrium/);
  assert.deepEqual((await search(id)).hits, [hit]);
  lib.updateSpace(hidden.id, { visibleToOthers: true });
  lib.updateSpace("personal", { seesOthers: false });
  assert.deepEqual((await search("personal")).hits, []);
});

// Catches a decided task that stays in the browser's list because word from the home got lost, or because one read failed.
test("the person's answer shows without word from the home", { timeout: 10000 }, async t => {
  let waiting = [{ spaceId: "p", issue: "ab", title: "Choose" }], failing = 0, reads = 0;
  const spaces = [{ id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true }, { id: "home", name: "Home", seesOthers: true, visibleToOthers: true },
    { id: "p", name: "plan", parentId: "home", kataProject: "plan", seesOthers: true, visibleToOthers: true }];
  const tet = { owner: "owner", homeEnvironmentId: "home", remote: true, async request({ method }) {
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") {
      reads++;
      if (failing-- > 0) return { status: 503, data: { error: "Reconnect." } };
      return { status: 200, data: { value: { owner: "owner", homeEnvironmentId: "home", available: true, spaces, assignments: [], history: [], files: [], decisions: waiting } } };
    }
    waiting = [];
    return { status: 200, data: { value: { project: "p", ref: "ab", stage: "answered" } } };
  } };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id } = await web.open(client, { mode: "space", spaceId: "home" });
  assert.equal(web.navigation().decisions.length, 1);
  failing = 1;
  const before = reads;
  await web.request(client, "call", { id, method: "answerTask", params: { project: "p", ref: "ab", action: "answer", text: "Blue." } }, t.signal);
  const pass = async ms => { t.mock.timers.tick(ms); for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); };
  await pass(200);
  assert.deepEqual([reads - before, web.navigation().decisions.length], [1, 1]);
  await pass(4100);
  assert.deepEqual([reads - before, web.navigation().decisions], [2, []]);
});

// Catches one Space that hides all others, a change sent to the wrong Space, an answer lost because the person left the
// page, and a page of one Space that reaches another.
test("the page of all Spaces joins what each Space answers", { timeout: 10000 }, async t => {
  const open = { seesOthers: true, visibleToOthers: true };
  const spaces = [{ id: "personal", name: "Personal", ...open }, { id: "studio", name: "Studio", ...open }, { id: "old", name: "Old", archived: true, ...open },
    { id: "p", name: "plan", parentId: "studio", kataProject: "plan", ...open }, { id: "q", name: "home", parentId: "personal", kataProject: "home", ...open },
    { id: "r", name: "gone", parentId: "old", kataProject: "gone", ...open }];
  const row = (project, ref, day, priority) => ({ project, ref, priority, updatedAt: `2026-01-0${day}T00:00:00Z` });
  const boards = { personal: [row("q", "a", 1), row("q", "b", 5)], studio: [row("p", "c", 3), row("p", "d", 2, 0)] };
  const asked = [];
  let broken, gate;
  const tet = { owner: "owner", homeEnvironmentId: "home", remote: true, async request({ method, spaceId, params }, signal) {
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") return { status: 200, data: { value: { owner: "owner", homeEnvironmentId: "home", available: true, spaces, assignments: [], history: [], files: [], decisions: [] } } };
    asked.push([method, spaceId, params]);
    if (spaceId === broken) return { status: 502, data: { error: "Tasks ledger request failed." } };
    if (method === "answerTask") {
      await gate?.promise;
      signal?.throwIfAborted();
      asked.push(["answered", spaceId]);
    }
    const value = method === "taskBoard" ? { tasks: boards[spaceId], projects: [{ id: spaceId === "studio" ? "p" : "q" }], partial: false, canCreate: true, canTrust: true } :
      method === "changeTasks" ? { tasks: params.changes.map(({ project, ref }) => ({ project, ref })), failed: [] } :
      method === "spaceDocuments" ? { documents: [{ spaceId, name: spaceId, updatedAt: spaceId === "studio" ? "2026-01-02" : "2026-01-01" }], partial: false } : { spaceId };
    return { status: 200, data: { value } };
  } };
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id, state } = await web.open(client, { mode: "space", spaceId: "personal", all: true, show: { tab: "tasks" } });
  assert.deepEqual([state.all, state.spaceId, state.show], [true, "personal", { tab: "tasks" }]);
  const call = (method, params = {}) => web.request(client, "call", { id, method, params }, t.signal);
  const board = await call("taskBoard");
  assert.equal(board.canTrust, true);
  // First in line on top, then what changed last, whatever Space it is in.
  assert.deepEqual([board.tasks.map(task => task.ref), board.projects.map(row => row.id), board.partial, board.canCreate], [["d", "b", "c", "a"], ["q", "p"], false, true]);
  assert.deepEqual((await call("spaceDocuments")).documents.map(row => row.name), ["studio", "personal"]);
  asked.length = 0;
  const changes = [{ project: "p", ref: "c", set: { watch: true } }, { project: "q", ref: "a", set: { watch: true } }, { project: "p", ref: "d", set: { watch: true } }];
  broken = "personal";
  assert.deepEqual((await call("changeTasks", { changes })), { tasks: [{ project: "p", ref: "c" }, { project: "p", ref: "d" }], failed: [changes[1]] });
  assert.deepEqual(asked.map(([, space, params]) => [space, params.changes.length]), [["studio", 2], ["personal", 1]]);
  const part = await call("taskBoard");
  assert.deepEqual([part.tasks.length, part.partial], [2, true]);
  broken = undefined;
  assert.equal((await call("caretaker", { spaceId: "studio", mode: "care" })).spaceId, "studio");
  for (const [method, params] of [["caretaker", {}], ["projectTasks", { issue: "c" }], ["answerTask", { project: "studio", ref: "c" }], ["spaceFilesList", {}]])
    await assert.rejects(call(method, params), { status: 403 });
  // The page sends its last answer as the person leaves.
  gate = Promise.withResolvers();
  const answer = call("answerTask", { project: "p", ref: "c", action: "answer", text: "You handle it.", involve: "trust" }).catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  await web.request(client, "close", { id }, t.signal).catch(() => web.close?.(id));
  gate.resolve();
  await answer;
  assert.equal(asked.find(([method]) => method === "answerTask")[2].involve, "trust");
  assert.deepEqual(asked.at(-1), ["answered", "studio"]);
  const { id: single } = await web.open(client, { mode: "space", spaceId: "personal" });
  await assert.rejects(web.request(client, "call", { id: single, method: "projectTasks", params: { project: "p", issue: "c" } }, t.signal), { status: 403 });
});

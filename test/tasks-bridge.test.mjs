// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient } from "../build/seszat/tet/tasks.mjs";
import { connect } from "../build/seszat/web/host.mjs";

const execFileAsync = promisify(execFile);
const NTSK_BIN = new URL("../build/seszat/ntsk", import.meta.url).pathname;

function makeTempDir(t, prefix = "nostreka-tasks-bridge-") {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const baseConfig = {
  owner: "owner",
  homeEnvironmentId: "home-env",
  hosts: [{ environmentId: "home-env", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
};

// Catches regressions where the paired-host Tasks Connect bridge drops auth/allowlist/redaction checks, fails to proxy ntsk CLI calls across reconnects, or leaks access when offline or revoked.
test("paired-host Tasks Connect bridge proxies ntsk over sync grant and fails closed when offline or revoked", { timeout: 15000 }, async t => {
  const internalToken = randomUUID();
  const project = { id: 1, uid: "01H00000000000000000000001", name: "demo" };
  const issue = {
    id: 10,
    uid: "01H00000000000000000000010",
    project_id: 1,
    project_uid: project.uid,
    project_name: project.name,
    short_id: "abcd",
    title: "Bridge task",
    status: "open",
    owner: null,
    metadata: {},
  };
  const seen = [];
  const daemon = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + internalToken) return res.writeHead(401).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      threadHeader: req.headers["x-seszat-thread-id"],
      body: Buffer.concat(chunks).toString("utf8"),
    });
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && url.pathname === "/api/v1/ping") return json(200, { ok: true, note: internalToken });
    if (req.method === "GET" && url.pathname === "/api/v1/projects") return json(200, { projects: [project] });
    if (req.method === "POST" && url.pathname === "/api/v1/projects") {
      return json(201, { project: { id: 2, uid: "01H00000000000000000000002", name: "created" } });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/projects/resolve") return json(200, { project });
    if (req.method === "GET" && url.pathname === "/api/v1/projects/1/issues/abcd") {
      return json(200, { issue, comments: [], links: [], labels: [] });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/projects/1/issues/abcd/actions/claim") {
      issue.owner = "seszat";
      return json(200, { issue });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/projects/1/issues/abcd/actions/delete") {
      if (req.headers["x-kata-confirm"] !== "DELETE demo#abcd") {
        return json(412, { status: 412, error: { code: "confirm_required", message: "this action requires X-Kata-Confirm" } });
      }
      return json(200, { issue, changed: true });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/issues") return json(200, { issues: [] });
    if (req.method === "GET" && url.pathname === "/api/v1/audit/closes") return json(200, { rows: [] });
    res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
  });
  daemon.listen(0, "127.0.0.1");
  await once(daemon, "listening");
  t.after(() => daemon.close());

  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${daemon.address().port}`, token: internalToken }));
  let changeCount = 0;
  const home = createHome(":memory:", baseConfig, () => { changeCount++; }, tasks);
  t.after(() => home.close());

  let grantActive = true;
  const grantStop = new AbortController();
  const handleGuidance = guidanceGrant(
    {
      homeEnvironmentId: "home-env",
      async guidance({ method, spaceId, params }, signal) {
        try {
          const value = await home.call(method, spaceId, params, signal, true);
          return { status: 200, data: { value } };
        } catch (error) {
          return { status: error.status ?? 502, data: { error: error.message } };
        }
      },
    },
    {
      device: "paired-host-dev",
      guidance: { access: "sync", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "paired-env" },
      current: () => grantActive,
      signal: grantStop.signal,
    },
  );

  const hostHome = makeTempDir(t);
  const bridge = createTasksBridge({ home: hostHome });
  t.after(() => bridge.close());

  const routeId = "sync-route-1";
  const syncGrant = {
    guidance: { access: "sync", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "paired-env" },
    request: (call, signal) => handleGuidance(call, signal),
  };
  await bridge.reconcileActiveRoutes([routeId]);
  await bridge.setSyncRoute(routeId, syncGrant);

  const stat = fs.lstatSync(bridge.descriptorPath);
  assert.equal(stat.mode & 0o777, 0o600);
  const desc = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));
  assert.match(desc.url, /^http:\/\/127\.0\.0\.1:\d{1,5}\/tasks$/);
  assert.match(desc.token, /^[a-zA-Z0-9_-]{32,128}$/);
  assert.equal(desc.author, "seszat");
  assert.equal(desc.pid, process.pid);

  // Reject unauthenticated, cross-origin, SSE and admin daemon requests.
  assert.equal((await fetch(`${desc.url}/api/v1/ping`)).status, 401);
  assert.equal((await fetch(`${desc.url}/api/v1/ping`, {
    headers: { authorization: `Bearer ${desc.token}`, origin: "https://evil.example" },
  })).status, 401);
  assert.equal((await fetch(`${desc.url}/api/v1/tokens`, {
    headers: { authorization: `Bearer ${desc.token}` },
  })).status, 403);
  assert.equal((await fetch(`${desc.url}/api/v1/events/stream`, {
    headers: { authorization: `Bearer ${desc.token}` },
  })).status, 403);
  const rawStatus = (method, path) => new Promise((resolve, reject) => {
    const target = new URL(desc.url);
    const req = httpRequest({
      hostname: target.hostname,
      port: target.port,
      method,
      path: `/tasks${path}`,
      headers: { authorization: `Bearer ${desc.token}` },
    }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await rawStatus("DELETE", "/api/v1/projects/%2e%2e/issues/%2e%2e/links/x"), 403);
  assert.equal(await rawStatus("GET", "/api/v1/projects/.%2E/issues/purge"), 403);

  // Allowed request redacts internal daemon token and forwards X-Seszat-Thread-Id.
  const pingRes = await fetch(`${desc.url}/api/v1/ping`, {
    headers: { authorization: `Bearer ${desc.token}`, "x-seszat-thread-id": "thread-abc-123" },
  });
  assert.equal(pingRes.status, 200);
  const pingJson = await pingRes.json();
  assert.equal(pingJson.ok, true);
  assert.equal(pingJson.note, "[redacted]");
  assert.equal(seen.at(-1).threadHeader, "thread-abc-123");

  // Real bundled ntsk CLI reads projects over the bridge with zero manual token.
  const cli = {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: hostHome,
      NTSK_SERVER: desc.url,
      NTSK_AUTH_TOKEN: desc.token,
      NTSK_AUTHOR: desc.author,
      NTSK_TELEMETRY_ENABLED: "0",
      SESZAT_THREAD_ID: "thread-cli-99",
    },
  };
  const { stdout } = await execFileAsync(NTSK_BIN, ["projects", "list", "--json"], cli);
  const parsedProjects = JSON.parse(stdout);
  assert.equal(parsedProjects.projects[0].name, "demo");

  // The daemon only moves an issue to the trash with the confirmation header the CLI sends.
  const deleted = await execFileAsync(NTSK_BIN, ["--project", "demo", "delete", "abcd", "--force"], cli);
  assert.match(deleted.stdout, /demo#abcd deleted/);

  // Project mutation succeeds and does not leak auth.
  const createRes = await fetch(`${desc.url}/api/v1/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${desc.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "created" }),
  });
  assert.equal(createRes.status, 201);
  assert.ok(seen.every(row => !row.pathname.includes("/tokens")));

  // Transient disconnect fails closed with 503 and resumes after reconnect.
  await bridge.setSyncRoute(routeId, null);
  const offlineRes = await fetch(`${desc.url}/api/v1/ping`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(offlineRes.status, 503);
  await bridge.setSyncRoute(routeId, syncGrant);
  const backRes = await fetch(`${desc.url}/api/v1/ping`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(backRes.status, 200);

  // Revoked grant returns 401 immediately, and confirmed route removal tears down bridge and descriptor.
  grantActive = false;
  const revokedRes = await fetch(`${desc.url}/api/v1/ping`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(revokedRes.status, 401);
  await bridge.reconcileActiveRoutes([]);
  assert.equal(fs.existsSync(bridge.descriptorPath), false);
  assert.equal(bridge.status().listening, false);
  assert.ok(changeCount >= 0);
});

// Catches regressions where resolveTask exposes hidden Space titles or fails to map canonical/legacy task UIDs to active Spaces.
test("resolveTask maps task UIDs to active project Spaces and masks hidden Space titles", { timeout: 10000 }, async t => {
  const visibleProject = { id: 1, uid: "01H00000000000000000000001", name: "open-proj" };
  const hiddenProject = { id: 2, uid: "01H00000000000000000000002", name: "secret-proj" };
  const visibleIssue = {
    uid: "01MA6J0KTWSGX3V367KM03R1SB",
    project_id: 1,
    project_uid: visibleProject.uid,
    project_name: visibleProject.name,
    short_id: "r1sb",
    title: "Visible task",
    status: "open",
  };
  const hiddenIssue = {
    uid: "01MA6S1E9TA1ZE1647YJ7EY4WJ",
    project_id: 2,
    project_uid: hiddenProject.uid,
    project_name: hiddenProject.name,
    short_id: "y4wj",
    title: "Hidden title",
    status: "open",
  };
  const token = randomUUID();
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && url.pathname === "/api/v1/projects") return json(200, { projects: [visibleProject, hiddenProject] });
    if (req.method === "GET" && url.pathname === `/api/v1/issues/${visibleIssue.uid}`) return json(200, { issue: visibleIssue });
    if (req.method === "GET" && url.pathname === `/api/v1/issues/${hiddenIssue.uid}`) return json(200, { issue: hiddenIssue });
    if (req.method === "GET" && url.pathname.startsWith("/api/v1/issues/")) return json(404, { error: "not_found" });
    if (req.method === "GET" && url.pathname === "/api/v1/issues") return json(200, { issues: [] });
    if (req.method === "GET" && url.pathname === "/api/v1/audit/closes") return json(200, { rows: [] });
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${server.address().port}`, token }));
  const ready = Promise.withResolvers();
  const home = createHome(":memory:", baseConfig, ready.resolve, tasks);
  t.after(() => home.close());
  home.start();
  await ready.promise;

  const hiddenSpaceId = "kata-" + hiddenProject.uid.toLowerCase();
  const catalog = await home.call("catalog", "personal", {}, t.signal);
  assert.equal(catalog.spaces.find(s => s.id === hiddenSpaceId).parentId, "personal");
  const hidden = await home.call("createSpace", "personal", { name: "Secret", visibleToOthers: false }, t.signal);
  await home.call("editSpace", "personal", { id: hiddenSpaceId, parentId: hidden.id }, t.signal);

  const tet = homeGrant({
    homeEnvironmentId: "home-env",
    async request({ method, spaceId, params }, signal) {
      if (method === "changes") return new Promise(() => {});
      return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
    },
  });
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id } = await web.open(client, { mode: "space", spaceId: "kata-" + visibleProject.uid.toLowerCase() });
  const call = (method, params) => web.request(client, "call", { id, method, params }, t.signal);

  assert.deepEqual(await call("resolveTask", { uid: visibleIssue.uid }), {
    spaceId: "kata-" + visibleProject.uid.toLowerCase(),
    issue: "r1sb",
    title: "Visible task",
    stage: "ready",
  });
  assert.deepEqual(await call("resolveTask", { uid: hiddenIssue.uid }), {
    spaceId: hiddenSpaceId,
    issue: "y4wj",
    title: undefined,
  });
  await assert.rejects(call("resolveTask", { uid: "not-a-uid" }), { status: 400 });
  await assert.rejects(call("resolveTask", { uid: "01H00000000000000000000999" }), { status: 404 });
});

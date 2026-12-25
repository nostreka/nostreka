// SPDX-License-Identifier: MPL-2.0
// End to end for `nostreka-ai listen`: a real Connect server, a fresh Seszat
// server, a paired host-only operator and the JavaScript device client. It
// catches any break between the Rust listener, the session it issues, the
// worker's service code and revocation.
//
//   git clone https://github.com/nostreka/connect /tmp/connect
//   ./build-seszat.sh            # or copy an installed AI release and overlay this tree
//   node host/tests/listener-e2e.mjs [--own] /tmp/connect build/seszat [werift directory]
//
// The second argument is a staged Nostreka AI directory with this revision's
// `nostreka-ai`, `node`, `connect/`, `shared/` and `node_modules/`. Without
// `--own` the listener serves an existing Seszat installation (`--seszat`);
// with it, this host's own `nostreka-ai serve --host-only` service through
// `session --attach`. With a werift directory the device also opens WebRTC.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const own = process.argv.includes("--own");
const [source, staged, werift] = process.argv.slice(2).filter(a => a !== "--own").map(p => resolve(p));
const Peer = werift ? createRequire(join(werift, "package.json"))("werift").RTCPeerConnection : null;
const { start } = await import(pathToFileURL(join(source, "test/server.mjs")));
const { Connect } = await import(pathToFileURL(join(staged, "overlay/src/zen/urlbar/NostrekaConnect.sys.mjs")));
const { attachControl } = await import(pathToFileURL(join(staged, "shared/control.mjs")));
const { workClient } = await import(pathToFileURL(join(staged, "connect/work.mjs")));
const run = promisify(execFile);
const utf8 = new TextEncoder();
const digest = value => createHash("sha256").update(value).digest("base64url");
const opaque = (size = 32) => randomBytes(size).toString("base64url");
const cleanups = [];
const step = name => console.error("·", name);

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitFor(check, what, ms = 30_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    if (Date.now() > until) throw new Error("Timed out waiting for " + what);
    await delay(200);
  }
}
// The envelope `Connect.#wrap` produces for one recipient.
async function seal(sender, credentials, recipient, purpose, value) {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("pkcs8", Buffer.from(credentials.privateKey, "base64url"), curve, false, ["deriveBits"]);
  const peer = await crypto.subtle.importKey("raw", Buffer.from(recipient.publicKey, "base64url"), curve, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, key, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: utf8.encode(credentials.salt),
    info: utf8.encode(`nostreka/connect/1/${sender}/${recipient.id}`) }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = randomBytes(12);
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(purpose) }, aes,
    utf8.encode(JSON.stringify(value)));
  return Buffer.concat([iv, Buffer.from(body)]).toString("base64url");
}

try {
  step("Connect");
  const srv = await start({ after: fn => cleanups.push(fn) });
  const post = async (action, token, body = {}) => {
    const response = await fetch(srv.origin + (action.startsWith("/") ? action : "/v1/" + action), { method: "POST",
      headers: { Origin: srv.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    assert.ok(response.ok, action + " " + response.status + " " + (response.ok ? "" : await response.text()));
    return response.status === 204 ? null : response.json();
  };

  step("Seszat");
  const base = mkdtempSync(join(tmpdir(), "listener-e2e-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const operatorHome = join(base, "operator");
  // This host's own service keeps Seszat's data in the operator home.
  const seszat = own ? operatorHome : join(base, "seszat");
  mkdirSync(seszat, { mode: 0o700 });
  mkdirSync(join(operatorHome, "userdata/secrets"), { recursive: true, mode: 0o700 });
  const env = { HOME: base, PATH: process.env.PATH, SESZAT_HOME: seszat };
  let server;
  if (own) {
    mkdirSync(join(base, "project"));
    server = spawn(join(staged, "nostreka-ai"), ["serve", "--host-only", join(base, "project")],
      { cwd: base, env: { HOME: base, PATH: process.env.PATH, NOSTREKA_HOME: operatorHome }, stdio: "ignore" });
  } else {
    mkdirSync(join(seszat, "userdata"));
    writeFileSync(join(seszat, "userdata/oidc.json"), JSON.stringify({
      issuer: "https://issuer.example.org", audience: "test", clientIds: ["test"],
      ownerSubjects: ["owner", "visitor"], environmentOwnerSubject: "owner", sessionSubjectPrefix: "test:",
    }));
    server = spawn(join(staged, "node"), [join(staged, "node_modules/@seszat/server/dist/bin.mjs"), "serve",
      "--mode", "web", "--host", "127.0.0.1", "--port", String(await freePort()), "--base-dir", seszat],
    { cwd: seszat, env, stdio: "ignore" });
  }
  cleanups.push(async () => {
    server.kill();
    await new Promise(resolve => server.exitCode !== null ? resolve() : server.once("exit", resolve));
  });
  const runtime = await waitFor(async () => JSON.parse(readFileSync(join(seszat, "userdata/server-runtime.json"), "utf8")), "Seszat");
  await waitFor(async () => (await fetch(runtime.origin + "/.well-known/seszat/environment")).ok, "Seszat HTTP");
  const environmentId = readFileSync(join(seszat, "userdata/environment-id"), "utf8").trim();
  const listed = async () => JSON.parse((await run(join(staged, "node"), [join(staged, "node_modules/@seszat/server/dist/bin.mjs"),
    "auth", "session", "list", "--base-dir", seszat, "--json"], { cwd: seszat, env })).stdout);
  // The sessions opened for Connect: labelled for an existing installation,
  // otherwise whatever appeared beside the service's own sessions.
  const baseline = new Set(own ? (await listed()).map(s => s.sessionId) : []);
  const sessions = async () => (await listed()).filter(s => own ? !baseline.has(s.sessionId) :
    s.client?.label?.startsWith("Connect person "));

  step("pairing");
  const owner = await Connect.begin(srv.origin, "Owner");
  await post("identify", srv.token(), { id: owner.id });
  await post("start", owner.credentials().access);
  const operator = await Connect.begin(srv.origin, "Test host", undefined, { operator: true, services: ["host", "tools"] });
  await post("identify", srv.token(), { id: operator.id });
  // Another operator stands in for a Tet home that sends work to this host.
  const home = await Connect.begin(srv.origin, "Tet home", undefined, { operator: true, services: ["tet"] });
  await post("identify", srv.token(), { id: home.id });
  const ownerCredentials = owner.credentials(), operatorCredentials = operator.credentials();
  await post("approve", ownerCredentials.access, { id: home.id, trustOperator: true });
  // The grant the owner's browser uses, a web tab's grant and Tet's tools grant.
  async function grant(device, service, extra = {}) {
    const id = opaque(), secret = opaque(), hostToken = opaque(), token = opaque();
    const session = service === "manage" && extra.web !== undefined;
    const prefix = session ? "extension/fleet/1/session-manage" : "fleet/1/route";
    const purpose = `${prefix}/${id}/${operator.id}/${device}/${service}`;
    const route = { id, host: operator.id, device, service, hostAuth: digest(hostToken), deviceAuth: digest(token),
      ...(session && { sessionManage: 1 }),
      deviceBox: opaque(96), hostBox: await seal(owner.id, ownerCredentials, { id: operator.id, publicKey: operatorCredentials.publicKey },
        purpose + "/host", { secret, token: hostToken, ...extra }) };
    return { route, device: { id, host: operator.id, device, service, side: "device", mode: "control", origin: srv.origin,
      secret, token, ...extra } };
  }
  const browser = await grant(owner.id, "host"), tools = await grant(home.id, "tools");
  const { id } = browser.route;
  await post("approve", ownerCredentials.access, { id: operator.id, trustOperator: true,
    routes: [browser.route, tools.route] });
  // Exercise the same vault approval, grant pins and proof as a new browser.
  const phrase = opaque();
  const manager = await Connect.restore(ownerCredentials, { originalOwner: true });
  await manager.createFleetVault(phrase, [{ id: operator.id, name: "Test host", services: ["host", "tools"] }]);
  const phone = await Connect.begin(srv.origin, "Web");
  await post("identify", srv.token(), { id: phone.id });
  await phone.unlockFleet(phrase);
  const approved = await phone.allowFleet({ recipient: phone.id, web: true });
  await phone.approvedWebRoutes(approved);
  cleanups.push(() => phone.lock());
  // Tet shares a Space's guidance with this host, which calls the home as a device.
  const guide = { id: opaque(), secret: opaque(), hostToken: opaque(), token: opaque() };
  const scope = { access: "use", homeEnvironmentId: "tet-home", spaceId: "personal", environmentId,
    instanceId: "codex", driver: "codex", entryIds: [randomBytes(16).toString("hex")] };
  if (own) {
    await post("grant", ownerCredentials.access, { id: guide.id, host: home.id, device: operator.id, service: "guidance",
      hostAuth: digest(guide.hostToken), deviceAuth: digest(guide.token), hostBox: opaque(96),
      deviceBox: await seal(owner.id, ownerCredentials, { id: operator.id, publicKey: operatorCredentials.publicKey },
        `fleet/1/route/${guide.id}/${home.id}/${operator.id}/guidance/device`,
        { secret: guide.secret, token: guide.token, guidance: scope }) });
  }
  const { accountId } = await operator.status();
  function listen(subject) {
    writeFileSync(join(operatorHome, "userdata/secrets", own ? "connect.json" : "seszat.json"), JSON.stringify({
      hostOnly: true, ...(!own && { home: seszat, accountId, person: { accountId, subject, prefix: "test:" } }),
      environmentId, managerId: owner.id, credentials: operator.credentials(),
    }), { mode: 0o600 });
    const child = spawn(join(staged, "nostreka-ai"), ["listen", operatorHome, ...(own ? [] : ["--seszat"])],
      { cwd: base, env: { HOME: base, PATH: process.env.PATH }, stdio: ["ignore", "ignore", "inherit"] });
    cleanups.push(() => child.kill());
    return child;
  }
  const control = await attachControl(srv.origin, await post("/v2/attach", ownerCredentials.access), {});
  cleanups.push(() => control.close());
  const replies = new Map();
  const open = (route = browser.device, via = control) => new Promise((resolve, reject) => {
    const channel = via.open(route, {
      Peer, onopen: () => resolve(channel),
      onclose: (code, reason) => reject(new Error("closed " + code + " " + reason)),
    });
    channel.onmessage = message => replies.get(message.id ?? message.request)?.(message);
  });
  const call = (channel, message) => new Promise((resolve, reject) => {
    const key = message.id ?? message.request;
    const timer = setTimeout(() => reject(new Error("No reply to " + (message.method ?? key))), 30_000);
    replies.set(key, reply => { clearTimeout(timer); resolve(reply); });
    channel.send(message).catch(reject);
  });
  const manage = await grant(owner.id, "manage");
  await post("grant", ownerCredentials.access, manage.route);
  if (!own) {
    step("a shared host admits the visitor for conversations only");
    const visitor = listen("visitor");
    const ordinary = await waitFor(() => open(), "visitor conversation", 60_000);
    assert.equal((await call(ordinary, { id: 70, hello: true })).host.environmentId, environmentId);
    const denied = await open(manage.device);
    await waitFor(async () => !denied.active, "refusal of non-owner management");
    assert.ok(ordinary.active && !(await sessions()).some(s => s.scopes.includes("providers:manage")));
    ordinary.close();
    const exit = new Promise(resolve => visitor.once("exit", resolve));
    visitor.kill();
    await exit;
  } else {
    step("local browser attach across versions");
    const { attach } = await import(pathToFileURL(join(staged, "web/host.mjs")));
    for (const manage of [true, "settings"]) {
      const link = await attach(operatorHome, true, environmentId, () => {}, { manage });
      try {
        const response = await fetch(link.frame.origin + "/api/auth/session", {
          headers: { Authorization: "Bearer " + link.frame.access },
        });
        const { scopes, permissions } = await response.json();
        const expected = ["orchestration:read", "providers:manage"];
        if (manage === "settings") expected.push("settings:write", "diagnostics:read");
        assert.deepEqual(scopes.sort(), expected.sort());
        assert.deepEqual(permissions.sort(), expected);
      } finally { link.close(); }
    }
    await waitFor(async () => !(await sessions()).length, "local management logout");
  }
  step("owner listener");
  const listener = listen("owner");
  const channel = await waitFor(() => open(), "the operator to accept a channel", 60_000);

  step("native browser proxy");
  const hello = await call(channel, { id: 1, hello: true });
  assert.equal(hello.host.environmentId, environmentId);
  assert.equal(hello.host.name, "Test host");
  assert.equal(hello.host.media, true);
  assert.equal(hello.host.dictation, true);
  assert.deepEqual((await call(channel, { id: 4, dictation: true })).value, { engine: null, ready: false });
  const session = await call(channel, { id: 2, fetch: { method: "GET", path: "/api/auth/session", headers: {} } });
  assert.equal(session.status, 200);
  assert.equal(JSON.parse(session.body).authenticated, true);
  assert.ok(JSON.parse(session.body).scopes.includes("preview:operate"));
  assert.equal((await sessions()).length, 1);
  if (Peer) {
    step("WebRTC path");
    await waitFor(async () => channel.path === "direct", "the direct path", 30_000);
    const again = await call(channel, { id: 3, fetch: { method: "GET", path: "/api/auth/session", headers: {} } });
    assert.equal(again.status, 200);
    assert.equal(channel.path, "direct");
  }
  // Portable across Linux and macOS: list every process with its parent.
  const tree = (await run("ps", ["-A", "-o", "ppid=,args="])).stdout.split("\n")
    .filter(line => line.trim().split(/\s+/)[0] === String(listener.pid)).join("\n");
  assert.match(tree, /connect\/worker\.mjs/);
  assert.doesNotMatch(tree, /listener\.mjs/);

  // A management grant must never upgrade, expose or revoke the native conversation session.
  step("independent host management");
  const ordinary = JSON.parse(session.body);
  assert.ok(!ordinary.scopes.some(s => ["settings:write", "providers:manage", "diagnostics:read"].includes(s)));
  const settings = await waitFor(() => open(manage.device), "provider management");
  const scopes = ["orchestration:read", "providers:manage", "settings:write", "diagnostics:read"];
  let sequence = 100;
  const management = async (method, input) => {
    const reply = await call(settings, { id: ++sequence, method, input });
    assert.ok(!reply.error, method);
    return reply.value;
  };
  const capabilities = await management("capabilities");
  assert.deepEqual((await sessions()).find(s => s.scopes.includes("providers:manage")).scopes.sort(), scopes.sort());
  assert.ok(capabilities.methods.includes("server.getUsageSummary"));
  assert.ok(capabilities.settingsKeys.includes("storageCleanup"));
  const before = await management("getHostSettings");
  assert.ok((await call(settings, { id: ++sequence, method: "setHostSettings",
    input: { promptSuggestionsEnabled: !before.promptSuggestionsEnabled, worktreesDirectory: "/tmp" } })).error);
  assert.deepEqual(await management("getHostSettings"), before);
  const key = opaque();
  const folder = join(base, "addon");
  mkdirSync(folder);
  writeFileSync(join(folder, "addon.json"), JSON.stringify({ name: "screen", run: ["sleep", "60"], access: ["tet:read"] }));
  assert.deepEqual(await management("addons.list"), []);
  await run(join(staged, "nostreka-ai"), ["addon", "add", folder], { env: { HOME: base, PATH: process.env.PATH, NOSTREKA_HOME: operatorHome } });
  const access = () => JSON.parse(readFileSync(join(operatorHome, "userdata/secrets/addons.json"), "utf8")).screen;
  // Only this host's own service supervises add-ons. This process stands in for the bridge to a Tet home.
  const bridge = join(operatorHome, "userdata/secrets/tasks-bridge.json");
  if (own) {
    await waitFor(async () => (await management("addons.list"))[0].state === "waiting", "the add-on to wait");
    writeFileSync(bridge, JSON.stringify({ url: "http://127.0.0.1:9/tasks", token: key, pid: process.pid }), { mode: 0o600 });
    await waitFor(async () => (await management("addons.list"))[0].state === "running" && access(), "the add-on");
  }
  // A conversation channel ignores the request. Its next reply shows that it was read.
  await channel.send({ id: ++sequence, method: "addons.set", input: { name: "screen", enabled: false } });
  assert.equal((await call(channel, { id: ++sequence, dictation: true })).value.ready, false);
  assert.equal((await management("addons.list"))[0].enabled, true);
  assert.deepEqual(await management("addons.set", { name: "screen", enabled: false }),
    [{ name: "screen", access: ["tet:read"], enabled: false, state: "off" }]);
  if (own) {
    await waitFor(async () => !access(), "the end of the add-on's access", 5000);
    rmSync(bridge);
  }
  const source = { kind: "http", enabled: false, url: "https://example.org/quota" };
  const transport = { type: "stdio", command: "example", env: [{ name: "TOKEN", sensitive: true, value: key }] };
  await management("setHostSettings", { promptSuggestionsEnabled: !before.promptSuggestionsEnabled,
    usageLimitSources: { sample: { ...source, managementKey: key }, public: source },
    mcpServers: { sample: { enabled: false, transport } } });
  const changed = await management("getHostSettings");
  assert.ok(!JSON.stringify(changed).includes(key));
  assert.equal(changed.promptSuggestionsEnabled, !before.promptSuggestionsEnabled);
  assert.equal(changed.usageLimitSources.sample.managementKeySet, true);
  assert.equal(changed.usageLimitSources.public.managementKeySet, false);
  assert.equal(changed.mcpServers.sample.transport.env[0].valueRedacted, true);
  await management("setHostSettings", { usageLimitSources: { sample: { ...source, label: "Renamed" } },
    mcpServers: { sample: changed.mcpServers.sample } });
  const renamed = await management("getHostSettings");
  assert.ok(renamed.usageLimitSources.sample.managementKeySet && renamed.mcpServers.sample.transport.env[0].valueRedacted);
  await management("setHostSettings", { promptSuggestionsEnabled: before.promptSuggestionsEnabled,
    usageLimitSources: { sample: null, public: null }, mcpServers: { sample: null } });
  assert.deepEqual(await management("getHostSettings"), before);
  const day = new Date().toISOString().slice(0, 10);
  const usage = await management("server.getUsageSummary", { sinceDay: day, untilDay: day, timeZone: "UTC" });
  assert.ok(Array.isArray(usage.buckets));
  assert.ok(Array.isArray((await management("getUsageLimits")).sources));
  assert.ok(Array.isArray((await management("tools.agentMcpServers")).servers));
  const cleanup = await management("server.runStorageCleanup");
  assert.equal(cleanup.trigger, "manual");
  assert.deepEqual(await management("server.getStorageCleanupReport"), cleanup);
  await management("server.getDatabaseStorage");
  const created = await management("createProviderInstance", { driver: "codex", displayName: "Second" });
  await waitFor(async () => (await management("listProviders")).some(p => p.instanceId === created.instanceId), "new instance");
  await management("renameProviderInstance", { ...created, displayName: "Renamed" });
  await management("setProviderUsageAccess", { ...created, usageAccess: "denied" });
  assert.deepEqual(await management("listProviderThreads", created), []);
  await management("removeProviderInstance", created);
  await waitFor(async () => !(await management("listProviders")).some(p => p.instanceId === created.instanceId), "removed instance");
  const list = await call(settings, { id: 10, method: "listProviders" });
  const { instanceId, enabled } = list.value.find(p => p.driver === "codex");
  assert.ok((await call(settings, { id: 11, method: "server.updateSettings", input: {} })).error);
  assert.ok((await call(settings, { id: 12, method: "setProviderEnabled", input: { instanceId, enabled: !enabled } })).value);
  await waitFor(async () => {
    const reply = await call(settings, { id: 13, method: "listProviders", input: { refresh: true } });
    return reply.value.some(p => p.instanceId === instanceId && p.enabled !== enabled);
  }, "provider toggle");
  await post("revoke", ownerCredentials.access, { id: manage.route.id });
  await waitFor(async () => !settings.active && !(await sessions()).some(s => s.scopes.includes("providers:manage")),
    "management session revocation");
  await assert.rejects(settings.send({ id: 71, method: "getHostSettings" }));
  assert.ok(channel.active);
  assert.equal((await call(channel, { id: 14, fetch: { method: "GET", path: "/api/auth/session", headers: {} } })).status, 200);

  step("revocation");
  // An offline refusal while waiting for the listener must not count as this channel's close.
  let closed;
  channel.onclose = code => { closed = code; };
  await post("revoke", ownerCredentials.access, { id });
  await waitFor(async () => closed, "the channel to close");
  assert.equal(closed, 4003);
  await waitFor(async () => (await sessions()).length === 0, "the session to be revoked");

  // A Fleet lock must retire an in-use management channel even while the server grant still exists.
  step("lock during provider subscription");
  control.close();
  const next = await grant(owner.id, "manage");
  await post("grant", ownerCredentials.access, next.route);
  const { connectedServices } = await import(pathToFileURL(join(staged, "client/routes.mjs")));
  const apply = connectedServices({ hosts: new Map() }, {}, () => false, () => {});
  cleanups.push(() => apply([]));
  const route = { ...next.device, fleetUnlocked: true };
  const directory = { origin: srv.origin, device: owner.id, info: await post("/v2/attach", ownerCredentials.access) };
  for (const rejected of [{ ...route, fleetUnlocked: false }, { ...route, web: true }, { ...route, service: "host" }]) {
    await apply([rejected], null, null, directory);
    assert.throws(() => apply.openProviders(route.id, () => {}, new AbortController()), { status: 403 });
  }
  assert.ok(await apply([route], null, null, directory));
  const stop = new AbortController();
  let state;
  const panel = await apply.openProviders(route.id, update => { state = update; }, stop);
  await panel.request("setProviderEnabled", { instanceId, enabled });
  await panel.request("listProviders", { refresh: true });
  await panel.request("provider.auth.subscribe", { instanceId });
  await waitFor(async () => state?.phase === "idle", "provider auth subscription");
  await apply([]);
  assert.ok(stop.signal.aborted);
  await assert.rejects(panel.request("getHostSettings"));
  await assert.rejects(panel.request("setHostSettings", { autoUpdateProviders: true }));
  await waitFor(async () => !(await sessions()).some(s => s.scopes.includes("providers:manage")), "management logout");

  step("web page");
  const webControl = async () => attachControl(srv.origin, await post("/v2/attach", phone.credentials().access),
    { web: true, sessionManage: 1 });
  const routes = await phone.routes(await phone.status(undefined, { sessionManage: 1 }));
  const tab = routes.find(r => r.service === "host"), admin = routes.find(r => r.service === "manage");
  assert.ok(tab?.web && admin?.web);
  const phoneControl = await webControl();
  cleanups.push(() => phoneControl.close());
  const page = await waitFor(() => open(tab, phoneControl), "the web grant's channel", 60_000);
  const navigation = await call(page, { request: 1, action: "navigation" });
  assert.equal(navigation.status, 200, JSON.stringify(navigation));
  assert.equal(navigation.value.environments[0].environmentId, environmentId);

  assert.notEqual((await call(page, { request: 2, action: "getHostSettings" })).status, 200);

  // A second tab with the same grant must not inherit or replay the first tab's sign-in window.
  step("owner session management");
  const otherControl = await webControl();
  cleanups.push(() => otherControl.close());
  const first = await waitFor(() => open(admin, phoneControl), "first management tab");
  const second = await waitFor(() => open(admin, otherControl), "second management tab");
  const ask = (ch, method, proof) => call(ch, { id: ++sequence, method, proof,
    input: method === "provider.auth.subscribe" ? { instanceId } : {} });
  const { challenge } = (await ask(first, "capabilities")).value;
  assert.ok(challenge && challenge !== (await ask(second, "capabilities")).value.challenge);
  assert.equal((await ask(first, "provider.auth.subscribe")).code, "passphrase");
  const proof = await phone.managementProof(admin, challenge);
  const { criticalUntil } = (await ask(first, "capabilities", proof)).value;
  assert.ok(criticalUntil > Date.now() && criticalUntil <= Date.now() + 30 * 60_000);
  assert.ok((await ask(first, "provider.auth.subscribe")).value);
  assert.ok((await ask(second, "capabilities", proof)).error);
  assert.equal((await ask(second, "provider.auth.subscribe")).code, "passphrase");
  first.close();
  assert.ok((await ask(second, "getHostSettings")).value);
  // Choosing how to dictate is an ordinary setting: no passphrase, and the key never comes back.
  const dictation = (method, input = {}) => call(second, { id: ++sequence, method: "dictation." + method, input });
  assert.equal((await dictation("setKey", { provider: "openai", key })).value, true);
  const speech = await dictation("choose", { engine: "openai" });
  assert.equal(speech.value.engine, "openai");
  assert.equal(speech.value.keys.openai, true);
  assert.ok(!JSON.stringify(speech).includes(key));
  assert.equal((await dictation("setKey", { provider: "openai", key: null })).value, true);
  assert.equal((await dictation("state")).value.engine, null);
  await post("revoke", ownerCredentials.access, { id: admin.id });
  await waitFor(async () => !second.active && !(await sessions()).some(s => s.scopes.includes("providers:manage")),
    "last management tab and engine session to close");
  assert.ok(page.active);

  step("Tet work");
  const guidance = Promise.withResolvers();
  const homeControl = await attachControl(srv.origin, await post("/v2/attach", home.credentials().access), {
    services: ["tet"],
    onoffer(route, offer, control) {
      if (route !== guide.id) return;
      control.open({ id: guide.id, host: home.id, device: operator.id, service: "guidance", side: "host",
        mode: "control", origin: srv.origin, secret: guide.secret, token: guide.hostToken },
      { Peer: null, onopen: guidance.resolve }, offer);
    },
  });
  cleanups.push(() => homeControl.close());
  const work = await waitFor(() => open(tools.device, homeControl), "the tools grant's channel", 60_000);
  const request = workClient(work);
  const greeting = await request("hello");
  assert.equal(greeting.environmentId, environmentId);
  assert.equal(greeting.result, 3);
  assert.deepEqual(await request("jobs", { space: "personal" }), []);
  if (own) {
    step("guidance");
    await Promise.race([guidance.promise, delay(30_000).then(() => { throw new Error("No guidance channel"); })]);
  } else {
    // A listener crash must not leave a usable management session behind when the same grant reconnects.
    step("restart with an open session grant");
    const restored = await grant(phone.id, "manage", { web: true });
    await post("grant", ownerCredentials.access, restored.route);
    const beforeCrash = await waitFor(() => open(restored.device, phoneControl), "management before restart");
    assert.ok((await ask(beforeCrash, "capabilities")).value.challenge);
    const previous = (await sessions()).find(s => s.scopes.includes("providers:manage")).sessionId;
    const exited = new Promise(resolve => listener.once("exit", resolve));
    listener.kill("SIGKILL");
    await exited;
    listen("owner");
    await waitFor(async () => !beforeCrash.active && !(await sessions()).some(s => s.sessionId === previous),
      "orphaned management session to retire");
    const reopened = await waitFor(() => open(restored.device, phoneControl), "management after restart");
    assert.equal((await ask(reopened, "provider.auth.subscribe")).code, "passphrase");
  }
  console.error("✓ listener end to end");
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}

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
    const purpose = `fleet/1/route/${id}/${operator.id}/${device}/${service}`;
    const route = { id, host: operator.id, device, service, hostAuth: digest(hostToken), deviceAuth: digest(token),
      deviceBox: opaque(96), hostBox: await seal(owner.id, ownerCredentials, { id: operator.id, publicKey: operatorCredentials.publicKey },
        purpose + "/host", { secret, token: hostToken, ...extra }) };
    return { route, device: { id, host: operator.id, device, service, side: "device", mode: "control", origin: srv.origin,
      secret, token, ...extra } };
  }
  const browser = await grant(owner.id, "host"), tools = await grant(home.id, "tools");
  const { id } = browser.route;
  await post("approve", ownerCredentials.access, { id: operator.id, trustOperator: true,
    routes: [browser.route, tools.route] });
  // A phone gets its own grant for the web client.
  const phone = await Connect.begin(srv.origin, "Phone");
  await post("identify", srv.token(), { id: phone.id });
  const tab = await grant(phone.id, "host", { web: true });
  await post("approve", ownerCredentials.access, { id: phone.id, routes: [tab.route] });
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
  await operator.status();
  writeFileSync(join(operatorHome, "userdata/secrets", own ? "connect.json" : "seszat.json"), JSON.stringify({
    hostOnly: true, ...(!own && { home: seszat }), environmentId, managerId: owner.id, credentials: operator.credentials(),
  }), { mode: 0o600 });

  step("listener");
  const listener = spawn(join(staged, "nostreka-ai"), ["listen", operatorHome, ...(own ? [] : ["--seszat"])],
    { cwd: base, env: { HOME: base, PATH: process.env.PATH }, stdio: ["ignore", "ignore", "inherit"] });
  cleanups.push(() => listener.kill());
  const control = await attachControl(srv.origin, await post("/v2/attach", ownerCredentials.access), {});
  cleanups.push(() => control.close());
  const replies = new Map();
  let closed;
  const open = (route = browser.device, via = control) => new Promise((resolve, reject) => {
    const channel = via.open(route, {
      Peer, onopen: () => resolve(channel),
      onclose: (code, reason) => {
        if (route === browser.device) closed = { code, reason };
        reject(new Error("closed " + code + " " + reason));
      },
    });
    channel.onmessage = message => replies.get(message.id ?? message.request)?.(message);
  });
  const call = (channel, message) => new Promise((resolve, reject) => {
    const key = message.id ?? message.request;
    const timer = setTimeout(() => reject(new Error("No reply to " + JSON.stringify(message))), 30_000);
    replies.set(key, reply => { clearTimeout(timer); resolve(reply); });
    channel.send(message).catch(reject);
  });
  const channel = await waitFor(() => open(), "the operator to accept a channel", 60_000);

  step("native browser proxy");
  const hello = await call(channel, { id: 1, hello: true });
  assert.equal(hello.host.environmentId, environmentId);
  assert.equal(hello.host.name, "Test host");
  assert.equal(hello.host.media, true);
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
  step("independent provider management");
  const ordinary = JSON.parse(session.body);
  assert.ok(!ordinary.scopes.some(s => s === "settings:write" || s === "providers:manage"));
  const manage = await grant(owner.id, "manage");
  await post("grant", ownerCredentials.access, manage.route);
  const settings = await waitFor(() => open(manage.device), "provider management");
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
  assert.ok(channel.active);
  assert.equal((await call(channel, { id: 14, fetch: { method: "GET", path: "/api/auth/session", headers: {} } })).status, 200);

  step("revocation");
  await post("revoke", ownerCredentials.access, { id });
  await waitFor(async () => closed, "the channel to close");
  assert.equal(closed.code, 4003);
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
  await assert.rejects(panel.request("listProviders"));
  await waitFor(async () => !(await sessions()).some(s => s.scopes.includes("providers:manage")), "management logout");

  step("web page");
  const phoneControl = await attachControl(srv.origin, await post("/v2/attach", phone.credentials().access), {});
  cleanups.push(() => phoneControl.close());
  const page = await waitFor(() => open(tab.device, phoneControl), "the web grant's channel", 60_000);
  const navigation = await call(page, { request: 1, action: "navigation" });
  assert.equal(navigation.status, 200, JSON.stringify(navigation));
  assert.equal(navigation.value.environments[0].environmentId, environmentId);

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
  }
  console.error("✓ listener end to end");
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}

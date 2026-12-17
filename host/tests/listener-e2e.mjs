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
    assert.ok(response.ok, action + " " + response.status);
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
  const id = opaque(), secret = opaque(), hostToken = opaque(), deviceToken = opaque();
  const purpose = `fleet/1/route/${id}/${operator.id}/${owner.id}/host`;
  const ownerCredentials = owner.credentials(), operatorCredentials = operator.credentials();
  await post("approve", ownerCredentials.access, { id: operator.id, trustOperator: true, routes: [{
    id, host: operator.id, device: owner.id, service: "host",
    hostAuth: digest(hostToken), deviceAuth: digest(deviceToken), deviceBox: opaque(96),
    hostBox: await seal(owner.id, ownerCredentials, { id: operator.id, publicKey: operatorCredentials.publicKey },
      purpose + "/host", { secret, token: hostToken }),
  }] });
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
  const open = () => new Promise((resolve, reject) => {
    const channel = control.open({ id, host: operator.id, device: owner.id, service: "host", side: "device",
      mode: "control", origin: srv.origin, secret, token: deviceToken }, {
      Peer, onopen: () => resolve(channel),
      onclose: (code, reason) => { closed = { code, reason }; reject(new Error("closed " + code + " " + reason)); },
    });
    channel.onmessage = message => replies.get(message.id)?.(message);
  });
  const call = (channel, message) => new Promise(resolve => {
    replies.set(message.id, resolve);
    void channel.send(message);
  });
  const channel = await waitFor(() => open(), "the operator to accept a channel", 60_000);

  step("native browser proxy");
  const hello = await call(channel, { id: 1, hello: true });
  assert.equal(hello.host.environmentId, environmentId);
  assert.equal(hello.host.name, "Test host");
  const session = await call(channel, { id: 2, fetch: { method: "GET", path: "/api/auth/session", headers: {} } });
  assert.equal(session.status, 200);
  assert.equal(JSON.parse(session.body).authenticated, true);
  assert.equal((await sessions()).length, 1);
  if (Peer) {
    step("WebRTC path");
    await waitFor(async () => channel.path === "direct", "the direct path", 30_000);
    const again = await call(channel, { id: 3, fetch: { method: "GET", path: "/api/auth/session", headers: {} } });
    assert.equal(again.status, 200);
    assert.equal(channel.path, "direct");
  }
  const { stdout: tree } = await run("ps", ["-o", "args=", "--ppid", String(listener.pid)]);
  assert.match(tree, /connect\/worker\.mjs/);
  assert.doesNotMatch(tree, /listener\.mjs/);

  step("revocation");
  await post("revoke", ownerCredentials.access, { id });
  await waitFor(async () => closed, "the channel to close");
  assert.equal(closed.code, 4003);
  await waitFor(async () => (await sessions()).length === 0, "the session to be revoked");
  console.error("✓ listener end to end");
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}

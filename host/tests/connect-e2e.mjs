// SPDX-License-Identifier: MPL-2.0
// Starts a real Connect server from a source checkout (its own test fixture),
// enrolls an owner and an operator with one host grant, prints the operator's
// side for the Rust test and runs the device side with shared/control.mjs.
// Usage: node connect-e2e.mjs <connect source directory> [werift directory]
import { createECDH, createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const { start } = await import(pathToFileURL(join(process.argv[2], "test/server.mjs")));
const { attachControl } = await import(new URL("../../shared/control.mjs", import.meta.url));
const Peer = process.argv[3]
  ? createRequire(join(process.argv[3], "package.json"))("werift").RTCPeerConnection
  : null;
const digest = value => createHash("sha256").update(value).digest("base64url");
const opaque = (size = 32) => randomBytes(size).toString("base64url");
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const b64 = bytes => Buffer.from(bytes).toString("base64");
const cleanups = [];
const srv = await start({ after: fn => cleanups.push(fn) });

async function post(action, token, body = {}) {
  const path = action.startsWith("/") ? action : `/v1/${action}`;
  const response = await fetch(srv.origin + path, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: srv.origin, Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  if (!response.ok) throw new Error(`${action} ${response.status}`);
  return response.status === 204 ? null : response.json();
}
async function linkDevice(options = {}) {
  const token = opaque(), publicKey = createECDH("prime256v1").generateKeys("base64url");
  const { id } = await post("link", token, { name: digest(publicKey).slice(0, 12), publicKey, ...options });
  await post("identify", srv.token(), { id });
  return { id, token };
}

const owner = await linkDevice();
await post("start", owner.token);
const operator = await linkDevice({ operator: true, services: ["host"] });
const id = opaque(), hostToken = opaque(), deviceToken = opaque(), secret = opaque();
await post("approve", owner.token, { id: operator.id, trustOperator: true, routes: [{
  id, host: operator.id, device: owner.id, service: "host",
  hostAuth: digest(hostToken), deviceAuth: digest(deviceToken), hostBox: opaque(96), deviceBox: opaque(96),
}] });
const route = { id, host: operator.id, device: owner.id, service: "host", secret, mode: "control", origin: srv.origin };
out({ op: "setup", origin: srv.origin, operatorToken: operator.token, route: { ...route, side: "host", token: hostToken } });

const control = await attachControl(srv.origin, await post("/v2/attach", owner.token), {});
const channel = control.open({ ...route, side: "device", token: deviceToken }, {
  Peer,
  onopen() { out({ op: "open" }); },
  onclose(code, reason) { out({ op: "closed", code, reason }); },
}, undefined);
channel.onmessage = value => out({ op: "message", value });
channel.onbinary = (id, bytes) => out({ op: "binary", id, bytes: b64(bytes) });

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.op === "send") channel.send(command.value).catch(() => out({ op: "failed" }));
  if (command.op === "sendBinary") {
    channel.sendBinary(command.id, new Uint8Array(Buffer.from(command.bytes, "base64"))).catch(() => out({ op: "failed" }));
  }
  if (command.op === "revoke") await post("revoke", owner.token, { id });
  if (command.op === "exit") break;
}
control.close();
for (const cleanup of cleanups.reverse()) await cleanup();
process.exit(0);

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";

const host = { name: "Test", environmentId: "one", url: "https://host.invalid", auth: { type: "bearer", token: "test" } };
const sample = { sampledAt: 1761000000000, cpuUtilization: 0, availableMemoryBytes: 0, totalMemoryBytes: 1024 };

// Neither host-only metadata nor an invalid reading should reach Fleet as a valid sample.
test("the load action projects only a valid measurement and preserves zero and unknown CPU", async () => {
  let reading, sent;
  const server = { active: true, async send(data) { sent = data; device.onmessage(data); } };
  const device = { active: true, async send(data) { server.onmessage(data); } };
  const client = { async rpc(method, args) {
    assert.equal(method, "server.getHostResources");
    assert.deepEqual(args, {});
    return reading;
  } };
  serveRemote(server, { host, client, current: () => true });
  const peer = await remote(device);
  const read = () => peer.host.hostLoad(AbortSignal.timeout(1000));
  reading = { ...sample, disks: ["/private"], cpuCount: 12, environmentId: "one" };
  assert.deepEqual(await read(), sample);
  assert.deepEqual(sent.sample, sample);
  reading = { ...sample, cpuUtilization: null };
  assert.deepEqual(await read(), reading);
  for (const fields of [{ sampledAt: -1 }, { sampledAt: 1.5 }, { cpuUtilization: 2 }, { cpuUtilization: "0" },
    { availableMemoryBytes: 1025 }, { totalMemoryBytes: 0 }]) {
    reading = { ...sample, ...fields };
    assert.equal(await read(), null);
    assert.equal(sent.sample, null);
  }
});

// A caller cannot select a different host, read without an authenticated client, or finish a read after revocation.
test("load is bound to the current authenticated host channel", async () => {
  let valid = true, calls = 0;
  const replies = [], pending = Promise.withResolvers();
  const client = { async rpc() { calls++; return pending.promise; } };
  const current = () => valid;
  const server = { active: true, async send(reply) { replies.push(reply); } };
  serveRemote(server, { host, client, current });
  server.onmessage({ id: 1, hostLoad: true, environmentId: "two" });
  server.active = false;
  server.onmessage({ id: 2, hostLoad: true });
  server.active = true;
  const contactNoClient = { ...server };
  serveRemote(contactNoClient, { tet: { request: async () => {} }, current });
  contactNoClient.onmessage({ id: 3, hostLoad: true });
  assert.equal(calls, 0);
  assert.deepEqual(replies, [1, 2, 3].map(id => ({ id, error: true })));
  const last = Promise.withResolvers();
  server.send = async reply => last.resolve(reply);
  server.onmessage({ id: 4, hostLoad: true });
  assert.equal(calls, 1);
  valid = false;
  pending.resolve(sample);
  assert.deepEqual(await last.promise, { id: 4, error: true });
});

// Catches regressions where hostLoad is blocked on unlocked tet/storage channels or leaks readings after revocation.
test("hostLoad succeeds on authenticated tet and storage channels and fails when revoked", async () => {
  let valid = true;
  const current = () => valid;

  // 1. Tet channel
  const tetServer = { active: true, async send(data) { tetDevice.onmessage(data); } };
  const tetDevice = { active: true, async send(data) { tetServer.onmessage(data); } };
  const rpcClient = { async rpc(method, args) {
    assert.equal(method, "server.getHostResources");
    assert.deepEqual(args, {});
    return sample;
  } };
  serveRemote(tetServer, { tet: { owner: "owner-1", homeEnvironmentId: "home-1", request: async () => {} }, client: rpcClient, current });
  const tetPeer = await remote(tetDevice);
  assert.deepEqual(await tetPeer.tet.hostLoad(AbortSignal.timeout(1000)), sample);
  valid = false;
  await assert.rejects(tetPeer.tet.hostLoad(AbortSignal.timeout(1000)));

  // 2. Storage channel
  valid = true;
  const storageServer = { active: true, async send(data) { storageDevice.onmessage(data); }, close() { this.active = false; } };
  const storageDevice = { active: true, async send(data) { storageServer.onmessage(data); }, close() { this.active = false; } };
  const fakeStore = { enabled: true, storageStatusSnapshot: () => ({ roots: [], limits: {} }) };
  serveStorage(storageServer, fakeStore, { hostId: "nas-1", name: "NAS", current, readHostLoad: async () => sample });
  const client = storageClient(storageDevice, { activityTimeoutMs: 500 });
  assert.deepEqual(await client.hostLoad(AbortSignal.timeout(1000)), sample);
  valid = false;
  storageServer.active = false;
  storageDevice.active = false;
  assert.equal(await client.hostLoad(AbortSignal.timeout(1000)), null);
});

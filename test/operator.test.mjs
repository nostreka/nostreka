// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { operator } from "../connect/directory.mjs";
import { attachControl } from "../shared/control.mjs";

const id = () => randomBytes(32).toString("base64url");

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "operator-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "connect.json");
  const origin = "https://connect.invalid", instance = id(), managerId = id(), accountId = id();
  const saved = { managerId, accountId, owner: "test", credentials: { origin, pinnedOrigin: origin, salt: origin, instance } };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  const self = { id: id(), operator: true, services: ["tet"], approvedBy: managerId };
  const host = { id: id() };
  const devices = [self, { id: managerId, manager: true }];
  const a = { id: id(), host: self.id, device: id(), side: "host", service: "tet", mode: "control" };
  const b = { ...a, id: id() };
  const c = { id: id(), device: self.id, host: host.id, side: "device", service: "tools", mode: "control" };
  const status = { status: "connected", fleet: 1, wire: 2, version: 1, accountId, instance, salt: origin };
  let socket;
  t.mock.property(globalThis, "WebSocket", class {
    readyState = 1;
    sent = [];
    send(data) { this.sent.push(JSON.parse(data)); }
    constructor(url) {
      if (!url.endsWith("/v2/control")) return;
      socket = this;
      const ready = { type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536 };
      queueMicrotask(() => {
        this.onopen();
        this.onmessage({ data: JSON.stringify(ready) });
      });
    }
    close() { this.readyState = 3; }
  });
  const client = {
    id: self.id, origin,
    attach: () => ({ wire: 2, ticket: id(), instance, relay: "wss://connect.invalid/v2/relay" }),
    routes(snapshot, pin) {
      assert.equal(pin, managerId);
      return snapshot.routes.filter(r => !r.pending);
    },
    retire: async () => { throw new Error("Lost retirement acknowledgement."); },
  };
  return { file, saved, self, host, devices, a, b, c, status, client, socket: () => socket };
}

// A rolled-back directory must not revive deleted, retired or blocked grants after a host restart.
test("an operator remembers withdrawals across restarts, including outbound tools", async t => {
  const { file, saved, self, host, devices, a, b, c, status, client, socket } = setup(t);
  const { managerId } = saved;
  async function restart(routes, peers = devices, change = false) {
    let version = 1, accepted, authorized;
    client.status = async (_signal, options) => {
      assert.equal(options.sessionManage, 1);
      return { ...status, version, devices: peers, routes };
    };
    const update = (list, _control, policy) => { accepted = list; authorized = policy?.authorized; };
    update.prune = () => {};
    const directory = operator(saved, client, update, {
      file, services: self.services, select: () => true, signal: new AbortController().signal,
    });
    try {
      await directory.tick();
      assert.equal(socket().sent[0].sessionManage, 1);
      if (change) {
        // Pairing another device must not interrupt any already verified channel.
        socket().onmessage({ data: JSON.stringify({ type: "changed", version: ++version, sequence: 1 }) });
        assert.deepEqual(accepted, routes);
        assert.ok(authorized());
        await directory.tick();
      }
      return accepted;
    } finally { directory.close(); }
  }
  assert.deepEqual(await restart([a, b, c], devices, true), [a, b, c]);
  await assert.rejects(restart([{ ...a, pending: true }, c], [...devices, { ...host, blocked: true }]),
    /Lost retirement acknowledgement/);
  const fresh = { ...a, id: id() };
  const edit = { ...a, id: id(), service: "guidance", tetRouteId: a.id };
  assert.deepEqual(await restart([edit, a, b, c, { ...c, id: id() }, fresh]), [fresh]);
});

// A combined Tet home must not keep dialing peers when its local engine has no bridge.
test("the operator advertises and opens peer routes only while the bridge is available", async t => {
  const { file, saved, self, devices, a, c, status, client, socket } = setup(t);
  delete saved.owner;
  writeFileSync(file, JSON.stringify(saved));
  self.services = ["host", "tet"];
  const routes = [a, { ...c, service: "peer" }];
  client.status = async () => ({ ...status, devices, routes });
  let ready = false, accepted;
  const update = list => { accepted = list; };
  update.prune = () => {};
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
    peerAvailable: () => ready,
  });
  t.after(() => directory.close());
  for (ready of [false, true, false]) {
    await directory.tick();
    assert.equal(socket().sent[0].peer, ready ? 1 : undefined);
    assert.deepEqual(accepted, ready ? routes : [a]);
  }
});

// Turning Browser off acts on the confirmed listing, so one that overtakes the control event must not reach it.
test("an operator confirms a listing only at the live control version", async t => {
  const { file, saved, self, devices, a, status, client, socket } = setup(t);
  const seen = [], confirmed = [];
  client.status = async () => ({ ...status, version: 2, devices, routes: [a] });
  const update = () => {};
  update.prune = () => {};
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
    reconcile: routes => { seen.push(routes); }, onStatus: (_status, id, routes) => { confirmed.push([id, routes]); },
  });
  t.after(() => directory.close());
  await directory.tick();
  assert.deepEqual([seen[0], confirmed], [[a], []]);
  socket().onmessage({ data: JSON.stringify({ type: "changed", version: 2, sequence: 1 }) });
  await directory.tick();
  assert.deepEqual(confirmed, [[self.id, [a]]]);
});

// Background opens must not renew an idle session, and repeated use must be throttled independently per channel.
test("a session reports foreground use once per hour on each live channel", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { client, a, socket } = setup(t);
  const control = await attachControl(client.origin, client.attach(), { web: true });
  t.after(() => control.close());
  const uses = () => socket().sent.filter(m => m.type === "use").map(m => m.channel);
  const receive = message => socket().onmessage({ data: JSON.stringify(message) });
  function open(channel, background) {
    const route = { ...a, id: id(), side: "device", origin: client.origin, secret: id(), session: true };
    const result = control.open(route, { Peer: null, background });
    const request = socket().sent.findLast(m => m.type === "open");
    assert.equal(request.background, background || undefined);
    result.recordUse();
    receive({ type: "pending", request: request.nonce, id: route.id, channel });
    receive({ type: "connected", id: route.id, channel, nonce: id() });
    return result;
  }
  const first = open(1, true), second = open(2, true), foreground = open(3, false);
  assert.deepEqual(uses(), []);
  first.recordUse();
  first.recordUse();
  foreground.recordUse();
  now = 3_599_999;
  first.recordUse();
  second.recordUse();
  assert.deepEqual(uses(), [1, 2]);
  now++;
  first.recordUse();
  second.recordUse();
  foreground.recordUse();
  first.close();
  now += 3_600_000;
  first.recordUse();
  assert.deepEqual(uses(), [1, 2, 1, 3]);
});

// A delayed reply must survive the next challenge, but cannot renew from receipt or move a lease backwards.
test("operator leases accept outstanding challenges by send time", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  t.mock.method(performance, "now", Date.now);
  const { client, a, socket } = setup(t);
  let channel;
  const control = await attachControl(client.origin, client.attach(), {
    onoffer(_, offer, source) {
      channel = source.open({ ...a, origin: client.origin, secret: id() }, { Peer: null }, offer);
    },
  });
  t.after(() => control.close());
  const receive = message => socket().onmessage({ data: JSON.stringify(message) });
  receive({ type: "open", id: a.id, channel: 1 });
  await Promise.resolve();
  receive({ type: "connected", id: a.id, channel: 1, nonce: id() });
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  const leases = socket().sent.filter(m => m.type === "lease");
  assert.equal(leases.length, 2);
  t.mock.timers.tick(200);
  receive(leases[0]);
  t.mock.timers.tick(4800);
  // Inspect the per-frame guard independently of the handshake timer.
  t.mock.timers.setTime(15500);
  assert.ok(channel.active);
  receive(socket().sent.filter(m => m.type === "lease")[2]);
  receive(leases[1]);
  t.mock.timers.setTime(29999);
  assert.ok(channel.active);
  t.mock.timers.setTime(30000);
  assert.equal(channel.active, false);
});

// An unavailable status endpoint must neither disconnect a valid route nor authorize a new one from stale state.
test("directory retries preserve only current leases and apply withdrawals immediately", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  t.mock.method(performance, "now", Date.now);
  const { file, saved, self, devices, a, status, client, socket } = setup(t);
  let policy, routes, failure, calls = 0, incoming = 0;
  client.status = async () => {
    calls++;
    if (failure) throw Object.assign(new Error(), { status: failure });
    return { ...status, devices, routes: [a] };
  };
  const update = (list, _, next) => { routes = list; policy = next; };
  update.prune = list => { routes = list; };
  update.incoming = () => { incoming++; };
  const directory = operator(saved, client, update, {
    file, services: self.services, select: () => true, signal: new AbortController().signal,
  });
  t.after(() => directory.close());
  await directory.tick();
  const initial = socket();
  failure = 503;
  t.mock.timers.tick(6000);
  await directory.tick();
  assert.equal(calls, 2);
  assert.ok(policy.authorized());
  assert.deepEqual(routes, [a]);
  initial.onmessage({ data: JSON.stringify({ type: "open", id: a.id, channel: 1 }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(incoming, 0);
  failure = null;
  t.mock.timers.tick(1500);
  await directory.tick();
  assert.equal(calls, 3);
  assert.equal(socket(), initial);
  initial.onmessage({ data: JSON.stringify({ type: "open", id: a.id, channel: 2 }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(incoming, 1);
  failure = 503;
  t.mock.timers.tick(8000);
  await directory.tick();
  assert.ok(policy.authorized());
  t.mock.timers.tick(7000);
  assert.equal(policy.authorized(), false);
  await assert.rejects(directory.tick(), { status: 503 });
  assert.deepEqual(routes, []);
  failure = null;
  t.mock.timers.tick(2000);
  await directory.tick();
  socket().onclose({ code: 4000 });
  assert.deepEqual(routes, []);
  await directory.tick();
  failure = 403;
  t.mock.timers.tick(6000);
  await assert.rejects(directory.tick(), { status: 403 });
  assert.deepEqual(routes, []);
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { operator } from "../connect/directory.mjs";

const id = () => randomBytes(32).toString("base64url");

// A rolled-back directory must not revive deleted, retired or blocked grants after a host restart.
test("an operator remembers withdrawals across restarts, including outbound tools", async t => {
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
    constructor() {
      socket = this;
      const ready = { type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536 };
      queueMicrotask(() => this.onmessage({ data: JSON.stringify(ready) }));
    }
    close() {}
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
  async function restart(routes, peers = devices, change = false) {
    let version = 1, accepted, authorized;
    client.status = async () => ({ ...status, version, devices: peers, routes });
    const update = (list, _control, policy) => { accepted = list; authorized = policy?.authorized; };
    update.prune = () => {};
    const directory = operator(saved, client, update, {
      file, services: self.services, select: () => true, signal: new AbortController().signal,
    });
    try {
      await directory.tick();
      if (change) {
        // Pairing another device must not interrupt any already verified channel.
        socket.onmessage({ data: JSON.stringify({ type: "changed", version: ++version, sequence: 1 }) });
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

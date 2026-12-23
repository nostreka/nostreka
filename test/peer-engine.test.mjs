// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { peerHost, peerOwner } from "../build/seszat/connect/peer-engine.mjs";

// Neither side of a link may accept an admitted non-owner or an owner mapped to another account.
test("the pinned account must map to the current owner on a shared engine", () => {
  const saved = { environmentId: "local", accountId: "account", person: { accountId: "account", subject: "owner" } };
  const roster = { environmentId: "local", environmentOwnerSubject: "owner", people: [{ subject: "owner" }, { subject: "guest" }] };
  assert.equal(peerOwner(saved, roster), true);
  assert.equal(peerOwner({ ...saved, accountId: "other" }, roster), false);
  assert.equal(peerOwner({ ...saved, person: undefined }, roster), false);
  assert.equal(peerOwner(saved, { ...roster, environmentOwnerSubject: "guest" }), false);
  assert.equal(peerOwner(saved, { ...roster, people: [] }), false);
});

// A failed revocation must neither prevent startup nor forget work from older session generations.
test("restart finishes recorded peer withdrawals and leaves disconnected grants alone", async t => {
  const home = mkdtempSync(join(tmpdir(), "peer-recovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "operator/userdata/secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "seszat.json");
  using history = new DatabaseSync(file + ".fleet.sqlite");
  history.exec("CREATE TABLE routes (id, operator, retired); CREATE TABLE blocked (id);" +
    "INSERT INTO routes VALUES ('inbound','here',1), ('outbound','here',0)");
  using store = new DatabaseSync(file + ".peers.sqlite");
  store.exec("CREATE TABLE peers (id TEXT PRIMARY KEY, grant_json TEXT NOT NULL)");
  function record(id, value) {
    store.prepare("INSERT INTO peers VALUES (?,?)").run(id, JSON.stringify({ id, managerId: "owner", ...value }));
  }
  record("inbound", { side: "host", host: "here", device: "there", sessions: ["previous", "current"] });
  record("outbound", { side: "device", host: "there", device: "here", link: { environmentId: "remote" } });
  const calls = [];
  const api = { async revoke(id) {
    calls.push(id);
    if (calls.length === 1) throw new Error("unavailable");
  } };
  const host = () => peerHost(home, "http://127.0.0.1:1", file);
  const stop = await host().peerSessions(api);
  stop();
  assert.deepEqual(calls, ["previous"]);
  assert.equal(store.prepare("SELECT count(*) AS n FROM peers").get().n, 2);
  const next = host();
  t.after(await next.peerSessions(api));
  assert.deepEqual(calls, ["previous", "previous", "current"]);
  assert.deepEqual(next.peerLinks(), [{ environmentId: "remote", fetch: undefined }]);
  assert.equal(store.prepare("SELECT count(*) AS n FROM peers").get().n, 1);
});

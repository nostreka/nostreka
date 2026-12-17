// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

// A restart or a late OS lock must not let a data request escape while host discovery continues.
test("a protected profile keeps directory access but stops sidebar transfers", async t => {
  const origin = "https://connect.example.org";
  let locked = false;
  const checkSidebar = () => {
    if (locked) throw Object.assign(new Error("Sync paused"), { status: 423 });
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/link")) {
      const { publicKey } = JSON.parse(options.body);
      return Response.json({ id: createHash("sha256").update(publicKey).digest("base64url"), expires: Date.now() + 60000 });
    }
    assert.equal(url, origin + "/v1/status");
    return Response.json({ status: "first", fleet: 1, wire: 2, salt: origin, instance: "test", sync: { format: 2 } });
  });
  const client = await Connect.begin(origin, "Browser", undefined, { checkSidebar });
  const pending = client.start({});
  locked = true;
  await assert.rejects(pending, { status: 423 });
  const restored = await Connect.restore(client.credentials(), { checkSidebar });
  assert.equal((await restored.status()).status, "first");
  await assert.rejects(restored.read(0), { status: 423 });
});

// A directory that controls all responses must not substitute a recipient, scope, host or issuer.
test("only the chosen local key can receive a Fleet grant for the verified host", async t => {
  const origin = "https://connect.example.org";
  const info = { fleet: 1, wire: 2, salt: origin, instance: "test" };
  const devices = [];
  let box, route;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    const auth = options.headers.Authorization;
    const here = devices.find(d => d.auth === auth);
    switch (new URL(url).pathname) {
      case "/v1/link": {
        const { publicKey, operator, services } = body;
        const id = createHash("sha256").update(publicKey).digest("base64url");
        devices.push({ auth, id, publicKey, operator, services, manager: !devices.length,
          pending: devices.length > 0, sidebar: false, approvedBy: devices[0]?.id });
        return Response.json({ id, expires: Date.now() + 60000 });
      }
      case "/v1/status":
        return Response.json({ ...info, status: here.pending ? "pending" : "connected",
          manager: here.manager, devices: devices.map(({ auth, ...d }) => d) });
      case "/v1/vault":
        if (!body.box) return Response.json({ box });
        box = body.box;
        break;
      case "/v1/approve":
        devices.find(d => d.id === body.id).pending = false;
        route = body.routes?.[0];
        break;
      default: assert.fail("Unexpected directory request");
    }
    return new Response(null, { status: 204 });
  });
  const first = await Connect.begin(origin, "Owner");
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await Connect.begin(origin, "Host", undefined, { operator: true, services: ["host", "tet"] });
  await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  await owner.createFleetVault(phrase, [{ id: host.id, name: "One", services: ["host"] }]);
  const tab = await Connect.begin(origin, "Tab");
  const other = await Connect.begin(origin, "Other");
  const allow = (recipient, service) => tab.allowFleet({ recipient, temporary: true,
    services: [{ host: host.id, service, allowTools: true }] });
  await assert.rejects(allow(tab.id, "host"));
  await assert.rejects(tab.unlockFleet(phrase + "!"));
  await tab.unlockFleet(phrase);
  await assert.rejects(allow(other.id, "host"));
  await assert.rejects(allow(tab.id, "tet"));
  assert.equal(route, undefined);
  const status = await allow(tab.id, "host");
  const base = { ...route, issuer: owner.id, sender: owner.credentials().publicKey, mode: "control" };
  const offered = { ...base, box: route.deviceBox };
  const [accepted] = await tab.routes({ ...status, routes: [offered] });
  const directory = await host.status();
  const open = changes => host.routes({ ...directory, routes: [{ ...base, box: route.hostBox, ...changes }] }, owner.id);
  const [served] = await open({});
  assert.ok(served.secret === accepted.secret && served.expires === accepted.expires && served.expires > Date.now());
  await assert.rejects(open({ device: other.id }));
  await assert.rejects(open({ service: "tet" }));
  await assert.rejects(open({ sender: other.credentials().publicKey, issuer: other.id }));
  await assert.rejects(tab.routes({ ...status, routes: [{ ...offered, host: other.id }] }));
  tab.lock();
  assert.deepEqual(await tab.routes({ ...status, routes: [offered] }), []);

  // Reopening a remembered browser must restore only its chosen routes, never the owner's authority.
  await other.unlockFleet(phrase);
  const state = await other.allowFleet({ recipient: other.id, web: true, services: [{ host: host.id, service: "host" }] });
  const profile = other.webProfile();
  other.lock();
  const reopened = await Connect.restore(profile.credentials);
  await reopened.resumeWeb(profile.hosts);
  const grant = { ...route, box: route.deviceBox, issuer: owner.id, sender: owner.credentials().publicKey, mode: "control" };
  const [restored] = await reopened.routes({ ...state, routes: [grant] });
  assert.ok(restored.web && restored.device === other.id && restored.expires === undefined);
  await assert.rejects(reopened.allowFleet({ recipient: other.id, sidebar: true }), { status: 403 });
  await assert.rejects(reopened.routes({ ...state, routes: [{ ...grant, service: "tet" }] }), { status: 403 });
});

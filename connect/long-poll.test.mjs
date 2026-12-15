// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { grants } from "./pair.mjs";

const opaque = (n = 32) => randomBytes(n).toString("base64url");

// Catches regressions where operator status long-poll drops version/wait, fails on 204, or breaks route/webSecret caching.
test("status long-poll passes version/wait, handles 204 and caches unchanged web/route secrets", async t => {
  const seen = [];
  let version = "boot.1";
  let webSessions = [];
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const privateKey = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64url");
  const deviceId = createHash("sha256").update(publicKey).digest("base64url");

  const mgrPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const mgrPub = Buffer.from(await crypto.subtle.exportKey("raw", mgrPair.publicKey)).toString("base64url");
  const mgrPriv = Buffer.from(await crypto.subtle.exportKey("pkcs8", mgrPair.privateKey)).toString("base64url");
  const mgrId = createHash("sha256").update(mgrPub).digest("base64url");

  const tabPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const tabPub = Buffer.from(await crypto.subtle.exportKey("raw", tabPair.publicKey)).toString("base64url");
  const tabId = createHash("sha256").update(tabPub).digest("base64url");

  let routeRow;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seen.push(body);
    if (body.wait && body.version === version) {
      res.writeHead(204);
      return res.end();
    }
    const payload = JSON.stringify({
      status: "connected",
      manager: false,
      accountId: opaque(),
      version,
      devices: [
        { id: mgrId, publicKey: mgrPub, name: "Mgr", pending: false, sidebar: false, manager: true, operator: false, approvedBy: null, webOrigin: null, services: [], web: false },
        { id: deviceId, publicKey, name: "Host", pending: false, sidebar: false, manager: false, operator: true, approvedBy: mgrId, webOrigin: null, services: ["host"], web: false },
      ],
      grants: [],
      routes: [routeRow],
      webSessions,
      recovery: false,
    });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  const mgr = await Connect.restore({ origin, name: "Mgr", publicKey: mgrPub, privateKey: mgrPriv, access: opaque() });
  const op = await Connect.restore({ origin, name: "Host", publicKey, privateKey, access: opaque() });
  const sourceId = opaque();
  // Wrap hostBox using manager's wrap-compatible ECDH format via a mock route helper? Let's use web grant box directly via Connect.approve-equivalent?
  // Simpler: construct a valid route box using Connect's own wrap-compatible key derivation.
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pair.publicKey }, mgrPair.privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const wrapKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(origin), info: new TextEncoder().encode(`nostreka/connect/1/${mgrId}/${deviceId}`) },
    hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const iv = randomBytes(12);
  const purpose = `route/${sourceId}/${deviceId}/${opaque()}/host/host`;
  const [rDevice] = purpose.split("/").slice(3, 4);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) },
    wrapKey, new TextEncoder().encode(JSON.stringify({ secret: opaque(), token: opaque(), web: true })),
  );
  const hostBox = Buffer.concat([iv, Buffer.from(ct)]).toString("base64url");
  routeRow = { id: sourceId, host: deviceId, device: rDevice, service: "host", issuer: mgrId, sender: mgrPub, pending: false, box: hostBox };

  const saved = { managerId: mgrId, credentials: op.credentials() };
  const webCache = new Map();

  // 1. Initial grants() call returns version and empty web sessions.
  const first = await grants(saved, op, undefined, { webCache });
  assert.equal(first.version, "boot.1");
  assert.deepEqual(first.list, []);
  assert.deepEqual(seen[0], {});

  // 2. Second grants() call passes version + wait:true and receives null on 204.
  const unchanged = await grants(saved, op, undefined, { version: first.version, webCache });
  assert.equal(unchanged, null);
  assert.deepEqual(seen[1], { version: "boot.1", wait: true });

  // 3. Version bumps with a new webSession; secret is derived and cached for subsequent updates.
  const sessionRouteId = opaque();
  version = "boot.2";
  webSessions = [{ id: sessionRouteId, source: sourceId, service: "host", publicKey: tabPub, device: tabId, token: opaque(), expires: Date.now() + 60_000 }];
  const second = await grants(saved, op, undefined, { version: first.version, webCache });
  assert.equal(second.version, "boot.2");
  assert.equal(second.list.length, 1);
  assert.equal(second.list[0].id, sessionRouteId);
  assert.ok(webCache.has(sessionRouteId));

  version = "boot.3";
  const third = await grants(saved, op, undefined, { version: second.version, webCache });
  assert.equal(third.list[0].secret, second.list[0].secret);
});

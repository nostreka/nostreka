// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

const opaque = (n = 32) => randomBytes(n).toString("base64url");

// Catches regressions in client-side gzip+4KiB-padded sidebar encryption, binary read/write wire format, and 415 JSON fallback.
test("sidebar write/read uses compressed 4 KiB-padded binary format and falls back to JSON on 415", async t => {
  let stored = null, revision = 0, keyBox = null, keySender = null;
  let rejectBinary = false;
  let lastWriteContentType = null, lastWriteBytes = 0;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const path = req.url;

    if (path === "/v1/link") {
      const body = JSON.parse(raw.toString("utf8"));
      keySender = body.publicKey;
      const id = (await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.publicKey)));
      const b64 = Buffer.from(id).toString("base64url");
      const out = JSON.stringify({ id: b64, expires: Date.now() + 60_000 });
      res.writeHead(201, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
      return res.end(out);
    }
    if (path === "/v1/start") {
      const body = JSON.parse(raw.toString("utf8"));
      keyBox = body.key;
      stored = Buffer.from(body.box, "base64url");
      revision = 1;
      res.writeHead(204);
      return res.end();
    }
    if (path === "/v1/status") {
      const id = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keySender))).toString("base64url");
      const out = JSON.stringify({
        status: "connected", manager: true, epoch: 1, revision, key: { box: keyBox, sender: keySender },
        devices: [{ id, publicKey: keySender, name: "Laptop", pending: false, sidebar: true, manager: true, operator: false, approvedBy: null, webOrigin: null, services: [], web: false }],
        grants: [], routes: [], recovery: false,
      });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
      return res.end(out);
    }
    if (path === "/v1/write") {
      lastWriteContentType = req.headers["content-type"];
      if (lastWriteContentType === "application/octet-stream") {
        if (rejectBinary) { res.writeHead(415); return res.end(); }
        assert.equal(Number(req.headers["x-connect-revision"]), revision);
        stored = raw;
        lastWriteBytes = raw.length;
        revision++;
        res.writeHead(204);
        return res.end();
      }
      const body = JSON.parse(raw.toString("utf8"));
      assert.equal(body.revision, revision);
      stored = Buffer.from(body.box, "base64url");
      lastWriteBytes = stored.length;
      revision++;
      res.writeHead(204);
      return res.end();
    }
    if (path === "/v1/read") {
      const body = JSON.parse(raw.toString("utf8"));
      if (body.revision === revision) { res.writeHead(204); return res.end(); }
      if (req.headers.accept?.includes("application/octet-stream") && !rejectBinary) {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": stored.length,
          "X-Connect-Revision": String(revision),
          "X-Connect-Epoch": "1",
          "X-Connect-Key-Sender": keySender,
          "X-Connect-Key-Box": keyBox,
        });
        return res.end(stored);
      }
      const out = JSON.stringify({ revision, epoch: 1, box: stored.toString("base64url"), key: { sender: keySender, box: keyBox } });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
      return res.end(out);
    }
    res.writeHead(404); res.end();
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  const client = await Connect.begin(origin, "Laptop");
  await client.start({ layout: { tabs: [] } });

  // 1. Large repetitive sidebar state (~200 KB JSON) compresses to a single 4 KiB padded bucket (+28 B IV/GCM tag) over binary wire.
  const tabs = Array.from({ length: 1500 }, (_, i) => ({ id: "tab-" + i, url: "https://example.org/workspace/thread/" + i, title: "Conversation " + i }));
  const state = { devices: { [client.id]: "Laptop" }, items: { layout: { tabs } } };
  const rawJsonLen = JSON.stringify(state).length;
  await client.write(1, state);
  assert.equal(lastWriteContentType, "application/octet-stream");
  assert.ok(lastWriteBytes < rawJsonLen / 5, `expected >5x compression, got ${lastWriteBytes} vs ${rawJsonLen}`);
  assert.equal((lastWriteBytes - 28) % 4096, 0, "plaintext inside AES-GCM must be padded to 4 KiB bucket");

  const loaded = await client.read(0);
  assert.equal(loaded.revision, 2);
  assert.deepEqual(loaded.state, state);

  // 2. Fallback to legacy JSON when server returns 415 on octet-stream.
  rejectBinary = true;
  await client.write(2, state);
  assert.equal(lastWriteContentType, "application/json");
  const loadedJson = await client.read(0);
  assert.equal(loadedJson.revision, 3);
  assert.deepEqual(loadedJson.state, state);
});

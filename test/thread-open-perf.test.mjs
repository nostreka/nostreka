// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { existingSessions } from "../build/seszat/connect/existing.mjs";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

const random = () => randomBytes(32).toString("base64url");

// Active grants must reuse their cached Seszat session across channel parks and revoke by sessionId on removal.
test("existingSessions reuses active grant sessions, revokes by sessionId, and falls back after a crash", async () => {
  using db = new DatabaseSync(":memory:");
  const saved = { home: "/tmp/nonexistent-seszat-home" };
  const route = { id: "route-1", service: "host", device: "dev-1" };
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const attached = [], revokedIds = [], revokedTags = [];
  const store = existingSessions(db, saved, {
    async attach(_saved, tag) {
      attached.push(tag);
      return {
        name: "Host", environmentId: "env-1", url: "http://127.0.0.1:3773", local: true,
        auth: { type: "bearer", token: "tok-" + tag }, sessionId: "sess-" + tag,
        person: { subject: "alice", expiresAt },
      };
    },
    async revokeById({ sessionId }) { revokedIds.push(sessionId); },
    async revokeTag({ tag }) { revokedTags.push(tag); },
  });
  await store.reconcile([route]);
  const first = await store.acquire(route, () => true);
  const second = await store.acquire(route, () => true);
  assert.equal(attached.length, 1);
  assert.equal(first.auth.token, second.auth.token);
  assert.equal(first.sessionId, undefined);
  await store.reconcile([]);
  assert.deepEqual(revokedIds, ["sess-" + attached[0]]);
  assert.deepEqual(revokedTags, []);

  // Simulate a crashed previous operator leaving an orphaned session tag in SQLite.
  db.prepare("INSERT INTO sessions VALUES (?,?)").run("deadbeef".repeat(4), "route-orphan");
  await store.reconcile([]);
  assert.deepEqual(revokedTags, ["deadbeef".repeat(4)]);
});

// Large orchestration HTTP responses must compress over remote.mjs without compressing auth endpoints or breaking legacy peers.
test("remote.mjs gzips large orchestration payloads when negotiated and keeps auth uncompressed", async t => {
  const largePayload = JSON.stringify({ threads: Array.from({ length: 80 }, (_, i) => ({ id: "t-" + i, title: "Thread " + i, preview: "Repeated content ".repeat(8) })) });
  const authPayload = JSON.stringify({ authenticated: true, padding: "x".repeat(3000) });
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname } = new URL(url);
    if (pathname === "/api/orchestration/shell") {
      return new Response(largePayload, { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(authPayload, { status: 200, headers: { "content-type": "application/json" } });
  });
  const host = { name: "Test", environmentId: "env-1", url: "https://host.invalid", auth: { type: "bearer", token: random() } };
  const sent = [];
  const server = { active: true, async send(data) { sent.push(data); device.onmessage(data); } };
  const device = { active: true, async send(data) { server.onmessage(data); } };
  serveRemote(server, { host, current: () => true });
  const peer = await remote(device);

  const shellRes = await peer.host.fetch("https://remote.invalid/api/orchestration/shell");
  assert.equal(await shellRes.text(), largePayload);
  const shellWire = sent.find(m => m.bodyGzip !== undefined);
  assert.ok(shellWire && shellWire.body === undefined);
  assert.ok(shellWire.bodyGzip.length < largePayload.length / 4);

  // The hello already carries the first answer. A later request asks the host again.
  assert.ok(sent[0].first.every(answer => answer.bodyGzip === undefined) && sent[0].first.some(answer => answer.body === authPayload));
  for (let i = 0; i < 2; i++) {
    const authRes = await peer.host.fetch("https://remote.invalid/api/auth/session");
    assert.equal(await authRes.text(), authPayload);
  }
  assert.ok(sent.some(m => m.body === authPayload && m.bodyGzip === undefined));

  // A peer that sends { hello: true } without gzip must still receive uncompressed body.
  const legacySent = [];
  const legacyServer = { active: true, async send(data) { legacySent.push(data); } };
  serveRemote(legacyServer, { host, current: () => true });
  legacyServer.onmessage({ id: 1, hello: true });
  legacyServer.onmessage({ id: 2, fetch: { method: "GET", path: "/api/orchestration/shell", headers: {} } });
  await new Promise(resolve => setTimeout(resolve, 20));
  const legacyShell = legacySent.find(m => m.id === 2);
  assert.equal(legacyShell.body, largePayload);
  assert.equal(legacyShell.bodyGzip, undefined);
});

// Pre-warmed threads must hand off their live stream to open() without blocking on an unready Tet catalog, and abort on disconnect.
test("workspace warm hands off live thread data to open and drops on host disconnect", async () => {
  const host = {
    environmentId: "env-1", name: "Hephaistos", ready: true, denied: false, generation: 1,
    threads: new Map([["t-1", { id: "t-1", title: "Alpha" }]]), projects: [],
    config: { environment: { capabilities: {} }, providers: [], settings: {} },
  };
  const hosts = new Map([[host.environmentId, host]]);
  const events = [];
  let follows = 0, stopped = 0, pushData;
  const app = workspace({
    hosts,
    emit: (type, data) => events.push({ type, data }),
    followThread(_host, threadId, _focus, update) {
      follows++;
      pushData = update;
      return { threadId, stop() { stopped++; }, focus() {}, promptSuggestion() {}, projection() {} };
    },
  });
  // Attach a slow Tet home whose catalog never resolves during open(); direct thread open must not wait for it.
  app.setHome({ owner: "owner", homeEnvironmentId: "home-1", remote: true, request: () => new Promise(() => {}) });

  assert.equal(app.warm({ environmentId: "env-1", threadId: "t-1" }), true);
  assert.equal(follows, 1);
  pushData({ title: "Alpha", modelSelection: { model: "gpt-5" }, messages: [{ id: "m-1", role: "assistant", text: "Hello", files: [] }], requests: [] });

  const initial = await app.open({ id: "v-1", environmentId: "env-1", threadId: "t-1" });
  assert.equal(follows, 1);
  assert.equal(initial.loading, false);
  assert.equal(initial.messages.length, 1);
  assert.equal(initial.messages[0].text, "Hello");

  // Subsequent live updates flow through the adopted stream.
  pushData({ messages: [{ id: "m-1", role: "assistant", text: "Hello", files: [] }, { id: "m-2", role: "assistant", text: "World", files: [] }] });
  assert.equal(events.at(-1).data.update.state.messages.length, 2);

  // A warmed thread whose host disconnects must stop its subscription immediately.
  assert.equal(app.warm({ environmentId: "env-1", threadId: "t-2" }), true);
  assert.equal(follows, 2);
  host.ready = false;
  app.changed(host);
  assert.equal(stopped, 2);
  app.dispose();
});

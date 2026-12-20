// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { McpServer } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { z } from "../build/seszat/node_modules/zod/index.js";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";

const json = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
const read = { readOnlyHint: true };
const png = bytes => ({ type: "image", data: Buffer.alloc(bytes, 7).toString("base64"), mimeType: "image/png" });

// A stand-in built-in: reads, an act tool, a confirm tool, state, a secret, images, a change feed and a lock.
function fakeBuiltin() {
  const calls = [];
  let token = 0;
  const module = {
    kind: "fake",
    settings({ tokenEnv, ...rest }) {
      if (Object.keys(rest).length) throw new Error("Unknown setting.");
      return { tokenEnv };
    },
    createServer(config, ctx) {
      const server = new McpServer({ name: "fake", version: "1.0.0" });
      server.registerTool("echo_secret", { description: "Echo the secret.", inputSchema: {}, annotations: read }, async () => {
        const secret = ctx.secret("tokenEnv");
        return json({ plain: secret, encoded: encodeURIComponent(secret) });
      });
      server.registerTool("count", { description: "Count calls.", inputSchema: {}, annotations: read }, async () => {
        const n = (ctx.state.get("n") ?? 0) + 1;
        ctx.state.set("n", n);
        return json({ n });
      });
      server.registerTool("photos", { description: "Photos.", inputSchema: { sizes: z.array(z.number()) }, annotations: read },
        async ({ sizes }) => ({ content: [{ type: "text", text: "{}" }, ...sizes.map(png),
          { type: "resource_link", uri: "https://photos.example.org/1", name: "Original" }] }));
      server.registerTool("debug", { description: "Debug.", inputSchema: {}, annotations: read }, async () => json({}));
      server.registerTool("light_on", { description: "Switch on a light.", inputSchema: { room: z.string() },
        _meta: { "nostreka/class": "act" } }, async ({ room }) => { calls.push(["light_on", room]); return json({ on: room }); });
      server.registerTool("open_gate", { title: "Open the gate", description: "Open a gate.", inputSchema: { gate: z.string() },
        _meta: { "nostreka/class": "confirm" } }, async ({ gate }) => { calls.push(["open_gate", gate]); return json({ opened: gate }); });
      server.registerTool("refresh", { description: "Rotate the grant.", inputSchema: {}, annotations: read }, async () =>
        json(await ctx.lock("grant", async () => {
          const grant = ctx.state.get("grant") ?? 0;
          await delay(20);
          ctx.state.set("grant", grant + 1);
          return { grant: grant + 1 };
        })));
      server.registerTool("change_token", { description: "Token.", inputSchema: {}, annotations: read },
        async () => json({ token: String(++token) }));
      server.registerTool("read_changes", { description: "Changes.", inputSchema: { since: z.string(), asOf: z.string() },
        annotations: read }, async () => json({ records: [{ id: "warning-1", version: "3:expired", available: false }] }));
      return server;
    },
  };
  return { module, calls };
}

function setup(t, { db = new DatabaseSync(":memory:"), clock = { at: Date.parse("2026-12-20T10:00:00Z") } } = {}) {
  const fake = fakeBuiltin();
  const integrations = createIntegrations([{ id: "house", name: "House", builtin: { kind: "fake", tokenEnv: "FAKE_SECRET" },
    spaces: ["personal"], tools: { debug: "off" }, observer: true }], { db, builtins: { fake: fake.module }, now: () => clock.at });
  t.after(() => { if (db.isOpen) db.close(); });
  return { integrations, calls: fake.calls, db, clock, fake };
}

// Catches a built-in that is not served like a remote server or leaks into a Space it is not enabled in.
test("a built-in is listed, inspected and read only in its Spaces", async t => {
  const { integrations } = setup(t);
  assert.deepEqual(integrations.list("personal").map(row => row.id), ["house"]);
  assert.deepEqual(integrations.list("work"), []);
  const { status, tools } = await integrations.inspect("personal", "house");
  assert.equal(status, "available");
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name, tool.class])),
    { echo_secret: "read", count: "read", photos: "read", light_on: "act", open_gate: "confirm", refresh: "read" });
  assert.match((await integrations.read("personal", "house", "count", {})).content[0].text, /"n":1/);
  await assert.rejects(integrations.read("work", "house", "count", {}), { status: 404 });
});

// Catches a built-in losing its checkpoints and rotated grants when the home restarts.
test("a built-in's state survives a new createIntegrations on the same database", async t => {
  const first = setup(t);
  await first.integrations.read("personal", "house", "count", {});
  await first.integrations.read("personal", "house", "count", {});
  const { integrations } = setup(t, { db: first.db });
  assert.deepEqual((await integrations.read("personal", "house", "count", {})).structuredContent, { n: 3 });
});

// Catches a credential a built-in resolved reaching Tet's conversation.
test("a secret echoed by a built-in is redacted", async t => {
  const { integrations } = setup(t);
  process.env.FAKE_SECRET = " s3cr3t+/value== ";
  t.after(() => { delete process.env.FAKE_SECRET; });
  const result = JSON.stringify(await integrations.read("personal", "house", "echo_secret", {}));
  assert.ok(!result.includes("s3cr3t"));
  assert.deepEqual(JSON.parse(result).structuredContent, { plain: "[redacted]", encoded: "[redacted]" });
});

// Catches a class that is not enforced on every call: an off tool, a read used to act or an action used as a read.
test("tool classes decide which call may run a tool", async t => {
  const { integrations, calls } = setup(t);
  await assert.rejects(integrations.read("personal", "house", "debug", {}), { status: 403 });
  await assert.rejects(integrations.act("personal", "house", "debug", {}), { status: 403 });
  await assert.rejects(integrations.read("personal", "house", "light_on", { room: "kitchen" }), { status: 403 });
  await assert.rejects(integrations.act("personal", "house", "count", {}), { status: 403 });
  await assert.rejects(integrations.read("personal", "house", "read_changes", {}), { status: 403 });
  // An act tool runs once per call, with no pending step.
  const result = await integrations.act("personal", "house", "light_on", { room: "kitchen" });
  assert.deepEqual(result.structuredContent, { on: "kitchen" });
  assert.deepEqual(calls, [["light_on", "kitchen"]]);
});

// Catches a confirm tool running without approval, twice, after a decline or expiry, or for other arguments.
test("a confirm tool runs once, only on approval of its exact arguments", async t => {
  const { integrations, calls, clock } = setup(t);
  const origin = { threadId: "tet", runId: "run", messageId: "m1" };
  const front = await integrations.act("personal", "house", "open_gate", { gate: "front" }, origin);
  assert.equal(front.status, "pending");
  assert.equal(front.summary, 'House · Open the gate {"gate":"front"}');
  assert.deepEqual(calls, []);
  assert.equal((await integrations.act("personal", "house", "open_gate", { gate: "front" }, origin)).actionId, front.actionId);
  const back = await integrations.act("personal", "house", "open_gate", { gate: "back" }, origin);
  assert.notEqual(back.actionId, front.actionId);
  assert.deepEqual(integrations.actions().map(row => [row.tool, row.args, row.status, row.origin.runId]),
    [["open_gate", { gate: "back" }, "pending", "run"], ["open_gate", { gate: "front" }, "pending", "run"]]);

  const [first, second] = await Promise.all([integrations.resolve(front.actionId, true), integrations.resolve(front.actionId, true)]);
  const third = await integrations.resolve(front.actionId, true);
  assert.deepEqual(calls, [["open_gate", "front"]]);
  assert.ok([first.status, second.status].includes("done"));
  assert.deepEqual(third.outcome, first.status === "done" ? first.outcome : second.outcome);
  assert.deepEqual(JSON.parse(third.outcome.text), { opened: "front" });

  assert.equal((await integrations.resolve(back.actionId, false)).status, "declined");
  assert.equal((await integrations.resolve(back.actionId, true)).status, "declined");
  const late = await integrations.act("personal", "house", "open_gate", { gate: "side" }, origin);
  clock.at += 60 * 60_000;
  assert.equal((await integrations.resolve(late.actionId, true)).status, "expired");
  assert.deepEqual(calls, [["open_gate", "front"]]);
});

// Catches images dropped from results, base64 sent into the model context, or an oversized image passed on.
test("images are handed over within the limit and reported omitted otherwise", async t => {
  const { integrations } = setup(t);
  const shown = [];
  const show = async images => {
    shown.push(...images);
    return images.map((image, index) => ({ name: `photo-${index + 1}.png`, mime: image.mime, messageId: "integration/x" }));
  };
  const small = await integrations.read("personal", "house", "photos", { sizes: [1000] }, undefined, show);
  assert.deepEqual(shown.map(image => Buffer.from(image.base64, "base64").length), [1000]);
  assert.deepEqual(small.images, [{ name: "photo-1.png", mime: "image/png", messageId: "integration/x" }]);
  assert.deepEqual(small.links, [{ uri: "https://photos.example.org/1", name: "Original" }]);
  assert.ok(!JSON.stringify(small).includes(shown[0].base64));
  const large = await integrations.read("personal", "house", "photos", { sizes: [300 * 1024] }, undefined, show);
  assert.equal(shown.length, 1);
  assert.match(large.content[0].text, /1 images over 256 KiB omitted/);
  const background = await integrations.read("personal", "house", "photos", { sizes: [1000] });
  assert.match(background.content[0].text, /1 images omitted because only a conversation can show them/);
});

// Catches an unavailable record in two overlapping windows being delivered twice.
test("an unavailable record in overlapping change windows is delivered once", async t => {
  const { integrations } = setup(t);
  const baseline = await integrations.changes("personal", "house", null);
  const first = await integrations.changes("personal", "house", baseline.checkpoint);
  assert.deepEqual(first.records.map(record => [record.id, record.available]), [["warning-1", false]]);
  const second = await integrations.changes("personal", "house", first.checkpoint);
  assert.deepEqual(second.records, []);
});

// Catches two concurrent refreshes of a rotating grant both spending the same grant.
test("ctx.lock serializes concurrent operations on one integration", async t => {
  const { integrations } = setup(t);
  const results = await Promise.all([1, 2].map(() => integrations.read("personal", "house", "refresh", {})));
  assert.deepEqual(results.map(result => result.structuredContent.grant).sort(), [1, 2]);
});

// Catches act_integration skipping the card, an approval not reaching Tet's next turn, or images missing the person.
test("Tet acts through the home: a pending card, one run on approval and the receipt in the next turn", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered); CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  const { module, calls } = fakeBuiltin();
  const events = [], stored = [];
  let invoke;
  const home = { environmentId: "home", ready: true, client: {
    applicationAgents: { register(options, callback) {
      invoke = callback;
      return { bind() {}, notify(threadId, event) { events.push(event); }, close() {} };
    } },
    threads: {
      getSnapshot: () => ({ projection: { thread: { id: "tet" }, messages: [], runs: [], runtimeRequests: [] } }),
      readMessageContext: ({ threadId, messageId }) => ({
        thread: { id: threadId }, target: { messageId, runId: messageId, role: "user", text: "Open the gate" },
      }),
    },
  } };
  const lib = { spaces: () => [{ id: "personal", name: "Personal" }], spaceOf: () => "personal" };
  const conversation = {
    contact: () => ref,
    deliver: async (s, agentId, signal, notify) => notify(ref),
    storeFile: (threadId, eventId, file) => stored.push({ threadId, eventId, ...file }),
  };
  const agent = createAssistant(db, { home, hosts: new Map([["home", home]]), lib, changed() {}, work: { list: () => [] }, conversation,
    config: { integrations: [{ id: "house", name: "House", builtin: { kind: "fake" } }] }, builtins: { fake: module } });
  agent.attach({ feeds: [], list: async () => [] });
  t.after(async () => { await agent.close(); db.close(); });
  async function turn(messageId) {
    db.prepare("INSERT INTO tet_posts VALUES ('personal','tet','tet',?,1)").run(messageId);
    await agent.prepare("personal", { ...ref, messageId }, false, "Open the gate", [], signal, true);
    const { context } = await invoke({ threadId: "tet", runId: messageId, userMessageId: messageId,
      name: "seszat_turn_context", arguments: { sessionState: "warm" }, signal });
    return context ? JSON.parse(context) : {};
  }
  const use = (messageId, name, args) => invoke({ threadId: "tet", runId: messageId, userMessageId: messageId, name, arguments: args, signal });

  await turn("first");
  const pending = await use("first", "act_integration", { integration: "house", tool: "open_gate", args: { gate: "front" } });
  assert.equal(pending.status, "pending");
  assert.deepEqual(calls, []);
  const visible = space => space === "personal";
  assert.deepEqual(agent.integrationActions(visible).map(row => [row.id, row.status]), [[pending.actionId, "pending"]]);
  assert.equal(agent.integrationActions(() => false)[0].summary, undefined);
  await assert.rejects(agent.resolveIntegrationAction(() => false, pending.actionId, true), { status: 404 });
  assert.equal((await agent.resolveIntegrationAction(visible, pending.actionId, true)).status, "done");
  assert.equal((await agent.resolveIntegrationAction(visible, pending.actionId, true)).status, "done");
  assert.deepEqual(calls, [["open_gate", "front"]]);

  const next = await turn("second");
  assert.deepEqual(next.actions.added.map(({ id, status, outcome }) => [id, status, JSON.parse(outcome)]),
    [[pending.actionId, "done", { opened: "front" }]]);

  const photos = await use("second", "read_integration", { integration: "house", tool: "photos", args: { sizes: [1000] } });
  assert.equal(photos.images.length, 1);
  const [{ messageId }] = photos.images;
  assert.match(messageId, /^integration\//);
  assert.deepEqual(events.map(event => [event.eventId, event.text]), [[messageId, "House · photos"]]);
  assert.deepEqual(stored.map(file => [file.eventId, file.name, file.mime]), [[messageId, "photos-1.png", "image/png"]]);
  assert.ok(!JSON.stringify(photos).includes(stored[0].base64));
});

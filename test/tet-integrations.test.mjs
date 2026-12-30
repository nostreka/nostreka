// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { McpServer } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { z } from "../build/seszat/node_modules/zod/index.js";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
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
      server.registerTool("send", { title: `Send as ${ctx.secret("tokenEnv") ?? "nobody"}`, description: "Send.",
        inputSchema: { to: z.string() } }, async ({ to }) => { calls.push(["send", to]); return json({ sent: to }); });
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

function setup(t, { db = new DatabaseSync(":memory:"), clock = { at: Date.parse("2026-12-20T10:00:00Z") },
  entry = { tools: { debug: "off" }, observer: true } } = {}) {
  const fake = fakeBuiltin();
  const integrations = createIntegrations([{ id: "house", name: "House", builtin: { kind: "fake", tokenEnv: "FAKE_SECRET" },
    spaces: ["personal"], ...entry }], { db, builtins: { fake: fake.module }, now: () => clock.at });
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
    { echo_secret: "read", count: "read", photos: "read", light_on: "act", open_gate: "confirm", send: "confirm", refresh: "read" });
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
  // A pending action stores neither a secret from a tool's title nor one in its arguments.
  const pending = await integrations.act("personal", "house", "send", { to: "anna" });
  assert.equal(pending.summary, 'House · Send as [redacted] {"to":"anna"}');
  await assert.rejects(integrations.act("personal", "house", "send", { to: "s3cr3t+/value==" }), { status: 400 });
  assert.ok(!JSON.stringify(integrations.actions()).includes("s3cr3t"));
});

test("a private file supplies a managed secret without exporting it to children", async t => {
  const root = mkdtempSync(join(tmpdir(), "tet-credentials-"));
  const file = join(root, "token");
  t.after(() => {
    delete process.env.FAKE_SECRET;
    delete process.env.NOSTREKA_TET_FILE_FAKE_SECRET;
    rmSync(root, { recursive: true, force: true });
  });
  const { integrations } = setup(t);
  process.env.NOSTREKA_TET_FILE_FAKE_SECRET = file;
  writeFileSync(file, "private-value\n", { mode: 0o644 });
  chmodSync(file, 0o644);
  assert.throws(() => integrations.list("personal"), /private, readable/);
  chmodSync(file, 0o600);
  writeFileSync(file, "first\nsecond\n");
  assert.throws(() => integrations.list("personal"), /single value/);
  writeFileSync(file, "private-value\n");
  process.env.FAKE_SECRET = "ambiguous";
  assert.throws(() => integrations.list("personal"), /either/);
  delete process.env.FAKE_SECRET;
  const before = integrations.list("personal")[0].revision;
  writeFileSync(file, "rotated\n");
  assert.equal(integrations.list("personal")[0].revision, before);
  const result = await integrations.read("personal", "house", "echo_secret", {});
  assert.deepEqual(result.structuredContent, { plain: "[redacted]", encoded: "[redacted]" });
  assert.equal(process.env.FAKE_SECRET, undefined);
});

// Catches an action proposed for one account running, or an observer continuing, after its token selects another.
test("a token for another account under the same variable is a new connection", async t => {
  const { integrations, calls } = setup(t);
  process.env.FAKE_SECRET = "first-account-token";
  t.after(() => { delete process.env.FAKE_SECRET; });
  const before = integrations.list("personal")[0].revision;
  const pending = await integrations.act("personal", "house", "open_gate", { gate: "front" });
  const { checkpoint } = await integrations.changes("personal", "house", null);
  process.env.FAKE_SECRET = "second-account-token";
  assert.notEqual(integrations.list("personal")[0].revision, before);
  await assert.rejects(integrations.resolve(pending.actionId, true), { status: 409 });
  assert.deepEqual(calls, []);
  const fresh = await integrations.changes("personal", "house", checkpoint);
  assert.deepEqual(fresh.records, []);
  assert.notEqual(fresh.checkpoint.revision, checkpoint.revision);
  assert.ok(!JSON.stringify(checkpoint).includes("account-token"));
});

// Catches an update silently widening a saved readTools allowlist to every read-only tool and to actions.
test("an entry with the older readTools list keeps its allowlist", async t => {
  const { integrations } = setup(t, { entry: { readTools: ["count", "light_on"] } });
  assert.deepEqual((await integrations.inspect("personal", "house")).tools.map(tool => [tool.name, tool.class]), [["count", "read"]]);
  assert.deepEqual((await integrations.read("personal", "house", "count", {})).structuredContent, { n: 1 });
  await assert.rejects(integrations.read("personal", "house", "photos", { sizes: [] }), { status: 403 });
  await assert.rejects(integrations.read("personal", "house", "light_on", { room: "kitchen" }), { status: 403 });
  await assert.rejects(integrations.act("personal", "house", "open_gate", { gate: "front" }), { status: 403 });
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
  // Access is checked again just before the run; a refusal leaves the action pending.
  const recheck = await integrations.act("personal", "house", "open_gate", { gate: "garage" }, origin);
  await assert.rejects(integrations.resolve(recheck.actionId, true, undefined, () => false), { status: 404 });
  assert.equal(integrations.action(recheck.actionId).status, "pending");
  const late = await integrations.act("personal", "house", "open_gate", { gate: "side" }, origin);
  clock.at += 60 * 60_000;
  assert.equal((await integrations.resolve(late.actionId, true)).status, "expired");
  assert.deepEqual(calls, [["open_gate", "front"]]);
});

// Catches pending actions dropping out of the list behind a long history of resolved ones.
test("every pending action is listed however many were resolved", async t => {
  const { integrations } = setup(t);
  const waiting = await integrations.act("personal", "house", "open_gate", { gate: "front" });
  for (let i = 0; i < 52; i++) {
    const { actionId } = await integrations.act("personal", "house", "open_gate", { gate: "g" + i });
    await integrations.resolve(actionId, false);
  }
  const listed = integrations.actions();
  assert.ok(listed.some(row => row.id === waiting.actionId && row.status === "pending"));
  assert.equal(listed.filter(row => row.status === "declined").length, 50);
  assert.deepEqual(integrations.actions(space => space !== "personal").map(row => row.id), [waiting.actionId]);
});

// Catches an integration image opening or staging from a Space that cannot read the turn that showed it.
test("integration images stay in the Space of the turn that showed them", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE lib_removed(key TEXT PRIMARY KEY); CREATE TABLE lib_access(reader TEXT, source TEXT);
    INSERT INTO lib_access VALUES ('work','work'),('personal','personal')`);
  const conversation = createConversations(db, { lib: {}, catalog: {}, hosts: new Map(), home: { environmentId: "home" }, memory: {}, changed() {} });
  conversation.storeNotice("work", "tet", "integration/a");
  conversation.storeFile("tet", "integration/a", { id: "image-1", name: "photo.png", mime: "image/png", base64: "AAAA" });
  assert.deepEqual(conversation.jobFiles("tet", ["integration/a"], "work").map(file => file.name), ["photo.png"]);
  conversation.storeNotice("work", "tet", "integration/b");
  conversation.storeFile("tet", "integration/b", { id: "image-1", name: "photo.png", mime: "image/png", base64: "AAAA" });
  const [a, b] = conversation.jobFiles("tet", ["integration/a", "integration/b"], "work");
  assert.notEqual(a.fileRef.itemId, b.fileRef.itemId);
  assert.deepEqual(conversation.jobFile("tet", "integration/a", a.id, "work").fileRef, a.fileRef);
  assert.deepEqual(conversation.jobFiles("tet", ["integration/a"], "personal"), []);
  assert.throws(() => conversation.jobFile("tet", "integration/a", "job-image-1", "personal"), { status: 404 });
  assert.equal(conversation.jobFile("tet", "integration/a", "job-image-1", "work").name, "photo.png");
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

// Catches two concurrent refreshes of a rotating grant both spending the same grant, also after a caller is aborted.
test("ctx.lock serializes concurrent operations on one integration", async t => {
  const { integrations } = setup(t);
  const results = await Promise.all([1, 2].map(() => integrations.read("personal", "house", "refresh", {})));
  assert.deepEqual(results.map(result => result.structuredContent.grant).sort(), [1, 2]);
  // An aborted caller stops waiting, but the next one still waits for its refresh to finish.
  const stop = new AbortController();
  const aborted = integrations.read("personal", "house", "refresh", {}, stop.signal);
  await delay(5);
  stop.abort();
  await assert.rejects(aborted);
  assert.deepEqual((await integrations.read("personal", "house", "refresh", {})).structuredContent, { grant: 4 });
});

function conversationFixture(t, builtins = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered); CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  const { module, calls } = fakeBuiltin();
  const notices = [];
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
    storeNotice: (s, threadId, eventId) => notices.push([s, eventId]),
    storeFile: (threadId, eventId, file) => stored.push({ threadId, eventId, ...file }),
  };
  const agent = createAssistant(db, { home, hosts: new Map([["home", home]]), lib, changed() {}, work: { list: () => [] }, conversation,
    config: { allowBackgroundInference: false, integrations: [{ id: "house", name: "House", builtin: { kind: "fake" } }] }, builtins: { fake: module, ...builtins } });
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
  return { agent, signal, calls, events, notices, stored, turn, use };
}

// Catches act_integration skipping the card, an approval not reaching Tet's next turn, or images missing the person.
test("Tet acts through the home: a pending card, one run on approval and the receipt in the next turn", async t => {
  const { agent, signal, calls, events, notices, stored, turn, use } = conversationFixture(t);
  await turn("first");
  const pending = await use("first", "act_integration", { integration: "house", tool: "open_gate", args: { gate: "front" } });
  assert.equal(pending.status, "pending");
  assert.deepEqual(calls, []);
  const visible = space => space === "personal";
  assert.deepEqual(agent.integrationActions(visible).map(row => [row.id, row.status]), [[pending.actionId, "pending"]]);
  assert.equal(agent.integrationActions(() => false)[0].summary, undefined);
  await assert.rejects(agent.resolveIntegrationAction("work", pending.actionId, true, signal), { status: 404 });
  // An approval aborted, for example by a revoked device, never starts the call.
  await assert.rejects(agent.resolveIntegrationAction("personal", pending.actionId, true, AbortSignal.abort()));
  assert.equal(agent.integrationActions(visible)[0].status, "pending");
  assert.equal((await agent.resolveIntegrationAction("personal", pending.actionId, true, signal)).status, "done");
  assert.equal((await agent.resolveIntegrationAction("personal", pending.actionId, true, signal)).status, "done");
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
  assert.deepEqual(notices, [["personal", messageId]]);
  assert.ok(!JSON.stringify(photos).includes(stored[0].base64));
});

// Catches Tet using a setup entry before the person finishes it or reading a managed credential for the new account.
test("a connection card waits for the person, then read_integration uses the private JMAP field", async t => {
  const calendar = await import("../build/seszat/tet/integration-calendar.mjs");
  const { agent, events, turn, use } = conversationFixture(t, { calendar });
  await turn("connect");
  assert.deepEqual(await use("connect", "connect_integration", { source: "builtin", kind: "calendar" }),
    { status: "waiting_for_person" });
  const { entries, builtins } = await agent.integrations.rpc({ op: "list" });
  const { id, revision, setup } = entries.find(entry => entry.kind === "calendar");
  assert.equal(setup, true);
  assert.deepEqual(events.map(event => [event.eventId, event.text]), [["integration-setup/" + id, "Calendar · połącz"]]);
  const args = { integration: id, tool: "list_calendars", args: {} };
  await assert.rejects(use("connect", "read_integration", args));
  const field = builtins[0].fields.find(field => field.name === "tokenEnv");
  const token = "private-calendar-test";
  const headers = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    headers.push(init.headers.Authorization);
    return Response.json(init.body
      ? { methodResponses: [["Calendar/get", { accountId: "me", list: [{ name: "Family" }] }, "0"]] }
      : { apiUrl: "/jmap", primaryAccounts: { "urn:ietf:params:jmap:calendars": "me" } });
  });
  const entry = await agent.integrations.rpc({ op: "update", id, revision,
    settings: { protocol: "jmap", sessionUrl: "https://calendar.example/session" }, secrets: { [field.name]: token } });
  assert.equal(entry.setup, false);
  assert.equal(entry.secrets.tokenEnv, "set");
  assert.ok(!JSON.stringify(entry).includes(token));
  assert.equal((await use("connect", "read_integration", args)).structuredContent.calendars[0].name, "Family");
  assert.deepEqual(headers, ["Bearer " + token, "Bearer " + token]);
  assert.equal((await agent.integrations.rpc({ op: "test", id })).status.state, "working");
  await agent.integrations.rpc({ op: "disconnect", id });
  await assert.rejects(use("connect", "read_integration", args));
});

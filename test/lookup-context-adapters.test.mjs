// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { contactPresence } from "../build/seszat/tet/presence.mjs";
import { parseCall, tools } from "../build/seszat/tet/tools.mjs";

const CLI_SCRIPT = new URL("../build/seszat/storage/files-cli.mjs", import.meta.url).pathname;
const parsed = result => JSON.parse(result.content[0].text);

test("lookup_context tool schema validates arguments, rejects spoofing and sets presence topic", () => {
  const manifest = tools.find(entry => entry.name === "lookup_context");
  assert.ok(manifest);
  assert.equal(manifest.inputSchema.type, "object");
  assert.equal(manifest.inputSchema.additionalProperties, false);

  assert.deepEqual(parseCall("lookup_context", {}), { args: {}, change: false });
  const full = {
    scope: {
      space: "space-alpha",
      projects: ["project-one", "project-two"],
      revision: "rev-001",
      documents: [{ space: "project-one", name: "architecture.md" }],
    },
    query: "retention policy for temporary links",
    ids: ["dec-01", "dec-02"],
    cursor: "opaque-cursor-page-2",
  };
  assert.deepEqual(parseCall("lookup_context", full), { args: full, change: false });

  for (const bad of [
    { environmentId: "spoofed-env" },
    { threadId: "spoofed-thread" },
    { parentThreadId: "spoofed-parent" },
    { scope: { space: "space-alpha", extra: true } },
    { scope: { documents: [{ space: "project-one", name: "doc.md", extra: 1 }] } },
    { ids: [] },
    { query: "   " },
    { cursor: "" },
  ]) {
    assert.throws(() => parseCall("lookup_context", bad), /Invalid Tet tool arguments/);
  }

  const thread = { id: "tet" };
  const runs = [{ id: "r1", threadId: "tet", status: "running" }];
  assert.equal(contactPresence({
    thread, runs,
    turnItems: [{ threadId: "tet", runId: "r1", status: "running", type: "dynamic_tool", toolName: "lookup_context" }],
  }).topic, "📚");
  assert.equal(contactPresence({
    thread, runs,
    turnItems: [{ threadId: "tet", runId: "r1", status: "running", type: "dynamic_tool", toolName: "mcp__nostreka__lookup_context" }],
  }).topic, "📚");
});

test("MCP lookup_context forwards trusted caller metadata, refuses non-owner turns and preserves large paginated results", { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "nostreka-lookup-context-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pairedHome = join(root, "paired-host");
  fs.mkdirSync(pairedHome, { mode: 0o700 });

  const received = [];
  const largeText = "Decision clause. ".repeat(6000);
  const sync = { access: "sync", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "paired-env" };
  const handleGuidance = guidanceGrant({
    homeEnvironmentId: "home-env",
    async guidance({ method, spaceId, params }) {
      // The bridge asks once by itself whether the home keeps files.
      if (method === "spaceFilesDelivery") return { status: 200, data: { value: { enabled: false } } };
      received.push({ method, spaceId, params });
      if (method !== "agentLookupContext") return { status: 403, data: { error: "Unexpected method." } };
      return {
        status: 200,
        data: {
          value: {
            revision: "idx-rev-2",
            index: [{ id: "dec-7", title: "Link expiry rule" }],
            decisions: [{ id: "dec-7", text: largeText }],
            descriptions: [],
            cursor: "next-page-token-2",
          },
        },
      };
    },
  }, { device: "paired-dev", guidance: sync, current: () => true, signal: new AbortController().signal });

  // Non-sync grants must refuse agentLookupContext.
  const editGrant = guidanceGrant({
    homeEnvironmentId: "home-env",
    async guidance() { throw new Error("should not reach home"); },
  }, { device: "dev", guidance: { access: "edit", homeEnvironmentId: "home-env", spaceId: "personal" }, current: () => true, signal: new AbortController().signal });
  assert.equal((await editGrant({ method: "agentLookupContext", spaceId: "personal", params: {} })).status, 403);
  assert.equal((await handleGuidance({ method: "agentLookupContext", spaceId: "personal", params: { environmentId: "other-env" } })).status, 403);

  const bridge = createTasksBridge({ home: pairedHome });
  t.after(() => bridge.close());
  await bridge.reconcileActiveRoutes(["sync-1"]);
  await bridge.setSyncRoute("sync-1", { guidance: sync, request: (call, signal) => handleGuidance(call, signal) });
  const descriptor = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));

  async function connect(env) {
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [CLI_SCRIPT, "mcp"],
      env: { NOSTREKA_HOME: pairedHome, ...env },
    }));
    t.after(() => client.close());
    return client;
  }

  // Owner turn reaches agentLookupContext with trusted headers and no truncation.
  const ownerClient = await connect({
    NTSK_SERVER: descriptor.url,
    NTSK_AUTH_TOKEN: descriptor.token,
    SESZAT_THREAD_ID: "thread-child",
    SESZAT_PARENT_THREAD_ID: "thread-parent",
  });
  const toolInfo = (await ownerClient.listTools()).tools.find(tool => tool.name === "lookup_context");
  const tet = tools.find(tool => tool.name === "lookup_context");
  assert.equal(toolInfo?.description, tet.description);
  assert.match(tet.description, /exceptions/);
  assert.match(tet.description, /scope\.projects.*scope\.documents.*add a query/);
  assert.match(tet.description, /off.*search.*no query or ids/);
  assert.equal(toolInfo?.annotations?.readOnlyHint, true);

  const args = {
    scope: { space: "space-alpha", projects: ["project-one"], revision: "idx-rev-1", documents: [{ space: "project-one", name: "guide.md" }] },
    query: "link expiry",
    ids: ["dec-7"],
    cursor: "page-1",
  };
  const reply = await ownerClient.callTool({ name: "lookup_context", arguments: args });
  assert.equal(reply.isError, undefined);
  const body = parsed(reply);
  assert.equal(body.decisions[0].text, largeText);
  assert.equal(body.cursor, "next-page-token-2");
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    method: "agentLookupContext",
    spaceId: "personal",
    params: {
      ...args,
      threadId: "thread-child",
      parentThreadId: "thread-parent",
      environmentId: "paired-env",
      hostName: "",
    },
  });

  // Raw bridge POST cannot spoof caller threadId/parentThreadId/environmentId in JSON body.
  const raw = await fetch(descriptor.url.replace(/\/tasks$/, "/spaces/context"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${descriptor.token}`,
      "content-type": "application/json",
      "x-seszat-thread-id": "trusted-thread",
      "x-seszat-parent-thread-id": "trusted-parent",
    },
    body: JSON.stringify({
      query: "rules",
      threadId: "spoofed-thread",
      parentThreadId: "spoofed-parent",
      environmentId: "spoofed-env",
    }),
  });
  assert.equal(raw.status, 200);
  assert.deepEqual(received.at(-1).params, {
    scope: undefined,
    query: "rules",
    ids: undefined,
    cursor: undefined,
    threadId: "trusted-thread",
    parentThreadId: "trusted-parent",
    environmentId: "paired-env",
    hostName: "",
  });

  // Invalid args fail locally without calling home.
  const beforeInvalid = received.length;
  assert.equal((await ownerClient.callTool({ name: "lookup_context", arguments: { ids: [] } })).isError, true);
  assert.equal((await ownerClient.callTool({ name: "lookup_context", arguments: { scope: { unknown: true } } })).isError, true);
  assert.equal(received.length, beforeInvalid);

  // Non-owner turn (no turn bridge env) is refused even though the descriptor file exists.
  const nonOwnerClient = await connect({ SESZAT_THREAD_ID: "thread-guest" });
  const refused = await nonOwnerClient.callTool({ name: "lookup_context", arguments: {} });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /only in the owner's own conversations/);
  assert.equal(received.length, beforeInvalid);
});

function makeTetHarness(db, { call = () => ({}), threadMessages = [] } = {}) {
  let invoke, registration;
  const sends = [];
  const messages = new Map();
  const threads = new Map();
  let guestMessageIds = new Set();
  const now = () => Date.parse("2026-12-29T12:00:00Z");
  const home = {
    environmentId: "home",
    ready: true,
    generation: 1,
    model: { async current() {} },
    usage: { add() {} },
    config: { environment: { capabilities: { threadModelRouting: true, ephemeralGeneration: true } } },
    client: {
      applicationAgents: {
        register(options, cb) {
          registration = options;
          invoke = cb;
          return { bind() {}, close() {}, startEventTurn() {}, say() {} };
        },
      },
      threads: {
        async list() { return [...threads.values()]; },
        get: async id => ({ thread: { ...threads.get(id), activeProviderThreadId: "pt-1" }, runs: [], providerThreads: [] }),
        getSnapshot: async id => ({
          projection: {
            thread: { id, ...threads.get(id), activeProviderThreadId: "pt-1" },
            runs: [],
            runtimeRequests: [],
            turnItems: [],
            providerThreads: [{ id: "pt-1", contextUsage: { lastUsedTokens: 1000 } }],
            messages: [...threadMessages],
          },
        }),
        async create({ threadId, title, initialMessage }) {
          threads.set(threadId, { id: threadId, title, modelSelection: { model: "test" } });
          if (initialMessage) {
            messages.set(initialMessage.messageId, {
              threadId, messageId: initialMessage.messageId, runId: initialMessage.messageId,
              role: "user", text: initialMessage.text, createdAt: new Date(now()).toISOString(),
            });
          }
        },
        async send(threadId, payload) {
          sends.push({ threadId, freshContext: Boolean(payload.freshContext) });
          messages.set(payload.messageId, {
            threadId, messageId: payload.messageId, runId: payload.messageId,
            role: "user", text: payload.text, createdAt: new Date(now()).toISOString(),
          });
        },
        readMessageContext: async ({ threadId, messageId }) => {
          const target = messages.get(messageId) ?? {
            messageId, runId: messageId, role: "user", text: "Question", createdAt: new Date(now()).toISOString(),
          };
          return {
            thread: threads.get(threadId) ?? { id: threadId },
            target: guestMessageIds.has(messageId) ? { ...target, context: { guest: { guestMessageId: messageId } } } : target,
          };
        },
      },
    },
  };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db);
  const catalog = createCatalog(lib, hosts);
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory: {}, changed() {} });
  const agent = createAssistant(db, {
    home, hosts, lib, catalog, conversation, memory: {}, work: { list: () => [] },
    config: { timeZone: "UTC", now }, changed() {}, call, control: () => {},
  });
  agent.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(now() + 60_000).toISOString() });
  return {
    lib, conversation, agent, sends, guestMessageIds,
    get registration() { return registration; },
    invoke: event => invoke(event),
  };
}

test("Tet searches documents in its own Space only for an owner turn", async t => {
  using db = new DatabaseSync(":memory:");
  const page = { items: [], nextOffset: null, incomplete: true };
  const calls = [];
  const h = makeTetHarness(db, { call(method, space, args, _signal, owner) {
    calls.push({ method, space, args, owner });
    return page;
  } });
  t.after(() => h.agent.close());
  const space = h.lib.createSpace({ name: "Workspace" }).id;
  const args = { query: "ulewa", limit: 100 };
  assert.throws(() => parseCall("search_documents", { threadId: "spoof" }), /Invalid Tet tool arguments/);
  async function search(ownerRequest, tool = "search_documents", input = args) {
    const res = await h.conversation.submit(space, "tet", { commandId: randomUUID(), text: "Search" }, t.signal, h.agent, ownerRequest);
    const invoke = (name, input) => h.invoke({ threadId: res.ref.threadId, runId: res.messageId, userMessageId: res.messageId,
      name, arguments: input, signal: t.signal });
    await invoke("seszat_turn_context", { sessionState: "fresh" });
    return invoke(tool, input);
  }
  assert.deepEqual(await search(true), page);
  await assert.rejects(search(false), /Only the owner/);
  assert.deepEqual(calls, [{ method: "agentSearchDocuments", space, args, owner: true }]);
  const document = { space, collection: "delivery", itemId: "photo", revisionId: "one" };
  const found = { name: "Offer.pdf", document, from: 3 };
  await search(true, "read_file", found);
  await assert.rejects(search(false, "read_file", found), /Only the owner/);
  assert.deepEqual(calls.slice(1), [{ method: "agentReadFoundDocument", space, args: { ...document, name: "Offer.pdf", from: 3 }, owner: true }]);
});

test("Tet lookup_context is owner-only, un-truncated, and isolates warm sessions across recipient and access changes", { timeout: 20000 }, async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const calls = [];
  const bigBody = "Rule paragraph. ".repeat(5000);
  const h = makeTetHarness(db, {
    call(method, space, args, _signal, owner) {
      calls.push({ method, space, args, owner });
      if (method === "agentLookupContext") {
        return { revision: "r1", decisions: [{ id: "d1", text: bigBody }], cursor: "c2" };
      }
      return {};
    },
  });
  t.after(() => h.agent.close());

  const projectSpace = h.lib.createSpace({ name: "Workspace", seesOthers: true, visibleToOthers: true });

  async function submitTurn(spaceId, text, ownerRequest) {
    const res = await h.conversation.submit(spaceId, "tet", { commandId: randomUUID(), text }, signal, h.agent, ownerRequest);
    const use = (name, args) => h.invoke({
      threadId: res.ref.threadId, runId: res.messageId, userMessageId: res.messageId, name, arguments: args, signal,
    });
    return { ...res, use };
  }

  // 1. Owner turn can call lookup_context and gets the full un-truncated paginated result.
  const owner1 = await submitTurn("personal", "Check workspace rules", true);
  await owner1.use("seszat_turn_context", { sessionState: "fresh" });
  assert.match(h.registration.instructions, /lookup_context.*before.*product behavior/);
  assert.ok(h.registration.tools.some(tool => tool.name === "lookup_context"));
  const reqArgs = { scope: { space: projectSpace.id, projects: ["alpha"] }, query: "rules", cursor: "c1" };
  const result = await owner1.use("lookup_context", reqArgs);
  assert.equal(result.decisions[0].text, bigBody);
  assert.equal(result.cursor, "c2");
  assert.deepEqual(calls, [{ method: "agentLookupContext", space: "personal", args: reqArgs, owner: true }]);

  // 2. Second owner turn in the same Space stays warm when nothing changed.
  const owner2 = await submitTurn("personal", "Follow-up question", true);
  assert.equal(h.sends.at(-1).freshContext, false);
  await owner2.use("seszat_turn_context", { sessionState: "warm" });

  // 3. Non-owner turn in the SAME Space must NOT inherit the owner's warm session and cannot call lookup_context.
  const nonOwner = await submitTurn("personal", "Non-owner follow-up", false);
  assert.equal(h.sends.at(-1).freshContext, true);
  await assert.rejects(nonOwner.use("seszat_turn_context", { sessionState: "warm" }), /needs a fresh session/);
  await nonOwner.use("seszat_turn_context", { sessionState: "fresh" });
  await assert.rejects(nonOwner.use("lookup_context", {}), /Only the owner/);
  assert.equal(calls.length, 1);

  // 4. Switching back to owner also forces a fresh session.
  const owner3 = await submitTurn("personal", "Owner again", true);
  assert.equal(h.sends.at(-1).freshContext, true);
  await owner3.use("seszat_turn_context", { sessionState: "fresh" });

  // 5. Guest message is refused a warm session, cannot call lookup_context, and forces the next owner turn fresh.
  const guestTurn = await submitTurn("personal", "Guest question", true);
  h.guestMessageIds.add(guestTurn.messageId);
  await assert.rejects(guestTurn.use("seszat_turn_context", { sessionState: "warm" }), /needs a fresh session/);
  await guestTurn.use("seszat_turn_context", { sessionState: "fresh" });
  await assert.rejects(guestTurn.use("lookup_context", {}), /Only the owner/);
  assert.equal(calls.length, 1);

  const ownerAfterGuest = await submitTurn("personal", "Owner after guest", true);
  assert.equal(h.sends.at(-1).freshContext, true);
  await ownerAfterGuest.use("seszat_turn_context", { sessionState: "fresh" });

  // 6. Hiding a Space forces a fresh session on the next owner turn so prior lookup_context results cannot leak.
  const queued = await submitTurn("personal", "Already queued", true);
  h.lib.updateSpace(projectSpace.id, { visibleToOthers: false });
  await assert.rejects(queued.use("seszat_turn_context", { sessionState: "warm" }), /needs a fresh session/);
  const ownerAfterHide = await submitTurn("personal", "After hiding Workspace", true);
  assert.equal(h.sends.at(-1).freshContext, true);
  await ownerAfterHide.use("seszat_turn_context", { sessionState: "fresh" });

  // 7. Switching Space forces a fresh session.
  const otherSpaceTurn = await submitTurn(projectSpace.id, "Inside Workspace", true);
  assert.equal(h.sends.at(-1).freshContext, true);
  await otherSpaceTurn.use("seszat_turn_context", { sessionState: "fresh" });
  const resInSpace = await otherSpaceTurn.use("lookup_context", {});
  assert.equal(resInSpace.revision, "r1");
  assert.deepEqual(calls.at(-1), { method: "agentLookupContext", space: projectSpace.id, args: {}, owner: true });
});

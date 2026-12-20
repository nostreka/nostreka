// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { McpServer } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import { StreamableHTTPServerTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js";
import { z } from "../build/seszat/node_modules/zod/index.js";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const CLI_SCRIPT = new URL("../build/seszat/storage/files-cli.mjs", import.meta.url).pathname;
const TOKEN_ENV = "NOSTREKA_TEST_INTEGRATION_TOKEN";
const json = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

// A loopback MCP server standing in for one account: a read that echoes the credential it received and a tool
// without readOnlyHint, which the home classes as confirm.
async function fakeIntegration(t) {
  const received = [], gates = [];
  const srv = createServer(async (req, res) => {
    received.push(req.headers.authorization);
    const server = new McpServer({ name: "fake", version: "1.0.0" });
    server.registerTool("forecast", { description: "Weather forecast for a city.", inputSchema: { city: z.string() },
      annotations: { readOnlyHint: true } }, async ({ city }) => json({ city, sky: "clear", seenAs: req.headers.authorization }));
    server.registerTool("open_gate", { description: "Open the gate.", inputSchema: { gate: z.string() } },
      async ({ gate }) => { gates.push(gate); return json({ opened: gate }); });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/mcp`, received, gates };
}

// A Tet home with one integration in Personal and one only elsewhere, reached from a paired host's bridge.
async function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "nostreka-agent-integrations-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pairedHome = join(root, "paired-host");
  fs.mkdirSync(join(root, "tet"), { mode: 0o700 });
  fs.mkdirSync(pairedHome, { mode: 0o700 });
  const secret = randomBytes(24).toString("hex");
  process.env[TOKEN_ENV] = secret;
  t.after(() => { delete process.env[TOKEN_ENV]; });
  const fake = await fakeIntegration(t);
  const home = createHome(join(root, "tet", "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena-home",
    hosts: [{ environmentId: "athena-home", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
    integrations: [
      { id: "house", name: "House", url: fake.url, tokenEnv: TOKEN_ENV, spaces: ["personal"] },
      { id: "office", name: "Office", url: fake.url, tokenEnv: TOKEN_ENV, spaces: ["elsewhere"] },
    ],
  }, () => {});
  t.after(() => home.close());

  const homeMethods = [];
  const sync = { access: "sync", homeEnvironmentId: "athena-home", spaceId: "personal", environmentId: "paired-env" };
  const handleGuidance = guidanceGrant({
    homeEnvironmentId: "athena-home",
    async guidance({ method, spaceId, params }, signal) {
      homeMethods.push(method);
      try {
        return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
      } catch (error) {
        return { status: error.status ?? 502, data: { error: error.message } };
      }
    },
  }, { device: "paired-dev", guidance: sync, current: () => true, signal: new AbortController().signal });
  const bridge = createTasksBridge({ home: pairedHome });
  t.after(() => bridge.close());
  await bridge.reconcileActiveRoutes(["sync-1"]);
  await bridge.setSyncRoute("sync-1", { guidance: sync, request: (call, signal) => handleGuidance(call, signal) });
  const descriptor = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));

  const responses = [];
  async function connect(env) {
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_SCRIPT, "mcp"],
      env: { NOSTREKA_HOME: pairedHome, SESZAT_THREAD_ID: "thread-owner", ...env } }));
    t.after(() => client.close());
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ["call_integration", "find_integration_tools", "list_documents", "read_document", "write_document"]);
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      responses.push(JSON.stringify(result));
      return result;
    };
  }
  return { home, fake, secret, descriptor, homeMethods, responses, connect };
}

const parsed = result => JSON.parse(result.content[0].text);

// Catches an owner conversation that cannot reach its Space's integrations, sees another Space's integration, runs a
// confirm tool without approval, loses the calling thread from the pending action or receives the credential.
test("an owner turn on a paired host finds and calls its Space's integrations through the nostreka server", { timeout: 20000 }, async t => {
  const { home, fake, secret, descriptor, responses, connect } = await setup(t);
  const call = await connect({ NTSK_SERVER: descriptor.url, NTSK_AUTH_TOKEN: descriptor.token });

  const found = parsed(await call("find_integration_tools", {}));
  assert.deepEqual(found.tools.map(tool => [tool.integration, tool.name, tool.class]),
    [["house", "forecast", "read"], ["house", "open_gate", "confirm"]]);
  assert.equal(found.tools[0].inputSchema.type, "object");
  assert.deepEqual(parsed(await call("find_integration_tools", { query: "gate" })).tools.map(tool => tool.name), ["open_gate"]);

  const elsewhere = await call("call_integration", { integration: "office", tool: "forecast", args: { city: "Kraków" } });
  assert.equal(elsewhere.isError, true);
  assert.match(elsewhere.content[0].text, /unavailable here/);

  const forecast = parsed(await call("call_integration", { integration: "house", tool: "forecast", args: { city: "Jasionna" } }));
  assert.deepEqual(forecast, { city: "Jasionna", sky: "clear", seenAs: "Bearer [redacted]" });

  const pending = parsed(await call("call_integration", { integration: "house", tool: "open_gate", args: { gate: "front" } }));
  assert.equal(pending.status, "pending");
  assert.deepEqual(fake.gates, []);
  assert.deepEqual({ ...home.db.prepare("SELECT spaceId, environmentId, threadId, status FROM tet_integration_actions WHERE id=?")
    .get(pending.actionId) }, { spaceId: "personal", environmentId: "paired-env", threadId: "thread-owner", status: "pending" });

  // The home used the credential, and no response to the work host carried it.
  assert.ok(fake.received.includes(`Bearer ${secret}`));
  assert.ok(responses.length && responses.every(text => !text.includes(secret)));
});

// Catches a guest, shared or linked-sender turn that reaches integrations through the bridge descriptor any local
// process can read, the server Seszat starts for owner turns falling back to it for documents, or a server whose tool
// list changes with eligibility.
test("a turn without the owner bridge environment is refused integrations and keeps its documents", { timeout: 20000 }, async t => {
  const { homeMethods, connect } = await setup(t);
  const call = await connect({});

  for (const [name, args] of [["find_integration_tools", {}], ["call_integration", { integration: "house", tool: "forecast", args: { city: "Jasionna" } }]]) {
    const refused = await call(name, args);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /only in the owner's own conversations/);
  }
  assert.equal((await call("list_documents", { space: "personal" })).isError, undefined);
  assert.ok(!homeMethods.some(method => method.startsWith("integrations")));

  const started = await connect({ NOSTREKA_MCP_OWNER_TURN: "1" });
  const documents = await started("list_documents", { space: "personal" });
  assert.equal(documents.isError, true);
  assert.match(documents.content[0].text, /only in the owner's own conversations/);
});

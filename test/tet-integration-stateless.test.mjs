// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";

const VERSION = "2026-07-28";
const STATE = '{"elicitationId":"e-1","requestBinding":"opaque"}';
const ORIGIN = { environmentId: "home", threadId: "thread-1", runId: "run-1", messageId: "message-1" };
const read = { readOnlyHint: true };
const tools = ["search_threads", "always_asks", "open_link"].map(name => ({ name, annotations: read,
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  outputSchema: { type: "object", properties: { threads: { type: "array" } }, required: ["threads"] } }));

// Google's approval request: one form elicitation with a single enum field and its labels.
const approval = {
  resultType: "input_required", requestState: STATE,
  inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form",
    message: "Tet wants to read **your mail**.", requestedSchema: { type: "object", required: ["approval_choice"],
      properties: { approval_choice: { type: "string", title: "Allow?", enum: ["ALLOW_ONCE", "DENY_ONCE"],
        enumNames: ["Allow once", "Don't allow"] } } } } } },
};

// A stateless 2026-07-28 server on loopback, shaped like Google's /mcp/v1: POST only, Mcp-Method must match the body,
// every request carries the _meta envelope, and approvals arrive as input_required.
async function fakeServer(t) {
  const requests = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ method: req.method, headers: req.headers, body });
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method !== "POST") return send(405, {});
    const { id, method, params } = body;
    const result = value => send(200, { jsonrpc: "2.0", id, result: { resultType: "complete", ...value } });
    if (req.headers["mcp-method"] !== method) return send(400, { jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } });
    if (params?._meta?.["io.modelcontextprotocol/protocolVersion"] !== VERSION) {
      return send(400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing _meta" } });
    }
    if (method === "server/discover") {
      return result({ supportedVersions: ["2025-11-25", VERSION], capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake-gmail", version: "1.0.0" } } });
    }
    if (method === "tools/list") return result({ tools, ttlMs: 0, cacheScope: "private" });
    if (method === "tools/call" && params.name === "search_threads") {
      const answer = params.inputResponses?.approval_choice;
      if (params.requestState === STATE && answer?.action === "accept" && answer.content.approval_choice === "ALLOW_ONCE") {
        const threads = { threads: [{ subject: "Invoice" }] };
        return result({ content: [{ type: "text", text: JSON.stringify(threads) }], structuredContent: threads });
      }
      return result(approval);
    }
    if (method === "tools/call" && params.name === "always_asks") return result(approval);
    if (method === "tools/call" && params.name === "open_link") {
      return result({ resultType: "input_required", inputRequests: { sign_in: { method: "elicitation/create",
        params: { mode: "url", message: "Open this page.", url: "https://example.org/consent" } } } });
    }
    send(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/mcp/v1`, requests,
    calls: name => requests.filter(r => r.body?.method === "tools/call" && r.body.params.name === name).map(r => r.body.params) };
}

async function setup(t) {
  const server = await fakeServer(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const integrations = createIntegrations([{ id: "gmail", name: "Gmail", url: server.url, spaces: ["personal"] }], { db });
  return { server, integrations };
}

// Catches a client that still opens 2025 sessions or omits what Google's /mcp/v1 requires on every request.
test("discovers a 2026-07-28 server with POST, Mcp-Method, Mcp-Name and the _meta envelope", async t => {
  const { server, integrations } = await setup(t);
  const { status } = await integrations.inspect("personal", "gmail");
  assert.equal(status, "available");
  await integrations.read("personal", "gmail", "search_threads", { query: "invoice" }, undefined, undefined, ORIGIN);
  // Each operation is its own stateless exchange.
  assert.deepEqual(server.requests.map(r => r.headers["mcp-method"]),
    ["server/discover", "tools/list", "server/discover", "tools/list", "tools/call"]);
  const [discover, list, , , call] = server.requests;
  assert.ok(server.requests.every(r => r.method === "POST" && r.headers["mcp-protocol-version"] === VERSION));
  assert.ok(!server.requests.some(r => r.body?.method === "initialize"));
  assert.equal(call.headers["mcp-name"], "search_threads");
  for (const { body } of [discover, list, call]) {
    assert.deepEqual(body.params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
    assert.equal(body.params._meta["io.modelcontextprotocol/clientInfo"].name, "tet");
  }
});

// Catches an approval request answered by anyone but the person, or a retry that loses the server's binding.
test("a read's approval request becomes a card and runs once with the person's choice and requestState", async t => {
  const { server, integrations } = await setup(t);
  const pending = await integrations.read("personal", "gmail", "search_threads", { query: "invoice" }, undefined, undefined, ORIGIN);
  assert.equal(pending.status, "pending");
  const [card] = integrations.actions();
  assert.equal(card.origin.threadId, "thread-1");
  assert.deepEqual(card.input, { message: "Tet wants to read **your mail**.", round: 1,
    choices: [{ value: "ALLOW_ONCE", label: "Allow once" }, { value: "DENY_ONCE", label: "Don't allow" }] });
  await assert.rejects(integrations.resolve(pending.actionId, true, undefined, undefined, "ALWAYS"), { status: 400 });
  const done = await integrations.resolve(pending.actionId, true, undefined, undefined, "ALLOW_ONCE");
  assert.equal(done.status, "done");
  assert.match(done.outcome.text, /Invoice/);
  const calls = server.calls("search_threads");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].arguments, { query: "invoice" });
  assert.equal(calls[1].requestState, STATE);
  assert.deepEqual(calls[1].inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
  assert.equal((await integrations.resolve(pending.actionId, true, undefined, undefined, "ALLOW_ONCE")).status, "done");
  assert.equal(server.calls("search_threads").length, 2);
});

// Catches a server that keeps asking chaining cards forever.
test("a repeated question makes a new card, up to three rounds", async t => {
  const { integrations } = await setup(t);
  let { actionId } = await integrations.read("personal", "gmail", "always_asks", {}, undefined, undefined, ORIGIN);
  for (const round of [2, 3]) {
    assert.equal((await integrations.resolve(actionId, true, undefined, undefined, "ALLOW_ONCE")).status, "continued");
    const next = integrations.actions().find(row => row.status === "pending");
    assert.equal(next.input.round, round);
    actionId = next.id;
  }
  const last = await integrations.resolve(actionId, true, undefined, undefined, "ALLOW_ONCE");
  assert.equal(last.status, "failed");
  assert.equal(integrations.actions().filter(row => row.status === "pending").length, 0);
});

// Catches a decline that still answers the server, which would let it proceed on a refusal.
test("declining a question sends nothing to the server", async t => {
  const { server, integrations } = await setup(t);
  const { actionId } = await integrations.read("personal", "gmail", "search_threads", {}, undefined, undefined, ORIGIN);
  const before = server.requests.length;
  assert.equal((await integrations.resolve(actionId, false)).status, "declined");
  assert.equal(server.requests.length, before);
});

// Catches a background check that parks a question nobody will see, or answers it itself.
test("a background read fails on a question from the server", async t => {
  const { server, integrations } = await setup(t);
  await assert.rejects(integrations.read("personal", "gmail", "search_threads", {}), { status: 403 });
  assert.deepEqual(integrations.actions(), []);
  assert.equal(server.calls("search_threads").length, 1);
});

// Catches a question the card cannot show (here a URL to open) becoming an approval for something else.
test("any other kind of question is reported as unsupported", async t => {
  const { integrations } = await setup(t);
  await assert.rejects(integrations.read("personal", "gmail", "open_link", {}, undefined, undefined, ORIGIN),
    { status: 502, message: /does not support/ });
  assert.deepEqual(integrations.actions(), []);
});

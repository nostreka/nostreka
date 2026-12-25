// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = new EventTarget();
globalThis.document = { documentElement: { dataset: {} } };
const { agentSignInNote, exposesSecret, gatewayServerState, problemText, readPasted } = await import("../client/view/mcp-servers.js");

// Documentation snippets come in several shapes, and a value read as plain would be stored readable.
test("pasted JSON fills servers in every common shape and marks written values secret", () => {
  const env = { name: "TOKEN", value: "synthetic", sensitive: true };
  const transport = { type: "stdio", command: "npx", args: ["-y", "https://example.org//x,]"], env: [env] };
  const entry = `{ "command": "npx", "args": ["-y", "https://example.org//x,]",], "env": { "TOKEN": "synthetic" } }`;
  for (const text of [`{ "mcpServers": { "a": ${entry} } }`, `{ "servers": { "a": ${entry} } } // VS Code`,
    `{ "a": ${entry}, }`, `"a": ${entry},`, `{ "mcp": { "servers": { "a": ${entry} } } }`]) {
    assert.deepEqual(readPasted(text), [{ name: "a", unsupported: false, dropped: [], transport }]);
  }
  assert.deepEqual(readPasted(entry)[0].transport, transport);
  const [{ transport: { headers } }] = readPasted(JSON.stringify({ a: { url: "https://example.org", headers: {
    A: "Bearer ${TOKEN}", B: "${TOKEN:-synthetic}", C: "${input:key}", D: "Bearer synthetic" } } }));
  assert.deepEqual(headers.map(h => [h.value, h.sensitive]),
    [["Bearer ${TOKEN}", false], ["${TOKEN:-synthetic}", true], ["", true], ["Bearer synthetic", true]]);
  for (const text of ["", "npx -y server", "[1]", `{ "a": 1 }`, `{ "mcpServers": `]) assert.deepEqual(readPasted(text), []);
});

// Arguments and addresses can't be write-only, so a missed secret would be saved readable without a word.
test("a secret in an argument or address is noticed", () => {
  for (const args of [["--api-key", "x"], ["--token=x"], ["-e", "GITHUB_TOKEN=x"], ["--header", "Authorization: Bearer x"],
    ["https://example.org/?api_key=x"]]) assert.ok(exposesSecret({ type: "stdio", args }), args.join(" "));
  for (const args of [["-y", "server-github"], ["-e", "GITHUB_TOKEN"], ["--api-key", "${KEY}"], ["--token", "--verbose"],
    ["https://example.org/mcp"]]) assert.ok(!exposesSecret({ type: "stdio", args }), args.join(" "));
  assert.ok(exposesSecret({ type: "http", url: "https://example.org/mcp?token=x" }));
  assert.ok(!exposesSecret({ type: "http", url: "https://example.org/mcp?team=x" }));
});

// Each text is a claim. An older host, an unknown code and a hidden message must not read as "no reason given".
test("a failed server says what the agent reported and nothing more", () => {
  const failed = { provider: "Codex", definedBy: "agent" };
  const hint = "Check its configuration on the selected computer.";
  assert.equal(problemText({ ...failed, reason: { code: "http-status", value: "500" }, hasMessage: true }),
    "Codex couldn’t start it. The server answered with HTTP 500. " + hint);
  assert.equal(problemText({ ...failed, reason: null }), "Codex couldn’t start it. It didn’t say why. " + hint);
  assert.equal(problemText(failed), "Codex couldn’t start it. " + hint);
  for (const reason of [undefined, { code: "from-a-newer-engine" }, { code: "constructor" }]) {
    assert.match(problemText({ ...failed, reason, hasMessage: true }), /Its message is hidden/);
  }
  assert.doesNotMatch(problemText({ ...failed, hasMessage: true }, true), /hidden/);
  const signIn = { ...failed, signIn: { threadId: "t", providerThreadId: "p" } };
  assert.match(problemText({ ...signIn, signInExpired: true }), /^The sign-in expired/);
  assert.match(problemText({ ...signIn, signInExpired: false }), /Nobody has signed in yet/);
  assert.match(problemText(signIn), /isn’t one yet, or it expired/);
});

// Shared sign-in states drive whether a person gets one shared action, a sign-out button, or a thread fallback with an explanation.
test("shared sign-in state table covers live toggles, sign-out and unavailable servers", () => {
  const http = { enabled: true, transport: { type: "http", url: "https://mcp.example.org" } };
  const stdio = { enabled: true, transport: { type: "stdio", command: "npx", args: [] } };

  // Signed in: sign-out stays available even when server or sharing is off.
  assert.deepEqual(
    gatewayServerState({ server: { signIn: "signed-in" }, entry: { ...http, enabled: false }, gatewayEnabled: true, reported: false }),
    { text: "Signed in, but this server is off.", warning: false, sharedAction: null, signOut: true, threadSignIn: false, threadNote: "" },
  );
  assert.equal(
    gatewayServerState({ server: { signIn: "signed-in" }, entry: http, gatewayEnabled: false, reported: true }).threadSignIn,
    true,
  );
  assert.equal(
    gatewayServerState({ server: { signIn: "signed-in" }, entry: http, gatewayEnabled: true, reported: false }).text,
    "Signed in for every agent.",
  );
  assert.equal(
    gatewayServerState({ server: { signIn: "signed-in" }, entry: http, gatewayEnabled: true, reported: true }).sharedAction,
    "sign-in-again",
  );

  // Turned off without a token: nothing unless reported, then asks to turn on.
  assert.equal(gatewayServerState({ server: { signIn: "signed-out" }, entry: { ...http, enabled: false }, gatewayEnabled: true, reported: false }), null);
  assert.equal(
    gatewayServerState({ server: { signIn: "signed-out" }, entry: { ...http, enabled: false }, gatewayEnabled: true, reported: true }).warning,
    true,
  );

  // Local / insecure / no-sign-in / unreachable / labs-off fall back to thread sign-in with an explanation when reported.
  for (const [server, entry, match] of [
    [{ signIn: "no-sign-in", unavailable: "runs-locally" }, stdio, /starts with a command.*while the agent’s session is active/],
    [{ signIn: "no-sign-in", unavailable: "insecure-address" }, http, /needs an https:\/\/ address.*while the agent’s session is active/],
    [{ signIn: "no-sign-in" }, http, /doesn’t offer a shared sign-in.*while the agent’s session is active/],
    [{ signIn: "unreachable" }, http, /didn’t answer.*while the agent’s session is active/],
    [{ signIn: "signed-out", unavailable: "labs-off" }, http, /Turn on shared sign-in above.*while the agent’s session is active/],
  ]) {
    const res = gatewayServerState({ server, entry, gatewayEnabled: false, reported: true });
    assert.equal(res.threadSignIn, true);
    assert.match(res.threadNote, match);
  }
  assert.equal(gatewayServerState({ server: { signIn: "unreachable" }, entry: http, gatewayEnabled: true, reported: false, hasNonSignInFailure: true }), null);
  assert.match(gatewayServerState({ server: { signIn: "unreachable" }, entry: http, gatewayEnabled: true, reported: false }).text, /didn’t answer/);

  // Signed out with sharing on: offers one shared Sign in action.
  assert.equal(gatewayServerState({ server: { signIn: "signed-out" }, entry: http, gatewayEnabled: true, reported: false }).sharedAction, "sign-in");
  assert.equal(gatewayServerState({ server: { signIn: "signed-out" }, entry: http, gatewayEnabled: true, reported: true }).threadSignIn, false);

  // Agent-configured server notes distinguish copyable https/localhost, already copied, plain HTTP, stdio and SSE.
  assert.match(agentSignInNote({ agent: "Codex", transport: { type: "http", url: "https://mcp.example.org" }, copied: false }), /copy the server/);
  assert.match(agentSignInNote({ agent: "Codex", transport: { type: "http", url: "http://localhost:8080" }, copied: false }), /copy the server/);
  assert.match(agentSignInNote({ agent: "Codex", transport: { type: "http", url: "https://mcp.example.org" }, copied: true }), /separate sign-in/);
  assert.match(agentSignInNote({ agent: "Codex", transport: { type: "http", url: "http://example.org" }, copied: false }), /https:\/\//);
  assert.match(agentSignInNote({ agent: "Codex", transport: { type: "stdio", command: "npx", args: [] }, copied: false }), /command/);
  assert.match(agentSignInNote({ agent: "Codex", transport: null, copied: false }), /SSE/);
});

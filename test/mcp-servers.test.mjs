// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = new EventTarget();
globalThis.document = { documentElement: { dataset: {} } };
const { exposesSecret, problemText, readPasted } = await import("../client/view/mcp-servers.js");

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

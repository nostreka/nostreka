// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, settings } from "../build/seszat/tet/integration-mail.mjs";

const config = settings({ protocol: "jmap", sessionUrl: "https://mx.example/.well-known/jmap", tokenEnv: "TEST_TOKEN" });
const window = { since: "2026-01-01T00:00:00Z", asOf: "2026-01-02T00:00:00Z" };

async function fixture(t, respond, session = {}) {
  const state = new Map();
  const calls = [];
  const ctx = {
    state, now: () => Date.parse(window.asOf), timeZone: "Europe/Warsaw",
    secret: field => field === "tokenEnv" ? "fixture" : undefined,
    async fetch(url, init) {
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.Authorization, "Bearer fixture");
      if (url === config.sessionUrl) return Response.json({ apiUrl: "https://mx.example/jmap",
        primaryAccounts: { "urn:ietf:params:jmap:mail": "account" }, ...session });
      calls.push(url);
      assert.equal(url, "https://mx.example/jmap");
      const { methodCalls, using } = JSON.parse(init.body);
      const [[method, args, tag]] = methodCalls;
      assert.equal(args.accountId, "account");
      assert.ok(using.includes("urn:ietf:params:jmap:mail"));
      const data = respond(method, args);
      return data instanceof Response ? data : Response.json({ methodResponses: [[method, { accountId: "account", ...data }, tag]] });
    },
  };
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(config, ctx).connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  async function call(name, args) {
    const result = await run(name, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return { client, call, run, calls };
}

// Prevent silently promoting draft edits or bypassing confirmation on submission.
test("mail tool authority", async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name,
    tool.annotations?.readOnlyHint ? "read" : tool._meta["nostreka/class"]])), {
    search_mail: "read", read_mail_thread: "read", read_mail: "read", list_mail_senders: "read",
    draft_mail: "act", delete_draft: "act", send_mail: "confirm", change_token: "read", read_changes: "read",
  });
});

const messages = [
  { id: "ordinary", subject: "Security warning", threadId: "thread", textBody: [{ partId: "1" }],
    bodyValues: { 1: { value: "Hello".repeat(4000) } }, attachments: [{ blobId: "blob", name: "memo.txt", size: 21 }] },
  { id: "code", subject: "Kod weryfikacyjny", preview: "123456" },
  { id: "link", subject: "Hello", bodyValues: { html: { value: '<a href="https://example.org/reset/abc">Open</a>' } } },
  { id: "magic", subject: "Hello", bodyValues: { text: { value: "https://example.org/sign-in/abc" } } },
  { id: "normal", subject: "Meeting" },
];

// Catch access secrets leaking through summaries, alternate HTML parts, direct reads or observation.
test("search, thread, plain text, attachments and new mail all apply the same filter", async t => {
  const ids = messages.map(message => message.id);
  const { call } = await fixture(t, (method, args) => {
    switch (method) {
      case "Email/query":
        assert.equal(args.filter.text, "invoice");
        return { ids, total: ids.length };
      case "Thread/get": return { list: [{ emailIds: ids }] };
      case "Email/get": return { state: "initial", list: messages.filter(item => args.ids.includes(item.id)) };
      case "Email/changes":
        assert.equal(args.sinceState, "initial");
        return { created: ids, updated: ["other"], destroyed: [], newState: "more" };
      default: assert.fail(method);
    }
  });
  const results = await call("search_mail", { text: "invoice" });
  assert.equal(results.withheld, 3);
  assert.deepEqual(results.messages.map(item => item.id), ["ordinary", "normal"]);
  const thread = await call("read_mail_thread", { id: "thread" });
  assert.deepEqual(thread.messages.map(item => item.id), ["normal", "ordinary"]);
  assert.deepEqual(await call("read_mail", { id: "code" }), { message: null, withheld: 1 });
  const { message } = await call("read_mail", { id: "ordinary" });
  assert.match(message.body, /^Hello.*\[truncated\]$/);
  assert.ok(message.untrusted.includes("body"));
  assert.equal(message.attachments[0].name, "memo.txt");
  assert.equal((await call("change_token")).token, "initial");
  assert.equal((await call("change_token")).token, "more");
  const page = await call("read_changes", window);
  assert.equal(page.withheld, 3);
  assert.deepEqual(page.records.map(record => record.id), ["ordinary", "normal"]);
  assert.ok(page.records.every(record => record.available && !record.data.body));
});

// Catch stale confirmations, repeated sends, and permanent deletion during replacement or discard.
test("only the current saved draft can be sent once", async t => {
  const saved = new Map();
  const submissions = [];
  const { call, run } = await fixture(t, (method, args) => {
    switch (method) {
      case "Mailbox/get": return { list: ["drafts", "sent", "trash"].map(role => ({ id: role, role })) };
      case "Identity/get": return { list: [{ id: "sender", email: "me@example.org", maySend: true }] };
      case "Email/get": return { state: "current", list: args.ids.map(id => saved.get(id)) };
      case "Email/set": {
        assert.ok(!args.destroy);
        const result = { updated: {}, newState: "current" };
        if (args.create) {
          const id = "draft" + saved.size;
          saved.set(id, { ...args.create.item, id });
          result.created = { item: { id } };
        }
        for (const [id, patch] of Object.entries(args.update ?? {})) {
          assert.equal(args.ifInState, "current");
          assert.deepEqual(patch.mailboxIds, { trash: true });
          Object.assign(saved.get(id), patch);
          result.updated[id] = null;
        }
        return result;
      }
      case "EmailSubmission/set":
        submissions.push(args.create.item);
        return { created: { item: { id: "sent" } } };
      default: assert.fail(method);
    }
  });
  assert.equal((await call("list_mail_senders")).senders[0].email, "me@example.org");
  const input = { to: ["you@example.org"], subject: "Test", body: "First" };
  const draft = await call("draft_mail", input);
  const old = { id: draft.id, draftVersion: draft.draftVersion };
  saved.get(draft.id).subject = "Changed";
  assert.equal((await run("send_mail", old)).isError, true);
  const fresh = (await call("read_mail", { id: draft.id })).message;
  assert.notEqual(fresh.draftVersion, old.draftVersion);
  const edited = await call("draft_mail", { ...input, id: draft.id, body: "Second" });
  assert.deepEqual(saved.get(draft.id).mailboxIds, { trash: true });
  const action = { id: edited.id, draftVersion: edited.draftVersion };
  assert.equal((await call("send_mail", action)).submissionId, "sent");
  assert.equal((await run("send_mail", action)).isError, true);
  assert.deepEqual(submissions, [{ emailId: edited.id, identityId: "sender" }]);
  const discarded = await call("draft_mail", input);
  await call("delete_draft", { id: discarded.id });
  assert.deepEqual(saved.get(discarded.id).mailboxIds, { trash: true });
});

// Catch credential forwarding to advertised hosts and authentication errors hidden as generic failures.
test("only same-origin JMAP requests receive authorization", async t => {
  assert.throws(() => settings({ ...config, protocol: "imap" }));
  const bad = await fixture(t, undefined, { apiUrl: "https://other.example/jmap" });
  assert.equal((await bad.run("list_mail_senders")).isError, true);
  assert.deepEqual(bad.calls, []);
  const { run } = await fixture(t, () => new Response("private response", { status: 401 }));
  const result = await run("list_mail_senders");
  assert.equal(result._meta["nostreka/status"], "needs_sign_in");
  assert.doesNotMatch(JSON.stringify(result), /private response/);
});

// Catches a missing mail registration or a send that reaches JMAP before the person confirms it.
test("the home queues a saved draft for confirmation without submitting it", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected JMAP request before confirmation.");
  });
  const integrations = createIntegrations([{ id: "inbox", name: "Inbox",
    builtin: { kind: "mail", ...config }, spaces: ["personal"] }], { db });
  assert.deepEqual(integrations.list("personal").map(row => row.id), ["inbox"]);
  const { status, tools } = await integrations.inspect("personal", "inbox");
  assert.equal(status, "available");
  const classes = Object.fromEntries(tools.map(tool => [tool.name, tool.class]));
  assert.equal(classes.search_mail, "read");
  assert.equal(classes.draft_mail, "act");
  assert.equal(classes.send_mail, "confirm");
  const action = await integrations.act("personal", "inbox", "send_mail", {
    id: "draft", draftVersion: "a".repeat(64),
  });
  assert.equal(action.status, "pending");
  assert.equal(fetch.mock.callCount(), 0);
});

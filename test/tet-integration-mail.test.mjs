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

// Prevent silently promoting draft edits, bypassing confirmation on submission, or IMAP drifting from JMAP.
test("mail tool authority is the same for JMAP and IMAP", async t => {
  for (const { client } of [await fixture(t), await imapFixture(t)]) {
    const { tools } = await client.listTools();
    assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name,
      tool.annotations?.readOnlyHint ? "read" : tool._meta["nostreka/class"]])), {
      search_mail: "read", read_mail_thread: "read", read_mail: "read", list_mail_senders: "read",
      draft_mail: "act", send_mail: "confirm", delete_draft: "act", move_mail: "act", flag_mail: "act",
      change_token: "read", read_changes: "read",
    });
  }
});

const ordinary = ["Jak działa 2FA?", "Kod produktu 2026", "Kod rabatowy 2026"];
const messages = [
  ...ordinary.map((subject, i) => ({ id: String(i), subject, preview: subject })),
  { id: "ordinary", subject: "Security warning", threadId: "thread", textBody: [{ partId: "1" }],
    bodyValues: { 1: { value: "Hello".repeat(4000) } }, attachments: [{ blobId: "blob", name: "memo.txt", size: 21 }] },
  { id: "code", subject: "Kod weryfikacyjny", preview: "123456. Keep this.", textBody: [{ partId: "1" }],
    bodyValues: { 1: { value: "123456. Keep this. https://example.org/sign-in/abc" } } },
  { id: "link", subject: "Hello", bodyValues: { html: { value: '<a href="https://example.org/reset/abc">Open</a>' } } },
  { id: "magic", subject: "Hello", bodyValues: { text: { value: "https://example.org/sign-in/abc" } } },
  { id: "normal", subject: "Meeting" },
];

const codeExamples = [
  ["G-482913 is your Google verification code", "G-482913"],
  ["Hasło jednorazowe: 99182", "99182"],
  ["hasło SMS: 482913", "482913"],
  ["hasło do autoryzacji 482913", "482913"],
  ["one-time password: 482913", "482913"],
  ["99182", "99182", "Hasło jednorazowe"],
  ["123456 to Twój kod Uber", "123456"],
  ["482913 is your Uber code", "482913"],
  ["Twój kod Uber: 1234", "1234"],
  ["Kod dostępu 482913", "482913"],
  ["Kod SMS: 482913", "482913"],
  ["Twój kod BLIK 123456", "123456"],
  ["Your verification code: 4 8 2 9 1 3", "4 8 2 9 1 3"],
  ["Kod weryfikacyjny: ABC-DEF", "ABC-DEF"],
  ["Your one-time code is WDJB-MJHT", "WDJB-MJHT"],
  ["Kod logowania: 12 34 56", "12 34 56"],
  ["Twój kod to 123 456", "123 456"],
  ["Your verification code: ABCDEF", "ABCDEF"],
  ["Potwierdzenie zamówienia 88231, kod pocztowy 62-045, kwota 1299 zł, dostawa 28.12.2026"],
  ["Kod produktu 2026, kod rabatowy 2026"],
  ["Order code 63951, booking code 985511, ZIP code 41300"],
  ["Promo code 2026, product code 5678, bar code 12345678"],
  ["Kod QR 1234, kod rezerwacji 4567, kod zamówienia 1234"],
];

// Catch access secrets leaking through summaries, alternate HTML parts, direct reads or observation.
test("search, thread, plain text, attachments and new mail all apply the same filter", async t => {
  const examples = codeExamples.map(([value, , subject = "Wiadomość"], i) => ({ id: "example" + i, subject,
    textBody: [{ partId: "1" }], bodyValues: { 1: { value } } }));
  const ids = messages.map(message => message.id);
  const { call } = await fixture(t, (method, args) => {
    switch (method) {
      case "Email/query":
        assert.equal(args.filter.text, "invoice");
        return { ids, total: ids.length };
      case "Thread/get": return { list: [{ emailIds: ids }] };
      case "Email/get": return { state: "initial", list: [...messages, ...examples].filter(item => args.ids.includes(item.id)) };
      case "Email/changes":
        assert.equal(args.sinceState, "initial");
        return { created: ids, updated: ["other"], destroyed: [], newState: "more" };
      default: assert.fail(method);
    }
  });
  for (const [i, [value, code]] of codeExamples.entries()) {
    const { message } = await call("read_mail", { id: examples[i].id });
    assert.equal(message.body, code ? value.replace(code, "[one-time code withheld]") : value);
    assert.equal(message.preview, message.body);
  }
  const results = await call("search_mail", { text: "invoice" });
  assert.equal(results.withheld, 3);
  assert.deepEqual(results.messages.map(item => item.id), ids);
  const thread = await call("read_mail_thread", { id: "thread" });
  assert.deepEqual(thread.messages.map(item => item.id), ids.toReversed());
  for (const [i, subject] of ordinary.entries()) {
    assert.equal(results.messages[i].subject, subject);
    assert.equal(thread.messages.at(-1 - i).preview, subject);
    assert.equal((await call("read_mail", { id: String(i) })).message.subject, subject);
  }
  const code = await call("read_mail", { id: "code" });
  assert.match(code.message.body, /one-time code withheld.*Keep this/);
  assert.match(code.message.body, /sign-in link withheld/);
  assert.deepEqual(results.messages.find(item => item.id === "link").withheld, ["sign-in link"]);
  assert.doesNotMatch(JSON.stringify([results, thread, code]), /123456|example.org/);
  const { message } = await call("read_mail", { id: "ordinary" });
  assert.match(message.body, /^Hello.*\[truncated\]$/);
  assert.ok(message.untrusted.includes("body"));
  assert.equal(message.attachments[0].name, "memo.txt");
  assert.equal((await call("change_token")).token, "initial");
  assert.equal((await call("change_token")).token, "more");
  const page = await call("read_changes", window);
  assert.equal(page.withheld, 3);
  assert.deepEqual(page.records.map(record => record.id), ids);
  assert.doesNotMatch(JSON.stringify(page), /123456|example.org/);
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

// Catch the home leaking a code, clipping the approval, or submitting a changed draft on an old click.
test("only the person sees the full saved draft and can send that version", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  process.env.TEST_TOKEN = process.env.TEST_IMAP_PASSWORD = "fixture";
  t.after(() => { delete process.env.TEST_TOKEN; delete process.env.TEST_IMAP_PASSWORD; });
  const body = "OTP: 123456\n" + "Long message. ".repeat(1400);
  const attachments = [{ name: "memo.txt", type: "text/plain", size: 21 }];
  const draft = { id: "draft", from: [{ email: "me@example.org" }], to: [{ email: "you@example.org" }],
    subject: "Test", textBody: [{ partId: "1" }], htmlBody: [{ partId: "2" }],
    bodyValues: { 1: { value: body }, 2: { value: "<p>Alternative text</p>" } }, attachments,
    keywords: { $draft: true }, mailboxIds: { drafts: true } };
  const submissions = [];
  const fetch = async (url, init) => {
    if (url === config.sessionUrl) return Response.json({ apiUrl: "https://mx.example/jmap",
      primaryAccounts: { "urn:ietf:params:jmap:mail": "account" } });
    const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
    const data = {
      "Email/get": { list: [draft] },
      "Mailbox/get": { list: ["drafts", "sent"].map(role => ({ id: role, role })) },
      "Identity/get": { list: [{ id: "sender", email: "me@example.org" }] },
      "EmailSubmission/set": { created: { item: { id: "sent" } } },
    };
    if (method === "EmailSubmission/set") submissions.push(args.create.item.emailId);
    return Response.json({ methodResponses: [[method, { accountId: "account", ...data[method] }, tag]] });
  };
  const mail = fakeMail();
  const imapId = mail.deliver("Robocze", { from: "me@example.org", to: "you@example.org", subject: "Test",
    text: body, raw: body, flags: new Set(["\\Draft"]), attachments });
  const builtins = { mail: { kind: "mail", settings, createServer: (config, ctx) => createServer(config, ctx, mail.libs) } };
  const home = createIntegrations([{ id: "inbox", name: "Inbox", builtin: { kind: "mail", ...config } },
    { id: "imap", name: "IMAP", builtin: { kind: "mail", ...imapInput } }], { db, builtins, fetch });
  for (const [bank, id, saved, sent] of [["inbox", draft.id, draft, submissions], ["imap", imapId, mail.find(imapId), mail.sent]]) {
    async function queue() {
      const result = await home.read("personal", bank, "read_mail", { id });
      const { draftVersion } = result.structuredContent.message;
      const action = await home.act("personal", bank, "send_mail", { id, draftVersion });
      assert.equal(action.status, "pending");
      assert.doesNotMatch(JSON.stringify([result, action]), /123456/);
      const { args } = home.action(action.actionId);
      assert.equal(args.from[0].email, "me@example.org");
      assert.equal(args.to[0].email, "you@example.org");
      assert.equal(args.subject, saved.subject);
      assert.equal(args.body, body);
      assert.equal(args.htmlText, bank === "inbox" ? "Alternative text" : undefined);
      assert.equal(args.attachments[0].name, "memo.txt");
      return action.actionId;
    }
    const stale = await queue();
    saved.subject = "Changed";
    assert.equal((await home.resolve(stale, true)).status, "failed");
    const fresh = await queue();
    assert.notEqual(fresh, stale);
    assert.equal(sent.length, 0);
    const receipt = await home.resolve(fresh, true);
    assert.equal(receipt.status, "done");
    assert.doesNotMatch(JSON.stringify(receipt), /123456/);
    assert.equal(sent.length, 1);
  }
  assert.deepEqual(submissions, ["draft"]);
  assert.equal(mail.sent[0].raw, body);
});

// Catches a JMAP move or flag that destroys mail or rewrites anything beyond mailboxes and keywords.
test("JMAP move and flag only patch mailboxes and keywords", async t => {
  const updates = [];
  const { call, run } = await fixture(t, (method, args) => {
    switch (method) {
      case "Mailbox/get": return { list: [{ id: "a", name: "Archive", role: "archive" }, { id: "p", name: "Projekty", role: null }] };
      case "Email/set":
        assert.ok(!args.destroy && !args.create);
        updates.push(args.update);
        return { updated: Object.fromEntries(Object.keys(args.update).map(id => [id, null])) };
      default: assert.fail(method);
    }
  });
  assert.deepEqual(await call("move_mail", { id: "m", mailbox: "archive" }), { id: "m", movedTo: "Archive" });
  assert.deepEqual(await call("move_mail", { id: "m", mailbox: "Projekty" }), { id: "m", movedTo: "Projekty" });
  assert.equal((await run("move_mail", { id: "m", mailbox: "Nowhere" })).isError, true);
  assert.deepEqual(await call("flag_mail", { id: "m", flagged: true, seen: false }), { id: "m", flagged: true, seen: false });
  assert.deepEqual(updates, [{ m: { mailboxIds: { a: true } } }, { m: { mailboxIds: { p: true } } },
    { m: { "keywords/$flagged": true, "keywords/$seen": null } }]);
});

const imapInput = { protocol: "imap", imapHost: "IMAP.example.org", username: "me@example.org",
  passwordEnv: "TEST_IMAP_PASSWORD", smtpHost: "smtp.example.org", smtpTls: "starttls", draftsMailbox: "Robocze" };
const imapConfig = settings(imapInput);

// A stand-in for imapflow and nodemailer: mailboxes of parsed messages and the calls the provider makes.
// It has no delete or expunge, so any permanent deletion fails the test.
function fakeMail() {
  const boxes = new Map();
  const mail = { boxes, sent: [], connections: [], smtp: [], failAuth: false, failSmtp: undefined };
  const box = (path, use) => boxes.set(path, { validity: 7n, next: 1, use, messages: new Map() });
  box("INBOX", "\\Inbox"); box("Robocze"); box("Sent", "\\Sent"); box("Trash", "\\Trash");
  box("Archive", "\\Archive"); box("Projekty");
  let clock = Date.parse("2026-01-01T10:00:00Z");
  mail.deliver = (path, message) => {
    const target = boxes.get(path);
    const uid = target.next++;
    target.messages.set(uid, { flags: new Set(), date: new Date(clock += 60_000), from: "sender@example.org",
      to: "me@example.org", ...message, uid });
    return `${target.validity}:${uid}:${path}`;
  };
  mail.find = id => {
    const [, validity, uid, path] = /^(\d+):(\d+):(.+)$/.exec(id);
    return String(boxes.get(path).validity) === validity ? boxes.get(path).messages.get(Number(uid)) : undefined;
  };
  const range = value => String(value).split(",").flatMap(part => {
    const [from, to = from] = part.split(":").map(Number);
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
  const contains = (value, wanted) => String(value ?? "").toLowerCase().includes(wanted.toLowerCase());
  const matches = (message, query) => Object.entries(query).every(([name, value]) => {
    switch (name) {
      case "all": return true;
      case "deleted": return message.flags.has("\\Deleted") === value;
      case "text": return [message.subject, message.text, message.html].some(field => contains(field, value));
      case "uid": return range(value).includes(message.uid);
      case "or": return value.some(part => matches(message, part));
      case "header": return Object.entries(value).every(([header, wanted]) => contains({
        "message-id": message.messageId, references: message.references, "in-reply-to": message.inReplyTo }[header], wanted));
      default: assert.fail("Unexpected search " + name);
    }
  });
  const address = value => value?.split(",").map(item => {
    const [, name, email] = /^\s*(?:(.*?)\s*<)?([^<>\s]+)>?\s*$/.exec(item);
    return { name: name ?? "", address: email };
  });
  const leaves = message => [
    message.text !== undefined && { type: "text/plain", content: message.text },
    message.html !== undefined && { type: "text/html", content: message.html },
    ...(message.attachments ?? []).map(({ name, type, size }) => ({ type, size, disposition: "attachment",
      dispositionParameters: { filename: name } })),
  ].filter(Boolean).map((leaf, index) => ({ ...leaf, part: String(index + 1) }));

  class ImapFlow {
    constructor(options) { this.options = options; mail.connections.push(options); }
    on() {}
    async connect() {
      if (mail.failAuth) throw Object.assign(new Error("[AUTHENTICATIONFAILED] Invalid credentials fixture"), { authenticationFailed: true });
    }
    async logout() {}
    close() {}
    async list({ specialUseHints }) {
      return [...boxes].map(([path, entry]) => {
        const hint = Object.keys(specialUseHints).find(name => specialUseHints[name] === path);
        return { path, name: path, flags: new Set(), specialUse: hint ? "\\" + hint[0].toUpperCase() + hint.slice(1) : entry.use };
      });
    }
    async status(path) {
      const entry = boxes.get(path);
      return { path, uidNext: entry.next, uidValidity: entry.validity };
    }
    async getMailboxLock(path) {
      this.box = boxes.get(path);
      this.mailbox = { path, uidValidity: this.box.validity, uidNext: this.box.next };
      return { release() {} };
    }
    async search(query, options) {
      assert.equal(options.uid, true);
      return [...this.box.messages.values()].filter(message => matches(message, query)).map(message => message.uid);
    }
    async fetchAll(uids, query, options) {
      assert.equal(options.uid, true);
      return range(uids).map(uid => this.box.messages.get(uid)).filter(Boolean).map(message => {
        const parts = leaves(message);
        return { uid: message.uid, flags: message.flags, internalDate: message.date,
          envelope: { subject: message.subject, from: address(message.from), to: address(message.to), cc: address(message.cc),
            bcc: address(message.bcc), messageId: message.messageId, inReplyTo: message.inReplyTo },
          bodyStructure: parts.length === 1 ? { ...parts[0], part: undefined } : { type: "multipart/mixed", childNodes: parts },
          headers: Buffer.from(message.references ? `References: ${message.references}\r\n\r\n` : "\r\n") };
      });
    }
    async downloadMany(uid, parts, options) {
      assert.equal(options.uid, true);
      const all = leaves(this.box.messages.get(Number(uid)));
      return Object.fromEntries(parts.map(part => [part, { meta: { charset: "utf-8" },
        content: Buffer.from(all.find(leaf => leaf.part === part).content) }]));
    }
    async fetchOne(uid, query) {
      assert.equal(query.source, true);
      return { uid: Number(uid), source: Buffer.from(this.box.messages.get(Number(uid)).raw) };
    }
    async append(path, raw, flags) {
      const text = raw.toString();
      const [head, ...body] = text.split("\r\n\r\n");
      const header = name => new RegExp(`^${name}: (.*)$`, "im").exec(head.replace(/\r\n\s+/g, " "))?.[1];
      const id = mail.deliver(path, { raw: text, flags: new Set(flags), subject: header("Subject"), from: header("From"),
        to: header("To"), messageId: header("Message-ID"), text: body.join("\r\n\r\n").replace(/\r\n$/, "") });
      return { destination: path, uid: Number(id.split(":")[1]), uidValidity: boxes.get(path).validity };
    }
    async messageMove(uid, destination, options) {
      assert.equal(options.uid, true);
      const message = this.box.messages.get(Number(uid));
      this.box.messages.delete(Number(uid));
      const id = mail.deliver(destination, { ...message, date: message.date });
      return { path: this.mailbox.path, destination, uidValidity: boxes.get(destination).validity,
        uidMap: new Map([[Number(uid), Number(id.split(":")[1])]]) };
    }
    async messageFlagsAdd(uid, flags, options) {
      assert.equal(options.uid, true);
      for (const flag of flags) this.box.messages.get(Number(uid)).flags.add(flag);
      return true;
    }
    async messageFlagsRemove(uid, flags, options) {
      assert.equal(options.uid, true);
      for (const flag of flags) this.box.messages.get(Number(uid)).flags.delete(flag);
      return true;
    }
  }
  mail.libs = {
    ImapFlow,
    createTransport(options) {
      mail.smtp.push(options);
      return {
        async sendMail({ envelope, raw }) {
          if (mail.failSmtp) throw Object.assign(new Error("535 fixture"), { code: mail.failSmtp });
          mail.sent.push({ envelope, raw: raw.toString() });
          return { messageId: "<generated@example.org>" };
        },
        close() {},
      };
    },
  };
  return mail;
}

async function imapFixture(t, mail = fakeMail()) {
  const state = new Map();
  const ctx = {
    state, now: () => Date.parse(window.asOf), timeZone: "Europe/Warsaw",
    secret: field => field.endsWith("Env") && imapConfig[field] === "TEST_IMAP_PASSWORD" ? "fixture" : undefined,
  };
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(imapConfig, ctx, mail.libs).connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  async function call(name, args) {
    const result = await run(name, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return { client, call, run, mail, state };
}

// Catches IMAP search, threading, drafting, moving or flagging drifting from the JMAP behaviour or deleting mail.
test("IMAP search, thread, draft, move and flag", async t => {
  const { call, run, mail } = await imapFixture(t);
  const root = mail.deliver("INBOX", { subject: "Plan wyjazdu", text: "Jedziemy w piątek?", messageId: "<a@example.org>" });
  mail.deliver("Sent", { subject: "Re: Plan wyjazdu", text: "Tak.", from: "me@example.org", messageId: "<b@example.org>",
    inReplyTo: "<a@example.org>", references: "<a@example.org>" });
  const reply = mail.deliver("INBOX", { subject: "Re: Plan wyjazdu", html: "<p>Super, <b>do zobaczenia</b></p>",
    messageId: "<c@example.org>", references: "<a@example.org> <b@example.org>" });
  const other = mail.deliver("Projekty", { subject: "Faktura", text: "W załączniku.", attachments: [
    { name: "faktura.pdf", type: "application/pdf", size: 2048 }] });

  const found = await call("search_mail", { text: "plan" });
  assert.deepEqual(found.messages.map(item => item.subject), ["Re: Plan wyjazdu", "Re: Plan wyjazdu", "Plan wyjazdu"]);
  assert.equal(found.total, 3);
  assert.equal(found.messages[0].preview, "Super, do zobaczenia");
  assert.deepEqual(found.messages[0].untrusted, ["from", "subject", "preview"]);
  assert.equal((await call("search_mail", {})).total, 4);

  const thread = await call("read_mail_thread", { id: found.messages[0].threadId });
  assert.equal(found.messages[0].threadId, "<a@example.org>");
  assert.deepEqual(thread.messages.map(item => item.id), [reply, thread.messages[1].id, root]);
  assert.equal(thread.total, 3);
  const { message } = await call("read_mail", { id: other });
  assert.deepEqual(message.attachments.map(item => item.name), ["faktura.pdf"]);
  assert.equal(message.body, "W załączniku.");

  assert.deepEqual((await call("list_mail_senders")).senders, [{ email: "me@example.org", name: null }]);
  const draft = await call("draft_mail", { to: ["you@example.org"], subject: "Plan", body: "Friday" });
  assert.match(draft.id, /^7:1:Robocze$/);
  assert.equal(draft.body, "Friday");
  assert.match(draft.draftVersion, /^[0-9a-f]{64}$/);
  assert.ok(mail.find(draft.id).flags.has("\\Draft"));
  assert.equal((await run("draft_mail", { from: "other@example.org", to: ["you@example.org"], subject: "x", body: "" })).isError, true);

  const archived = await call("move_mail", { id: other, mailbox: "archive" });
  assert.equal(archived.movedTo, "Archive");
  assert.equal(mail.find(archived.id).subject, "Faktura");
  assert.equal(mail.find(other), undefined);
  assert.equal((await call("move_mail", { id: archived.id, mailbox: "Projekty" })).movedTo, "Projekty");
  assert.equal((await run("move_mail", { id: archived.id, mailbox: "Projekty" })).content[0].text, "Message not found.");

  assert.deepEqual(await call("flag_mail", { id: reply, flagged: true, seen: true }), { id: reply, flagged: true, seen: true });
  assert.deepEqual([...mail.find(reply).flags], ["\\Flagged", "\\Seen"]);
  await call("flag_mail", { id: reply, seen: false });
  assert.deepEqual([...mail.find(reply).flags], ["\\Flagged"]);
  assert.equal((await run("flag_mail", { id: reply })).isError, true);
});

const secretMessages = [
  { subject: "Security warning", text: "Hello".repeat(4000), attachments: [{ name: "memo.txt", type: "text/plain", size: 21 }] },
  { subject: "Kod weryfikacyjny", text: "123456. Keep this." },
  { subject: "Hello", html: '<a href="https://example.org/reset/abc">Open</a>' },
  { subject: "Hello", text: "https://example.org/sign-in/abc" },
  { subject: "Meeting", text: "At noon." },
  ...ordinary.map(subject => ({ subject, text: subject })),
];

// Catches access secrets leaking from IMAP through summaries, HTML parts, direct reads or new-mail records.
test("IMAP search, read and new mail apply the same access-secret filter", async t => {
  const { call, mail } = await imapFixture(t);
  assert.equal((await call("change_token")).token, "7.1");
  const ids = secretMessages.map(message => mail.deliver("INBOX", message));
  const results = await call("search_mail", {});
  assert.equal(results.withheld, 3);
  assert.deepEqual(results.messages.map(item => item.id), ids.toReversed());
  for (const [i, subject] of ordinary.entries()) {
    const id = ids[5 + i];
    assert.equal(results.messages.find(item => item.id === id).subject, subject);
    assert.equal((await call("read_mail_thread", { id })).messages[0].preview, subject);
    assert.equal((await call("read_mail", { id })).message.body, subject);
  }
  const code = await call("read_mail", { id: ids[1] });
  assert.match(code.message.body, /one-time code withheld.*Keep this/);
  const link = await call("read_mail_thread", { id: ids[2] });
  assert.deepEqual(link.messages[0].withheld, ["sign-in link"]);
  assert.doesNotMatch(JSON.stringify([results, link, code]), /123456|https:/);
  const { message } = await call("read_mail", { id: ids[0] });
  assert.match(message.body, /^Hello.*\[truncated\]$/);
  assert.ok(message.untrusted.includes("body"));
  assert.equal(message.draftVersion, undefined);
  assert.equal((await call("change_token")).token, "7.9");
  const page = await call("read_changes", window);
  assert.equal(page.withheld, 3);
  assert.deepEqual(page.records.map(record => record.id), ids);
  assert.doesNotMatch(JSON.stringify(page), /123456|https:/);
  assert.ok(page.records.every(record => record.available && record.version === "7.8" && !record.data.body));
});

// Catches a stale or replaced IMAP draft being sent, a second send, or a sent draft left in Drafts.
test("IMAP sends only the current saved draft, once, over SMTP", async t => {
  const { call, run, mail } = await imapFixture(t);
  const input = { to: ["you@example.org"], subject: "Test", body: "First" };
  const first = await call("draft_mail", input);
  mail.find(first.id).subject = "Changed";
  const stale = { id: first.id, draftVersion: first.draftVersion };
  assert.equal((await run("send_mail", stale)).content[0].text, "Read and confirm the draft again.");
  assert.notEqual((await call("read_mail", { id: first.id })).message.draftVersion, first.draftVersion);

  const edited = await call("draft_mail", { ...input, id: first.id, body: "Second" });
  assert.equal(edited.replaced, true);
  assert.notEqual(edited.draftVersion, first.draftVersion);
  assert.equal(mail.find(first.id), undefined);
  assert.equal(mail.boxes.get("Trash").messages.size, 1);
  assert.equal((await run("send_mail", stale)).content[0].text, "Expected an unsent draft in Drafts.");

  const action = { id: edited.id, draftVersion: edited.draftVersion };
  const raw = mail.find(edited.id).raw;
  const sent = await call("send_mail", action);
  assert.deepEqual(sent, { submissionId: /^Message-ID: (.*)$/im.exec(raw)[1], filed: true });
  assert.deepEqual(mail.sent, [{ envelope: { from: "me@example.org", to: ["you@example.org"] }, raw }]);
  assert.equal(mail.boxes.get("Robocze").messages.size, 0);
  const [filed] = mail.boxes.get("Sent").messages.values();
  assert.equal(filed.raw, raw);
  assert.deepEqual([...filed.flags], ["\\Seen"]);
  assert.equal((await run("send_mail", action)).isError, true);
  assert.equal(mail.sent.length, 1);
  assert.deepEqual(mail.smtp[0], { host: "smtp.example.org", port: 587, secure: false, requireTLS: true,
    auth: { user: "me@example.org", pass: "fixture" }, connectionTimeout: 15_000, greetingTimeout: 15_000,
    socketTimeout: 30_000, logger: false });
});

// Catches a lost sign-in status or credentials leaking into errors on IMAP and SMTP authentication failures.
test("IMAP and SMTP authentication failures ask for sign-in", async t => {
  assert.deepEqual(imapConfig, { ...imapInput, imapHost: "imap.example.org", imapPort: 993, imapTls: "tls",
    smtpPort: 587, smtpUsername: "me@example.org", smtpPasswordEnv: "TEST_IMAP_PASSWORD", address: "me@example.org" });
  assert.throws(() => settings({ ...imapInput, username: "me" }), /address/);
  assert.throws(() => settings({ ...imapInput, imapTls: "none" }));
  const { call, run, mail, state } = await imapFixture(t);
  const draft = await call("draft_mail", { to: ["you@example.org"], subject: "Test", body: "Body" });
  mail.failSmtp = "EAUTH";
  const action = { id: draft.id, draftVersion: draft.draftVersion };
  const refused = await run("send_mail", action);
  assert.equal(refused._meta["nostreka/status"], "needs_sign_in");
  assert.equal(state.get("send." + draft.id), undefined);
  mail.failSmtp = undefined;
  assert.equal((await call("send_mail", action)).filed, true);
  mail.failAuth = true;
  const result = await run("search_mail", {});
  assert.equal(result._meta["nostreka/status"], "needs_sign_in");
  assert.doesNotMatch(JSON.stringify(result), /fixture|AUTHENTICATIONFAILED/);
  assert.deepEqual(mail.connections[0], { host: "imap.example.org", port: 993, secure: true, doSTARTTLS: false,
    auth: { user: "me@example.org", pass: "fixture" }, logger: false, disableAutoIdle: true,
    connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 30_000 });
});

// Catches the IMAP feed repeating a message across the home's overlapping windows or failing after a UIDVALIDITY change.
test("the home reports new IMAP mail once and resets on a new UIDVALIDITY", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  process.env.TEST_IMAP_PASSWORD = "fixture";
  t.after(() => delete process.env.TEST_IMAP_PASSWORD);
  const mail = fakeMail();
  const builtins = { mail: { kind: "mail", settings, createServer: (config, ctx) => createServer(config, ctx, mail.libs) } };
  const integrations = createIntegrations([{ id: "inbox", name: "Inbox", builtin: { kind: "mail", ...imapInput },
    spaces: ["personal"], observer: true }], { db, builtins });
  const poll = previous => integrations.changes("personal", "inbox", previous);
  const subjects = result => result.records.map(record => record.data.subject);
  let last = await poll(null);
  mail.deliver("INBOX", { subject: "First", text: "One" });
  last = await poll(last.checkpoint);
  assert.deepEqual(subjects(last), ["First"]);
  mail.deliver("INBOX", { subject: "Second", text: "Two" });
  last = await poll(last.checkpoint);
  assert.deepEqual(subjects(last), ["Second"]);

  const inbox = mail.boxes.get("INBOX");
  Object.assign(inbox, { validity: 8n, next: 1, messages: new Map() });
  mail.deliver("INBOX", { subject: "Rebuilt", text: "Old" });
  last = await poll(last.checkpoint);
  assert.deepEqual(subjects(last), []);
  mail.deliver("INBOX", { subject: "Third", text: "Three" });
  last = await poll(last.checkpoint);
  assert.deepEqual(subjects(last), ["Third"]);
});

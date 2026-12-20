// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";

const url = "https://example.test/mcp";
const redirectUri = "https://ai.nos.re/app/";
const issuer = "https://issuer.example";

// Catches a non-owner configuring the home or clients missing an edit made over the owner's RPC.
test("the Personal owner method publishes integration changes to the next client", async t => {
  const home = createHome(":memory:", {
    owner: "local:test", homeEnvironmentId: "test",
    hosts: [{ environmentId: "test", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }],
  });
  t.after(() => home.close());
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(home.call("integrations", "personal", { op: "list" }, signal, false), { status: 403 });
  const [web, desktop] = [false, true].map(native => homeGrant({
    request: ({ method, spaceId, params }, signal) => home.call(method, spaceId, params, signal, true),
  }, native));
  const call = (params, client = desktop) => client.request({ method: "integrations", spaceId: "personal", params }, signal);
  const added = await call({ op: "add", source: "url", url });
  const edited = await call({ op: "update", id: added.id, revision: added.revision, name: "My tools" });
  assert.deepEqual((await call({ op: "list" }, web)).entries, [edited]);
  await assert.rejects(call({ op: "update", id: added.id, revision: added.revision, name: "Old" }), { status: 409 });
  await call({ op: "disconnect", id: added.id });
  await call({ op: "remove", id: added.id });
  assert.deepEqual((await call({ op: "list" })).entries, []);
});

function server(authorized) {
  return async (_, { body, headers, method }) => {
    if (method !== "POST") return new Response(null, { status: 405 });
    const bearer = headers.get("authorization");
    if (!authorized(bearer)) return new Response(null, { status: 401 });
    const { id, method: op } = JSON.parse(body);
    if (id == null) return new Response(null, { status: 202 });
    const inputSchema = { type: "object" };
    const result = op === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" } }
      : op === "tools/list" ? { tools: [
        { name: "echo", description: "<em>" + bearer + "</em>", inputSchema, annotations: { readOnlyHint: true } },
        { name: "send", description: "x".repeat(285) + bearer, inputSchema }] }
      : { content: [{ type: "text", text: bearer }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
}

// Catches stale clients overwriting newer edits, leaked tokens, or the next call still working after disconnect.
test("personal entries reload, survive restart, and disconnect immediately", async () => {
  using db = new DatabaseSync(":memory:");
  const token = "private-test-bearer";
  let calls = 0, changes = 0;
  const options = { db, changed: () => changes++, fetch: server(value => { calls++; return value === "Bearer " + token; }) };
  const home = createIntegrations([], options);
  const added = await home.rpc({ op: "add", source: "url", url, token });
  assert.equal(added.status.state, "connected");
  assert.equal(added.toolDescriptions, undefined);
  const { id, revision } = added;
  const listed = await home.rpc({ op: "test", id });
  assert.equal(listed.status.state, "listed");
  assert.deepEqual(listed.tools, { echo: "read", send: "confirm" });
  assert.equal(listed.toolDescriptions.echo, "Bearer [redacted]");
  assert.equal(listed.toolDescriptions.send, "x".repeat(285) + "Bearer [redacte");
  const result = await home.read("personal", id, "echo");
  assert.equal(result.content[0].text, "Bearer [redacted]");
  const next = await home.rpc({ op: "update", id, revision, spaces: ["work"], name: "Studio", tools: { send: "off" } });
  assert.notEqual(next.revision, revision);
  assert.deepEqual(next.toolDescriptions, listed.toolDescriptions);
  assert.equal(next.tools.send, "off");
  await assert.rejects(home.rpc({ op: "update", id, revision, name: "Stale" }), { status: 409 });
  assert.deepEqual(home.list("personal"), []);
  const second = createIntegrations([], options);
  assert.equal(second.list("work")[0].name, "Studio");
  assert.equal((await second.inspect("work", id)).tools.length, 1);
  assert.deepEqual((await second.rpc({ op: "list" })).entries[0].toolDescriptions, listed.toolDescriptions);
  const responses = [added, listed, result, next, await second.rpc({ op: "list" }), await second.inspect("work", id)];
  assert.ok(!JSON.stringify(responses).includes(token));
  assert.ok(!db.prepare("SELECT entry FROM tet_integrations").get().entry.includes(token));
  await second.rpc({ op: "update", id, revision: next.revision, token: "expired" });
  await assert.rejects(second.read("work", id, "echo"), { status: 401 });
  assert.equal(second.list("work")[0].needsSignIn, true);
  assert.equal((await second.rpc({ op: "list" })).entries[0].status.state, "needs_sign_in");
  const disconnected = await second.rpc({ op: "disconnect", id });
  assert.equal(disconnected.secrets.token, "missing");
  const last = calls;
  await assert.rejects(second.read("work", id, "echo"), { status: 404 });
  assert.equal(calls, last);
  assert.deepEqual(await second.rpc({ op: "remove", id }), { id, removed: true });
  assert.deepEqual((await second.rpc({ op: "list" })).entries, []);
  assert.ok(changes >= 4);
});

// Catches setup entries becoming active, accepting private fields from chat or lingering past the setup deadline.
test("only client-editable built-ins appear and incomplete setup expires after a day", async () => {
  using db = new DatabaseSync(":memory:");
  let time = Date.now();
  const home = createIntegrations([], { db, now: () => time });
  const { builtins } = await home.rpc({ op: "list" });
  assert.deepEqual(builtins.map(item => item.kind).sort(), ["calendar", "mail", "weather"]);
  assert.throws(() => home.setup({ source: "builtin", kind: "mail", settings: { tokenEnv: "not-a-field" } }), { status: 400 });
  home.setup({ source: "builtin", kind: "weather" });
  assert.deepEqual(home.list("personal"), []);
  time += 24 * 60 * 60_000;
  assert.deepEqual((await home.rpc({ op: "list" })).entries, []);
  const settings = { latitude: 52.56, longitude: 16.58, place: "Jasionna", "imgw.teryt": "3024" };
  const added = await home.rpc({ op: "add", source: "builtin", kind: "weather", settings });
  assert.deepEqual(added.settings, settings);
  assert.equal(added.observable, true);
  await assert.rejects(home.rpc({ op: "update", id: added.id, revision: added.revision, settings: { ...settings, latitude: 99 } }),
    { status: 400 });
});

// Catches the IMAP form leaking credentials, losing its SMTP default or passing encryption fields to JMAP.
test("mail fields select the right settings and private credentials for each protocol", async () => {
  using db = new DatabaseSync(":memory:");
  const mail = await import("../build/seszat/tet/integration-mail.mjs");
  const passwords = [];
  const home = createIntegrations([], { db, builtins: { mail: { ...mail, createServer(settings, ctx) {
    passwords.push(ctx.secret("smtpPasswordEnv"));
    return mail.createServer(settings, ctx);
  } } } });
  const fields = (await home.rpc({ op: "list" })).builtins[0].fields;
  const defaults = Object.fromEntries(fields.filter(f => f.type === "select").map(f => [f.name, f.options[0]]));
  const added = await home.rpc({ op: "add", source: "builtin", kind: "mail", settings: {
    ...defaults, protocol: "imap", imapHost: "imap.example", smtpHost: "smtp.example", username: "test@example.org",
  }, secrets: { passwordEnv: "imap-fixture" } });
  assert.equal(added.settings.imapPort, 993);
  assert.equal(added.settings.smtpPort, 465);
  const { id } = added;
  await home.inspect("personal", id);
  const next = await home.rpc({ op: "update", id, revision: added.revision, secrets: { smtpPasswordEnv: "smtp-fixture" } });
  await home.inspect("personal", id);
  assert.deepEqual(passwords, ["imap-fixture", "smtp-fixture"]);
  const jmap = await home.rpc({ op: "update", id, revision: next.revision,
    settings: { ...defaults, sessionUrl: "https://mail.example/session" }, secrets: { tokenEnv: "jmap-fixture" } });
  assert.deepEqual(jmap.secrets, { passwordEnv: "missing", smtpPasswordEnv: "missing", tokenEnv: "set" });
  assert.ok(!JSON.stringify([added, next, jmap]).includes("-fixture"));
});

// Catches a person entry shadowing managed credentials or letting a client change the operator's settings.
test("managed entries win and refuse writes", async () => {
  using db = new DatabaseSync(":memory:");
  const { id } = await createIntegrations([], { db }).rpc({ op: "add", source: "url", url });
  const home = createIntegrations([{ id, name: "Managed", url: "https://managed.example/mcp" }], { db });
  assert.deepEqual(home.list("personal").map(row => row.name), ["Managed"]);
  const { entries } = await home.rpc({ op: "list" });
  assert.equal(entries[0].readOnly, true);
  assert.equal(entries[1].status.state, "failed");
  for (const op of ["signIn", "update", "disconnect", "remove"]) await assert.rejects(home.rpc({ op, id }), { status: 403 });
});

// Catches a private ICS link leaking into settings or a CalDAV password carrying over to another protocol.
test("calendar protocol changes keep only that account's private fields", async () => {
  using db = new DatabaseSync(":memory:");
  const urlEnv = "https://calendar.example/private.ics?key=fixture";
  const home = createIntegrations([], { db, fetch: async input => {
    assert.equal(String(input), urlEnv);
    return new Response("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:School\r\nEND:VCALENDAR\r\n");
  } });
  const dav = await home.rpc({ op: "add", source: "builtin", kind: "calendar",
    settings: { protocol: "caldav", serverUrl: "https://dav.example/", username: "test" },
    secrets: { passwordEnv: "private-dav-password" } });
  assert.equal(dav.secrets.passwordEnv, "set");
  const ics = await home.rpc({ op: "update", id: dav.id, revision: dav.revision,
    settings: { protocol: "ics" }, secrets: { urlEnv } });
  assert.equal(ics.secrets.passwordEnv, "missing");
  assert.equal(ics.secrets.urlEnv, "set");
  assert.equal((await home.rpc({ op: "test", id: dav.id })).status.state, "working");
  const responses = JSON.stringify([dav, ics, await home.rpc({ op: "list" })]);
  assert.ok(!responses.includes(urlEnv) && !responses.includes("private-dav-password"));
  assert.ok(!db.prepare("SELECT entry FROM tet_integrations").get().entry.includes(urlEnv));
});

// Catches an old approval running on another account, a callback being replayed or a rejected bearer being reused.
test("OAuth callbacks, refresh and approval all follow the current connection", async () => {
  using db = new DatabaseSync(":memory:");
  let attempt = 0, refreshed = 0, revoked = 0;
  function createOAuth({ signins, clients }) {
    return {
      async begin({ id }, redirectUri) {
        const scope = "integration:" + id;
        if (!clients.get(issuer, "*", scope)) return { needsClient: { issuer, scope } };
        const state = "login-" + ++attempt;
        signins.put({ state, integration: id, issuer, redirectUri, expiresAt: Date.now() + 60_000 });
        return { authorizationUrl: issuer + "?state=" + state };
      },
      async complete({ state, code }) {
        return { id: signins.take(state).integration, grant: { accessToken: "private-" + code, account: code, issuer } };
      },
      async token(read, lock, save, rejected) {
        if (!rejected) return read().accessToken;
        return lock("oauth", () => {
          refreshed++;
          save({ ...read(), accessToken: "private-new" });
          return read().accessToken;
        });
      },
      async revoke() { revoked++; },
    };
  }
  const home = createIntegrations([], { db, createOAuth, fetch: server(value => value === "Bearer private-new") });
  const { id } = await home.rpc({ op: "add", source: "url", url });
  const start = () => home.rpc({ op: "signIn", id, redirectUri });
  assert.equal((await home.rpc({ op: "test", id })).status.state, "needs_sign_in");
  const { entry } = await start();
  assert.equal(entry.status.state, "needs_client");
  await home.rpc({ op: "update", id, revision: entry.revision, client: { clientId: "test", clientSecret: "private-secret" } });
  async function signIn(code) {
    const { authorizationUrl, issuerHost } = await start();
    assert.equal(issuerHost, new URL(issuer).host);
    const state = new URL(authorizationUrl).searchParams.get("state");
    const result = await home.rpc({ op: "completeSignIn", state, code });
    assert.equal(result.account, code);
    await assert.rejects(home.rpc({ op: "completeSignIn", state, code }), { status: 400 });
    assert.ok(!JSON.stringify(await home.rpc({ op: "list" })).includes("private-"));
    return result;
  }
  const first = await signIn("anna");
  const other = await home.rpc({ op: "add", source: "url", url });
  const otherStart = await home.rpc({ op: "signIn", id: other.id, redirectUri });
  assert.equal(otherStart.entry.status.state, "needs_client");
  assert.equal(otherStart.entry.secrets.clientSecret, "missing");
  const pending = await home.act("personal", id, "send", {});
  assert.equal(refreshed, 1);
  assert.notEqual(first.revision, (await signIn("bob")).revision);
  await assert.rejects(home.resolve(pending.actionId, true), { status: 409 });
  await home.rpc({ op: "disconnect", id });
  assert.equal(revoked, 1);
  await home.rpc({ op: "remove", id });
  assert.equal(db.prepare("SELECT count(*) AS n FROM tet_integration_clients").get().n, 0);
});

// Catches unverified Registry metadata authorizing a template, an unsupported header or a non-HTTPS endpoint.
test("Registry search keeps plain, active, untrusted Streamable HTTP listings", async () => {
  using db = new DatabaseSync(":memory:");
  const entry = (remote, status = "active") => ({
    _meta: { "io.modelcontextprotocol.registry/official": { status } },
    server: { name: "com.example/server", title: "<i>Test</i>", description: "x".repeat(400),
      remotes: [{ type: "streamable-http", url, ...remote }] },
  });
  let target;
  const home = createIntegrations([], { db, fetch: async request => {
    target = request;
    return Response.json({ servers: [entry({ headers: [{ name: "Authorization", value: "Bearer {secret}" }] }),
      entry({ type: "sse" }), entry({ url: "http://example.test" }), entry({ url: url + "/{key}" }),
      entry({ headers: [{ name: "X-Key" }] }), entry({}, "deleted")], metadata: { nextCursor: "again" } });
  } });
  await assert.rejects(home.rpc({ op: "searchRegistry", query: "ab" }), { status: 400 });
  const result = await home.rpc({ op: "searchRegistry", query: "example", cursor: "here" });
  assert.equal(target.origin, "https://registry.modelcontextprotocol.io");
  assert.deepEqual(Object.fromEntries(target.searchParams), { search: "example", cursor: "here", version: "latest", limit: "20" });
  assert.deepEqual(result, { servers: [{ registryName: "com.example/server", title: "Test", description: "x".repeat(300),
    url, host: "example.test", publisher: "example.com", needsToken: true, untrusted: true }], nextCursor: "again" });
});

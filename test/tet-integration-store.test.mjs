// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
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
  const edited = await call({ op: "update", id: added.id, revision: added.revision, name: "My tools", token: "fixture" });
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
  assert.equal(next.connection, added.connection);
  assert.deepEqual(next.toolDescriptions, listed.toolDescriptions);
  assert.equal(next.tools.send, "off");
  assert.deepEqual(home.list("personal"), []);
  const second = createIntegrations([], options);
  assert.equal(second.list("work")[0].name, "Studio");
  assert.equal((await second.inspect("work", id)).tools.length, 1);
  assert.deepEqual((await second.rpc({ op: "list" })).entries[0].toolDescriptions, listed.toolDescriptions);
  const responses = [added, listed, result, next, await second.rpc({ op: "list" }), await second.inspect("work", id)];
  assert.ok(!JSON.stringify(responses).includes(token));
  assert.ok(!db.prepare("SELECT entry FROM tet_integrations").get().entry.includes(token));
  await second.rpc({ op: "update", id, revision: next.revision, token: "expired" });
  await assert.rejects(second.rpc({ op: "update", id, revision, name: "Stale" }), { status: 409 });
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

// Catches renaming a connection disabling its monitor or invalidating an outstanding approval.
test("metadata edits keep the connection and pending actions active", async () => {
  using db = new DatabaseSync(":memory:");
  const home = createIntegrations([], { db, fetch: server(() => true) });
  const { id, revision, connection } = await home.rpc({ op: "add", source: "url", url, token: "fixture" });
  const matters = createMatters(db, {
    integrations: home, home: { ready: true }, allowed: () => true, changed() {}, backgroundWork: { enabled: true },
    updateWake: () => new Date(Date.now() + 60_000).toISOString(),
  });
  await matters.add("personal", {}, "monitor", { integration: id, tool: "echo", everyMinutes: 5,
    until: new Date(Date.now() + 3600_000).toISOString() }, AbortSignal.timeout(5000));
  const pending = await home.act("personal", id, "send", {});
  const before = await home.rpc({ op: "list" });
  const edited = await home.rpc({ op: "update", id, revision, name: "Renamed", observer: true });
  assert.equal(edited.connection, connection);
  assert.notEqual((await home.rpc({ op: "list" })).revision, before.revision);
  assert.equal(matters.list("personal")[0].status, "active");
  assert.equal(matters.list("personal")[0].risk, null);
  assert.equal((await home.resolve(pending.actionId, true)).status, "done");
});

// Catches an older form, or an installed phone that sends whole values, restoring access the owner removed elsewhere.
test("a stale form never restores a removed permission and reports only a real conflict", async () => {
  using db = new DatabaseSync(":memory:");
  const home = createIntegrations([], { db, fetch: server(() => true) });
  const { id } = await home.rpc({ op: "add", source: "url", url, token: "fixture", spaces: ["personal", "work"] });
  await home.rpc({ op: "test", id });
  await home.rpc({ op: "update", id, revision: (await home.rpc({ op: "list" })).entries[0].revision, observer: true });
  const { revision, connection, spaces, tools, observer } = (await home.rpc({ op: "list" })).entries[0];
  const base = { spaces, tools, observer };
  const save = params => home.rpc({ op: "update", id, revision, ...params });
  await save({ base, spaces: ["personal"], tools: { ...tools, send: "off" }, observer: false });
  await assert.rejects(save({ spaces: ["personal", "work", "home"] }), { status: 409 });
  const merged = await save({ base, spaces: [...spaces, "home"], tools: { echo: "confirm", send: "act" }, observer });
  assert.deepEqual(merged.spaces, ["personal", "home"]);
  assert.deepEqual(merged.tools, { echo: "confirm", send: "off" });
  assert.equal(merged.observer, false);
  assert.deepEqual(merged.conflicts, [{ field: "tools", name: "send" }]);
  assert.equal(merged.connection, connection);
  assert.equal(merged.secrets.token, "set");
});

// Catches a refresh losing its rotated credential when another client edits the entry during the exchange.
test("a refresh survives metadata edits and restart", async () => {
  using db = new DatabaseSync(":memory:");
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  const createOAuth = () => ({
    async token(read, lock, save) {
      const previous = read();
      if (previous.refreshToken === "first") {
        started.resolve();
        await proceed.promise;
        save({ accessToken: "second-access", refreshToken: "second" });
      }
      return read().accessToken;
    },
  });
  const options = { db, createOAuth, fetch: server(value => value === "Bearer second-access") };
  const { id } = await createIntegrations([], options).rpc({ op: "add", source: "url", url });
  db.prepare("INSERT INTO tet_integration_secrets VALUES (?, 'grant', ?)").run(id,
    JSON.stringify({ accessToken: "first-access", refreshToken: "first" }));
  const home = createIntegrations([], options);
  const reading = home.read("personal", id, "echo");
  await started.promise;
  await home.rpc({ op: "update", id, revision: home.list("personal")[0].revision, name: "Renamed" });
  proceed.resolve();
  await reading;
  assert.equal(db.prepare("SELECT value->>'refreshToken' AS token FROM tet_integration_secrets").get().token, "second");
  await createIntegrations([], options).read("personal", id, "echo");
});

// Catches a broken provider preventing other integrations from loading or becoming impossible to remove.
test("the home isolates invalid stored rows and lets the owner repair or remove them", async () => {
  using db = new DatabaseSync(":memory:");
  const home = createIntegrations([], { db });
  await home.rpc({ op: "add", source: "url", url });
  const insert = db.prepare("INSERT INTO tet_integrations VALUES (?, ?, 0, 1, 0)");
  for (const kind of ["retired", "weather"]) {
    insert.run(kind, JSON.stringify({ id: kind, name: kind, source: "builtin", builtin: { kind } }));
  }
  insert.run("broken", "{");
  const second = createIntegrations([], { db });
  assert.equal(second.list("personal").length, 1);
  const { entries } = await second.rpc({ op: "list" });
  assert.equal(entries.filter(entry => entry.status.state === "failed").length, 3);
  assert.match(entries.find(entry => entry.id === "retired").status.detail, /unknown built-in/);
  for (const id of ["retired", "broken"]) await second.rpc({ op: "remove", id });
  const { revision } = entries.find(entry => entry.id === "weather");
  await second.rpc({ op: "update", id: "weather", revision, settings: { latitude: 52, longitude: 16, place: "Test" } });
  assert.equal(second.list("personal").length, 2);
});

// Catches a stale failed or needs_sign_in status surviving a later successful listing of the same tools.
test("a successful read clears a transient sign-in failure", async () => {
  using db = new DatabaseSync(":memory:");
  let status = 200;
  const ok = server(() => true);
  const home = createIntegrations([], { db, fetch: (...args) => status === 200 ? ok(...args) : new Response(null, { status }) });
  const { id } = await home.rpc({ op: "add", source: "url", url, token: "fixture" });
  await home.read("personal", id, "echo");
  for (const failure of [401, 500]) {
    status = failure;
    assert.equal((await home.rpc({ op: "test", id })).status.state, failure === 401 ? "needs_sign_in" : "failed");
    assert.deepEqual(home.signIns().map(row => row.id), failure === 401 ? [id] : []);
    status = 200;
    await home.read("personal", id, "echo");
    assert.equal((await home.rpc({ op: "list" })).entries[0].status.state, "listed");
    assert.equal(home.list("personal")[0].needsSignIn, false);
  }
});

// Catches a known write running unattended as a read, an older saved choice doing so after an update or turning into a
// direct action, and a server the person added losing their own choice.
test("a known write can't be a read, except on a server the person added", async () => {
  using db = new DatabaseSync(":memory:");
  const options = { db, fetch: server(() => true) };
  let home = createIntegrations([], options);
  const github = await home.rpc({ op: "add", source: "catalog", catalogId: "github", token: "fixture" });
  const own = await home.rpc({ op: "add", source: "url", url, token: "fixture" });
  const entry = async id => (await home.rpc({ op: "list" })).entries.find(entry => entry.id === id);
  const save = async (id, tools) => {
    const { revision, spaces, tools: before, observer } = await entry(id);
    return home.rpc({ op: "update", id, revision, tools: { ...before, ...tools }, base: { spaces, tools: before, observer } });
  };
  // Before the first listing nobody knows the tools, as with a choice saved by an older version.
  await save(github.id, { send: "read" });
  home = createIntegrations([], options);
  const opened = await entry(github.id);
  await assert.rejects(home.read("personal", github.id, "send"), { status: 403 });
  assert.equal((await home.act("personal", github.id, "send", {}, null)).status, "pending");
  const listed = await entry(github.id);
  assert.equal(listed.tools.send, "confirm");
  assert.deepEqual(listed.writes, ["send"]);
  await assert.rejects(save(github.id, { send: "read" }), { status: 400 });
  // A form opened before the listing still shows read. Turning the tool off there is no conflict.
  const off = await home.rpc({ op: "update", id: github.id, revision: opened.revision, tools: { send: "off" },
    base: { spaces: opened.spaces, tools: opened.tools, observer: opened.observer } });
  assert.equal(off.conflicts, undefined);
  assert.equal(off.tools.send, "off");
  assert.equal((await save(github.id, { send: "act" })).tools.send, "act");
  await home.rpc({ op: "test", id: own.id });
  assert.equal((await save(own.id, { send: "read" })).tools.send, "read");
  assert.equal((await home.read("personal", own.id, "send")).content[0].text, "Bearer [redacted]");
  assert.deepEqual((await home.rpc({ op: "remove", id: github.id })).revocation,
    { state: "kept", provider: "GitHub", url: "https://github.com/settings/tokens" });
});

// Catches actionable approvals lingering after a person disconnects or removes the integration.
test("disconnect and remove expire pending actions immediately", async () => {
  using db = new DatabaseSync(":memory:");
  const home = createIntegrations([], { db, fetch: server(() => true) });
  for (const op of ["disconnect", "remove"]) {
    const { id } = await home.rpc({ op: "add", source: "url", url, token: "fixture" });
    const pending = await home.act("personal", id, "send", {});
    await home.rpc({ op, id });
    assert.equal(home.action(pending.actionId).status, "expired");
    assert.equal((await home.resolve(pending.actionId, true)).status, "expired");
  }
});

// Catches Tet proposing local destinations that only the owner may enter directly.
test("setup cards require public HTTPS hosts while the owner may add a local server", async () => {
  using db = new DatabaseSync(":memory:");
  const home = createIntegrations([], { db });
  for (const address of ["http://127.0.0.1/mcp", "https://10.0.0.5/mcp", "https://[::1]", "https://[fc00::1]",
    "https://[::ffff:192.168.1.1]/", "https://100.64.1.2", "https://169.254.1.2", "https://localhost.",
    "https://home", "https://ha.local", "https://service.lan", "https://foo.internal", "https://test.home.arpa"]) {
    assert.throws(() => home.setup({ source: "url", url: address }), { status: 400 });
  }
  assert.equal((await home.rpc({ op: "list" })).entries.length, 0);
  assert.equal(home.setup({ source: "url", url }).setup, true);
  assert.equal(home.setup({ source: "url", url: "https://1.1.1.1/mcp" }).setup, true);
  for (const address of ["http://127.0.0.1/mcp", "https://10.0.0.5/mcp"]) {
    assert.equal((await home.rpc({ op: "add", source: "url", url: address })).url, address);
  }
});

// Catches setup entries becoming active, accepting private fields from chat or lingering past the setup deadline.
test("only client-editable built-ins appear and incomplete setup expires after a day", async () => {
  using db = new DatabaseSync(":memory:");
  let time = Date.now();
  const home = createIntegrations([], { db, now: () => time });
  const { builtins } = await home.rpc({ op: "list" });
  assert.deepEqual(builtins.map(item => item.kind).sort(), ["calendar", "mail", "microsoft", "weather"]);
  assert.throws(() => home.setup({ source: "builtin", kind: "mail", settings: { tokenEnv: "not-a-field" } }), { status: 400 });
  home.setup({ source: "builtin", kind: "weather" });
  assert.deepEqual(home.list("personal"), []);
  time += 24 * 60 * 60_000;
  assert.deepEqual((await home.rpc({ op: "list" })).entries, []);
  const settings = { latitude: 52.56, longitude: 16.58, place: "Jasionna", "imgw.teryt": "3024" };
  const added = await home.rpc({ op: "add", source: "builtin", kind: "weather", settings });
  assert.deepEqual(added.settings, settings);
  assert.equal(added.observable, true);
  // A built-in without credentials must not look disconnected.
  assert.equal(added.status.state, "connected");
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

// Catches a managed ID preventing removal of a conflicting person entry or exposing the managed one to writes.
test("managed entries win and refuse writes", async () => {
  using db = new DatabaseSync(":memory:");
  const { id } = await createIntegrations([], { db }).rpc({ op: "add", source: "url", url });
  const home = createIntegrations([{ id, name: "Managed", url: "https://managed.example/mcp" }], { db });
  assert.deepEqual(home.list("personal").map(row => row.name), ["Managed"]);
  const { entries } = await home.rpc({ op: "list" });
  assert.equal(entries[0].readOnly, true);
  assert.equal(entries[1].readOnly, false);
  assert.equal(entries[1].status.state, "failed");
  for (const op of ["signIn", "update"]) await assert.rejects(home.rpc({ op, id }), { status: 403 });
  assert.equal((await home.rpc({ op: "disconnect", id })).source, "url");
  await home.rpc({ op: "remove", id });
  assert.deepEqual((await home.rpc({ op: "list" })).entries, [entries[0]]);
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
  await home.inspect("personal", dav.id);
  assert.equal((await home.rpc({ op: "list" })).entries[0].status.state, "working");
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
      async revoke() { revoked++; return "failed"; },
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
  assert.deepEqual((await home.rpc({ op: "disconnect", id })).revocation, { state: "failed", provider: "example.test" });
  assert.equal(revoked, 1);
  assert.deepEqual(await home.rpc({ op: "remove", id }), { id, removed: true });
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

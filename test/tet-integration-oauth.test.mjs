// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { CLIENT_ID, CLIENT_METADATA, REDIRECT_URIS, createOAuth, publicDispatcher }
  from "../build/seszat/tet/integration-oauth.mjs";

const start = Date.parse("2026-12-20T12:00:00Z");
const own = { id: "own-client", secret: "own-client-secret" };
// Every code, verifier, token and secret the fakes handled. None may appear in an error.
const issued = new Set([own.secret]);

async function listen(t, handle) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { status = 200, headers = {}, body } = await handle(req, new URL(req.url, "http://127.0.0.1"),
      Buffer.concat(chunks).toString());
    const text = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { ...(typeof body === "object" && { "content-type": "application/json" }), ...headers });
    res.end(text);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

// The client a request authenticates as, from HTTP Basic or the form.
function clientOf(req, form) {
  const basic = req.headers.authorization?.replace(/^Basic /, "");
  const [id, secret] = basic ? Buffer.from(basic, "base64").toString().split(":") : [];
  return { id: id ?? form.get("client_id"), secret: secret ?? form.get("client_secret") ?? null };
}

// A fake MCP resource and authorization server on one loopback origin, the integration's own. Refresh tokens rotate
// strictly by default, so a spent one fails, and codes work once. `resource` and `servers` take the origin.
async function fakes(t, { cimd = false, dcr = false, iss = true, prmAt = "path", rotate = true, resource, servers } = {}) {
  const as = { codes: new Map(), live: new Map(), registered: new Map(), exchanges: 0, refreshes: 0, registrations: 0,
    metadataReads: 0, revoked: [], echo: null, metadata: {}, registerDelay: 0 };
  let count = 0;
  const error = (code, status = 400) => ({ status, body: { error: code, error_description: "refused" } });
  const tokens = (client, scope, refresh = true) => {
    const n = ++count;
    const [accessToken, refreshToken] = [`access-${n}`, `refresh-${n}`];
    issued.add(accessToken).add(refreshToken);
    if (refresh) as.live.set(refreshToken, { client, scope });
    const claims = Buffer.from(JSON.stringify({ iss: origin, aud: client, sub: "user-1", email: "person@example.com" }));
    return { access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope,
      ...(refresh && { refresh_token: refreshToken }), id_token: `e30.${claims.toString("base64url")}.sig` };
  };
  const prm = prmAt === "path" ? "/.well-known/oauth-protected-resource/mcp" : "/meta/resource";
  const origin = await listen(t, async (req, url, body) => {
    const path = url.pathname;
    if (path === "/mcp" && !req.headers.authorization) {
      return { status: 401, body: "", headers: {
        "www-authenticate": `Bearer resource_metadata="${origin}${prm}", scope="mcp:read mcp:write"` } };
    }
    if (path === prm) {
      return { body: { resource: resource?.(origin) ?? `${origin}/mcp`, authorization_servers: servers?.(origin) ?? [origin],
        scopes_supported: ["prm:scope"] } };
    }
    if (path === "/.well-known/oauth-authorization-server") {
      as.metadataReads++;
      return { body: { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        revocation_endpoint: `${origin}/revoke`, response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
        ...(dcr && { registration_endpoint: `${origin}/register` }),
        ...(cimd && { client_id_metadata_document_supported: true }),
        ...(iss && { authorization_response_iss_parameter_supported: true }), ...as.metadata } };
    }
    if (path === "/authorize") {
      const query = url.searchParams;
      const [client, redirect] = [query.get("client_id"), query.get("redirect_uri")];
      const known = (cimd && client === CLIENT_ID && CLIENT_METADATA.redirect_uris.includes(redirect)) ||
        as.registered.get(client)?.includes(redirect) || client === own.id;
      if (!known || query.get("code_challenge_method") !== "S256") return { status: 400, body: "unknown client" };
      const code = `code-${++count}`;
      issued.add(code);
      as.codes.set(code, { client, redirect, challenge: query.get("code_challenge"), resource: query.get("resource"),
        scope: query.get("scope") });
      const target = new URL(redirect);
      target.search = new URLSearchParams({ code, state: query.get("state"), ...(iss && { iss: origin }) });
      return { status: 302, headers: { location: target.href } };
    }
    if (path === "/register" && dcr) {
      await new Promise(resolve => setTimeout(resolve, as.registerDelay));
      const id = `dcr-${++as.registrations}`;
      as.registered.set(id, JSON.parse(body).redirect_uris);
      return { status: 201, body: { client_id: id, redirect_uris: JSON.parse(body).redirect_uris } };
    }
    if (path === "/revoke" || path === "/elsewhere") {
      const form = new URLSearchParams(body);
      as.revoked.push({ path, token: form.get("token"), client: clientOf(req, form) });
      return { body: {} };
    }
    if (path !== "/token") return { status: 404, body: "not found" };
    const form = new URLSearchParams(body);
    if (form.get("code_verifier")) issued.add(form.get("code_verifier"));
    // Servers that echo the request into the error, as a description or as a raw page.
    if (as.echo === "json") return { status: 400, body: { error: "invalid_request", error_description: body } };
    if (as.echo === "html") return { status: 500, body: `<pre>${body}</pre>` };
    const { id: client, secret } = clientOf(req, form);
    if (client === own.id && secret !== own.secret) return error("invalid_client", 401);
    if (form.get("grant_type") === "authorization_code") {
      as.exchanges++;
      const code = as.codes.get(form.get("code"));
      as.codes.delete(form.get("code"));
      const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === code?.challenge;
      if (!code || !verified || code.client !== client || code.redirect !== form.get("redirect_uri") ||
          code.resource !== form.get("resource")) return error("invalid_grant");
      return { body: tokens(client, code.scope) };
    }
    as.refreshes++;
    const grant = as.live.get(form.get("refresh_token"));
    if (!grant || grant.client !== client) return error("invalid_grant");
    if (rotate) as.live.delete(form.get("refresh_token"));
    return { body: tokens(client, grant.scope, rotate) };
  });
  return { as, origin };
}

// Persisted as JSON, as the store does, so every row must survive a round trip.
function storage() {
  const clientRows = new Map(), signinRows = new Map();
  return {
    clientRows,
    clients: {
      get: (issuer, redirectUri, scope) =>
        JSON.parse(clientRows.get(JSON.stringify([issuer, redirectUri, scope])) ?? "null") ?? undefined,
      put: row => clientRows.set(JSON.stringify([row.issuer, row.redirectUri, row.scope]), JSON.stringify(row)),
    },
    signins: {
      put: row => signinRows.set(row.state, JSON.stringify(row)),
      take: state => {
        const row = signinRows.get(state);
        signinRows.delete(state);
        return row && JSON.parse(row);
      },
    },
  };
}

async function setup(t, options, overrides = {}) {
  const fake = options?.fake ?? await fakes(t, options);
  const store = storage();
  const clock = { now: start };
  const oauth = createOAuth({ now: () => clock.now, clients: store.clients, signins: store.signins, ...overrides });
  return { ...fake, store, clock, oauth, entry: { id: "todo", url: `${fake.origin}/mcp` } };
}

// An in-memory network of HTTPS hosts: each route answers one URL with JSON.
function network(routes) {
  return async url => routes[url] ? Response.json(routes[url]()) : new Response("not found", { status: 404 });
}

// The person approves in the browser; the fake answers with the redirect the home would intercept.
async function approve(authorizationUrl) {
  const response = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(response.status, 302, await response.text());
  return Object.fromEntries(new URL(response.headers.get("location")).searchParams);
}

async function signIn(ctx, redirectUri = REDIRECT_URIS.desktop, catalogAuth) {
  const begun = await ctx.oauth.begin({ ...ctx.entry, catalogAuth }, redirectUri);
  const callback = await approve(begun.authorizationUrl);
  return { url: new URL(begun.authorizationUrl), callback, ...await ctx.oauth.complete(callback) };
}

// Refusals must carry a status, and no secret the fakes handled may appear anywhere in them.
async function refused(promise, status) {
  const error = await promise.then(() => assert.fail("expected a refusal"), caught => caught);
  assert.equal(error.status, status, error.message);
  const text = [error.message, error.stack, JSON.stringify(error), String(error.cause ?? "")].join("\n");
  for (const secret of issued) assert.ok(!text.includes(secret), `an error carried ${secret}`);
  return error;
}

function locker() {
  let tail = Promise.resolve();
  return (name, fn) => {
    assert.equal(name, "oauth");
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

function vault(grant) {
  const box = { grant, saves: 0 };
  box.read = () => box.grant;
  box.save = next => {
    box.grant = next;
    box.saves++;
  };
  return box;
}

// Catches a CIMD sign-in that sends the wrong client, resource, scope or PKCE method, or returns a grant that lacks
// what refresh and revocation need.
test("signs in with Nostreka's client metadata document and revokes the grant", async t => {
  const ctx = await setup(t, { cimd: true });
  const { url, id, grant } = await signIn(ctx);
  assert.equal(url.origin + url.pathname, `${ctx.origin}/authorize`);
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(url.searchParams.get("resource"), `${ctx.origin}/mcp`);
  assert.equal(url.searchParams.get("scope"), "mcp:read mcp:write");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state").length, 43);
  assert.equal(id, "todo");
  const { accessToken, refreshToken, ...rest } = grant;
  assert.deepEqual(rest, { expiresAt: start + 3600_000, scope: "mcp:read mcp:write", account: "person@example.com",
    serverOrigin: ctx.origin, issuer: ctx.origin, tokenEndpoint: `${ctx.origin}/token`,
    revocationEndpoint: `${ctx.origin}/revoke`, resource: `${ctx.origin}/mcp`, clientId: CLIENT_ID, clientScope: null,
    redirectUri: REDIRECT_URIS.desktop, authMethod: "none" });
  assert.match(accessToken, /^access-/);
  assert.equal(ctx.store.clientRows.size, 0);
  assert.equal(await ctx.oauth.revoke(grant), "revoked");
  assert.deepEqual(ctx.as.revoked, [{ path: "/revoke", token: refreshToken, client: { id: CLIENT_ID, secret: null } }]);
  // An unreachable or refusing provider must never read as a confirmed revocation.
  assert.equal(await ctx.oauth.revoke({ ...grant, serverOrigin: "http://127.0.0.1:9", revocationEndpoint: "http://127.0.0.1:9/revoke" }), "failed");
  assert.equal(await ctx.oauth.revoke({ ...grant, revocationEndpoint: `${ctx.origin}/missing` }), "failed");
  assert.equal(await ctx.oauth.revoke({ ...grant, revocationEndpoint: null }), "unsupported");
});

// Catches a DCR sign-in that registers on every attempt or misses resource metadata named only in the challenge.
test("registers once with dynamic registration, finding resource metadata through the challenge", async t => {
  const ctx = await setup(t, { dcr: true, prmAt: "challenge" });
  const redirectUri = "https://connect.example/app/";
  await ctx.oauth.begin(ctx.entry, redirectUri);
  const { grant } = await signIn(ctx, redirectUri);
  assert.equal(ctx.as.registrations, 1);
  assert.deepEqual(ctx.store.clients.get(ctx.origin, redirectUri, "any"),
    { issuer: ctx.origin, redirectUri, scope: "any", source: "dcr", clientId: "dcr-1" });
  assert.equal(grant.clientId, "dcr-1");
  assert.equal(grant.resource, `${ctx.origin}/mcp`);
});

// Catches two sign-ins racing to register, which leaves one of them holding a client the store has forgotten.
test("registers once when two sign-ins race", async t => {
  const ctx = await setup(t, { dcr: true });
  ctx.as.registerDelay = 50;
  const begin = () => ctx.oauth.begin(ctx.entry, REDIRECT_URIS.web);
  const begun = await Promise.all([begin(), begin()]);
  assert.equal(ctx.as.registrations, 1);
  assert.deepEqual(begun.map(({ authorizationUrl }) => new URL(authorizationUrl).searchParams.get("client_id")),
    ["dcr-1", "dcr-1"]);
});

// Catches a server without CIMD or DCR that is not reported as needing a client, an own client whose secret is not
// sent, or catalog params such as Google's offline access that are dropped.
test("asks for the person's own client when neither is offered, then signs in with it", async t => {
  const ctx = await setup(t, { iss: false });
  assert.deepEqual(await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.web),
    { needsClient: { issuer: ctx.origin, scope: "integration:todo" } });
  ctx.store.clients.put({ issuer: ctx.origin, redirectUri: "*", scope: "integration:todo", source: "own",
    clientId: own.id, clientSecret: own.secret });
  const { url, grant } = await signIn(ctx, REDIRECT_URIS.web, { params: { access_type: "offline", prompt: "consent" } });
  assert.equal(url.searchParams.get("client_id"), own.id);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(grant.authMethod, "client_secret_basic");
  assert.equal(grant.clientScope, "integration:todo");
  assert.equal(ctx.as.exchanges, 1);
});

// Catches a custom server that names a provider's issuer and gets a token minted with the person's own client for that
// provider, which the home would then hand to that server.
test("uses an own client only for its integration or catalog entries that declare its issuer", async t => {
  const ctx = await setup(t, { iss: false });
  for (const scope of ["catalog", "integration:other"]) {
    ctx.store.clients.put({ issuer: ctx.origin, redirectUri: "*", scope, source: "own", clientId: own.id,
      clientSecret: own.secret });
  }
  assert.deepEqual(await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.web),
    { needsClient: { issuer: ctx.origin, scope: "integration:todo" } });
  const { url, grant } = await signIn(ctx, REDIRECT_URIS.web, { issuer: ctx.origin });
  assert.equal(url.searchParams.get("client_id"), own.id);
  assert.equal(grant.clientScope, "catalog");
});

// Catches a callback accepted with a state the home never issued or one older than ten minutes.
test("refuses a tampered or expired state", async t => {
  const ctx = await setup(t, { cimd: true });
  const callback = await approve((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
  await refused(ctx.oauth.complete({ ...callback, state: `${callback.state}x` }), 400);
  await refused(ctx.oauth.complete({ ...callback, state: undefined }), 400);
  ctx.clock.now += 10 * 60_000;
  await refused(ctx.oauth.complete(callback), 400);
  assert.equal(ctx.as.exchanges, 0);
});

// Catches a mix-up attack: a code from another authorization server, one that differs only by a trailing slash, or
// one that drops `iss` after announcing it.
test("refuses a wrong or missing iss", async t => {
  const ctx = await setup(t, { cimd: true });
  for (const iss of ["http://127.0.0.1:9", `${ctx.origin}/`, undefined]) {
    const callback = await approve((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
    await refused(ctx.oauth.complete({ ...callback, iss }), 400);
  }
  assert.equal(ctx.as.exchanges, 0);
});

// Catches issuer identifiers compared loosely, so metadata for the issuer `https://a` stands in for `https://a/`.
test("compares issuers exactly", async t => {
  const ctx = await setup(t, { cimd: true, servers: origin => [`${origin}/`] });
  await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  assert.equal(ctx.as.metadataReads, 1);
});

// Catches a sign-in row that survives its use, so a captured callback could be exchanged again.
test("refuses a replayed code", async t => {
  const ctx = await setup(t, { cimd: true });
  const { callback } = await signIn(ctx);
  await refused(ctx.oauth.complete(callback), 400);
  assert.equal(ctx.as.exchanges, 1);
});

// Catches concurrent refreshes that each spend the same rotating refresh token, which signs the person out.
test("two concurrent token calls with an expired token refresh once", async t => {
  const ctx = await setup(t, { cimd: true });
  const box = vault((await signIn(ctx)).grant);
  const first = box.grant;
  assert.equal(await ctx.oauth.token(box.read, locker(), box.save), first.accessToken);
  ctx.clock.now += 3600_000 - 30_000;
  const lock = locker();
  const tokens = await Promise.all([ctx.oauth.token(box.read, lock, box.save), ctx.oauth.token(box.read, lock, box.save)]);
  assert.equal(ctx.as.refreshes, 1);
  assert.equal(box.saves, 1);
  assert.deepEqual(tokens, [box.grant.accessToken, box.grant.accessToken]);
  assert.notEqual(box.grant.refreshToken, first.refreshToken);
  assert.equal(box.grant.expiresAt, ctx.clock.now + 3600_000);
  // A token the server just refused forces one refresh even before it expires.
  assert.notEqual(await ctx.oauth.token(box.read, lock, box.save, box.grant.accessToken), tokens[0]);
  assert.equal(ctx.as.refreshes, 2);
});

// Catches a refresh that drops the refresh token when the server keeps it, or an invalid_grant that is not reported
// as needing sign-in.
test("keeps the refresh token when none comes back and answers invalid_grant with 401", async t => {
  const ctx = await setup(t, { cimd: true, rotate: false });
  const box = vault((await signIn(ctx)).grant);
  const { refreshToken } = box.grant;
  ctx.clock.now += 3600_000;
  await ctx.oauth.token(box.read, locker(), box.save);
  assert.equal(box.grant.refreshToken, refreshToken);
  ctx.as.live.clear();
  ctx.clock.now += 3600_000;
  await refused(ctx.oauth.token(box.read, locker(), box.save), 401);
  assert.equal(box.saves, 1);
});

// Catches revocation that rediscovers its endpoint at disconnect, when metadata may have changed hands since sign-in.
test("revokes at the endpoint approved at sign-in without rediscovering it", async t => {
  const ctx = await setup(t, { cimd: true });
  const { grant } = await signIn(ctx);
  ctx.as.metadata.revocation_endpoint = `${ctx.origin}/elsewhere`;
  const reads = ctx.as.metadataReads;
  await ctx.oauth.revoke(grant);
  assert.deepEqual(ctx.as.revoked.map(({ path }) => path), ["/revoke"]);
  assert.equal(ctx.as.metadataReads, reads);
});

// Catches a confidential client that revokes without authenticating, which servers such as Google's own-client setups
// refuse, leaving the grant alive.
test("authenticates a confidential client at the revocation endpoint", async t => {
  const ctx = await setup(t, { iss: false });
  ctx.store.clients.put({ issuer: ctx.origin, redirectUri: "*", scope: "integration:todo", source: "own",
    clientId: own.id, clientSecret: own.secret });
  const { grant } = await signIn(ctx, REDIRECT_URIS.web);
  await ctx.oauth.revoke(grant);
  assert.deepEqual(ctx.as.revoked, [{ path: "/revoke", token: grant.refreshToken,
    client: { id: own.id, secret: own.secret } }]);
});

// Catches an SDK or server message, which can echo the request, reaching an error the person or a log sees.
test("never puts a token in an error, even when the server echoes the request", async t => {
  const ctx = await setup(t, { cimd: true });
  const box = vault((await signIn(ctx)).grant);
  ctx.clock.now += 3600_000;
  ctx.as.echo = "json";
  await refused(ctx.oauth.token(box.read, locker(), box.save), 502);
  ctx.as.echo = "html";
  await refused(ctx.oauth.token(box.read, locker(), box.save), 502);
  const callback = await approve((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
  await refused(ctx.oauth.complete(callback), 502);
  assert.equal(box.saves, 0);
});

// Catches a server whose metadata points the sign-in at another provider's endpoints, which with no `iss` from that
// provider turns into a mix-up, unless Nostreka's catalog pins them.
test("keeps a sign-in on its issuer's origin unless the catalog pins an endpoint", async t => {
  const mcp = "https://mcp.example", auth = "https://auth.example", google = "https://accounts.google.com";
  let metadata, prm = { resource: `${mcp}/mcp`, authorization_servers: [auth] };
  const ctx = await setup(t, { fake: { origin: mcp, as: {} } }, { fetch: network({
    [`${mcp}/.well-known/oauth-protected-resource/mcp`]: () => prm,
    [`${auth}/.well-known/oauth-authorization-server`]: () => metadata,
    [`${google}/.well-known/openid-configuration`]: () => metadata,
  }) });
  const base = { issuer: auth, authorization_endpoint: `${auth}/authorize`, token_endpoint: `${auth}/token`,
    response_types_supported: ["code"], client_id_metadata_document_supported: true };
  metadata = base;
  assert.ok((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
  for (const changed of [{ authorization_endpoint: `${google}/o/oauth2/v2/auth` },
    { token_endpoint: "https://tokens.example/token" }, { registration_endpoint: "https://tokens.example/register" },
    { revocation_endpoint: "https://tokens.example/revoke" }, { authorization_endpoint: "http://auth.example/authorize" },
    { issuer: "https://other.example" }]) {
    metadata = { ...base, ...changed };
    await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  }
  // Google's shape: the catalog pins the issuer and the token and revocation endpoints on oauth2.googleapis.com.
  prm = { resource: `${mcp}/mcp`, authorization_servers: [`${google}/`] };
  metadata = { issuer: google, authorization_endpoint: `${google}/o/oauth2/v2/auth`,
    token_endpoint: "https://oauth2.googleapis.com/token", revocation_endpoint: "https://oauth2.googleapis.com/revoke",
    response_types_supported: ["code"] };
  const catalogAuth = { issuer: google, tokenEndpoint: metadata.token_endpoint,
    revocationEndpoint: metadata.revocation_endpoint };
  await refused(ctx.oauth.begin({ ...ctx.entry, catalogAuth: { issuer: google } }, REDIRECT_URIS.desktop), 502);
  assert.deepEqual(await ctx.oauth.begin({ ...ctx.entry, catalogAuth }, REDIRECT_URIS.desktop),
    { needsClient: { issuer: google, scope: "catalog" } });
});

// Catches metadata that steers the home's requests at its own network: a private address written into an endpoint,
// even one the catalog pins, or a name that resolves to one when the home connects.
test("connects off the integration's origin only to public addresses", async t => {
  const mcp = "https://mcp.example", auth = "https://auth.example";
  const metadata = { issuer: auth, authorization_endpoint: `${auth}/authorize`, response_types_supported: ["code"],
    client_id_metadata_document_supported: true };
  const remote = await setup(t, { fake: { origin: mcp, as: {} } }, { fetch: network({
    [`${mcp}/.well-known/oauth-protected-resource/mcp`]: () => ({ resource: `${mcp}/mcp`, authorization_servers: [auth] }),
    [`${auth}/.well-known/oauth-authorization-server`]: () => metadata,
  }) });
  for (const tokenEndpoint of ["https://10.0.0.1/token", "https://[::ffff:7f00:1]/token", "https://127.1/token"]) {
    metadata.token_endpoint = tokenEndpoint;
    await refused(remote.oauth.begin({ ...remote.entry, catalogAuth: { tokenEndpoint } }, REDIRECT_URIS.desktop), 502);
  }

  // A loopback integration names an authorization server on another port behind a name that starts with "127.".
  let connections = 0;
  const other = createServer((req, res) => res.end("{}")).on("connection", () => connections++);
  await new Promise(resolve => other.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    other.closeAllConnections();
    other.close();
  });
  const looked = [];
  const lookup = (hostname, options, callback) => {
    looked.push(hostname);
    return options?.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4);
  };
  const named = `https://127.example.test:${other.address().port}`;
  const ctx = await setup(t, { cimd: true, servers: () => [named] }, { dispatcher: publicDispatcher(lookup) });
  await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  assert.deepEqual(looked, ["127.example.test"]);
  assert.equal(connections, 0);
});

// Catches resource metadata for a parent path or another query accepted as this server's, so a token minted for
// one resource is sent to another.
test("requires resource metadata for exactly this server unless the catalog allows more", async t => {
  for (const path of ["/", "/mcp/", "/mcp?tenant=other"]) {
    const ctx = await setup(t, { cimd: true, resource: origin => `${origin}${path}` });
    await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  }
  const ctx = await setup(t, { cimd: true, resource: origin => `${origin}/` });
  const { url } = await signIn(ctx, REDIRECT_URIS.desktop, { resource: `${ctx.origin}/` });
  assert.equal(url.searchParams.get("resource"), `${ctx.origin}/`);
});

// Catches the published Client ID Metadata Document drifting from the client the home presents.
test("docs/oauth/client.json equals the home's constants", () => {
  const published = JSON.parse(readFileSync(new URL("../docs/oauth/client.json", import.meta.url), "utf8"));
  assert.deepEqual(published, CLIENT_METADATA);
  assert.equal(published.client_id, CLIENT_ID);
  assert.deepEqual(published.redirect_uris, Object.values(REDIRECT_URIS));
});

// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { CLIENT_ID, CLIENT_METADATA, REDIRECT_URIS, createOAuth } from "../build/seszat/tet/integration-oauth.mjs";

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

// A fake authorization server and MCP resource on loopback. Refresh tokens rotate strictly by default, so a spent one
// fails, and codes work once.
async function fakes(t, { cimd = false, dcr = false, iss = true, prmAt = "path", rotate = true } = {}) {
  const as = { codes: new Map(), live: new Map(), registered: new Map(), exchanges: 0, refreshes: 0, registrations: 0,
    revoked: [], echo: null };
  let count = 0;
  const error = (code, status = 400) => ({ status, body: { error: code, error_description: "refused" } });
  const tokens = (client, scope, refresh = true) => {
    const n = ++count;
    const [accessToken, refreshToken] = [`access-${n}`, `refresh-${n}`];
    issued.add(accessToken).add(refreshToken);
    if (refresh) as.live.set(refreshToken, { client, scope });
    const claims = Buffer.from(JSON.stringify({ iss: auth, aud: client, sub: "user-1", email: "person@example.com" }));
    return { access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope,
      ...(refresh && { refresh_token: refreshToken }), id_token: `e30.${claims.toString("base64url")}.sig` };
  };
  const auth = await listen(t, (req, url, body) => {
    const path = url.pathname;
    if (path === "/.well-known/oauth-authorization-server") {
      return { body: { issuer: auth, authorization_endpoint: `${auth}/authorize`, token_endpoint: `${auth}/token`,
        revocation_endpoint: `${auth}/revoke`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
        ...(dcr && { registration_endpoint: `${auth}/register` }), ...(cimd && { client_id_metadata_document_supported: true }),
        ...(iss && { authorization_response_iss_parameter_supported: true }) } };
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
      target.search = new URLSearchParams({ code, state: query.get("state"), ...(iss && { iss: auth }) });
      return { status: 302, headers: { location: target.href } };
    }
    if (path === "/register" && dcr) {
      const id = `dcr-${++as.registrations}`;
      as.registered.set(id, JSON.parse(body).redirect_uris);
      return { status: 201, body: { client_id: id, redirect_uris: JSON.parse(body).redirect_uris } };
    }
    if (path === "/revoke") {
      as.revoked.push(new URLSearchParams(body).get("token"));
      return { body: {} };
    }
    if (path !== "/token") return { status: 404, body: "not found" };
    const form = new URLSearchParams(body);
    if (form.get("code_verifier")) issued.add(form.get("code_verifier"));
    // Servers that echo the request into the error, as a description or as a raw page.
    if (as.echo === "json") return { status: 400, body: { error: "invalid_request", error_description: body } };
    if (as.echo === "html") return { status: 500, body: `<pre>${body}</pre>` };
    const basic = req.headers.authorization?.replace(/^Basic /, "");
    const [basicId, basicSecret] = basic ? Buffer.from(basic, "base64").toString().split(":") : [];
    const client = basicId ?? form.get("client_id");
    if (client === own.id && basicSecret !== own.secret) return error("invalid_client", 401);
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
  const prm = prmAt === "path" ? "/.well-known/oauth-protected-resource/mcp" : "/meta/resource";
  const mcp = await listen(t, (req, url) => {
    if (url.pathname === "/mcp" && !req.headers.authorization) {
      return { status: 401, body: "", headers: {
        "www-authenticate": `Bearer resource_metadata="${mcp}${prm}", scope="mcp:read mcp:write"` } };
    }
    if (url.pathname === prm) {
      return { body: { resource: `${mcp}/mcp`, authorization_servers: [auth], scopes_supported: ["prm:scope"] } };
    }
    return { status: 404, body: "not found" };
  });
  return { as, auth, mcp };
}

// Persisted as JSON, as the store does, so every row must survive a round trip.
function storage() {
  const clientRows = new Map(), signinRows = new Map();
  return {
    clientRows,
    clients: {
      get: (issuer, redirectUri) => JSON.parse(clientRows.get(`${issuer} ${redirectUri}`) ?? "null") ?? undefined,
      put: row => clientRows.set(`${row.issuer} ${row.redirectUri}`, JSON.stringify(row)),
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

async function setup(t, options, fetchFn = fetch) {
  const fake = options?.fake ?? await fakes(t, options);
  const store = storage();
  const clock = { now: start };
  const oauth = createOAuth({ fetch: fetchFn, now: () => clock.now, clients: store.clients, signins: store.signins });
  return { ...fake, store, clock, oauth, entry: { id: "todo", url: `${fake.mcp}/mcp` } };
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
  assert.equal(url.origin + url.pathname, `${ctx.auth}/authorize`);
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(url.searchParams.get("resource"), `${ctx.mcp}/mcp`);
  assert.equal(url.searchParams.get("scope"), "mcp:read mcp:write");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state").length, 43);
  assert.equal(id, "todo");
  const { accessToken, refreshToken, ...rest } = grant;
  assert.deepEqual(rest, { expiresAt: start + 3600_000, scope: "mcp:read mcp:write",
    issuer: ctx.auth, tokenEndpoint: `${ctx.auth}/token`, resource: `${ctx.mcp}/mcp`, account: "person@example.com",
    clientId: CLIENT_ID, redirectUri: REDIRECT_URIS.desktop, authMethod: "none" });
  assert.match(accessToken, /^access-/);
  assert.equal(ctx.store.clientRows.size, 0);
  await ctx.oauth.revoke(grant);
  assert.deepEqual(ctx.as.revoked, [refreshToken]);
  await ctx.oauth.revoke({ ...grant, issuer: "http://127.0.0.1:9" });
});

// Catches a DCR sign-in that registers on every attempt or misses resource metadata named only in the challenge.
test("registers once with dynamic registration, finding resource metadata through the challenge", async t => {
  const ctx = await setup(t, { dcr: true, prmAt: "challenge" });
  const redirectUri = "https://connect.example/app/";
  await ctx.oauth.begin(ctx.entry, redirectUri);
  const { grant } = await signIn(ctx, redirectUri);
  assert.equal(ctx.as.registrations, 1);
  assert.deepEqual(ctx.store.clients.get(ctx.auth, redirectUri),
    { issuer: ctx.auth, redirectUri, source: "dcr", clientId: "dcr-1" });
  assert.equal(grant.clientId, "dcr-1");
  assert.equal(grant.resource, `${ctx.mcp}/mcp`);
});

// Catches a server without CIMD or DCR that is not reported as needing a client, an own client whose secret is not
// sent, or catalog params such as Google's offline access that are dropped.
test("asks for the person's own client when neither is offered, then signs in with it", async t => {
  const ctx = await setup(t, { iss: false });
  assert.deepEqual(await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.web), { needsClient: { issuer: ctx.auth } });
  ctx.store.clients.put({ issuer: ctx.auth, redirectUri: "*", source: "own", clientId: own.id, clientSecret: own.secret });
  const { url, grant } = await signIn(ctx, REDIRECT_URIS.web, { params: { access_type: "offline", prompt: "consent" } });
  assert.equal(url.searchParams.get("client_id"), own.id);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(grant.authMethod, "client_secret_basic");
  assert.equal(ctx.as.exchanges, 1);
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

// Catches a mix-up attack: a code from another authorization server, or one that drops `iss` after announcing it.
test("refuses a wrong or missing iss", async t => {
  const ctx = await setup(t, { cimd: true });
  for (const iss of ["http://127.0.0.1:9", undefined]) {
    const callback = await approve((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
    await refused(ctx.oauth.complete({ ...callback, iss }), 400);
  }
  assert.equal(ctx.as.exchanges, 0);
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

// Catches discovery that trusts metadata for another issuer or a loopback endpoint named by a remote server, or that
// sends an own client's secret to a token endpoint off the issuer's origin that the catalog does not pin.
test("holds remote servers to the endpoint policy", async t => {
  const mcp = "https://mcp.example", auth = "https://auth.example";
  let metadata;
  const routes = {
    [`${mcp}/.well-known/oauth-protected-resource/mcp`]: () => ({ resource: `${mcp}/mcp`, authorization_servers: [auth] }),
    [`${auth}/.well-known/oauth-authorization-server`]: () => metadata,
  };
  const fakeFetch = async url => routes[url] ? Response.json(routes[url]()) : new Response("not found", { status: 404 });
  const ctx = await setup(t, { fake: { mcp, auth, as: {} } }, fakeFetch);
  const base = { issuer: auth, authorization_endpoint: `${auth}/authorize`, token_endpoint: `${auth}/token`,
    response_types_supported: ["code"] };
  // The valid document starts a CIMD sign-in, so each change below is refused for that change alone.
  metadata = { ...base, client_id_metadata_document_supported: true };
  assert.ok((await ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop)).authorizationUrl);
  await refused(ctx.oauth.begin({ ...ctx.entry, catalogAuth: { tokenEndpoint: "https://tokens.example/token" } },
    REDIRECT_URIS.desktop), 502);
  for (const changed of [{ issuer: "https://other.example" }, { token_endpoint: "http://127.0.0.1:9/token" },
    { token_endpoint: "https://localhost/token" }, { authorization_endpoint: "http://auth.example/authorize" }]) {
    metadata = { ...base, client_id_metadata_document_supported: true, ...changed };
    await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  }
  ctx.store.clients.put({ issuer: auth, redirectUri: "*", source: "own", clientId: own.id, clientSecret: own.secret });
  metadata = { ...base, token_endpoint: "https://tokens.example/token" };
  await refused(ctx.oauth.begin(ctx.entry, REDIRECT_URIS.desktop), 502);
  const pinned = await ctx.oauth.begin({ ...ctx.entry, catalogAuth: { tokenEndpoint: "https://tokens.example/token" } },
    REDIRECT_URIS.desktop);
  assert.ok(pinned.authorizationUrl.startsWith(`${auth}/authorize?`));
});

// Catches the published Client ID Metadata Document drifting from the client the home presents.
test("docs/oauth/client.json equals the home's constants", () => {
  const published = JSON.parse(readFileSync(new URL("../docs/oauth/client.json", import.meta.url), "utf8"));
  assert.deepEqual(published, CLIENT_METADATA);
  assert.equal(published.client_id, CLIENT_ID);
  assert.deepEqual(published.redirect_uris, Object.values(REDIRECT_URIS));
});

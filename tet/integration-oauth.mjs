// SPDX-License-Identifier: MPL-2.0
// The home signs in to remote MCP servers on the person's behalf. The PKCE verifier, tokens and client secrets stay
// in the home; only the authorization code passes through the browser. Storage is the caller's: `clients` holds
// registered and own clients, `signins` one-use sign-in rows, and `token` reads and saves the grant it is given.
//
// A sign-in with `catalogAuth` comes from Nostreka's catalog, and only the catalog may pin an issuer, a resource
// wider than the server's URL, or an endpoint off the issuer's origin. For anyone else, every authorization server
// endpoint sits on the issuer's origin, so a server can't pass another provider's sign-in off as its own even when
// that provider sends no `iss`.
//
// A built-in's `provider` skips discovery: its issuer, endpoints, public client and scopes are Nostreka's own constants.
//
// A short orchestration over the SDK's auth helpers, not its auth()/OAuthClientProvider, which assumes one
// interactive process, refreshes without a lock and checks neither the metadata's issuer, `iss` nor `state`.
// The issuer equality and endpoint policy port the logic of Seszat's apps/server/src/mcp/McpClientOAuth.ts
// (github.com/nostreka/seszat, MIT).
import { randomBytes as secureRandomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { buildDiscoveryUrls, discoverOAuthProtectedResourceMetadata, exchangeAuthorization, extractWWWAuthenticateParams,
  refreshAuthorization, registerClient, selectClientAuthMethod, startAuthorization }
  from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { Agent, fetch as undiciFetch } from "undici";

export const CLIENT_ID = "https://nostreka.com/oauth/client.json";
export const REDIRECT_URIS = { desktop: "https://nostreka.com/oauth/callback", web: "https://ai.nos.re/app/" };
// Nostreka's Client ID Metadata Document, published from docs/oauth/client.json. A test keeps the two equal.
export const CLIENT_METADATA = {
  client_id: CLIENT_ID, client_name: "Nostreka", client_uri: "https://nostreka.com/",
  redirect_uris: [REDIRECT_URIS.desktop, REDIRECT_URIS.web],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
};

const TIMEOUT_MS = 10_000; // Per request to a resource or authorization server.
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SIGNIN_MS = 10 * 60_000;
const MARGIN_MS = 60_000; // A token with less left is refreshed first.
// Client rows: a dynamic registration serves any sign-in to its issuer at its redirect URI (scope "any"). A client
// the person registered serves every redirect URI ("*"), but only the integration it was entered for
// ("integration:<id>") or catalog entries that declare its issuer ("catalog").
const ANY = "any";
const OWN = "*";
const BUILTIN = "builtin"; // Marks a grant of a built-in's public client, which has no row.
// Metadata endpoints and the catalog fields that may pin them off the issuer's origin.
const ENDPOINTS = { authorization_endpoint: "authorizationEndpoint", token_endpoint: "tokenEndpoint",
  registration_endpoint: "registrationEndpoint", revocation_endpoint: "revocationEndpoint" };
// RFC 6749 token error codes. An error's description and body are never shown: some echo the request.
const OAUTH_CODES = new Set(["invalid_request", "invalid_client", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope", "access_denied", "server_error", "temporarily_unavailable"]);
const NOT_PUBLIC = "ENOTPUBLIC";

// Unspecified, loopback, private, CGNAT, link-local and unique local addresses. IPv4-mapped IPv6 matches too.
const PRIVATE = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) PRIVATE.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]]) {
  PRIVATE.addSubnet(network, prefix, "ipv6");
}
export const isPublic = address => isIP(address) !== 0 && !PRIVATE.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");

// The connection guard for every request off the integration's own origin: a name must resolve only to public
// addresses, checked when connecting, so a second DNS answer can't point the request inward.
export function publicDispatcher(lookup = dnsLookup) {
  return new Agent({ connect: { lookup(hostname, options, callback) {
    lookup(hostname, options, (error, address, family) => {
      if (error) return callback(error);
      const all = Array.isArray(address) ? address : [{ address }];
      if (all.length && all.every(entry => isPublic(entry.address))) return callback(null, address, family);
      callback(Object.assign(new Error("The address is not public."), { code: NOT_PUBLIC }));
    });
  } } });
}

class SignInError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new SignInError(status, message);
}

const refuseAddress = () => fail(502, "The sign-in server named an address the home does not trust.");
const href = value => URL.parse(value)?.href;
const sameUrl = (a, b) => href(a) !== undefined && href(a) === href(b);

// The integration's own origin is the one the person typed, so it may be plain HTTP on loopback or private.
// Everything else is HTTPS, and an address written into the URL must be public.
function allowed(url, serverOrigin) {
  const target = URL.parse(url);
  if (!target || target.username || target.password) return false;
  if (target.origin === serverOrigin) return true;
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1");
  return target.protocol === "https:" && (isIP(host) === 0 || isPublic(host));
}

// Only a standard error code from the server: the SDK's messages can carry its raw answer.
function upstream(error, message) {
  if (error instanceof SignInError) throw error;
  const code = error instanceof OAuthError ? error.errorCode : undefined;
  if (code === "invalid_grant") fail(401, "The sign-in has expired or was revoked. Sign in again.");
  fail(502, OAUTH_CODES.has(code) ? `${message} (${code})` : message);
}

// The ID token came straight from the token endpoint over TLS, so its claims are read without a signature check
// (OpenID Connect Core §3.1.3.7).
function accountOf(idToken) {
  try {
    const { email, sub } = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
    const [address, subject] = [email, sub].map(value => typeof value === "string" && value ? value : null);
    return { account: address ?? subject, subject };
  } catch {
    return { account: null, subject: null };
  }
}

export function createOAuth({ fetch = undiciFetch, dispatcher = publicDispatcher(), now,
  randomBytes = secureRandomBytes, clients, signins }) {
  // Requests never follow a redirect, so nothing sent leaves for an address that was not checked.
  function requests(serverOrigin) {
    const open = async (input, init = {}) => {
      const url = String(input?.url ?? input);
      if (!allowed(url, serverOrigin)) refuseAddress();
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      try {
        return await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
          redirect: "error", ...(new URL(url).origin !== serverOrigin && { dispatcher }) });
      } catch (error) {
        if (error?.cause?.code === NOT_PUBLIC) refuseAddress();
        fail(502, "The sign-in server could not be reached.");
      }
    };
    const send = async (input, init) => {
      const response = await open(input, init);
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of response.body ?? []) {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) fail(502, "The sign-in server's answer is too large.");
          chunks.push(chunk);
        }
      } catch (error) {
        upstream(error, "The sign-in server could not be reached.");
      }
      return new Response([204, 205, 304].includes(response.status) ? null : Buffer.concat(chunks),
        { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    return { open, send };
  }

  // RFC 8414, then OpenID Connect discovery. Parsed with the SDK's loose OAuth schema, since its OIDC schema drops
  // revocation_endpoint and authorization_response_iss_parameter_supported.
  async function serverMetadata(issuer, { send }, serverOrigin, catalogAuth) {
    for (const { url } of buildDiscoveryUrls(issuer)) {
      const response = await send(url, { headers: { accept: "application/json" } });
      if (response.status >= 400 && response.status < 500) continue;
      if (!response.ok) fail(502, "The sign-in server's metadata could not be read.");
      const parsed = OAuthMetadataSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) fail(502, "The sign-in server's metadata is invalid.");
      const metadata = parsed.data;
      // Exactly the issuer it was fetched for, or another server's endpoints could stand in (RFC 8414 §3.3).
      if (metadata.issuer !== issuer) fail(502, "The sign-in server's metadata names a different issuer.");
      // Codes, verifiers, secrets and tokens go to these: each is on the issuer's origin or pinned by the catalog.
      for (const [key, pin] of Object.entries(ENDPOINTS)) {
        const endpoint = metadata[key];
        if (endpoint === undefined) continue;
        const placed = catalogAuth[pin] ? endpoint === catalogAuth[pin]
          : URL.parse(endpoint)?.origin === new URL(issuer).origin;
        if (!placed || !allowed(endpoint, serverOrigin)) refuseAddress();
      }
      return metadata;
    }
    fail(502, "The server does not offer an OAuth sign-in.");
  }

  // An unauthenticated MCP request: a protected server answers 401 with its challenge (RFC 9728 §5.1).
  async function challenge(url, { open }) {
    try {
      const response = await open(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
          protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "Nostreka", version: "1" },
        } }),
      });
      await response.body?.cancel().catch(() => {});
      return response.status === 401 ? extractWWWAuthenticateParams(response) : {};
    } catch {
      return {};
    }
  }

  // RFC 9728: the well-known path, its root, then the address the challenge names on the server's own origin. The
  // document must describe exactly this server, or the resource the catalog allows (RFC 9728 §3.3).
  async function protectedResource(url, named, { send }, resource) {
    const read = resourceMetadataUrl =>
      discoverOAuthProtectedResourceMetadata(url, { resourceMetadataUrl }, send).catch(() => undefined);
    const metadata = await read() ?? (named?.origin === new URL(url).origin ? await read(named) : undefined);
    if (metadata && !sameUrl(metadata.resource, resource ?? url)) {
      fail(502, "The server's resource metadata describes another server.");
    }
    return metadata;
  }

  // One registration per issuer and redirect URI: a sign-in that waited reuses the one that won.
  const registering = new Map();
  function register(issuer, redirectUri, metadata, http) {
    const key = JSON.stringify([issuer, redirectUri]);
    const run = (registering.get(key) ?? Promise.resolve()).then(async () => {
      const registered = await clients.get(issuer, redirectUri, ANY);
      if (registered) return registered;
      const { client_name, client_uri, grant_types, response_types } = CLIENT_METADATA;
      const { client_id: clientId, client_secret: clientSecret } = await registerClient(issuer, { metadata,
        fetchFn: http.send, clientMetadata: { client_name, client_uri, redirect_uris: [redirectUri], grant_types,
          response_types, token_endpoint_auth_method: "none", application_type: "web" },
      }).catch(error => upstream(error, "The sign-in server did not register Nostreka."));
      const client = { issuer, redirectUri, scope: ANY, source: "dcr", clientId, ...(clientSecret && { clientSecret }) };
      await clients.put(client);
      return client;
    });
    const tail = run.catch(() => {});
    registering.set(key, tail);
    void tail.then(() => { if (registering.get(key) === tail) registering.delete(key); });
    return run;
  }

  // The client a sign-in or grant was issued to, with its secret. A replaced client cannot use the old grant.
  async function clientFor({ issuer, redirectUri, clientId, clientScope, authMethod }) {
    if (clientId === CLIENT_ID || clientScope === BUILTIN) return { client_id: clientId, token_endpoint_auth_method: "none" };
    const row = await clients.get(issuer, clientScope === ANY ? redirectUri : OWN, clientScope);
    if (row?.clientId !== clientId) fail(401, "The client this sign-in used was replaced. Sign in again.");
    return { client_id: clientId, ...(row.clientSecret && { client_secret: row.clientSecret }),
      token_endpoint_auth_method: authMethod };
  }

  // Opens the authorization URL and keeps the one-use row that completes it.
  async function start({ id, serverOrigin, metadata, client, authMethod, scope, resource, params }, redirectUri) {
    const { issuer, token_endpoint: tokenEndpoint } = metadata;
    const state = randomBytes(32).toString("base64url");
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, scope, state,
      clientInformation: { client_id: client.clientId }, redirectUrl: redirectUri, resource,
    }).catch(error => upstream(error, "The sign-in server does not support a PKCE sign-in."));
    params(authorizationUrl.searchParams);
    await signins.put({ state, integration: id, serverOrigin, issuer, verifier: codeVerifier, redirectUri,
      resource: resource ?? null, expiresAt: now() + SIGNIN_MS, clientId: client.clientId,
      clientScope: client.scope, authMethod, tokenEndpoint, revocationEndpoint: metadata.revocation_endpoint ?? null,
      scope: scope ?? null, issRequired: metadata.authorization_response_iss_parameter_supported === true });
    return { authorizationUrl: authorizationUrl.href };
  }

  const expiry = tokens => typeof tokens.expires_in === "number" ? now() + tokens.expires_in * 1000 : null;

  return {
    async begin({ id, url, catalogAuth = {}, provider }, redirectUri) {
      if (URL.parse(redirectUri)?.protocol !== "https:") fail(400, "The sign-in needs an HTTPS redirect address.");
      if (provider) {
        return start({ id, serverOrigin: null, client: { clientId: provider.clientId, scope: BUILTIN }, authMethod: "none",
          metadata: { issuer: provider.issuer, authorization_endpoint: provider.authorizationEndpoint,
            token_endpoint: provider.tokenEndpoint, response_types_supported: ["code"] },
          scope: provider.scopes.join(" "),
          // Set after the SDK's own, which asks for consent again whenever offline_access is requested.
          params: query => { for (const [key, value] of Object.entries(provider.params)) query.set(key, value); },
        }, redirectUri);
      }
      const serverOrigin = new URL(url).origin;
      const http = requests(serverOrigin);
      const { resourceMetadataUrl, scope: challenged } = await challenge(url, http);
      const resource = await protectedResource(url, resourceMetadataUrl, http, catalogAuth.resource);
      const metadata = await serverMetadata(catalogAuth.issuer ?? resource?.authorization_servers?.[0] ?? serverOrigin,
        http, serverOrigin, catalogAuth);
      const { issuer } = metadata;

      // Nostreka's metadata document, then a registration for this redirect, then a client the person registered
      // for this integration or, for catalog entries that declare this issuer, for the catalog. Then a new
      // registration. Without any, the person registers their own.
      const ownScope = catalogAuth.issuer === issuer ? "catalog" : `integration:${id}`;
      let client = metadata.client_id_metadata_document_supported === true &&
        CLIENT_METADATA.redirect_uris.includes(redirectUri) ? { clientId: CLIENT_ID, scope: null } : undefined;
      client ??= await clients.get(issuer, redirectUri, ANY) ?? await clients.get(issuer, OWN, ownScope);
      if (!client && metadata.registration_endpoint) client = await register(issuer, redirectUri, metadata, http);
      if (!client) return { needsClient: { issuer, scope: ownScope } };
      const authMethod = client.clientSecret ? selectClientAuthMethod({ client_id: client.clientId,
        client_secret: client.clientSecret }, metadata.token_endpoint_auth_methods_supported ?? []) : "none";

      const scope = challenged || resource?.scopes_supported?.join(" ") || catalogAuth.scopes?.join(" ") || undefined;
      return start({ id, serverOrigin, metadata, client, authMethod, scope, resource: resource?.resource,
        // Provider extras the catalog pins, such as Google's access_type=offline and prompt=consent.
        params: query => {
          for (const [key, value] of Object.entries(catalogAuth.params ?? {})) if (!query.has(key)) query.set(key, value);
        },
      }, redirectUri);
    },

    async complete({ state, code, iss, error } = {}) {
      const row = typeof state === "string" && state ? await signins.take(state) : undefined;
      if (!row || row.expiresAt <= now()) fail(400, "This sign-in is unknown or has expired. Start it again.");
      // RFC 9207: a present `iss` must be exactly the issuer, and an issuer that announces it must send it.
      if (iss != null ? iss !== row.issuer : row.issRequired) {
        fail(400, "The sign-in answer did not come from the expected sign-in server. Start it again.");
      }
      if (error) {
        fail(400, error === "access_denied" ? "The sign-in was declined." : "The sign-in did not finish. Start it again.");
      }
      if (typeof code !== "string" || !code) fail(400, "The sign-in answer has no code. Start it again.");
      const tokens = await exchangeAuthorization(row.issuer, {
        metadata: { token_endpoint: row.tokenEndpoint }, clientInformation: await clientFor(row),
        authorizationCode: code, codeVerifier: row.verifier, redirectUri: row.redirectUri,
        resource: row.resource ?? undefined, fetchFn: requests(row.serverOrigin).send,
      }).catch(error => upstream(error, "The sign-in server did not accept the sign-in."));
      const { serverOrigin, issuer, tokenEndpoint, revocationEndpoint, resource, clientId, clientScope, redirectUri,
        authMethod } = row;
      const { account, subject } = accountOf(tokens.id_token);
      return { id: row.integration, grant: {
        accessToken: tokens.access_token, ...(tokens.refresh_token && { refreshToken: tokens.refresh_token }),
        expiresAt: expiry(tokens), scope: tokens.scope ?? row.scope,
        // A built-in names its account itself. Its subject tells whether the same person signed in again.
        ...(clientScope === BUILTIN ? { account: null, subject } : { account }), serverOrigin, issuer, tokenEndpoint,
        revocationEndpoint, resource, clientId, clientScope, redirectUri, authMethod,
      } };
    },

    // `rejected` is the access token the server just refused, which forces one refresh.
    async token(read, lock, save, rejected) {
      const usable = grant => grant?.accessToken && grant.accessToken !== rejected &&
        (grant.expiresAt == null || grant.expiresAt - now() > MARGIN_MS);
      const current = await read();
      if (usable(current)) return current.accessToken;
      return lock("oauth", async () => {
        // Read again: a refresh that held the lock meanwhile has already spent the refresh token this caller saw.
        const grant = await read();
        if (usable(grant)) return grant.accessToken;
        if (!grant?.refreshToken) fail(401, "The sign-in has expired. Sign in again.");
        const tokens = await refreshAuthorization(grant.issuer, {
          metadata: { token_endpoint: grant.tokenEndpoint }, clientInformation: await clientFor(grant),
          refreshToken: grant.refreshToken, resource: grant.resource ?? undefined,
          fetchFn: requests(grant.serverOrigin).send,
        }).catch(error => upstream(error, "The sign-in server did not refresh the sign-in."));
        // Saved before anything else can fail: the server may already have retired the old refresh token. The SDK
        // keeps the old refresh token when none comes back.
        const next = { ...grant, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
          expiresAt: expiry(tokens), scope: tokens.scope ?? grant.scope };
        await save(next);
        return next.accessToken;
      });
    },

    // RFC 7009. The caller deletes the grant from the home either way, so this only says what the provider did:
    // "revoked", "failed" when it did not confirm, or "unsupported", as at GitHub and Microsoft. Only the endpoint approved at sign-in is used, authenticated the way the client
    // authenticates at the token endpoint.
    async revoke(grant) {
      try {
        if (!grant.revocationEndpoint) return "unsupported";
        const client = await clientFor(grant);
        const [token, hint] = grant.refreshToken ? [grant.refreshToken, "refresh_token"]
          : [grant.accessToken, "access_token"];
        const headers = { "content-type": "application/x-www-form-urlencoded" };
        const body = new URLSearchParams({ token, token_type_hint: hint });
        if (client.client_secret && grant.authMethod === "client_secret_basic") {
          const credentials = Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");
          headers.authorization = `Basic ${credentials}`;
        } else {
          body.set("client_id", client.client_id);
          if (client.client_secret && grant.authMethod === "client_secret_post") {
            body.set("client_secret", client.client_secret);
          }
        }
        const { status } = await requests(grant.serverOrigin).send(grant.revocationEndpoint, { method: "POST", headers, body });
        return status === 200 ? "revoked" : "failed"; // 202 only accepts the request.
      } catch {
        return "failed";
      }
    },
  };
}

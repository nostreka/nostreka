// SPDX-License-Identifier: MPL-2.0
// The home signs in to remote MCP servers on the person's behalf. The PKCE verifier, tokens and client secrets stay
// in the home; only the authorization code passes through the browser. Storage is the caller's: `clients` holds
// registered and own clients, `signins` one-use sign-in rows, and `token` reads and saves the grant it is given.
//
// A short orchestration over the SDK's auth helpers, not its auth()/OAuthClientProvider, which assumes one
// interactive process, refreshes without a lock and checks neither the metadata's issuer, `iss` nor `state`.
// The issuer equality, endpoint policy and client-secret destination checks port the logic of Seszat's
// apps/server/src/mcp/McpClientOAuth.ts (github.com/nostreka/seszat, MIT).
import { randomBytes as secureRandomBytes } from "node:crypto";
import { buildDiscoveryUrls, discoverOAuthProtectedResourceMetadata, exchangeAuthorization, extractWWWAuthenticateParams,
  refreshAuthorization, registerClient, selectClientAuthMethod, startAuthorization }
  from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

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
const OWN = "*"; // The redirect URI of a client the person registered: it serves every redirect.
// RFC 6749 token error codes. An error's description and body are never shown: some echo the request.
const OAUTH_CODES = new Set(["invalid_request", "invalid_client", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope", "access_denied", "server_error", "temporarily_unavailable"]);

class SignInError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new SignInError(status, message);
}

const isLoopback = host => host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\./.test(host);
const sameIssuer = (a, b) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

// Every endpoint is HTTPS. Loopback, plain or not, only serves a server that itself runs on loopback.
function allowed(url, loopback) {
  const target = URL.parse(url);
  if (!target || target.username || target.password) return false;
  if (isLoopback(target.hostname)) return loopback && ["http:", "https:"].includes(target.protocol);
  return target.protocol === "https:";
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
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
    return [claims.email, claims.sub].find(value => typeof value === "string" && value) ?? null;
  } catch {
    return null;
  }
}

export function createOAuth({ fetch, now, randomBytes = secureRandomBytes, clients, signins }) {
  // Requests never follow a redirect, so nothing sent leaves for an address that was not checked.
  function requests(loopback) {
    const open = async (input, init = {}) => {
      const url = String(input?.url ?? input);
      if (!allowed(url, loopback)) fail(502, "The sign-in server named an address the home does not trust.");
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      try {
        return await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
          redirect: "error" });
      } catch {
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
  const forIssuer = issuer => requests(isLoopback(new URL(issuer).hostname));

  // RFC 8414, then OpenID Connect discovery. Parsed with the SDK's loose OAuth schema, since its OIDC schema drops
  // revocation_endpoint and authorization_response_iss_parameter_supported.
  async function serverMetadata(issuer, { send }, loopback) {
    for (const { url } of buildDiscoveryUrls(issuer)) {
      const response = await send(url, { headers: { accept: "application/json" } });
      if (response.status >= 400 && response.status < 500) continue;
      if (!response.ok) fail(502, "The sign-in server's metadata could not be read.");
      const parsed = OAuthMetadataSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) fail(502, "The sign-in server's metadata is invalid.");
      const metadata = parsed.data;
      // It must name the issuer it was fetched for, or another server's endpoints could stand in (RFC 8414 §3.3).
      if (!sameIssuer(metadata.issuer, issuer)) fail(502, "The sign-in server's metadata names a different issuer.");
      // Codes, verifiers and refresh tokens go to these, so each meets the same policy as the server.
      for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint"]) {
        if (metadata[key] !== undefined && !allowed(metadata[key], loopback)) {
          fail(502, "The sign-in server named an address the home does not trust.");
        }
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

  // RFC 9728: the well-known path, its root, then the address the challenge names on the server's own origin.
  async function protectedResource(url, named, { send }) {
    const read = resourceMetadataUrl =>
      discoverOAuthProtectedResourceMetadata(url, { resourceMetadataUrl }, send).catch(() => undefined);
    const metadata = await read() ?? (named?.origin === new URL(url).origin ? await read(named) : undefined);
    // A document for another resource describes some other server (RFC 9728 §3.3).
    if (metadata && !checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(url),
      configuredResource: metadata.resource })) fail(502, "The server's resource metadata describes another server.");
    return metadata;
  }

  // The client a sign-in or grant was issued to, with its secret. A replaced client cannot use the old grant.
  async function clientFor(issuer, redirectUri, clientId, authMethod) {
    if (clientId === CLIENT_ID) return { client_id: CLIENT_ID, token_endpoint_auth_method: "none" };
    for (const key of [redirectUri, OWN]) {
      const row = await clients.get(issuer, key);
      if (row?.clientId === clientId) {
        return { client_id: clientId, ...(row.clientSecret && { client_secret: row.clientSecret }),
          token_endpoint_auth_method: authMethod };
      }
    }
    fail(401, "The client this sign-in used was replaced. Sign in again.");
  }

  const expiry = tokens => typeof tokens.expires_in === "number" ? now() + tokens.expires_in * 1000 : null;

  return {
    async begin({ id, url, catalogAuth = {} }, redirectUri) {
      if (URL.parse(redirectUri)?.protocol !== "https:") fail(400, "The sign-in needs an HTTPS redirect address.");
      const loopback = isLoopback(new URL(url).hostname);
      const http = requests(loopback);
      const { resourceMetadataUrl, scope: challenged } = await challenge(url, http);
      const resource = await protectedResource(url, resourceMetadataUrl, http);
      const listed = resource?.authorization_servers ?? [];
      if (catalogAuth.issuer && listed.length && !listed.some(server => sameIssuer(server, catalogAuth.issuer))) {
        fail(502, "The server names a different sign-in server than the catalog.");
      }
      const metadata = await serverMetadata(catalogAuth.issuer ?? listed[0] ?? new URL(url).origin, http, loopback);
      const { issuer, token_endpoint: tokenEndpoint } = metadata;
      if (catalogAuth.tokenEndpoint && tokenEndpoint !== catalogAuth.tokenEndpoint) {
        fail(502, "The sign-in server's token endpoint is not the one the catalog pins.");
      }

      // Nostreka's metadata document, then a client registered for this redirect or by the person, then a new
      // registration. Without any, the person registers their own.
      let client = metadata.client_id_metadata_document_supported === true &&
        CLIENT_METADATA.redirect_uris.includes(redirectUri) ? { clientId: CLIENT_ID } : undefined;
      client ??= await clients.get(issuer, redirectUri) ?? await clients.get(issuer, OWN);
      if (!client && metadata.registration_endpoint) {
        const { client_name, client_uri, grant_types, response_types } = CLIENT_METADATA;
        const registered = await registerClient(issuer, { metadata, fetchFn: http.send, clientMetadata: {
          client_name, client_uri, redirect_uris: [redirectUri], grant_types, response_types,
          token_endpoint_auth_method: "none", application_type: "web",
        } }).catch(error => upstream(error, "The sign-in server did not register Nostreka."));
        client = { issuer, redirectUri, source: "dcr", clientId: registered.client_id,
          ...(registered.client_secret && { clientSecret: registered.client_secret }) };
        await clients.put(client);
      }
      if (!client) return { needsClient: { issuer } };
      // A secret goes only to a token endpoint on the issuer's origin or the one the catalog pins, so discovery
      // alone never decides where it goes.
      if (client.clientSecret && tokenEndpoint !== catalogAuth.tokenEndpoint &&
          new URL(tokenEndpoint).origin !== new URL(issuer).origin) {
        fail(502, "The sign-in server's token endpoint is not on its own origin, so the client secret stays home.");
      }
      const authMethod = client.clientSecret ? selectClientAuthMethod({ client_id: client.clientId,
        client_secret: client.clientSecret }, metadata.token_endpoint_auth_methods_supported ?? []) : "none";

      const scope = challenged || resource?.scopes_supported?.join(" ") || catalogAuth.scopes?.join(" ") || undefined;
      const state = randomBytes(32).toString("base64url");
      const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, scope, state,
        clientInformation: { client_id: client.clientId }, redirectUrl: redirectUri, resource: resource?.resource,
      }).catch(error => upstream(error, "The sign-in server does not support a PKCE sign-in."));
      // Provider extras the catalog pins, such as Google's access_type=offline and prompt=consent.
      for (const [key, value] of Object.entries(catalogAuth.params ?? {})) {
        if (!authorizationUrl.searchParams.has(key)) authorizationUrl.searchParams.set(key, value);
      }
      await signins.put({ state, integration: id, issuer, verifier: codeVerifier, redirectUri,
        resource: resource?.resource ?? null, expiresAt: now() + SIGNIN_MS, clientId: client.clientId, tokenEndpoint,
        authMethod, scope: scope ?? null, issRequired: metadata.authorization_response_iss_parameter_supported === true });
      return { authorizationUrl: authorizationUrl.href };
    },

    async complete({ state, code, iss, error } = {}) {
      const row = typeof state === "string" && state ? await signins.take(state) : undefined;
      if (!row || row.expiresAt <= now()) fail(400, "This sign-in is unknown or has expired. Start it again.");
      // RFC 9207: a present `iss` must be the issuer, and an issuer that announces it must send it.
      if (iss != null ? iss !== row.issuer : row.issRequired) {
        fail(400, "The sign-in answer did not come from the expected sign-in server. Start it again.");
      }
      if (error) {
        fail(400, error === "access_denied" ? "The sign-in was declined." : "The sign-in did not finish. Start it again.");
      }
      if (typeof code !== "string" || !code) fail(400, "The sign-in answer has no code. Start it again.");
      const tokens = await exchangeAuthorization(row.issuer, {
        metadata: { token_endpoint: row.tokenEndpoint },
        clientInformation: await clientFor(row.issuer, row.redirectUri, row.clientId, row.authMethod),
        authorizationCode: code, codeVerifier: row.verifier, redirectUri: row.redirectUri,
        resource: row.resource ?? undefined, fetchFn: forIssuer(row.issuer).send,
      }).catch(error => upstream(error, "The sign-in server did not accept the sign-in."));
      return { id: row.integration, grant: {
        accessToken: tokens.access_token, ...(tokens.refresh_token && { refreshToken: tokens.refresh_token }),
        expiresAt: expiry(tokens), scope: tokens.scope ?? row.scope, issuer: row.issuer, tokenEndpoint: row.tokenEndpoint,
        resource: row.resource, account: tokens.id_token ? accountOf(tokens.id_token) : null,
        clientId: row.clientId, redirectUri: row.redirectUri, authMethod: row.authMethod,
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
          metadata: { token_endpoint: grant.tokenEndpoint },
          clientInformation: await clientFor(grant.issuer, grant.redirectUri, grant.clientId, grant.authMethod),
          refreshToken: grant.refreshToken, resource: grant.resource ?? undefined, fetchFn: forIssuer(grant.issuer).send,
        }).catch(error => upstream(error, "The sign-in server did not refresh the sign-in."));
        // Saved before anything else can fail: the server may already have retired the old refresh token. The SDK
        // keeps the old refresh token when none comes back.
        const next = { ...grant, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
          expiresAt: expiry(tokens), scope: tokens.scope ?? grant.scope };
        await save(next);
        return next.accessToken;
      });
    },

    // RFC 7009, best effort: the caller has already deleted the grant, and some servers, GitHub's among them,
    // offer no revocation.
    async revoke(grant) {
      try {
        const http = forIssuer(grant.issuer);
        const { revocation_endpoint: endpoint } = await serverMetadata(grant.issuer, http,
          isLoopback(new URL(grant.issuer).hostname));
        if (!endpoint) return;
        const [token, hint] = grant.refreshToken ? [grant.refreshToken, "refresh_token"]
          : [grant.accessToken, "access_token"];
        await http.send(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token, token_type_hint: hint, client_id: grant.clientId }) });
      } catch {
        // Nothing to undo: the grant is gone from the home either way.
      }
    },
  };
}

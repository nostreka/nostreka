// SPDX-License-Identifier: MPL-2.0
// Only the local operator can select the host and its data directory.
import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSeszatClient } from "@seszat/sdk";
import { endpoint, requirePersonal } from "./seszat.mjs";

const cli = fileURLToPath(import.meta.resolve("@seszat/server/dist/bin.mjs"));
const run = promisify(execFile);
const scopes = ["orchestration:read", "orchestration:operate"];
const viewScopes = [...scopes, "preview:operate"];
// `environmentOwnerSubject` is fixed for a running Seszat process (`ownerId`).
const ownerSubjects = new Map();

// A dedicated home exposes Tet only, including when a caller selected the
// underlying directory as an existing Seszat installation.
export async function requireWorkHost(home) {
  for (const file of ["service.json", "userdata/secrets/tet/config.json"]) {
    let state;
    try {
      state = await readFile(join(home, file), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    try {
      if (!JSON.parse(state).tetOnly) return;
    } catch { /* Do not quote the private launcher state. */ }
    throw new Error("This host serves Tet only. Pair the Tet contact instead.");
  }
}

async function auth(home, group, action, ...args) {
  const json = action !== "revoke";
  try {
    const { stdout } = await run(process.execPath, [
      cli, "auth", group, action, "--base-dir", home, ...args, ...(json ? ["--json"] : []),
    ], {
      cwd: home, timeout: 15000,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, SESZAT_HOME: home },
    });
    if (json) return JSON.parse(stdout);
  } catch {
    // execFile errors include stdout and stderr, which can contain credentials.
    throw new Error(`Seszat auth ${group} ${action} failed.`);
  }
}

async function verify(origin, environmentId) {
  const response = await fetch(origin + "/.well-known/seszat/environment", {
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const descriptor = response.ok && await response.json();
  if (descriptor.environmentId !== environmentId || descriptor.orchestrationProtocolVersion !== 2) {
    throw new Error("Unexpected Seszat environment.");
  }
}

export function runtimeOrigin({ origin, port }) {
  const url = new URL(endpoint(origin, true));
  if (!Number.isInteger(port) || origin !== `http://${url.hostname}:${port}`) {
    throw new Error("Expected a local Seszat server.");
  }
  return origin;
}

async function host(home, tag, revoking = false) {
  if (!isAbsolute(home) || typeof tag !== "string" || !/^[0-9a-f]{32}$/.test(tag)) {
    throw new Error("Expected an absolute operator home and random device tag.");
  }
  const dir = join(home, "userdata");
  if (!revoking) await requireWorkHost(home);
  for (const path of [home, dir]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) {
      throw new Error("Unsafe Seszat home.");
    }
  }
  const environmentId = (await readFile(join(dir, "environment-id"), "utf8")).trim();
  const runtime = JSON.parse(await readFile(join(dir, "server-runtime.json"), "utf8"));
  const local = runtimeOrigin(runtime);
  if (!environmentId || !runtime.ownerId) throw new Error("Missing Seszat identity.");

  // The stock revoke CLI contacts the runtime port. Reject stale records using
  // the server's own ownership check before trusting that port.
  using lock = new DatabaseSync(join(dir, "server-owner.sqlite"), { readOnly: true, timeout: 0 });
  try {
    lock.prepare("SELECT 1 FROM sqlite_schema").get();
    throw new Error("The Seszat host is offline.");
  } catch (error) {
    if (error.errcode !== 5) throw error; // SQLITE_BUSY while the host holds its exclusive lock
  }
  await verify(local, environmentId);
  return { environmentId, local, ownerId: runtime.ownerId, label: "Connect " + tag };
}

// An existing Seszat installation owns its server and identity. Check the
// same local lock and descriptor as pairing, without starting another server.
export async function inspectSeszat(home) {
  const { local, environmentId, ownerId } = await host(home, "0".repeat(32));
  const probe = await auth(home, "session", "issue", "--scope", scopes[0], "--ttl", "30s");
  try {
    await using client = createSeszatClient({ url: local, expectedEnvironmentId: environmentId,
      auth: { type: "bearer", token: probe.token }, reconnect: { enabled: false } });
    await client.connect();
    const { people, environmentOwnerSubject } = await client.rpc("people.get", {});
    if (!environmentOwnerSubject) await requirePersonal(client);
    else ownerSubjects.set(home, { ownerId, subject: environmentOwnerSubject });
    return { environmentId, people, environmentOwnerSubject };
  } finally { await auth(home, "session", "revoke", probe.sessionId); }
}

// Only a validated management channel can call this adapter. Its regular
// session never gains access:write and the short-lived grant stays local.
export async function answerLinkRequest(home, target, input, signal) {
  if (input.answer.type !== "link") throw new Error("Expected a new link.");
  const { local, environmentId } = await host(home, "0".repeat(32));
  if (target.url !== local || target.environmentId !== environmentId) throw new Error("Host changed.");
  signal.throwIfAborted();
  // The SDK also needs read access to establish its connection.
  const session = await auth(home, "session", "issue", "--scope", "orchestration:read", "--scope", "access:write", "--ttl", "30s",
    "--label", "Nostreka link request");
  try {
    await using client = createSeszatClient({ url: local, expectedEnvironmentId: environmentId,
      auth: { type: "bearer", token: session.token }, reconnect: { enabled: false } });
    await client.connect();
    signal.throwIfAborted();
    await client.rpc("peerLinks.answerRequest", input, signal);
    return true;
  } finally { await auth(home, "session", "revoke", session.sessionId); }
}

export async function attachSeszat({ home, environmentId, person, accountId, credentials }, tag, browser) {
  const { local, environmentId: actual } = await host(home, tag);
  if (actual !== environmentId) throw new Error("Seszat installation changed.");
  const name = credentials.name;
  if (person) {
    // issuePerson checks admission via people.get and revokes the issued session on any mismatch.
    const { session } = await issuePerson({ home, origin: local, name, tag, person }, accountId, browser);
    return { name, environmentId, url: local, local: true, auth: { type: "bearer", token: session.token },
      sessionId: session.sessionId, person: { subject: session.subject, expiresAt: session.expiresAt } };
  }
  // A namespaced subject denotes a person even on a single-user server.
  const expected = browser ? viewScopes : scopes;
  const session = await auth(home, "session", "issue",
    "--label", "Connect person " + tag, ...expected.flatMap(s => ["--scope", s]), "--ttl", "30d");
  if (session.subject !== "cli-issued-session" || !personSession(session, tag) || !exactScopes(session.scopes, expected) ||
      !(Date.parse(session.expiresAt) > Date.now())) {
    await auth(home, "session", "revoke", session.sessionId);
    throw new Error("Unexpected Seszat session.");
  }
  return { name, environmentId, url: local, local: true, auth: { type: "bearer", token: session.token }, personal: true,
    sessionId: session.sessionId, expiresAt: session.expiresAt };
}

async function singleOwner(home, local, environmentId) {
  const probe = await auth(home, "session", "issue", "--scope", scopes[0], "--ttl", "15s");
  try {
    await using client = createSeszatClient({
      url: local, expectedEnvironmentId: environmentId, auth: { type: "bearer", token: probe.token },
      reconnect: { enabled: false },
    });
    await client.connect();
    await requirePersonal(client);
  } finally { await auth(home, "session", "revoke", probe.sessionId); }
}

export async function issue({ home, origin, name, tag }) {
  origin = endpoint(origin);
  if (typeof name !== "string" || !name.trim()) throw new Error("Missing host name.");
  const { local, environmentId, ownerId, label } = await host(home, tag);
  if (origin !== local) await verify(origin, environmentId);
  await singleOwner(home, local, environmentId);

  const link = await auth(home, "pairing", "create", "--ttl", "5m", "--label", label,
    "--scope", scopes[0], "--scope", scopes[1]);
  const runtime = JSON.parse(await readFile(join(home, "userdata/server-runtime.json"), "utf8"));
  if (runtime.ownerId !== ownerId || link.label !== label || link.scopes.length !== scopes.length ||
      !scopes.every(s => link.scopes.includes(s))) {
    await auth(home, "pairing", "revoke", link.id);
    throw new Error("Unexpected pairing grant.");
  }
  return { origin, name, environmentId, credential: link.credential, tag };
}

function exactScopes(granted, expected) {
  return Array.isArray(granted) && granted.length === expected.length && expected.every(s => granted.includes(s));
}

function personSession({ client, method, subject }, tag) {
  // OIDC clients can present the same label. The CLI has no HTTP request metadata.
  return client.label === "Connect person " + tag && client.deviceType === "bot" &&
    !client.ipAddress && !client.userAgent && method === "bearer-access-token" &&
    (subject === "cli-issued-session" || /^[a-z][a-z0-9_-]*:.+$/u.test(subject));
}

// The operator supplies the mapping. Only the authenticated Connect account can use it.
export async function issuePerson({ home, origin, name, tag, person }, verifiedAccountId, browser) {
  const { accountId, subject, prefix } = person ?? {};
  if (typeof accountId !== "string" || accountId !== verifiedAccountId || accountId.length !== 43 ||
      Buffer.from(accountId, "base64url").toString("base64url") !== accountId ||
      typeof subject !== "string" || !subject || subject.trim() !== subject || /[\0\r\n\u2028\u2029]/.test(subject) ||
      typeof prefix !== "string" || !/^[a-z][a-z0-9_-]*:$/.test(prefix) ||
      prefix === "peer:" || prefix === "mcp-approval:") {
    throw new Error("Expected a verified Connect account and a configured Seszat person.");
  }
  if (typeof name !== "string" || !name.trim()) throw new Error("Missing host name.");
  const { local, environmentId, ownerId } = await host(home, tag);
  origin = endpoint(origin, origin === local);
  if (origin !== local) await verify(origin, environmentId);

  const label = "Connect person " + tag;
  // A grant to another household member never inherits the owner's browser.
  let owner = false;
  let revokeProbe;
  if (browser) {
    const cached = ownerSubjects.get(home);
    if (cached?.ownerId === ownerId) {
      owner = cached.subject === subject;
    } else {
      const probe = await auth(home, "session", "issue", "--scope", scopes[0], "--ttl", "30s");
      try {
        await using client = createSeszatClient({ url: local, expectedEnvironmentId: environmentId,
          auth: { type: "bearer", token: probe.token }, reconnect: { enabled: false } });
        await client.connect();
        const { environmentOwnerSubject } = await client.rpc("people.get", {});
        if (!environmentOwnerSubject) await requirePersonal(client);
        else ownerSubjects.set(home, { ownerId, subject: environmentOwnerSubject });
        owner = environmentOwnerSubject === subject;
      } catch (error) {
        await auth(home, "session", "revoke", probe.sessionId);
        throw error;
      }
      // Revoke the short-lived probe while issuing the session instead of running 3 CLI starts in series.
      revokeProbe = auth(home, "session", "revoke", probe.sessionId);
    }
  }
  const expected = owner ? viewScopes : scopes;
  const start = Date.now();
  let grant;
  const issuePromise = auth(home, "session", "issue", "--subject", prefix + subject, "--label", label,
    ...expected.flatMap(s => ["--scope", s]), "--ttl", "30d");
  try {
    [grant] = await Promise.all([issuePromise, revokeProbe ?? Promise.resolve()]);
  } catch (error) {
    const issued = await issuePromise.catch(() => null);
    if (issued?.sessionId) await auth(home, "session", "revoke", issued.sessionId).catch(() => {});
    throw error;
  }
  try {
    const { token, expiresAt, sessionId } = grant;
    const issuedAt = Date.parse(expiresAt) - 30 * 86400000;
    if (!token || !sessionId || grant.subject !== prefix + subject || !personSession(grant, tag) ||
        !exactScopes(grant.scopes, expected) || !(issuedAt >= start && issuedAt <= Date.now())) throw new Error();

    const response = await fetch(local + "/api/auth/session", {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(5000),
    });
    const state = response.ok && await response.json();
    if (!state.authenticated || state.sessionId !== sessionId || state.sessionMethod !== grant.method ||
        state.expiresAt !== expiresAt || !exactScopes(state.scopes, expected) || !exactScopes(state.permissions, expected)) {
      throw new Error();
    }

    await using client = createSeszatClient({
      url: local, expectedEnvironmentId: environmentId, auth: { type: "bearer", token },
      reconnect: { enabled: false },
    });
    await client.connect();
    // A CLI subject alone proves neither admission nor the prefix in use by the running server.
    const { selfSubject, people, environmentOwnerSubject } = await client.rpc("people.get", {});
    if (!environmentOwnerSubject || selfSubject !== subject || (owner && selfSubject !== environmentOwnerSubject) ||
        !people.some(p => p.subject === subject) ||
        (await host(home, tag)).ownerId !== ownerId) throw new Error();
    ownerSubjects.set(home, { ownerId, subject: environmentOwnerSubject });
    return { origin, name, environmentId, tag, session: { token, subject, expiresAt, sessionId } };
  } catch {
    await auth(home, "session", "revoke", grant.sessionId);
    throw new Error("Could not verify the Seszat person and session.");
  }
}

export async function revokeSession({ home, sessionId }) {
  if (typeof sessionId !== "string" || !/^[\w:-]{1,128}$/.test(sessionId)) {
    throw new Error("Expected a valid Seszat session ID.");
  }
  await host(home, "0".repeat(32), true);
  await auth(home, "session", "revoke", sessionId);
  return { revoked: true };
}

export async function revoke({ home, tag }) {
  const { label } = await host(home, tag, true);
  // Spend unredeemed offers first, then look for sessions. The server persists
  // the grant label over the exchanging client's label and across restarts.
  for (const link of await auth(home, "pairing", "list")) {
    if (link.label === label) await auth(home, "pairing", "revoke", link.id);
  }
  for (const session of await auth(home, "session", "list")) {
    if ((session.subject === "one-time-token" && session.client.label === label) || personSession(session, tag)) {
      await auth(home, "session", "revoke", session.sessionId);
    }
  }
  return { revoked: true };
}

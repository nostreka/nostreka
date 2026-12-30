// SPDX-License-Identifier: MPL-2.0
// Loopback Tasks HTTP bridge on a paired host, forwarding allowlisted /tasks/api/v1/*
// requests over the owner-approved encrypted Connect guidance sync channel.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import {
  ALLOWED_REQUEST_HEADERS,
  ALLOWED_RESPONSE_HEADERS,
  MAX_REQUEST_BYTES,
  isAllowedTasksRoute,
  parseTasksProxyPath,
} from "../tet/tasks.mjs";
import { addonRoutes, isAddonRoute } from "../shared/addons.mjs";
import { createDeliveryOutbox } from "../shared/delivery-outbox.mjs";
import { createAgentFilesBackend, handleAgentFilesHttp, isPreferencesRoute } from "../shared/agent-files.mjs";

const BRIDGE_REQUEST_TIMEOUT_MS = 35_000;
// Leave headroom on the shared 16-slot guidance channel for Rules & Skills sync calls.
const MAX_IN_FLIGHT = 12;

function digestAuth(secret, header) {
  return createHash("sha256").update(secret).update("\0").update(header).digest();
}

function writePrivateJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

function sendJson(response, status, payload) {
  if (response.writableEnded) return;
  if (!response.headersSent) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  }
  response.end(JSON.stringify(payload));
}

async function readBoundedBody(stream, limit, signal) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw Object.assign(new Error("Tasks request is too large."), { status: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function createTasksBridge({ home, author = "seszat", environmentId = null }) {
  const descriptorPath = join(home, "userdata/secrets/tasks-bridge.json");
  const authSalt = randomBytes(32);
  let server = null;
  let token = null;
  let preferencesToken = null;
  let expectedAuth = null;
  let url = null;
  const routes = new Map(); // routeId -> { routeId, guidance, request }
  const knownRoutes = new Set();
  const storageByRoute = new Map(); // routeId -> { routeId, hostId, name, client, channel }
  const storageByHostId = new Map(); // hostId -> entry
  const routeStorageHost = new Map(); // routeId -> { hostId, name } (pinned across disconnects until revoked)
  const knownStorageHosts = new Map(); // hostId -> { name }
  const revokedStorageHosts = new Set();
  let inFlight = 0;
  let confirmedRoutes = null; // Set<string> | null
  let revoked = false;
  let closed = false;
  let queue = Promise.resolve();

  function isKnownHomeId(hostId) {
    for (const route of routes.values()) {
      if (route.guidance?.homeEnvironmentId === hostId) return true;
    }
    return false;
  }

  function pickRoute() {
    let selected = null;
    for (const route of routes.values()) selected = route;
    return selected;
  }

  async function callHomeSync(method, params, signal) {
    if (revoked || closed) {
      throw Object.assign(new Error("Access ended."), { status: 401 });
    }
    const route = pickRoute();
    if (!route) {
      throw Object.assign(new Error("Tet home is offline."), { status: 503 });
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      throw Object.assign(new Error("Too many concurrent requests."), { status: 429 });
    }
    let reply;
    inFlight++;
    try {
      reply = await route.request(
        { method, spaceId: route.guidance?.spaceId ?? "personal", params },
        signal,
      );
    } catch {
      throw Object.assign(new Error(revoked ? "Access ended." : "Tet home is offline."), { status: revoked ? 401 : 503 });
    } finally {
      inFlight--;
    }
    if (!reply || typeof reply.status !== "number") {
      throw Object.assign(new Error(revoked ? "Access ended." : "Tet home is offline."), { status: revoked ? 401 : 503 });
    }
    if (reply.status === 401 || reply.status === 403) {
      const msg = reply.data?.error || "Access ended.";
      // Preserve explicit Space visibility 403s from Tet home; map grant revocation to 401.
      const isVisibility = reply.status === 403 && msg.includes("not visible");
      throw Object.assign(new Error(msg), { status: isVisibility ? 403 : 401 });
    }
    if (reply.status !== 200) {
      const status = [400, 404, 409, 413, 429, 502, 503, 504].includes(reply.status) ? reply.status : 502;
      throw Object.assign(new Error(reply.data?.error || "Tet home request failed."), { status });
    }
    return reply.data?.value;
  }

  // Direct to the storage host that the home named, with this computer's own grant to it.
  async function storageAt(hostId, run) {
    const entry = storageByHostId.get(hostId);
    if (!entry || entry.channel?.active === false) {
      throw Object.assign(new Error(`${knownStorageHosts.get(hostId)?.name ?? hostId} is offline.`), { status: 503 });
    }
    return run(entry.client);
  }
  const outbox = createDeliveryOutbox({ dir: join(home, "userdata/secrets/deliveries"), storage: storageAt,
    home: (params, signal) => callHomeSync("spaceFilesDelivery", params, signal) });

  const filesBackend = createAgentFilesBackend({
    deliveries: outbox,
    storage: storageAt,
    resolveSpace: ({ space, threadId, parentThreadId, signal }) =>
      callHomeSync("spaceFilesResolve", { space, threadId, parentThreadId }, signal),
    listSpaces: ({ threadId, parentThreadId, signal }) =>
      callHomeSync("spaceFilesResolve", { threadId, parentThreadId }, signal),
    getRemoteStorage(hostId) {
      const entry = storageByHostId.get(hostId);
      if (entry) {
        return {
          name: entry.name,
          online: entry.channel?.active !== false,
          revoked: false,
          client: entry.client,
        };
      }
      if (revokedStorageHosts.has(hostId)) {
        return { name: hostId, online: false, revoked: true, client: null };
      }
      const known = knownStorageHosts.get(hostId);
      if (known) {
        return { name: known.name, online: false, revoked: false, client: null };
      }
      return null;
    },
    homeOp: ({ space, op, path, itemId, revisionId, from, to, text, base64, baseRevisionId, asBase64, includeConflicts, recursive, receive, expires, link, ctx, signal }) =>
      callHomeSync("spaceFilesHomeOp", {
        space,
        op,
        ...(path !== undefined ? { path } : {}),
        ...(itemId !== undefined ? { itemId } : {}),
        ...(revisionId !== undefined ? { revisionId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(base64 !== undefined ? { base64 } : {}),
        ...(baseRevisionId !== undefined ? { baseRevisionId } : {}),
        ...(asBase64 !== undefined ? { asBase64 } : {}),
        ...(includeConflicts !== undefined ? { includeConflicts } : {}),
        ...(recursive !== undefined ? { recursive } : {}),
        ...(receive !== undefined ? { receive } : {}),
        ...(expires !== undefined ? { expires } : {}),
        ...(link !== undefined ? { link } : {}),
        threadId: ctx?.threadId ?? null,
        parentThreadId: ctx?.parentThreadId ?? null,
      }, signal),
    // The sync grant adds this host's environment, so a pending action links to the calling thread here.
    callHome: (method, params, signal) => callHomeSync(method, params, signal),
  });

  const addons = addonRoutes({ file: join(home, "userdata/secrets/addons.json"),
    read: (after, signal) => callHomeSync("addonState", { after }, signal) });

  function enqueue(task) {
    queue = queue.then(task).catch(() => {});
    return queue;
  }

  function removeDescriptor() {
    try {
      rmSync(descriptorPath, { force: true });
    } catch { /* ignore */ }
  }

  async function stopServer() {
    removeDescriptor();
    const current = server;
    server = null;
    token = null;
    preferencesToken = null;
    expectedAuth = null;
    url = null;
    if (!current) return;
    await new Promise(resolve => {
      current.close(() => resolve());
      current.closeAllConnections?.();
    });
  }

  async function handleRequest(request, response) {
    // An add-on has its own token, which opens nothing below, and the bridge's token opens nothing here.
    if (isAddonRoute(request.url)) return addons(request, response);
    const controller = new AbortController();
    const { signal } = controller;
    response.on("close", () => controller.abort());
    try {
      const { authorization } = request.headers;
      if (!authorization || request.headers.origin || request.headers["sec-fetch-site"] || !expectedAuth) {
        return sendJson(response, 401, { error: "Tasks access denied." });
      }
      const provided = digestAuth(authSalt, authorization);
      const preferences = isPreferencesRoute(request.url);
      if (!timingSafeEqual(provided, preferences ? digestAuth(authSalt, "Bearer " + preferencesToken) : expectedAuth)) {
        return sendJson(response, 401, { error: "Tasks access denied." });
      }
      const rawUrl = request.url ?? "";
      if (rawUrl.startsWith("/files/") || rawUrl.startsWith("/integrations/") || rawUrl.startsWith("/spaces/") || rawUrl.startsWith("/pulls/") || rawUrl.startsWith("/models/") || preferences ||
          rawUrl === "/mcp" || rawUrl.startsWith("/mcp?")) {
        return await handleAgentFilesHttp(request, response, filesBackend, { signal });
      }
      const timeoutTimer = setTimeout(() => {
        controller.abort(Object.assign(new Error("Tasks request timed out."), { status: 504 }));
        sendJson(response, 504, { error: "Tasks request timed out." });
      }, BRIDGE_REQUEST_TIMEOUT_MS);
      response.once("close", () => clearTimeout(timeoutTimer));
      response.once("finish", () => clearTimeout(timeoutTimer));
      const method = request.method ?? "";
      const parsed = parseTasksProxyPath(request.url ?? "", "/tasks");
      if (!parsed || parsed.pathname === "/api/v1/events/stream" || !isAllowedTasksRoute(method, parsed.pathname)) {
        return sendJson(response, 403, { error: "Tasks route not allowed." });
      }
      if (revoked || closed) {
        return sendJson(response, 401, { error: "Tasks access ended." });
      }
      const route = pickRoute();
      if (!route) {
        return sendJson(response, 503, { error: "Tet home is offline." });
      }
      if (inFlight >= MAX_IN_FLIGHT) {
        return sendJson(response, 429, { error: "Too many concurrent Tasks requests." });
      }
      let body = Buffer.alloc(0);
      if (method !== "GET" && method !== "HEAD") {
        body = await readBoundedBody(request, MAX_REQUEST_BYTES, signal);
      }
      const headers = {};
      for (const name of ALLOWED_REQUEST_HEADERS) {
        const value = request.headers[name];
        if (typeof value === "string" && value.length <= 2048 && !/[\r\n\0]/.test(value)) {
          headers[name] = value;
        }
      }
      let reply;
      inFlight++;
      try {
        reply = await route.request(
          {
            method: "tasksProxy",
            spaceId: route.guidance?.spaceId ?? "personal",
            params: {
              method,
              pathname: parsed.pathname,
              search: parsed.search,
              headers,
              ...(body.length ? { bodyBase64: body.toString("base64") } : {}),
            },
          },
          signal,
        );
      } catch {
        if (signal.aborted) return;
        return sendJson(response, revoked ? 401 : 503, {
          error: revoked ? "Tasks access ended." : "Tet home is offline.",
        });
      } finally {
        inFlight--;
      }
      if (signal.aborted) return;
      if (!reply || typeof reply.status !== "number") {
        return sendJson(response, revoked ? 401 : 503, {
          error: revoked ? "Tasks access ended." : "Tet home is offline.",
        });
      }
      if (reply.status === 403 && reply.data?.error === "Tasks route not allowed.") {
        return sendJson(response, 403, { error: "Tasks route not allowed." });
      }
      if (reply.status === 401 || reply.status === 403) {
        return sendJson(response, 401, { error: "Tasks access ended." });
      }
      if (reply.status !== 200) {
        const safe = [400, 404, 409, 413, 429, 502, 503, 504].includes(reply.status) ? reply.status : 502;
        return sendJson(response, safe, { error: reply.data?.error || "Tasks request failed." });
      }
      const value = reply.data?.value;
      if (!value || !Number.isInteger(value.status) || value.status < 100 || value.status > 599) {
        return sendJson(response, 502, { error: "Invalid Tasks bridge response." });
      }
      const outHeaders = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (value.headers && typeof value.headers === "object") {
        for (const name of ALLOWED_RESPONSE_HEADERS) {
          const v = value.headers[name];
          if (typeof v === "string" && !/[\r\n\0]/.test(v)) outHeaders[name] = v;
        }
      }
      const raw = typeof value.bodyBase64 === "string" && value.bodyBase64
        ? Buffer.from(value.bodyBase64, "base64")
        : Buffer.alloc(0);
      response.writeHead(value.status, outHeaders);
      if (method === "HEAD" || value.status === 204 || value.status === 304) {
        response.end();
      } else {
        response.end(raw);
      }
    } catch (error) {
      if (signal.aborted || response.writableEnded) return;
      const status = [400, 401, 403, 413, 502, 503, 504].includes(error?.status) ? error.status : 502;
      sendJson(response, status, { error: status === 413 ? error.message : "Tasks bridge request failed." });
    }
  }

  async function ensureServer() {
    if (closed || server) return;
    token = randomBytes(32).toString("base64url");
    preferencesToken = randomBytes(32).toString("base64url");
    expectedAuth = digestAuth(authSalt, "Bearer " + token);
    const srv = createServer(
      { maxHeaderSize: 4096, requestTimeout: 0 },
      (req, res) => { void handleRequest(req, res); },
    );
    srv.listen({ host: "127.0.0.1", port: 0 });
    await once(srv, "listening");
    if (closed || revoked) {
      srv.close();
      srv.closeAllConnections?.();
      return;
    }
    server = srv;
    const addr = srv.address();
    url = `http://127.0.0.1:${addr.port}/tasks`;
    writePrivateJsonAtomic(descriptorPath, {
      url,
      token,
      preferencesToken,
      author,
      pid: process.pid,
    });
  }

  return {
    descriptorPath,
    placeThread: (threadId, repositories, signal) => callHomeSync("placeThread", { threadId, repositories }, signal),
    setSyncRoute(routeId, grant) {
      return enqueue(async () => {
        if (closed) return;
        if (!grant) {
          routes.delete(routeId);
          if (confirmedRoutes !== null && !confirmedRoutes.has(routeId)) {
            knownRoutes.delete(routeId);
          }
          if (!routes.size && !knownRoutes.size) {
            revoked = true;
            await stopServer();
          }
          return;
        }
        revoked = false;
        routes.delete(routeId);
        routes.set(routeId, { routeId, ...grant });
        knownRoutes.add(routeId);
        if (confirmedRoutes) confirmedRoutes.add(routeId);
        // Evict any storage channel that claimed the Tet home's own environment ID before sync arrived.
        const homeId = grant.guidance?.homeEnvironmentId;
        if (homeId) {
          for (const [sRouteId, pinned] of [...routeStorageHost.entries()]) {
            if (pinned.hostId !== homeId) continue;
            const active = storageByRoute.get(sRouteId);
            storageByRoute.delete(sRouteId);
            if (active && storageByHostId.get(homeId) === active) storageByHostId.delete(homeId);
            routeStorageHost.delete(sRouteId);
            knownStorageHosts.delete(homeId);
            try { active?.channel?.close?.(); } catch { /* ignore */ }
          }
        }
        await ensureServer();
        void outbox.wake();
      });
    },
    reconcileActiveRoutes(activeRouteIds) {
      return enqueue(async () => {
        if (closed) return;
        const set = new Set(Array.isArray(activeRouteIds) ? activeRouteIds : []);
        confirmedRoutes = set;
        for (const id of [...routes.keys()]) {
          if (!set.has(id)) routes.delete(id);
        }
        for (const id of [...knownRoutes]) {
          if (!set.has(id)) knownRoutes.delete(id);
        }
        if (!set.size || (!routes.size && !knownRoutes.size)) {
          revoked = true;
          await stopServer();
        }
      });
    },
    setStorageChannel(routeId, info) {
      const hostId = typeof info?.hostId === "string" ? info.hostId : "";
      if (!hostId || hostId.trim() !== hostId || hostId.length > 256 || !info?.client) return false;
      if ((environmentId && hostId === environmentId) || isKnownHomeId(hostId)) return false;
      const pinned = routeStorageHost.get(routeId);
      if (pinned && pinned.hostId !== hostId) return false;
      for (const [otherRouteId, otherPinned] of routeStorageHost.entries()) {
        if (otherRouteId !== routeId && otherPinned.hostId === hostId) return false;
      }
      const prev = storageByRoute.get(routeId);
      if (prev && storageByHostId.get(prev.hostId) === prev) storageByHostId.delete(prev.hostId);
      const entry = { routeId, hostId, name: info.name || hostId, client: info.client, channel: info.channel };
      storageByRoute.set(routeId, entry);
      storageByHostId.set(hostId, entry);
      routeStorageHost.set(routeId, { hostId, name: entry.name });
      knownStorageHosts.set(hostId, { name: entry.name });
      revokedStorageHosts.delete(hostId);
      void outbox.wake();
      return true;
    },
    removeStorageChannel(routeId, { revoked: isRevoked = false } = {}) {
      const prev = storageByRoute.get(routeId);
      const pinned = routeStorageHost.get(routeId);
      const hostId = prev?.hostId ?? pinned?.hostId;
      if (!hostId) return;
      if (prev) {
        storageByRoute.delete(routeId);
        if (storageByHostId.get(prev.hostId) === prev) storageByHostId.delete(prev.hostId);
      }
      if (isRevoked) {
        routeStorageHost.delete(routeId);
        knownStorageHosts.delete(hostId);
        revokedStorageHosts.add(hostId);
      }
    },
    close() {
      closed = true;
      outbox.close();
      routes.clear();
      knownRoutes.clear();
      storageByRoute.clear();
      storageByHostId.clear();
      routeStorageHost.clear();
      knownStorageHosts.clear();
      removeDescriptor();
      return enqueue(() => stopServer());
    },
    status() {
      return {
        listening: !!server,
        online: routes.size > 0 && !revoked && !closed,
        revoked,
        url,
        descriptorPath,
      };
    },
  };
}

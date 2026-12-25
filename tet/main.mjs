#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fail } from "../shared/seszat.mjs";
import { addonRoutes, isAddonRoute } from "../shared/addons.mjs";
import { createAgentFilesBackend, handleAgentFilesHttp } from "../shared/agent-files.mjs";
import { grantDigest, openDevices, readConfig } from "./devices.mjs";
import { serveDocuments } from "./documents.mjs";
import { createHome } from "./service.mjs";
import { handleFilesHttpRequest } from "./space-files.mjs";
import { proxyTasksRequest, startTasksDaemon } from "./tasks.mjs";

function writePrivateJsonAtomic(path, data) {
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

async function main(path) {
  process.umask(0o077);
  path = resolve(path);
  const tetDir = dirname(path);
  const config = readConfig(path);
  config.quietHours ??= { start: "22:00", end: "08:00", timeZone: config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
  const { port, socket, devices, bind = "127.0.0.1" } = config;
  if (bind !== "127.0.0.1" && (socket || bind !== "0.0.0.0")) {
    fail(400, "Use a private socket, loopback or a private HTTPS proxy for Tet.");
  }
  const addresses = [socket ? { path: socket } : { port, host: bind }];
  const listen = process.env.NOSTREKA_TET_LISTEN;
  if (listen !== undefined) {
    const match = /^(127\.0\.0\.1|0\.0\.0\.0):([1-9]\d{0,4})$/.exec(listen);
    if (!socket || config.tetOnly !== true || !match || Number(match[2]) > 65535) {
      fail(400, "NOSTREKA_TET_LISTEN requires --tet-only and a private listener address.");
    }
    addresses.push({ host: match[1], port: Number(match[2]) });
  }
  const grants = devices.map(key => grantDigest(config, "Bearer " + key));
  const token = process.env.NOSTREKA_DOCUMENTS_MCP_TOKEN;
  if (token && (!/^[a-zA-Z0-9_-]{32,128}$/.test(token) || devices.includes(token) ||
      config.hosts.some(host => host.auth?.token === token))) fail(400, "Use a separate document grant.");
  const documentGrant = token && grantDigest(config, "Bearer " + token);
  const tasksToken = process.env.NOSTREKA_TASKS_TOKEN;
  if (tasksToken && (!/^[a-zA-Z0-9_-]{32,128}$/.test(tasksToken) || devices.includes(tasksToken) ||
      tasksToken === token || config.hosts.some(host => host.auth?.token === tasksToken))) {
    fail(400, "Use a separate tasks grant.");
  }
  const tasksGrant = tasksToken && grantDigest(config, "Bearer " + tasksToken);

  let revision = randomUUID();
  const waiting = new Set();
  function changed() {
    revision = randomUUID();
    for (const resolve of waiting) resolve();
  }
  async function changes(after, signal, timeout = 25000) {
    if (after !== revision) return;
    let wake;
    const event = new Promise(resolve => { wake = resolve; waiting.add(resolve); });
    const timer = new AbortController();
    try {
      await Promise.race([event, delay(timeout, undefined, { signal: AbortSignal.any([signal, timer.signal]) })]);
    } finally {
      waiting.delete(wake);
      timer.abort();
    }
  }

  async function call(method, spaceId, params, signal, ownerRequest = false) {
    if ([
      "getGuidance", "editGuidance", "syncSnapshot", "agentEditGuidance", "tasksProxy", "spaceFilesResolve", "spaceFilesHomeOp",
      "integrationsFind", "integrationsCall", "integrationsTransfer", "agentListSpaces", "agentSpaceStatus", "agentEditSpace", "agentMoveToSpace", "agentReadModelPolicy", "agentEditModelPolicy", "placeThread", "addonState", "undoGuidance", "resolveGuidanceProposal",
      "importRepoSource", "removeRepoSource", "listGitSources", "attachGitSource", "updateGitSourceScope", "refreshGitSource", "detachGitSource",
    ].includes(method) && !ownerRequest) {
      fail(403, "Manage guidance on the local home.");
    }
    if (method === "changes") return changes(params.after, signal);
    const before = revision;
    const value = await home.call(method, spaceId, params, signal, ownerRequest);
    if (method !== "contact" || value.ref !== null || params.after !== value.version) return value;
    await changes(before, signal, 20000);
    if (revision === before) return { version: value.version };
    return home.call(method, spaceId, params, signal);
  }

  const database = join(tetDir, "tet.sqlite");
  // Both the standalone and supervised entry points can reach this home.
  // Claim it before opening the library, starting the ledger or registering any scheduled work.
  const owner = new DatabaseSync(database + ".lock", { timeout: 0 });
  owner.exec("BEGIN EXCLUSIVE");

  let home, tasksDaemon, localTasksFile;
  const servers = [];
  let closing;
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      if (localTasksFile) rmSync(localTasksFile, { force: true });
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
      changed();
      if (home) await home.close();
      if (tasksDaemon) await tasksDaemon.close();
      owner.close();
    })();
    return closing;
  }

  try {
    // A separately served home can be paired while it is running. It never
    // needs to export a local API token or copy a managed browser session.
    if (!config.connectFile) {
      config.connectFile = join(tetDir, "connect.json");
      async function request({ method, spaceId, params = {} }, signal, ownerRequest) {
        try {
          const value = await call(method, spaceId, params, signal, ownerRequest);
          return { status: 200, data: { value, revision } };
        } catch (error) {
          const safe = [400, 403, 404, 409, 413, 401, 429, 502, 503, 504].includes(error.status);
          return { status: safe ? error.status : 502, data: { error: safe ? error.message : "Tet could not complete this request." } };
        }
      }
      config.connectTet = { owner: config.owner, homeEnvironmentId: config.homeEnvironmentId,
        operatorHome: socket && config.tetOnly ? resolve(tetDir, "../../..") : undefined,
        // The native contact also manages Fleet routing. Web contacts cannot forward these calls.
        request: (input, signal) => request(input, signal, ["catalog", "reserve", "finishHandoff", "sendTet", "respondTet", "searchSettings", "memoryPages", "contactMemory",
          "backgroundSettings", "tetModel", "integrations", "resolveIntegrationAction", "panel", "helper", "search", "similarThreads",
          "routingSettings", "updateModelRouting", "resetModelRouting", "resolveGuidanceProposal", "spaceStorageStatus", "setSpaceStorage", "recreateSpaceFolder"].includes(input.method)),
        guidance: (input, signal) => request(input, signal, true),
      };
    }

    tasksDaemon = await startTasksDaemon({ dir: tetDir });
    home = createHome(database, config, changed, tasksDaemon);
    const connectGrants = config.connect === true ? openDevices(path, home.db) : null;
    if (documentGrant && connectGrants?.has(documentGrant)) fail(400, "Use a separate document grant.");
    if (tasksGrant && connectGrants?.has(tasksGrant)) fail(400, "Use a separate tasks grant.");

    const active = new Set();
    let timer, version;
    function watch(revoked) {
      if (!active.size) {
        // Read before the first grant check so a concurrent revocation cannot be missed.
        version = connectGrants.version();
        timer = setInterval(() => {
          try {
            const next = connectGrants.version();
            if (next === version) return;
            version = next;
          } catch { /* Recheck every grant if the change counter is unavailable. */ }
          for (const check of active) check();
        }, 500);
      }
      active.add(revoked);
    }
    function unwatch(revoked) {
      if (active.delete(revoked) && !active.size) clearInterval(timer);
    }

    async function handleTasksProxy(request, response, expectedGrant) {
      const controller = new AbortController();
      const { signal } = controller;
      response.on("close", () => controller.abort());
      try {
        const { authorization } = request.headers;
        if (!authorization || request.headers.origin || request.headers["sec-fetch-site"]) {
          fail(401, "Tasks access denied.");
        }
        const provided = grantDigest(config, authorization);
        if (!expectedGrant || !timingSafeEqual(provided, expectedGrant)) {
          fail(401, "Tasks access denied.");
        }
        return await proxyTasksRequest(request, response, tasksDaemon, {
          signal,
          prefix: "/tasks",
          onProjectMutation: () => home.refreshProjects(),
        });
      } catch (error) {
        if (signal.aborted || response.writableEnded) return;
        const safe = [400, 401, 403, 404, 409, 413, 502, 503, 504].includes(error.status);
        if (!response.headersSent) {
          response.writeHead(safe ? error.status : 502, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
        }
        response.end(JSON.stringify({ error: safe ? error.message : "Tet could not complete this request." }));
      }
    }

    async function handle(request, response, localSocket) {
      if (request.method === "GET" && request.url === "/healthz") {
        response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return response.end('{"ok":true}');
      }
      const rawUrl = request.url ?? "";
      if (rawUrl === "/tasks" || rawUrl.startsWith("/tasks/") || rawUrl.startsWith("/tasks?")) {
        return handleTasksProxy(request, response, tasksGrant);
      }
      const controller = new AbortController();
      const { signal } = controller;
      response.on("close", () => controller.abort());
      const isFilesRoute = rawUrl.startsWith("/files/");
      if (!isFilesRoute) response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      let device;
      function revoked() {
        if (signal.aborted) return true;
        try {
          if (!device || connectGrants.has(device)) return false;
        } catch { /* Deny access if the database becomes unavailable. */ }
        controller.abort();
        if (!response.headersSent) {
          response.setHeader("Content-Type", "application/json");
          response.statusCode = 401;
          response.end(JSON.stringify({ error: "Reconnect to Tet." }));
        } else if (!response.writableEnded) {
          response.destroy();
        }
        return true;
      }
      try {
        const { authorization } = request.headers;
        if (!authorization || request.headers.origin || request.headers["sec-fetch-site"]) fail(401, "Reconnect to Tet.");
        const provided = grantDigest(config, authorization);
        const documents = request.url === "/mcp";
        if (documents) {
          if (!documentGrant || !timingSafeEqual(provided, documentGrant)) fail(401, "Document access denied.");
          if (request.method !== "POST") return response.writeHead(405, { Allow: "POST" }).end();
        } else if (!grants.some(grant => timingSafeEqual(provided, grant))) {
          if (!connectGrants) fail(401, "Reconnect to Tet.");
          device = provided;
          watch(revoked);
          signal.addEventListener("abort", () => unwatch(revoked), { once: true });
          if (revoked()) return;
        }
        if (isFilesRoute) {
          if (!home.isGranted()) fail(403, "Access to your home ended.");
          if (!home.spaceFiles?.enabled) fail(503, "Space folder storage is not configured.");
          await handleFilesHttpRequest(request, response, {
            spaceFiles: home.spaceFiles,
            getSpace: id => home.getSpace(id),
            changed,
            signal,
            revoked,
          });
          return;
        }
        if (!documents && (request.method !== "POST" || request.url !== "/call" ||
            request.headers["content-type"] !== "application/json")) fail(400, "Invalid request.");
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          if (signal.aborted) return;
          size += chunk.length;
          if (size > 75 * 1024 * 1024) fail(413, "The attachment is too large.");
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (revoked()) return;
        if (documents) return await serveDocuments(request, response, body, home, signal);
        const { method, spaceId = "personal", params = {} } = body;
        if (method === "spaceFilesDownloadChunk" || method === "spaceFilesUploadChunk")
          fail(400, "Use the binary files route.");
        // Connect devices can use the same socket with a separate, revocable grant.
        const value = await call(method, spaceId, params, signal, localSocket && !device);
        if (!revoked()) response.end(JSON.stringify({ value, revision }));
      } catch (error) {
        // Upstream errors can include prompts or signed URLs. Only send our own errors.
        if (revoked() || response.writableEnded) return;
        const safe = [400, 403, 404, 405, 409, 413, 416, 401, 429, 502, 503, 504].includes(error.status);
        if (!response.headersSent) {
          response.setHeader("Content-Type", "application/json");
          response.statusCode = safe ? error.status : 502;
          response.end(JSON.stringify({
            error: safe ? error.message : "Tet could not complete this request.",
            ...(safe && error.offset !== undefined ? { offset: error.offset } : {}),
          }));
        } else {
          response.destroy();
        }
      } finally {
        unwatch(revoked);
      }
    }

    for (const address of addresses) {
      const server = createServer(
        { maxHeaderSize: 4096, requestTimeout: 60000 },
        (req, res) => handle(req, res, !!address.path),
      ).listen(address);
      servers.push(server);
    }

    // Single-computer local installs expose the same allowlisted /tasks/, /files/, /integrations/ and
    // widened /mcp proxy on an ephemeral loopback port for owner Seszat turns, using a per-run bearer.
    let localTasksServer, localTasksToken;
    if (socket && config.tetOnly !== true) {
      localTasksToken = randomBytes(32).toString("base64url");
      const localTasksGrant = grantDigest(config, "Bearer " + localTasksToken);
      const callHome = (method, params, signal = new AbortController().signal) =>
        call(method, "personal", { ...params, environmentId: home.homeEnvironmentId }, signal, true);
      const resolveSpace = ({ signal, ...params }) => callHome("spaceFilesResolve", params, signal);
      const localFilesBackend = createAgentFilesBackend({
        resolveSpace,
        listSpaces: resolveSpace,
        getRemoteStorage(hostId) {
          const storage = home.workHosts?.storage;
          if (!storage) return null;
          return {
            name: storage.name(hostId),
            online: true,
            revoked: false,
            client: true,
            invoke: fn => storage.call(hostId, fn),
          };
        },
        localSpaceFiles: home.spaceFiles,
        onLocalMutate: changed,
        callHome,
      });
      // The supervisor keeps the list beside this folder, in userdata/secrets.
      const addons = addonRoutes({ file: join(tetDir, "../addons.json"), read: (after, signal) => callHome("addonState", { after }, signal) });
      localTasksServer = createServer(
        { maxHeaderSize: 4096, requestTimeout: 0 },
        (req, res) => {
          const rawUrl = req.url ?? "";
          if (isAddonRoute(rawUrl)) return void addons(req, res);
          if (rawUrl.startsWith("/files/") || rawUrl.startsWith("/integrations/") ||
              rawUrl.startsWith("/spaces/") || rawUrl.startsWith("/models/") || rawUrl === "/mcp" ||
              rawUrl.startsWith("/mcp?")) {
            const controller = new AbortController();
            res.on("close", () => controller.abort());
            const { authorization } = req.headers;
            if (!authorization || req.headers.origin || req.headers["sec-fetch-site"] ||
                !timingSafeEqual(grantDigest(config, authorization), localTasksGrant)) {
              res.writeHead(401, {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              });
              res.end(JSON.stringify({ error: "Access denied." }));
              return;
            }
            void handleAgentFilesHttp(req, res, localFilesBackend, { signal: controller.signal });
            return;
          }
          req.setTimeout(60_000, () => req.destroy());
          void handleTasksProxy(req, res, localTasksGrant);
        },
      ).listen({ host: "127.0.0.1", port: 0 });
      servers.push(localTasksServer);
    }

    await Promise.all(servers.map(server => once(server, "listening")));

    if (localTasksServer) {
      const addr = localTasksServer.address();
      localTasksFile = join(tetDir, "tasks-local.json");
      writePrivateJsonAtomic(localTasksFile, {
        url: `http://127.0.0.1:${addr.port}/tasks`,
        token: localTasksToken,
        author: "seszat",
        pid: process.pid,
      });
    }

    home.start();
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
    console.log("Tet is listening.");
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

main(process.argv[2]).catch(error => {
  console.error(error.status ? error.message : "Unable to start Tet. Check the private configuration and listener.");
  process.exit(1);
});

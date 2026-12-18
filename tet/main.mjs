#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fail } from "../shared/seszat.mjs";
import { grantDigest, openDevices, readConfig } from "./devices.mjs";
import { serveDocuments } from "./documents.mjs";
import { createHome } from "./service.mjs";

async function main(path) {
  process.umask(0o077);
  path = resolve(path);
  const config = readConfig(path);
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
    if (["getGuidance", "editGuidance", "syncSnapshot", "agentEditGuidance", "undoGuidance", "resolveGuidanceProposal"].includes(method) && !ownerRequest) {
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

  const database = join(dirname(path), "tet.sqlite");
  // Both the standalone and supervised entry points can reach this home.
  // Claim it before opening the library or registering any scheduled work.
  const owner = new DatabaseSync(database + ".lock", { timeout: 0 });
  owner.exec("BEGIN EXCLUSIVE");
  // A separately served home can be paired while it is running. It never
  // needs to export a local API token or copy a managed browser session.
  if (!config.connectFile) {
    config.connectFile = join(dirname(path), "connect.json");
    async function request({ method, spaceId, params = {} }, signal, ownerRequest) {
      try {
        const value = await call(method, spaceId, params, signal, ownerRequest);
        return { status: 200, data: { value, revision } };
      } catch (error) {
        const safe = [400, 403, 404, 409, 413, 401, 502, 503].includes(error.status);
        return { status: safe ? error.status : 502, data: { error: safe ? error.message : "Tet could not complete this request." } };
      }
    }
    config.connectTet = { owner: config.owner, homeEnvironmentId: config.homeEnvironmentId,
      // The paired owner’s Tet grant can change rules/skills through a turn, undo its last edit, or resolve proposals.
      request: (input, signal) => request(input, signal, ["catalog", "reserve", "sendTet", "respondTet", "searchSettings", "contactMemory", "resolveGuidanceProposal"].includes(input.method)),
      guidance: (input, signal) => request(input, signal, true),
    };
  }
  const home = createHome(database, config, changed);
  const connectGrants = config.connect === true ? openDevices(path, home.db) : null;
  if (documentGrant && connectGrants?.has(documentGrant)) fail(400, "Use a separate document grant.");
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

  async function handle(request, response, localSocket) {
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return response.end('{"ok":true}');
    }
    const controller = new AbortController();
    const { signal } = controller;
    response.on("close", () => controller.abort());
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    let device;
    function revoked() {
      if (signal.aborted) return true;
      try {
        if (!device || connectGrants.has(device)) return false;
      } catch { /* Deny access if the database becomes unavailable. */ }
      controller.abort();
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "Reconnect to Tet." }));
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
      if (documents) return await serveDocuments(request, response, body, home);
      const { method, spaceId = "personal", params = {} } = body;
      // Connect devices can use the same socket with a separate, revocable grant.
      const value = await call(method, spaceId, params, signal, localSocket && !device);
      if (!revoked()) response.end(JSON.stringify({ value, revision }));
    } catch (error) {
      // Upstream errors can include prompts or signed URLs. Only send our own errors.
      if (revoked()) return;
      const safe = [400, 403, 404, 409, 413, 401, 502, 503].includes(error.status);
      response.statusCode = safe ? error.status : 502;
      response.end(JSON.stringify({ error: safe ? error.message : "Tet could not complete this request." }));
    } finally {
      unwatch(revoked);
    }
  }
  const servers = addresses.map(address =>
    createServer({ maxHeaderSize: 4096, requestTimeout: 60000 },
      (req, res) => handle(req, res, !!address.path)).listen(address));
  await Promise.all(servers.map(server => once(server, "listening")));
  home.start();
  async function close() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    changed();
    await home.close();
    owner.close();
  }
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  console.log("Tet is listening.");
}

main(process.argv[2]).catch(error => {
  console.error(error.status ? error.message : "Unable to start Tet. Check the private configuration and listener.");
  process.exit(1);
});

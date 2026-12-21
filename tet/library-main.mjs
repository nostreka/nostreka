#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Standalone host-only owner library bridge: runs the exact same unified SQLite
// Rules & Skills schema on agent-only hosts without Tet or Connect, and exposes
// a private local Unix socket for direct edits, undo and proposal resolution.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSeszatClient } from "@seszat/sdk";
import { createGitSourceManager } from "../shared/git-sources.mjs";
import { createLibraryStore, DEFAULT_SPACE } from "../shared/library-store.mjs";
import {
  createOwnerLibraryController,
  migrateLegacyLocalGuidance,
} from "../shared/owner-library.mjs";
import { evaluateAgentGuidanceEdit } from "./skills.mjs";
import { attach } from "../web/host.mjs";

function formatGuidanceResponse(store, environmentId, hostName, viewContext, lastEdit) {
  const { entries, context, whyById, revision } = store.snapshot(DEFAULT_SPACE);
  const workCompiled = store.compileForWork({
    spaceId: DEFAULT_SPACE,
    driver: viewContext?.driver,
    host: viewContext?.host ?? hostName,
    environmentId: viewContext?.environmentId ?? environmentId,
  });
  return {
    entries,
    revision,
    preview: JSON.stringify(context, null, 2),
    tetWhy: whyById,
    workPreview: {
      rules: workCompiled.rules,
      skills: workCompiled.skills,
      activeIds: workCompiled.entries.map(e => e.id),
      why: workCompiled.whyById,
    },
    gitSources: store.listRepoSources(DEFAULT_SPACE),
    hostEnvironmentId: environmentId,
    hostName,
    lastChange: store.lastChange(DEFAULT_SPACE),
    writes: store.writes(DEFAULT_SPACE, { ...viewContext, environmentId }),
    proposals: store.listProposals(DEFAULT_SPACE, { ...viewContext, environmentId }),
    ...(lastEdit ? { change: lastEdit } : {}),
  };
}

function readJsonBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        rejectBody(Object.assign(new Error("Request too large."), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        rejectBody(Object.assign(new Error("Invalid JSON."), { status: 400 }));
      }
    });
    req.on("error", rejectBody);
  });
}

async function main() {
  process.umask(0o077);
  const [homeArg, environmentId] = process.argv.slice(2);
  if (!homeArg || !environmentId) process.exit(2);
  const home = resolve(homeArg);
  const secretsDir = join(home, "userdata/secrets");
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const dbPath = join(secretsDir, "standalone-library.sqlite");
  const lock = new DatabaseSync(dbPath + ".lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  const store = createLibraryStore(db);

  const hostName = hostname();
  const gitSources = createGitSourceManager({
    home,
    store,
    environmentId,
    hostName,
    isHome: true,
  });
  gitSources.start();
  let shuttingDown = false;
  let client;
  let link;
  let server;
  const token = randomBytes(32).toString("base64url");
  const expectedAuth = Buffer.from("Bearer " + token);
  const socketPath = join(secretsDir, `standalone-library-${randomBytes(6).toString("hex")}.sock`);
  const configPath = join(secretsDir, "standalone-library.json");

  const localHome = {
    environmentId,
    name: hostName,
    ready: false,
    generation: 1,
    client: null,
    config: null,
  };
  const controller = createOwnerLibraryController({
    store,
    environmentId,
    hostName,
    mode: "local",
    async onLocalEditGuidance(input) {
      return evaluateAgentGuidanceEdit(localHome, store, {
        spaceId: DEFAULT_SPACE,
        role: "work",
        filter: { environmentId, hostName },
        threadId: input.threadId,
        runId: input.runId,
        messageId: input.userMessageId ?? input.runId,
        userMessageText: input.userMessageText,
        args: {
          action: input.action,
          kind: input.kind,
          name: input.name,
          purpose: input.purpose,
          instructions: input.instructions,
          forRoles: input.forRoles,
          reason: input.reason,
        },
        signal: input.signal,
      });
    },
  });

  server = createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      const auth = Buffer.from(String(req.headers.authorization ?? ""));
      if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
        return reply(401, { error: "Unauthorized." });
      }
      if (req.method !== "POST" || req.url !== "/call") {
        return reply(404, { error: "Not found." });
      }
      const { method, params = {} } = await readJsonBody(req);
      if (method === "getGuidance") {
        return reply(200, { value: formatGuidanceResponse(store, environmentId, hostName, params.context) });
      }
      if (method === "editGuidance") {
        const { baseRevision, context, ...fields } = params;
        const lastEdit = store.edit(DEFAULT_SPACE, null, fields, baseRevision);
        return reply(200, { value: formatGuidanceResponse(store, environmentId, hostName, context, lastEdit) });
      }
      if (method === "undoGuidance") {
        store.undo(DEFAULT_SPACE, params.expectedRevision);
        return reply(200, { value: formatGuidanceResponse(store, environmentId, hostName, params.context) });
      }
      if (method === "resolveGuidanceProposal") {
        const result = store.resolveProposal(DEFAULT_SPACE, params.proposalId, params.approve === true,
          { environmentId, threadId: params.threadId });
        return reply(200, { value: { result, ...formatGuidanceResponse(store, environmentId, hostName, params.context) } });
      }
      if (method === "listGitSources") {
        return reply(200, { value: gitSources.list() });
      }
      if (method === "attachGitSource") {
        const result = await gitSources.attach({
          repoUrl: params.repoUrl,
          branch: params.branch,
          subpath: params.subpath,
          scope: "local",
          sourceId: params.sourceId,
        });
        return reply(200, { value: { ...result, ...formatGuidanceResponse(store, environmentId, hostName, params.context) } });
      }
      if (method === "refreshGitSource") {
        const result = await gitSources.refresh(params.sourceId, { force: true });
        return reply(200, { value: { ...result, ...formatGuidanceResponse(store, environmentId, hostName, params.context) } });
      }
      if (method === "updateGitSourceScope") {
        const result = await gitSources.setScope(params.sourceId, "local");
        return reply(200, { value: { ...result, ...formatGuidanceResponse(store, environmentId, hostName, params.context) } });
      }
      if (method === "detachGitSource") {
        const result = await gitSources.detach(params.sourceId);
        return reply(200, { value: { ...result, ...formatGuidanceResponse(store, environmentId, hostName, params.context) } });
      }
      return reply(400, { error: "Unsupported standalone library method." });
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 413].includes(error.status) ? error.status : 500;
      reply(status, { error: status === 500 ? "Standalone library request failed." : error.message });
    }
  });

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    gitSources.stop();
    await controller.detach();
    await client?.close().catch(() => {});
    link?.close();
    try { server?.close(); } catch {}
    try { unlinkSync(socketPath); } catch {}
    try { unlinkSync(configPath); } catch {}
    db.close();
    lock.close();
    process.exit(0);
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  link = await attach(home, true, environmentId, () => {
    void shutdown();
  }, { ownerLibrary: true });
  client = createSeszatClient({
    url: link.frame.origin,
    auth: { type: "bearer", token: link.frame.access },
    expectedEnvironmentId: environmentId,
  });
  await client.connect();
  localHome.client = client;
  localHome.ready = true;
  localHome.config = await client.getConfig().catch(() => null);
  await migrateLegacyLocalGuidance({ client, store, environmentId }).catch(() => {});
  await controller.attach(client);
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, resolveListen);
  });
  writeFileSync(
    configPath,
    JSON.stringify({ socket: socketPath, token, environmentId, pid: process.pid }),
    { mode: 0o600 },
  );
  await new Promise(() => {});
}

main().catch(() => process.exit(1));

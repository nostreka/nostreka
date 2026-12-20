// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES as maxFile } from "@seszat/contracts";
import { publishRouting, routingCatalog, routingDocument } from "../client/model-routing.mjs";
import { outgoing } from "../client/transcript.mjs";
import { receiveFiles, sendFile } from "../shared/remote.mjs";
import { fail, liveRef, send } from "../shared/seszat.mjs";
import { readBackup } from "../tet/backup-read.mjs";
import { ownsThread } from "../tet/lineage.mjs";
import {
  answerWork, jobRows, jobSummary, reportSchema, settledJob, stopWork, validId, validRequestId, verifyAccess, workBrief, workDocument, workFile,
  workReport, workResult, writeWork, writtenMessage,
} from "../tet/jobs.mjs";

const RESULT_STATUSES = new Set(["working", "waiting", "completed", "failed", "cancelled", "deleted", "unknown"]);

function validCommandId(value) {
  return typeof value === "string" && /^[\da-f-]{36}$/i.test(value);
}

function normalizeResult(value, threadId) {
  if (!value || typeof value !== "object" || !RESULT_STATUSES.has(value.status)) {
    return { runId: null, status: "unknown" };
  }
  if (value.status === "deleted") return { runId: null, status: "deleted" };
  const runId = validId(value.runId) ? value.runId : null;
  if (value.status !== "unknown" && !runId) return { runId: null, status: "unknown" };
  const result = { runId, status: value.status };
  if (value.status === "waiting" && validRequestId(value.requestId)) result.requestId = value.requestId;
  if (result.requestId && value.request?.id === result.requestId) result.request = value.request;
  if (value.report !== undefined) {
    const report = workReport(value.report);
    if (!report) return { runId, status: "unknown" };
    result.report = report;
  }
  if (value.userMessageId !== undefined) {
    if (!validId(value.userMessageId, 1024) || typeof value.asked !== "boolean") return { runId, status: "unknown" };
    result.userMessageId = value.userMessageId;
    result.asked = value.asked;
  }
  if (value.continues !== undefined) {
    if (!validId(value.continues)) return { runId, status: "unknown" };
    result.continues = value.continues;
  }
  if (value.runs !== undefined) {
    if (!Array.isArray(value.runs) || value.runs.length > 1000 || !value.runs.every(id => validId(id))) {
      return { runId, status: "unknown" };
    }
    result.runs = value.runs;
  }
  if (value.status === "completed") {
    if (Array.isArray(value.files)) {
      result.files = [];
      for (const file of value.files) {
        const { messageId, fileId, name, mime, size } = file ?? {};
        if (!validId(messageId, 1024) || !validId(fileId) || !validId(name, 512) || /[\\/]/.test(name) ||
            !validId(mime) || !Number.isSafeInteger(size) || size < 1 || size > maxFile) return { runId, status: "unknown" };
        result.files.push({ messageId, fileId, name, mime, size });
      }
    }
    if (value.document !== undefined) {
      const document = workDocument(threadId, value.document);
      if (document) result.document = document;
    }
  }
  if (value.status === "completed" && (value.answer !== undefined || value.messageId !== undefined)) {
    if (typeof value.answer !== "string" || !value.answer.trim() || !validId(value.messageId)) {
      return { runId, status: "unknown" };
    }
    result.answer = value.answer;
    result.messageId = value.messageId;
  }
  return result;
}

// A tools grant carries its own matters, Fleet model routing and read-only exports
// of the owner's visible history for the paired home. It exposes no general SDK socket.
export function serveWork(channel, path, grant, host) {
  host.fetch ??= globalThis.fetch;
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (grantId TEXT, commandId TEXT, space TEXT, threadId TEXT UNIQUE,
    messageId TEXT, PRIMARY KEY(grantId,commandId));
    CREATE TABLE IF NOT EXISTS routing_sync (grantId TEXT PRIMARY KEY, revision TEXT NOT NULL)`);
  const { environmentId, name, client } = host;
  // The listener has already verified the tools grant and the local identity.
  // Non-owner people on shared installations cannot change environment routing.
  const routing = !host.person || host.environmentOwnerSubject === host.person.subject;
  async function syncRouting({ document, resetRevision }) {
    const current = await routingDocument(client, signal);
    signal.throwIfAborted();
    const revision = current?.revision ?? null;
    const last = db.prepare("SELECT revision FROM routing_sync WHERE grantId=?").get(grant)?.revision;
    if (resetRevision !== undefined && resetRevision !== revision) fail(409, "Local model routing changed.");
    if (!document?.revision || !document.policy) fail(400, "Missing Fleet policy.");
    if (revision && revision !== document.revision && revision !== last && resetRevision === undefined) {
      return { revision, override: true };
    }
    // A Fleet target need not be installed here. The home validates against the
    // union of live catalogs. Seszat will skip unavailable targets at selection.
    const applied = revision === document.revision ? current : await publishRouting(client,
      { boostedFamilies: [], ...document.policy }, revision, signal);
    signal.throwIfAborted();
    if (last !== applied.revision) db.prepare("INSERT OR REPLACE INTO routing_sync VALUES (?,?)").run(grant, applied.revision);
    return { revision: applied.revision, override: false };
  }
  const contexts = new Map();
  // The receipt is immutable. Keep only the verified run ID for this grant and SDK generation.
  const verified = new Map();
  let generation;
  let registered;
  // Work context belongs to the matter, so every run on its thread gets it.
  async function privateContext(event) {
    const { threadId } = event;
    signal.throwIfAborted();
    const row = db.prepare("SELECT 1 FROM jobs WHERE grantId=? AND threadId=?").get(grant, threadId);
    if (!row) fail(403, "Unknown job.");
    const context = contexts.get(threadId);
    if (!context) return [];
    const result = await context({ ...event, signal: AbortSignal.any([signal, event.signal]) });
    signal.throwIfAborted();
    return result;
  }
  const controller = new AbortController();
  const { signal } = controller;
  const close = channel.onclose;
  channel.onclose = () => {
    controller.abort();
    host.ready = false;
    db.close();
    close();
  };
  const uploads = new Map();
  const writing = new Set();
  function receive(id, files) {
    if (!files?.length) return files;
    if (uploads.size >= 4) fail(429, "Too many uploads.");
    const stop = new AbortController();
    const transfer = receiveFiles(files, AbortSignal.any([signal, stop.signal]));
    uploads.set(id, { transfer, stop });
    return transfer.files;
  }
  async function guide(space, threadId) {
    const context = host.guidance?.job(host.peer, space, threadId);
    if (context && !contexts.has(threadId)) {
      contexts.set(threadId, context);
      registered ??= client.applicationAgents.register({
        agentId: "work", instructions: "Private work guidance", tools: [], turnContext: "work",
      }, privateContext);
    }
    if (registered) await registered;
    return contexts.has(threadId);
  }
  async function handle({ id, action, space, text, commandId, threadId, messageId, runId, after, requireResult, files, fileId, response, lookup, report, ...rest }) {
    if (signal.aborted) fail(503, "Connection closed.");
    // Result 3: matters with a write action and reports through the run output schema.
    if (action === "hello") return { name, environmentId, result: 3, prepare: true, guidanceSync: true,
      modelRouting: routing, gitSources: typeof host.gitSources === "function" };
    if (action === "routingCatalog" && routing) {
      const config = await client.getConfig();
      if (!config.environment.capabilities.threadModelRouting) fail(426, "Model routing unavailable.");
      const current = await routingDocument(client, signal);
      signal.throwIfAborted();
      const last = db.prepare("SELECT revision FROM routing_sync WHERE grantId=?").get(grant)?.revision;
      return { models: routingCatalog(config), revision: current?.revision ?? null,
        override: !!current && current.revision !== last };
    }
    if (action === "syncRouting" && routing) return syncRouting(rest);
    if (["backupThreads", "backupMessages", "backupFile"].includes(action)) {
      const value = await readBackup(host, action, { threadId, messageId, fileId }, signal);
      return action === "backupFile" && value !== null ? sendFile(channel, id, value, signal) : value;
    }
    if (action === "gitSources") {
      if (typeof host.gitSources !== "function") fail(403, "Git sources are unavailable on this host.");
      return host.gitSources(rest, signal);
    }
    if (action === "guidanceProviders" && host.guidance) {
      const config = await client.getConfig();
      if (signal.aborted || typeof config.environment.capabilities.scopedGuidance !== "boolean") return [];
      return config.providers.filter(p => p.enabled && p.installed && !p.applicationOnly && p.availability !== "unavailable" &&
        (p.driver === "claudeAgent" || p.driver === "codex" || p.driver === "antigravity")).map(({ instanceId, driver, displayName }) =>
        ({ instanceId, driver, displayName }));
    }
    if (typeof space !== "string" || !space.trim() || space.length > 200 || space.includes("\0")) {
      fail(400, "Invalid Space.");
    }
    if (action === "start" || action === "prepare") {
      if (!validCommandId(commandId) || (action === "start" && (typeof text !== "string" || !text.trim()))) {
        fail(400, "Invalid work.");
      }
      const row = db.prepare("SELECT * FROM jobs WHERE grantId=? AND commandId=?").get(grant, commandId);
      if (row && row.space !== space) fail(409, "Space changed.");
      const ref = liveRef(environmentId, row?.threadId);
      const initialMessageId = row?.messageId ?? randomUUID();
      if (!row) db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?)").run(grant, commandId, space, ref.threadId, initialMessageId);
      // The caller must checkpoint both IDs before any work can be dispatched.
      if (action === "start") {
        files = receive(id, files);
        const guided = await guide(space, ref.threadId);
        const report = requireResult && { outputSchema: reportSchema };
        if (requireResult) text = workBrief(text, initialMessageId, files);
        const attachments = await outgoing(files, host, signal);
        await send(host, ref, { text, attachments, ...report }, { create: true, automatic: true, commandId, messageId: initialMessageId, signal });
        if (guided) return { ref, messageId: initialMessageId, guided: true };
      }
      return { ref, messageId: initialMessageId };
    }
    if (["result", "file", "answer"].includes(action)) {
      if (!validId(threadId) || !validId(messageId) || (runId != null && !validId(runId)) || (after != null && !validId(after))) {
        fail(400, "Invalid work.");
      }
      const record = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? AND threadId=? AND messageId=?")
        .get(grant, space, threadId, messageId);
      if (!record) fail(403, "Work unavailable.");
      const target = { environmentId, threadId, messageId };
      if (action === "answer") return answerWork(host, target, response, signal);
      if (action === "file") return sendFile(channel, id, await workFile(host, { ...target, runId, fileId }, signal), signal);
      return workResult(host, { ...target, ...(runId != null && { runId }), ...(after != null && { after }) }, signal);
    }
    // A lost acknowledgement is resolved by looking the command up, never by sending it again.
    // A refusal (4xx) always comes before anything is sent; after that only 503 is possible.
    if (action === "write") {
      if (!validId(threadId) || !validCommandId(commandId) || (!lookup && (typeof text !== "string" || !text.trim()))) {
        fail(400, "Invalid work.");
      }
      if (!db.prepare("SELECT 1 FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId)) {
        fail(403, "Work unavailable.");
      }
      if (writing.has(commandId)) return lookup ? { pending: true } : fail(503, "This write is still in progress.");
      writing.add(commandId);
      try {
        // Accept the file stream before the first await so no bytes arrive unclaimed.
        files = receive(id, files);
        const written = await writtenMessage(host, threadId, commandId, signal);
        if (written || lookup) return written;
        const guided = await guide(space, threadId);
        const attachments = await outgoing(files, host, signal);
        const result = await writeWork(host, threadId, { text, attachments, commandId, report: report === true, signal });
        return guided ? { ...result, guided: true } : result;
      } finally { writing.delete(commandId); }
    }
    if (action === "jobs") {
      // The home can lose the acknowledgement after a launch. Resolve the
      // original receipt without starting anything or disclosing other jobs.
      if (commandId != null) {
        if (!validCommandId(commandId)) fail(400, "Invalid command ID.");
        const row = db.prepare("SELECT threadId,messageId FROM jobs WHERE grantId=? AND space=? AND commandId=?")
          .get(grant, space, commandId);
        return row ? [{ ref: liveRef(environmentId, row.threadId), messageId: row.messageId }] : [];
      }
      const records = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? ORDER BY rowid DESC").all(grant, space);
      if (!records.length) return [];
      const current = await verifyAccess(host, undefined, signal);
      if (current == null) fail(503, "Reconnect to the work host.");
      if (current !== generation) {
        generation = current;
        verified.clear();
      }
      const threads = (await client.threads.list({ includeOlderSettled: true })).filter(row => ownsThread(host, row));
      const jobs = await jobRows(records, threads, async (record, thread) => {
        const result = settledJob(verified.get(thread.id), thread) ??
          await workResult(host, { threadId: thread.id, messageId: record.messageId, statusOnly: true }, signal);
        if (current === generation && result.runId && result.status !== "unknown") verified.set(thread.id, result.runId);
        const { runId, running, status } = jobSummary(result);
        return { ref: liveRef(environmentId, thread.id), title: thread.title, runId: runId ?? undefined, running, status };
      }, signal);
      if (await verifyAccess(host, current, signal) == null) fail(503, "Work access changed.");
      return jobs;
    }
    if (action === "stop") {
      if (!validId(threadId)) fail(400, "Invalid work.");
      if (commandId != null && !validCommandId(commandId)) fail(400, "Invalid command ID.");
      if (runId != null && !validId(runId)) fail(400, "Invalid run ID.");
      const record = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId);
      if (!record) fail(403, "Work unavailable.");
      const result = await workResult(host, { threadId, messageId: record.messageId, statusOnly: true }, signal);
      if (signal.aborted || result.status === "unknown") fail(503, "Could not confirm work on this host.");
      if ((result.status !== "working" && result.status !== "waiting") || !result.runId ||
          (runId != null && result.runId !== runId)) {
        fail(409, "This job is no longer running.");
      }
      await stopWork(host, record.threadId, result, commandId);
      return;
    }
    // An older home still steers. Writes replaced it, and the home is updated first.
    if (action === "steer") fail(426, "Update Tet's home to write to this work.");
    fail(400, "Unknown work request.");
  }
  channel.onbinary = (id, bytes) => uploads.get(id)?.transfer.write(bytes);
  channel.onmessage = message => {
    const { id } = message;
    if (!Number.isSafeInteger(id)) return channel.close();
    if (message.end) return uploads.get(id)?.transfer.end();
    if (uploads.has(id)) return channel.close();
    const reply = data => { if (!signal.aborted) return channel.send({ id, ...data }); };
    handle(message).finally(() => {
      uploads.get(id)?.stop.abort();
      uploads.delete(id);
    }).then(value => reply({ value }), error =>
      reply({ status: error.status ?? 503 })).catch(() => channel.close());
  };
}

export function workClient(channel) {
  let next = 0;
  const waiting = new Map();
  channel.onbinary = (id, bytes) => waiting.get(id)?.write?.(bytes);
  channel.onmessage = reply => waiting.get(reply.id)?.(reply);
  channel.onclose = () => { for (const finish of waiting.values()) finish(); };
  return (action, fields, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = ++next;
    const parts = [];
    let size = 0;
    const download = action === "file" || action === "backupFile";
    const timer = setTimeout(finish, action.startsWith("backup") ? 120_000 : 35_000);
    const abort = () => finish();
    signal?.addEventListener("abort", abort, { once: true });
    function finish(reply) {
      if (!waiting.delete(id)) return;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (download && reply?.value) {
        if (reply.value.size !== size || reply.value.id !== fields.fileId) return reject(new Error("Incomplete file."));
        reply.value.base64 = Buffer.concat(parts).toString("base64");
      }
      if (!reply || reply.status) reject(Object.assign(new Error("Could not confirm work on this host."),
        { status: reply?.status ?? 503 }));
      else resolve(action === "result" ? normalizeResult(reply.value, fields?.threadId) : reply.value);
    }
    if (download) finish.write = bytes => {
      if ((size += bytes.length) > maxFile) return finish();
      parts.push(bytes);
    };
    waiting.set(id, finish);
    const { files, ...params } = fields ?? {};
    void (async () => {
      const metadata = files?.map(({ name, mime, base64 }) => ({ name, mime, size: Buffer.byteLength(base64, "base64") }));
      await channel.send({ ...params, files: metadata, id, action });
      for (const file of files ?? []) {
        if (!waiting.has(id)) return;
        await sendFile(channel, id, file, signal);
        await channel.send({ id, end: true });
      }
    })().catch(() => finish());
  });
}

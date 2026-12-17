// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fail, liveRef, send } from "../shared/seszat.mjs";
import { ownsThread } from "../tet/lineage.mjs";
import { jobRows, jobSummary, settledJob, validId, validRequestId, verifyAccess, workDocument, workResult } from "../tet/jobs.mjs";

const RESULT_STATUSES = new Set(["working", "waiting", "completed", "failed", "cancelled", "unknown"]);

function validCommandId(value) {
  return typeof value === "string" && /^[\da-f-]{36}$/i.test(value);
}

function normalizeResult(value, threadId) {
  if (!value || typeof value !== "object" || !RESULT_STATUSES.has(value.status)) {
    return { runId: null, status: "unknown" };
  }
  const runId = validId(value.runId) ? value.runId : null;
  if (value.status !== "unknown" && !runId) return { runId: null, status: "unknown" };
  const result = { runId, status: value.status };
  if (value.status === "waiting" && validRequestId(value.requestId)) result.requestId = value.requestId;
  if (value.status === "completed") {
    if (value.superseded === true) result.superseded = true;
    else if (value.document !== undefined) {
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

// A tools grant can start work, list its own jobs, read their results, and
// direct or stop their original runs. It cannot browse other threads or use a
// general SDK socket.
export function serveWork(channel, path, grant, host) {
  host.fetch ??= globalThis.fetch;
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (grantId TEXT, commandId TEXT, space TEXT, threadId TEXT UNIQUE,
    messageId TEXT, PRIMARY KEY(grantId,commandId))`);
  const { environmentId, name, client } = host;
  const contexts = new Map();
  // The receipt is immutable. Keep only the verified run ID for this grant and SDK generation.
  const verified = new Map();
  let generation;
  let registered;
  async function privateContext(event) {
    const { threadId, userMessageId } = event;
    signal.throwIfAborted();
    const row = db.prepare("SELECT 1 FROM jobs WHERE grantId=? AND threadId=? AND messageId=?")
      .get(grant, threadId, userMessageId);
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
  async function handle({ action, space, text, commandId, threadId, messageId, runId }) {
    if (signal.aborted) fail(503, "Connection closed.");
    if (action === "hello") return { name, environmentId, result: true, prepare: true };
    if (action === "guidanceProviders" && host.guidance) {
      const config = await client.getConfig();
      if (signal.aborted || !config.environment.capabilities.scopedGuidance) return [];
      return config.providers.filter(p => p.enabled && p.installed && !p.applicationOnly && p.availability !== "unavailable" &&
        (p.driver === "claudeAgent" || p.driver === "codex")).map(({ instanceId, driver, displayName }) =>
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
        const context = host.guidance?.job(host.peer, space, ref.threadId);
        if (context && !contexts.has(ref.threadId)) {
          contexts.set(ref.threadId, context);
          registered ??= client.applicationAgents.register({
            agentId: "work", instructions: "Private work guidance", tools: [], turnContext: "work",
          }, privateContext);
        }
        if (registered) await registered;
        await send(host, ref, { text }, { create: true, automatic: true, commandId, messageId: initialMessageId, signal });
        if (contexts.has(ref.threadId)) return { ref, messageId: initialMessageId, guided: true };
      }
      return { ref, messageId: initialMessageId };
    }
    if (action === "result") {
      if (!validId(threadId) || !validId(messageId)) fail(400, "Invalid work.");
      const record = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? AND threadId=? AND messageId=?")
        .get(grant, space, threadId, messageId);
      if (!record) fail(403, "Work unavailable.");
      const result = await workResult(host, { environmentId, threadId: record.threadId, messageId: record.messageId }, signal);
      if (["completed", "failed", "cancelled"].includes(result.status)) contexts.delete(threadId);
      return result;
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
    if (action === "stop" || action === "steer") {
      if (!validId(threadId)) fail(400, "Invalid work.");
      if (commandId != null && !validCommandId(commandId)) fail(400, "Invalid command ID.");
      if (runId != null && !validId(runId)) fail(400, "Invalid run ID.");
      if (action === "steer" && (typeof text !== "string" || !text.trim())) fail(400, "Write a direction.");
      const record = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId);
      if (!record) fail(403, "Work unavailable.");
      const result = await workResult(host, { threadId, messageId: record.messageId, statusOnly: true }, signal);
      if (signal.aborted || result.status === "unknown") fail(503, "Could not confirm work on this host.");
      if ((result.status !== "working" && result.status !== "waiting") || !result.runId ||
          (runId != null && result.runId !== runId)) {
        fail(409, "This job is no longer running.");
      }
      const ref = liveRef(environmentId, record.threadId);
      if (action === "stop") {
        await client.threads.interruptRun(record.threadId, result.runId,
          commandId != null ? { commandId } : undefined);
      } else {
        await send(host, ref, { text }, {
          delivery: "steer", targetRunId: result.runId, ...(commandId != null && { commandId }), signal,
        });
      }
      return;
    }
    fail(400, "Unknown work request.");
  }
  channel.onmessage = message => {
    const { id } = message;
    if (!Number.isSafeInteger(id)) return channel.close();
    const reply = data => { if (!signal.aborted) return channel.send({ id, ...data }); };
    handle(message).then(value => reply({ value }), error =>
      reply({ status: error.status ?? 503 })).catch(() => channel.close());
  };
}

export function workClient(channel) {
  let next = 0;
  const waiting = new Map();
  channel.onmessage = reply => waiting.get(reply.id)?.(reply);
  channel.onclose = () => { for (const finish of waiting.values()) finish(); };
  return (action, fields, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = ++next;
    const timer = setTimeout(finish, 35_000);
    const abort = () => finish();
    signal?.addEventListener("abort", abort, { once: true });
    function finish(reply) {
      if (!waiting.delete(id)) return;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (!reply || reply.status) reject(Object.assign(new Error("Could not confirm work on this host."),
        { status: reply?.status ?? 503 }));
      else resolve(action === "result" ? normalizeResult(reply.value, fields?.threadId) : reply.value);
    }
    waiting.set(id, finish);
    channel.send({ ...fields, id, action }).catch(() => finish());
  });
}

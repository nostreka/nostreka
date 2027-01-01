// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES as maxFile } from "@seszat/contracts";
import { publishRouting, routingCatalog, routingDocument, routingSnapshot } from "../client/model-routing.mjs";
import { outgoing, pendingRequests } from "../client/transcript.mjs";
import { deliveryActions } from "../shared/delivery-targets.mjs";
import { releaseOf, stateOf, targetsOf } from "./delivery-tool.mjs";
import { wireRef } from "../shared/file-ref.mjs";
import { receiveFiles, sendFile } from "../shared/remote.mjs";
import { busy, fail, granted, liveRef, modelChoices, routingTiers, send } from "../shared/seszat.mjs";
import { scheduledFailures } from "../tet/scheduled-failures.mjs";
import { readBackup } from "../tet/backup-read.mjs";
import { listed, listThreads, ownsThread } from "../tet/lineage.mjs";
import { followed } from "../shared/followed.mjs";
import { followThreads } from "../tet/thread-states.mjs";
import {
  adoptWork, answerWork, jobRows, jobSummary, personMessage, scheduledTurn, reportSchema, settledJob, settleWork, stopWork, validId, validRequestId, verifyAccess, workBrief, workDocument, workFile,
  workPublication, workReport, workResult, writeWork, writtenMessage,
} from "../tet/jobs.mjs";

const RESULT_STATUSES = new Set(["working", "waiting", "completed", "failed", "cancelled", "deleted", "unknown", "idle"]);

function validCommandId(value) {
  return typeof value === "string" && /^[\da-f-]{36}$/i.test(value);
}

function normalizeResult(value, threadId) {
  if (!value || typeof value !== "object" || !RESULT_STATUSES.has(value.status)) {
    return { runId: null, status: "unknown" };
  }
  if (value.status === "idle") return { runId: null, status: "idle" };
  if (value.status === "deleted") return { runId: null, status: "deleted" };
  const runId = validId(value.runId) ? value.runId : null;
  if (value.status !== "unknown" && !runId) return { runId: null, status: "unknown" };
  const result = { runId, status: value.status };
  if (value.status === "unknown" && value.filesPending === true) result.filesPending = true;
  if (validRequestId(value.requestId)) result.requestId = value.requestId;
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
  if (value.inputs !== undefined) {
    if (!Array.isArray(value.inputs) || !value.inputs.every(input => validId(input?.id, 1024) && (input.at == null || Number.isFinite(input.at)))) return { runId, status: "unknown" };
    result.inputs = value.inputs;
  }
  if (value.held === true) result.held = true;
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
  if (value.status === "completed" || (value.status === "failed" && result.report)) {
    if (Array.isArray(value.files)) {
      result.files = [];
      for (const file of value.files) {
        const { messageId, fileId, name, mime, size } = file ?? {};
        if (!validId(messageId, 1024) || !validId(fileId) || !validId(name, 512) || /[\\/]/.test(name) ||
            !validId(mime) || !Number.isSafeInteger(size) || size < 1 || size > maxFile) return { runId, status: "unknown" };
        result.files.push({ messageId, fileId, name, mime, size, ...workPublication(threadId, file) });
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

// Tet's memory reads the person's own threads here as it reads an SDK host: a list, a search,
// a message with its neighbours, and a bounded snapshot with older pages for the index.
// Only the person's own messages, agent replies and pending requests cross the channel.
// Other items and messages keep only their kind and streaming state.
const HISTORY_ACTIONS = new Set(["historyThreads", "historySearch", "historyContext", "historySnapshot", "historyPage", "historyUsage"]);
const MESSAGE_ITEMS = new Set(["user_message", "assistant_message"]);
const MESSAGE_ROLES = new Set(["user", "assistant"]);
function historyWindow(rows, messages, threadId) {
  const byId = new Map((messages ?? []).filter(row => row.threadId === threadId).map(row => [row.id, row]));
  const visible = [...byId.values()].filter(row => row.role !== "user" || personMessage(row));
  const isPersonUser = item => personMessage(byId.get(item.messageId) ?? {
    role: "user", createdBy: item.createdBy, senderThreadId: item.senderThreadId, scheduledTaskId: item.scheduledTaskId,
  });
  const items = rows.filter(({ sourceThreadId, item }) => sourceThreadId === threadId &&
    (item.type !== "user_message" || isPersonUser(item))).map(({ sourceThreadId, item }) =>
    ({ sourceThreadId, item: MESSAGE_ITEMS.has(item.type) ? { type: item.type, messageId: item.messageId, runId: item.runId,
      inputIntent: item.inputIntent, text: item.text, streaming: item.streaming,
      ...(item.type === "user_message" && { createdBy: "user" }) } : { type: item.type, streaming: item.streaming } }));
  return { items, messages: visible.map(({ id, role, text, streaming, createdBy }) =>
    ({ id, threadId, role, streaming, createdBy, ...(MESSAGE_ROLES.has(role) && { text }) })) };
}
const contextRow = ({ messageId, runId, turnItemId, role, text, author, createdAt, streaming, attachments }) =>
  ({ messageId, runId, turnItemId, role, text, author, createdAt, streaming,
    attachments: (attachments ?? []).map(({ id, name, mimeType }) => ({ id, name, mimeType })) });
const historyThread = ({ id, title, deletedAt }) => ({ id, title, deletedAt: deletedAt ?? null });

async function readHistory(host, action, { threadId, messageId, query, threadIds, before, after, cursor, since, until, includeQuestionAnswers }, signal) {
  const generation = await verifyAccess(host, undefined, signal);
  if (generation == null) fail(503, "Reconnect to the work host.");
  const { client } = host;
  async function owned(ids) {
    if (!ids.every(id => validId(id))) fail(400, "Invalid conversation.");
    if (!ids.every(id => listed(host, id))) await listThreads(host);
    return ids.filter(id => listed(host, id));
  }
  async function own(id) {
    if (!(await owned([id])).length) fail(403, "Conversation unavailable.");
  }
  const checkThread = thread => {
    if (thread?.id !== threadId || thread.deletedAt != null || !ownsThread(host, thread)) fail(403, "Conversation unavailable.");
  };
  let result;
  if (action === "historyThreads") {
    result = (await listThreads(host)).map(({ id, title, createdAt, updatedAt, archivedAt, itemCount, lineage, delegatedFrom,
      applicationAgent, activeRunId, status, pendingRuntimeRequest, pendingBackgroundTasks, handoff, linkOrigin, settledAt, latestUserAuthoredMessageAt,
      latestRunStartedAt, latestRunStopRequested, activityRunStartedAt, activityRunStatus, blockedOnThreadWait, runningSubagentCount, pullRequests }) => ({
      // Tet can settle a reserved move from its regular owner history read. Never send the continuation prompt.
      handoff: handoff ? { state: handoff.state, environmentId: handoff.environmentId, handoffId: handoff.handoffId, threadId: handoff.threadId } : null,
      ...(linkOrigin && id.startsWith("thread:import:") && { arrived: true }),
      id, title, createdAt, updatedAt, archivedAt, settledAt, latestUserAuthoredMessageAt, itemCount, applicationAgent: !!applicationAgent,
      activeRunId, status, latestRunStartedAt, latestRunStopRequested, pendingRuntimeRequest: !!pendingRuntimeRequest,
      activityRunStartedAt, activityRunStatus, blockedOnThreadWait, runningSubagentCount, hasBackgroundTasks: !!pendingBackgroundTasks?.length,
      busy: busy({ activeRunId, pendingRuntimeRequest, pendingBackgroundTasks }),
      lineage: lineage && { relationshipToParent: lineage.relationshipToParent, parentThreadId: lineage.parentThreadId,
        sideChat: !!lineage.sideChat, workflowStep: !!lineage.workflowStep },
      delegatedFrom: delegatedFrom && { environmentId: delegatedFrom.environmentId, threadId: delegatedFrom.threadId },
      ...(pullRequests?.length && { pullRequests: pullRequests.map(({ host, repository, number, source, snapshot }) => ({ host, repository, number, source,
        snapshot: snapshot && { state: snapshot.state, mergedAt: snapshot.mergedAt, closedAt: snapshot.closedAt, syncedAt: snapshot.syncedAt } })) }),
    }));
  } else if (action === "historyUsage") {
    // Times and token counts of turns, no words.
    if (!Array.isArray(threadIds) || threadIds.length > 100 || Number.isNaN(Date.parse(since)) || Number.isNaN(Date.parse(until))) fail(400, "Invalid period.");
    result = await client.threads.getTurnUsage({ threadIds: await owned(threadIds), since, until });
  } else if (action === "historySearch") {
    if (typeof query !== "string" || query.length < 2 || query.length > 200 || query.includes("\0") ||
        !Array.isArray(threadIds) || threadIds.length > 10_000 ||
        (includeQuestionAnswers !== undefined && typeof includeQuestionAnswers !== "boolean")) fail(400, "Invalid search.");
    const ids = new Set(await owned(threadIds));
    // An engine without scoped search ignores threadIds, so keep only the person's threads.
    const { matches } = ids.size ? await client.threads.search({
      query, threadIds: [...ids], limit: 50,
      ...(includeQuestionAnswers === true && { includeQuestionAnswers: true }),
    }) : { matches: [] };
    result = { matches: matches.filter(row => ids.has(row.threadId)).map(({ threadId, messageId, quality, createdAt, snippet, source }) =>
      ({ threadId, messageId, quality, createdAt, snippet, source })) };
  } else if (action === "historyContext") {
    const span = value => Number.isSafeInteger(value) && value >= 0 && value <= 10;
    if (!validId(messageId, 1024) || !span(before) || !span(after) ||
        (includeQuestionAnswers !== undefined && typeof includeQuestionAnswers !== "boolean")) fail(400, "Invalid message context.");
    await own(threadId);
    const context = await client.threads.readMessageContext({
      threadId, messageId, before, after,
      ...(includeQuestionAnswers === true && { includeQuestionAnswers: true }),
    });
    checkThread(context.thread);
    result = { thread: historyThread(context.thread), target: contextRow(context.target),
      before: context.before.map(contextRow), after: context.after.map(contextRow) };
  } else if (action === "historySnapshot") {
    await own(threadId);
    const { projection, historyCursor, hasMoreHistory } = await client.threads.getSnapshot(threadId, { bounded: true });
    checkThread(projection.thread);
    const { items, messages } = historyWindow(projection.visibleTurnItems, projection.messages, threadId);
    result = { projection: { thread: historyThread(projection.thread),
      ...(scheduledTurn(projection) && { scheduled: true }),
      requests: projection.runtimeRequests?.length ? pendingRequests(projection) : [],
      runs: projection.runs.map(({ id, userMessageId }) => ({ id, userMessageId })),
      visibleTurnItems: items, messages },
    historyCursor: historyCursor ?? null, hasMoreHistory: hasMoreHistory === true };
  } else if (action === "historyPage") {
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096) fail(400, "Invalid history page.");
    await own(threadId);
    const page = await client.threads.getHistoryPage(threadId, { cursor, view: "conversation" });
    result = { ...historyWindow(page.items, page.messages, threadId),
      nextCursor: page.nextCursor ?? null, hasMoreHistory: page.hasMoreHistory === true };
  }
  if (await verifyAccess(host, generation, signal) == null) fail(503, "Work access changed.");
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
  const pullAction = host.pullActions?.(db);
  const releaseJob = host.releaseJobs?.run(db);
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
  const states = followed((stop, publish) => followThreads(host, stop, publish));
  channel.onclose = () => {
    controller.abort();
    states.stop();
    host.ready = false;
    db.close();
    close();
  };
  // A hint only moves the home's normal result check forward. Ignore snapshots and idle edits.
  async function notifySettled() {
    const jobs = db.prepare("SELECT space FROM jobs WHERE grantId=? AND threadId=?");
    const active = new Set();
    for await (const { item } of client.shell.subscribe({ signal, omitOlderSettled: true })) {
      if (signal.aborted || !granted(host)) return;
      if (item.kind === "snapshot") {
        active.clear();
        for (const thread of item.snapshot.threads) if (thread.activeRunId) active.add(thread.id);
      }
      if (item.kind !== "thread.updated") continue;
      const { thread } = item;
      if (thread.activeRunId) active.add(thread.id);
      else if (active.delete(thread.id) && settledJob(thread.latestRunId, thread) && ownsThread(host, thread)) {
        const job = jobs.get(grant, thread.id);
        if (job) await channel.send({ settled: thread.id, space: job.space });
      }
    }
  }
  if (client.shell) void notifySettled().catch(() => {}); // Polling also covers a lost subscription.
  // Asks the home about a request it is still waiting for. Without an answer the request goes no further.
  const confirming = new Map();
  async function confirm(id) {
    const { promise, resolve } = Promise.withResolvers();
    const stop = AbortSignal.any([signal, AbortSignal.timeout(20_000)]), no = () => resolve(false);
    stop.addEventListener("abort", no, { once: true });
    confirming.set(id, resolve);
    try {
      await channel.send({ id, confirm: true });
      return await promise;
    } finally {
      confirming.delete(id);
      stop.removeEventListener("abort", no);
    }
  }
  const uploads = new Map();
  const writing = new Set();
  function receive(id, files) {
    if (!files?.length) return files;
    if (uploads.size >= 4) fail(429, "Too many uploads.");
    const stop = new AbortController();
    const transfer = receiveFiles(files, AbortSignal.any([signal, stop.signal]));
    uploads.set(id, { transfer, stop });
    return transfer.files.map((file, i) => ({ ...file, ...wireRef(files[i].fileRef), ...(files[i].forwarded === true && { forwarded: true }) }));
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
    // Result 3 stays compatible with homes that predate thread adoption.
    // History 1: the read-only history actions below for Tet's memory.
    if (action === "hello") {
      const config = await client.getConfig().catch(() => null);
      return { name, environmentId, result: 3, adopt: true, prepare: true, guidanceSync: true,
      ...(config?.environment.capabilities?.fileDeliveryRetryVersion === 1 && { fileDeliveryRetryVersion: 1 }),
      modelRouting: routing, modelChoices: routing, gitSources: typeof host.gitSources === "function", history: 1, scheduleFailures: true, threadStates: true, settle: true,
      // Homes that read these from `delivery` offered a consent they could not act on.
      ...(routing && pullAction && { pullActions: deliveryActions(config) }),
      ...(routing && releaseJob && { releaseJobs: host.releaseJobs.names(), ...(host.deliveryTool && { deliveryTool: host.deliveryTool.offers() }) }),
      // What kind of computer this is, so the home can prefer one that stays on.
      machine: config?.environment.platform?.machine };
    }
    if (action === "routingCatalog" && routing) {
      const config = await client.getConfig();
      if (!config.environment.capabilities.threadModelRouting) fail(426, "Model routing unavailable.");
      const includeRuntime = rest.includeRuntime === true;
      const { document: current, effectiveTiers, pools } = includeRuntime
        ? await routingSnapshot(client, signal)
        : { document: await routingDocument(client, signal), effectiveTiers: null, pools: null };
      signal.throwIfAborted();
      const last = db.prepare("SELECT revision FROM routing_sync WHERE grantId=?").get(grant)?.revision;
      const override = !!current && current.revision !== last;
      return {
        models: routingCatalog(config),
        revision: current?.revision ?? null,
        override,
        ...(override ? { policy: current.policy } : {}),
        ...(includeRuntime ? {
          routingSource: !current ? "default" : override ? "local" : "fleet",
          ...(current?.policy ? { policy: current.policy } : {}),
          ...(effectiveTiers ? { effectiveTiers } : {}),
          pools,
        } : {}),
      };
    }
    if (action === "syncRouting" && routing) return syncRouting(rest);
    if (action === "deliveryTargets" && routing) return targetsOf(host.deliveryTool?.tool, client, rest, signal);
    if (action === "releaseState" && routing) return releaseOf(host.deliveryTool?.tool, client, { ...rest, runId }, signal);
    if (action === "pullState" && routing) return stateOf(host.deliveryTool?.tool, client, rest, signal);
    // The home has asked the person's consent for exactly this action. Nothing else of the pull request can be changed here.
    if (action === "pullAction" && routing && pullAction) {
      if (await verifyAccess(host, undefined, signal) == null) fail(503, "Reconnect to the work host.");
      return pullAction({ ...rest, commandId, lookup, action: rest.kind, confirm: () => confirm(id) }, signal);
    }
    if (action === "releaseJob" && routing && releaseJob) {
      if (await verifyAccess(host, undefined, signal) == null) fail(503, "Reconnect to the work host.");
      return releaseJob({ ...rest, commandId, lookup, confirm: () => confirm(id) }, signal);
    }
    if (["backupThreads", "backupMessages", "backupFile"].includes(action)) {
      const value = await readBackup(host, action, { threadId, messageId, fileId }, signal);
      return action === "backupFile" && value !== null ? sendFile(channel, id, value, signal) : value;
    }
    if (action === "scheduleFailures") return scheduledFailures(host, signal, rest.restore);
    if (HISTORY_ACTIONS.has(action)) return readHistory(host, action, { threadId, messageId, after, ...rest }, signal);
    // What add-ons show about this computer. The home waits here for the next change.
    if (action === "threadStates") {
      if (await verifyAccess(host, undefined, signal) == null) fail(503, "Reconnect to the work host.");
      return states.read(after, signal);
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
    if (action === "modelChoices" && routing) {
      if (!routingTiers.includes(rest.complexity)) fail(400, "Invalid model choice.");
      return modelChoices(host, rest.complexity, signal);
    }
    if (action === "adopt") {
      if (!validCommandId(commandId) || !validId(threadId)) fail(400, "Invalid work.");
      const agent = await adoptWork(host, threadId, signal);
      // No initial message was sent. A retry may recover this grant’s receipt, never another grant’s.
      db.prepare("INSERT OR IGNORE INTO jobs VALUES (?,?,?,?,NULL)").run(grant, commandId, space, threadId);
      const row = db.prepare("SELECT messageId FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId);
      if (!row) fail(403, "Work unavailable.");
      return { ...agent, messageId: row.messageId };
    }
    if (action === "start" || action === "prepare") {
      if (!validCommandId(commandId) || (action === "start" && (typeof text !== "string" || !text.trim()))) {
        fail(400, "Invalid work.");
      }
      const { model } = rest;
      if (model !== undefined && (!routingTiers.includes(model?.complexity) || !validId(model.pin?.instanceId) || !validId(model.pin.model))) {
        fail(400, "Invalid model choice.");
      }
      const row = db.prepare("SELECT * FROM jobs WHERE grantId=? AND commandId=?").get(grant, commandId);
      if (row && row.messageId === null) fail(409, "This command already adopted a thread.");
      if (row && row.space !== space) fail(409, "Space changed.");
      const ref = liveRef(environmentId, row?.threadId);
      const initialMessageId = row?.messageId ?? randomUUID();
      if (!row) db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?)").run(grant, commandId, space, ref.threadId, initialMessageId);
      // The caller must checkpoint both IDs before any work can be dispatched.
      if (action === "start") {
        files = receive(id, files);
        const guided = await guide(space, ref.threadId);
        const report = requireResult && { outputSchema: reportSchema };
        if (requireResult) text = workBrief(text, initialMessageId, files, rest.consultation, space);
        const attachments = await outgoing(files, host, signal);
        await send(host, ref, { text, attachments, ...report }, { create: true, automatic: !model, title: rest.title,
          ...(model && { modelSelection: model.pin, routedComplexity: model.fixed ? undefined : model.complexity }), commandId, messageId: initialMessageId, signal });
        if (guided) return { ref, messageId: initialMessageId, guided: true };
      }
      return { ref, messageId: initialMessageId };
    }
    if (["result", "file", "answer"].includes(action)) {
      if (!validId(threadId) || (messageId !== null && !validId(messageId)) || (runId != null && !validId(runId)) || (after != null && !validId(after))) {
        fail(400, "Invalid work.");
      }
      const record = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? AND threadId=? AND messageId IS ?")
        .get(grant, space, threadId, messageId);
      if (!record) fail(403, "Work unavailable.");
      const target = { environmentId, threadId, messageId };
      if (action === "answer") return answerWork(host, target, response, signal);
      if (action === "file") return sendFile(channel, id, await workFile(host, { ...target, runId, fileId }, signal), signal);
      return workResult(host, { ...target, inputsOnly: rest.inputsOnly === true, ...(runId != null && { runId }), ...(after != null && { after }) }, signal);
    }
    if (action === "retryFileDelivery") {
      const { operationId } = rest;
      if (!validId(threadId) || typeof operationId !== "string" || !/^[\w-]{8,128}$/.test(operationId))
        fail(400, "Invalid delivery.");
      if (!db.prepare("SELECT 1 FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId))
        fail(403, "Work unavailable.");
      if ((await client.getConfig()).environment.capabilities.fileDeliveryRetryVersion !== 1)
        fail(426, "Update the work host to retry saving.");
      return client.rpc("attachments.retryDelivery", { threadId, operationId }, signal);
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
    if (action === "settle") {
      const { known = [], settled, discard, expected } = rest;
      if (!validId(threadId) || !Array.isArray(known) || known.length > 10_000 || !known.every(id => validId(id, 1024))) fail(400, "Invalid work.");
      if (!db.prepare("SELECT 1 FROM jobs WHERE grantId=? AND space=? AND threadId=?").get(grant, space, threadId)) {
        fail(403, "Work unavailable.");
      }
      return settleWork(host, threadId, { known, settled, discard, expected }, signal);
    }
    // An older home still steers. Writes replaced it, and the home is updated first.
    if (action === "steer") fail(426, "Update Tet's home to write to this work.");
    fail(400, "Unknown work request.");
  }
  channel.onbinary = (id, bytes) => uploads.get(id)?.transfer.write(bytes);
  channel.onmessage = message => {
    const { id } = message;
    if (!Number.isSafeInteger(id)) return channel.close();
    if (message.confirmed !== undefined) return confirming.get(id)?.(message.confirmed === true);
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

export function workClient(channel, onSettled) {
  let next = 0;
  const waiting = new Map();
  channel.onbinary = (id, bytes) => waiting.get(id)?.write?.(bytes);
  channel.onmessage = reply => {
    if (reply.id === undefined && validId(reply.settled) && validId(reply.space)) onSettled?.(reply.space, reply.settled);
    else if (reply.confirm) waiting.get(reply.id)?.confirm();
    else waiting.get(reply.id)?.(reply);
  };
  channel.onclose = () => { for (const finish of waiting.values()) finish(); };
  return (action, fields, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = ++next;
    const parts = [];
    let size = 0;
    const download = action === "file" || action === "backupFile";
    const timer = setTimeout(finish, action.startsWith("backup") || ["pullAction", "pullState", "releaseState", "releaseJob"].includes(action) ? 120_000 : 35_000);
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
    const { files, confirm, ...params } = fields ?? {};
    // The computer asks this right before it acts. Whatever goes wrong here is a no.
    finish.confirm = async () => {
      const confirmed = await Promise.resolve(confirm?.()).catch(() => false) === true && waiting.has(id);
      await channel.send({ id, confirmed }).catch(() => finish());
    };
    void (async () => {
      const metadata = files?.map(({ name, mime, base64, fileRef, reuse, forwarded }) =>
        ({ name, mime, size: Buffer.byteLength(base64, "base64"), ...wireRef(fileRef), ...(forwarded === true && { forwarded: true }),
          ...(reuse && { reuse: { itemId: reuse.itemId, revisionId: reuse.revisionId } }) }));
      await channel.send({ ...params, files: metadata, id, action });
      for (const file of files ?? []) {
        if (!waiting.has(id)) return;
        await sendFile(channel, id, file, signal);
        await channel.send({ id, end: true });
      }
    })().catch(() => finish());
  });
}

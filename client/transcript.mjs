// SPDX-License-Identifier: MPL-2.0
import {
  AgentAttachmentCreateUploadUrlInput, AuthOrchestrationReadScope, ChatAttachmentId,
  getProviderAttachmentLimitError, isCompactionCommandMessage, isProviderNativeSubagentThread, isProviderSendTurnSupportedImageMimeType,
  latestProviderTurnForAttempt, PROVIDER_SEND_TURN_MAX_FILE_BYTES, secretRequestPageUrl, sessionGrantsScope, WS_METHODS,
} from "@seszat/contracts";
import * as Schema from "effect/Schema";
import { activeRunStatuses, supersededWork, turnFolds } from "./t3/turnFolds.mjs";
import { commandDisplayText } from "./t3/commandLabel.mjs";
import { expandable, stepId } from "./work-detail.mjs";
import { wireRef } from "../shared/file-ref.mjs";
import { parallel } from "../shared/parallel.mjs";
import { pageBack, pageLost, pageReply } from "./view/integration.js";

const validId = Schema.is(ChatAttachmentId);
const validUpload = Schema.is(AgentAttachmentCreateUploadUrlInput);
export const iso = date => typeof date === "string" ? date : date.toJSON();
const isMessage = item => item.type === "user_message" || item.type === "assistant_message";

function visibleTool(item) {
  if (item.type !== "dynamic_tool" || item.status !== "completed") return;
  if (/^(?:(?:mcp__)?(?:seszat(?:[-_]direct)?|tet)(?:__|[.:/]| · ))?(?:seszat_)?edit_guidance$/i.test(item.toolName))
    return "edit_guidance";
  if (item.toolName === "execute") return "execute";
  return /^(?:(?:mcp__)?(?:seszat|t3[-_]?code)(?:[-_]direct)?(?:__|[.:/]| · ))?(html_render|send_to_user|seszat_attachment_publish|t3_attachment_publish)$/i
    .exec(item.toolName)?.[1].toLowerCase();
}

function parse(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

// The wire carries compact metadata. Item detail can instead carry the MCP envelope.
export function resultOf(value, depth = 0) {
  if (depth > 4) return;
  const data = parse(value);
  if (!data || data.isError || data.is_error || data.error || data._tag === "OrchestratorMcpFailure") return;
  if (Array.isArray(data)) {
    for (const block of data.slice(0, 32)) {
      const result = resultOf(block?.text?.text ?? block?.text, depth + 1);
      if (result) return result;
    }
  } else if (data.structuredContent || data.content) {
    return resultOf(data.structuredContent ?? data.content, depth + 1);
  } else if (data.htmlRender || data.sentMessage || data.publishedFile || data.undoRevision || data.proposalId) {
    return data;
  }
}

// Accept only a completed native write. Prose, tool arguments and requests for approval
// cannot establish a change, even if they contain a perfectly formed result.
function guidanceWrite(item) {
  if (visibleTool(item) !== "edit_guidance") return;
  const { status, kind, name, revision, undoRevision, before, after } = resultOf(item.output) ?? {};
  if (!["saved", "removed", "enabled", "disabled"].includes(status) ||
      !["instruction", "skill"].includes(kind) || typeof name !== "string" || !name.trim() ||
      !Number.isSafeInteger(revision) || revision <= 0 || revision !== undoRevision) return;
  const valid = row => typeof row?.instructions === "string" &&
    (row.purpose == null || typeof row.purpose === "string") &&
    Object.values(row.files ?? {}).every(text => typeof text === "string");
  if (status === "removed" ? !valid(before) || after != null : !valid(after) || (before != null && !valid(before))) return;
  return { status, kind, name, revision, undoRevision, before, after };
}

export function renderedPage(item) {
  const tool = visibleTool(item);
  if (tool === "html_render") return resultOf(item.output)?.htmlRender ?? null;
  if (tool === "execute") return resultOf(item.output)?.htmlRender;
}

export function deliveryFields({ delivery, fileRef }) {
  const identity = wireRef(fileRef);
  if (!["pending", "failed", "confirmed"].includes(delivery?.state) ||
      !/^[\w-]{8,128}$/.test(delivery.operationId ?? "") ||
      (delivery.state === "confirmed" && identity.fileRef?.delivery !== "confirmed")) return identity;
  const { operationId, state, sent, reason, message } = delivery;
  return { ...identity, delivery: { operationId, state,
    ...(Number.isSafeInteger(sent) && sent >= 0 && { sent }),
    ...(typeof reason === "string" && { reason }), ...(typeof message === "string" && { message }) } };
}

export function publishedFile(item, threadId) {
  const tool = visibleTool(item);
  if (!["execute", "seszat_attachment_publish", "t3_attachment_publish"].includes(tool)) return;
  const file = resultOf(item.output)?.publishedFile ?? {};
  const { id, name, mimeType, sizeBytes, fileId, version, revisionOf } = file;
  if (validId(id) && belongsToThread(id, threadId, false) && typeof name === "string" && name.trim() &&
      !/[\\/\p{Cc}]/u.test(name) && typeof mimeType === "string" &&
      Number.isSafeInteger(sizeBytes) && sizeBytes > 0 && sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    return { id, name, mimeType, sizeBytes, ...deliveryFields(file),
      ...(Number.isSafeInteger(file.fullSizeBytes) && file.fullSizeBytes > sizeBytes && { fullSizeBytes: file.fullSizeBytes }),
      ...(validId(fileId) && belongsToThread(fileId, threadId, false) && Number.isSafeInteger(version) && version > 0 &&
        { fileId, version, ...(validId(revisionOf) && belongsToThread(revisionOf, threadId, false) && { revisionOf }) }) };
}

function publication(item, threadId, documents) {
  const tool = visibleTool(item);
  if (!tool || tool === "edit_guidance") return;
  const file = publishedFile(item, threadId);
  if (file) return { role: "assistant", text: "", attachments: [file] };
  const result = resultOf(item.output);
  if (tool !== "html_render" && typeof result?.sentMessage === "string" && result.sentMessage.trim())
    return { role: "assistant", text: result.sentMessage };
  const page = result?.htmlRender;
  if (tool === "send_to_user" || !validId(page?.attachmentId) || !Number.isFinite(page.height) ||
      !page.attachmentId.endsWith("-html") || typeof page.title !== "string") return;
  const title = page.title.trim().slice(0, 200) || "HTML";
  const id = page.attachmentId;
  const key = attachment => threadId + ":" + attachment;
  const numbered = validId(page.fileId) && page.fileId.endsWith("-html") &&
    Number.isSafeInteger(page.version) && page.version > 0;
  let fileId = numbered ? page.fileId : id;
  let version = numbered ? page.version : 1;
  if (!numbered) {
    // The prototype recorded explicit revision links in the tool arguments only.
    const input = parse(item.input);
    const previous = input?.revisionOf ?? input?.arguments?.revisionOf ?? page.revisionOf;
    const prior = documents.get(key(previous));
    if (prior && prior.versions.get(prior.latest) === previous) {
      fileId = prior.fileId;
      version = prior.latest + 1;
    }
  }
  const doc = documents.get(key(fileId)) ?? { threadId, fileId, latest: 0, versions: new Map() };
  if (version > doc.latest) {
    doc.title = title;
    doc.latest = version;
  }
  doc.versions.set(version, id);
  documents.set(key(fileId), doc);
  documents.set(key(id), doc);
  const name = title.replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ").trim().slice(0, 120)
    .replace(/\p{Surrogate}$/u, "").trim() || "Page";
  return { role: "assistant", text: "", publishedHeight: Math.min(2000, Math.max(80, Math.round(page.height))), attachments: [
    { id, fileId, name: name + ".html", mimeType: "text/html", version, ...deliveryFields(page) },
  ] };
}

export function pendingRequests(projection) {
  const items = new Map();
  for (const item of projection.turnItems) {
    if (item.threadId === projection.thread.id &&
        (item.type === "approval_request" || item.type === "user_input_request"))
      items.set(item.requestId, item);
  }
  const requests = [];
  for (const request of projection.runtimeRequests) {
    const { id, responseCapability } = request;
    if (request.status !== "pending" || responseCapability.type === "not_resumable") continue;
    const item = items.get(id);
    if (item?.type === "user_input_request" && request.kind === "user_input") {
      requests.push({ id, kind: "question", prompt: item.title || "Question", questions: item.questions,
        dismissible: responseCapability.type === "message", ...(item.page && { page: item.page, ...(request.createdAt && { createdAt: iso(request.createdAt) }) }) });
    } else if (item?.type === "approval_request" && request.kind === item.requestKind &&
               responseCapability.type === "live") {
      const { prompt, reason, appName, pushHooks, fullAccessOverride, options } = item;
      const detail = [
        appName, reason, fullAccessOverride && "Full access check (" + fullAccessOverride + ")",
        pushHooks && "Branch " + pushHooks.branch, ...(pushHooks?.files ?? []),
        ...(pushHooks?.commands.map(({ name, command }) => name + " — " + command) ?? []),
      ].filter(Boolean).join("\n");
      requests.push({
        id, kind: "approval", prompt: prompt || item.title || item.requestKind, detail,
        supportsFeedback: responseCapability.supportsFeedback === true,
        options: options ?? [{ decision: "accept", label: "Allow once" }, { decision: "decline", label: "Decline" }],
      });
    }
  }
  return requests;
}

// Seszat's own cards for the person. No runtime request backs them, so each is answered by its turn item.
function pendingCards({ thread, visibleTurnItems, messages, runs }) {
  // An agent asks for a link or a move without waiting. Like Seszat, drop the card once the conversation moves on.
  function ignored({ startedAt, updatedAt }) {
    const later = date => Date.parse(iso(date)) > Date.parse(iso(startedAt ?? updatedAt));
    return messages.some(m => m.threadId === thread.id && m.role === "user" && m.createdBy === "user" && later(m.createdAt)) ||
      runs.some(r => r.threadId === thread.id && r.status === "completed" && later(r.requestedAt));
  }
  return visibleTurnItems.flatMap(({ item, sourceThreadId }) => {
    if (sourceThreadId !== thread.id || item.threadId !== thread.id) return [];
    const { id, type, label, reason, url, environmentId } = item;
    if (type === "secret_request" && item.secretStatus === "pending") {
      const site = url && secretRequestPageUrl(url);
      return [{ id, kind: "secret", prompt: label, reason, placeholder: item.placeholder, fields: item.fields,
        shared: item.delivery === "file", site: site ? { url: site.href, host: site.host } : undefined }];
    }
    if (type === "link_request" && item.linkStatus === "pending" && !ignored(item))
      return [{ id, kind: "link", prompt: url || label || item.hint || "", reason, url, environmentId, hint: item.hint,
        access: item.requestedAccess ?? "approval-required" }];
    if (type === "handoff_request" && item.handoffStatus === "pending" && !ignored(item))
      return [{ id, kind: "handoff", prompt: label || "", environmentId, projectId: item.projectId }];
    return [];
  });
}

const contextKinds = new Set(["selection", "memory", "tet", "archive"]);

function citation(hit) {
  const { source, environmentId, threadId, messageId, fileId } = hit?.ref ?? {};
  if (!["seszat", "tet", "chatgpt", "backup", "library"].includes(source) ||
      ![environmentId, threadId, messageId].every(value => typeof value === "string" && value)) return;
  const ref = { source, environmentId, threadId, messageId };
  if (typeof fileId === "string") ref.fileId = fileId;
  const { title, sourceLabel, author, createdAt } = hit;
  if (![title, sourceLabel, author, createdAt].every(value => typeof value === "string")) return;
  return { ref, ...wireRef(hit.fileRef), title, sourceLabel, author, createdAt, text: "", files: [] };
}

export function validPoint(point) {
  const { ref, x, y, width, height, offsetY } = point ?? {};
  return typeof ref?.fileId === "string" && [x, y, width, height, offsetY].every(Number.isSafeInteger) &&
    width > 0 && height > 0 && x >= 0 && y >= 0 && x <= width && y <= height && offsetY >= 0;
}

// Keep private wake inputs from older homes out of history and search.
export const eventPrefix = "tet-event:";

export function replySelection(value) {
  const { messageId, text } = value ?? {};
  if (typeof messageId === "string" && messageId.trim() && !messageId.includes("\0") &&
      typeof text === "string" && text.trim()) return { messageId, text };
}

function visibleContent({ role, text, context }) {
  if (context?.guest) return { text: context.guest.text };
  if (role !== "user" || !context) return { text };
  const quotes = [];
  const citations = [];
  let memory, point, reply, quoteSource, selected;
  // Remove only the links appended by contextMessage. Keep any links the person typed.
  for (const { kind, label, contextId, payload, citation: response } of context.records.toReversed()) {
    if (kind === "response") quotes.unshift(response.text);
    if (!contextKinds.has(kind)) continue;
    const link = "[" + label + "](t3-context://v1/" + kind + "/" + contextId + ")";
    if (text.endsWith("\n" + link)) text = text.slice(0, -link.length - 1);
    else if (text === link) text = "";
    else continue;
    if (kind === "selection") {
      if (label === "Reply") {
        reply = replySelection(payload);
        continue;
      }
      if (label === "Selected files" && Array.isArray(payload?.files)) {
        selected = payload.files.filter(file => [file?.name, file?.space, file?.revisionId].every(value => typeof value === "string"))
          .map(({ name, space, collection, itemId, revisionId, version, attached }) => ({ name, space, collection, itemId, revisionId, version, attached }));
        continue;
      }
      if (validPoint(payload?.point) && typeof payload.point.label === "string") {
        point = payload.point;
        continue;
      }
      if (typeof payload?.source === "string") quoteSource = payload.source;
      if (typeof payload?.text === "string" && payload.text) quotes.unshift(payload.text);
    }
    if (kind === "memory" && Array.isArray(payload?.citations)) {
      citations.unshift(...payload.citations.map(citation).filter(Boolean));
      if (typeof payload.answer === "string" && Array.isArray(payload.gaps)) {
        memory = { answer: payload.answer, gaps: payload.gaps.filter(gap => typeof gap === "string") };
      }
    }
  }
  return { text, quote: quotes.join("\n") || undefined, quoteSource, reply, point, memory, selected,
    citations: citations.length ? citations : undefined };
}

// On older hosts the answer can arrive before its question record, or on a
// separate history page. Never forward provider attachment paths in that window.
export function answerText(id, text) {
  if (!id?.startsWith("async-answer:")) return text;
  // The person said only what stands between the lines for the agent.
  return (pageReply(text) ?? text).replace(/^Attached (?:file|image) ("(?:[^"\\]|\\.)*"): ".*[/\\]attachments[/\\].*$/gm, "$1");
}

function viewMessage(message, environmentId, item, currentThreadId) {
  const { id, threadId, role, createdAt, context, attachments, streaming } = message;
  const ref = { source: "seszat", environmentId, threadId, messageId: id };
  // The same words can answer an ordinary question. Only Seszat's lines around them or the request tell.
  const handedBack = id.startsWith("async-answer:") && (pageReply(message.text) === pageBack ||
    id.startsWith("async-answer:page:") && message.text === pageBack);
  if (id.startsWith("async-answer:")) message = { ...message, text: answerText(id, message.text) };
  if (role === "system" && message.createdBy === "system" && message.creationSource === "sdk" &&
      message.applicationEvent?.agentId === "tet") {
    const { eventId } = message.applicationEvent;
    if (eventId.startsWith("reminder/")) {
      const due = Date.parse(eventId.split("/")[2]);
      return { id, ref, role: "system", author: "Reminder", eventId, text: message.text,
        reminder: { late: Date.parse(iso(createdAt)) - due >= 60_000 },
        createdAt: iso(createdAt), files: [], streaming: false };
    }
    if (eventId.startsWith("update/")) {
      const [, rawBuild, state, deviceId] = eventId.split("/");
      const build = /^\d+$/.test(rawBuild ?? "") ? Number(rawBuild) : null;
      return { id, ref, role: "system", author: "Update", eventId, text: message.text,
        update: { build, state: state || null, deviceId: deviceId || null },
        createdAt: iso(createdAt), files: [], streaming: false };
    }
    const author = eventId.startsWith("integration/") ? message.text.split(" · ")[0] : "Tet";
    return { id, ref, role: "assistant", author, text: message.text, eventId,
      createdAt: iso(createdAt), files: [], streaming: false, canReact: false };
  }
  const files = (attachments ?? []).map(({ id, fileId, name, mimeType, version, fileRef, delivery, fullSizeBytes }) => ({
    ...deliveryFields({ fileRef, delivery }), ...(fullSizeBytes && { fullSizeBytes }),
    id, fileId, name, mime: mimeType, version, ref: { ...ref, fileId: id },
  }));
  const agent = role === "user" && !context?.guest && !message.scheduledTaskId &&
    !!(message.senderThreadId || message.linkedSender || (message.createdBy === "agent" && message.creationSource === "mcp"));
  const sender = message.senderThreadId ? { environmentId, threadId: message.senderThreadId } : message.linkedSender;
  const agentRef = agent && sender?.threadId && sender.environmentId
    ? { source: "seszat", environmentId: sender.environmentId, threadId: sender.threadId } : undefined;
  const author = context?.guest?.name || (message.scheduledTaskId && "Scheduled task") ||
    (agent && (message.linkedSender?.title || "Agent")) || message.senderSubject ||
    (role === "system" || message.createdBy === "system" ? "Seszat" :
      role === "assistant" || message.createdBy === "agent" ? "Assistant" : "You");
  return { id, ref, role, author, ...(agent && { agent, agentRef }),
    ...(role === "user" && message.scheduledTaskId && { scheduled: true }), ...visibleContent(message),
    ...(role === "assistant" && message.applicationEvent?.agentId === "tet" && { eventId: message.applicationEvent.eventId }),
    createdAt: iso(createdAt), files, streaming, itemId: item?.id, reaction: item?.reaction,
    ...(handedBack && { handedBack }),
    ...(item?.freshContext && { freshContext: true }), ...(message.answers && { answers: message.answers }),
    canReact: item?.type === "assistant_message" && item.threadId === currentThreadId &&
      item.status === "completed" && !item.streaming && !streaming };
}

// Provider titles can contain commands, arguments or output.
const activities = new Map([
  ["subagent", "Subagent"], ["todo_list", "Task list"], ["proposed_plan", "Plan"],
  ["compaction", "Context compaction"], ["handoff", "Handoff"], ["fork", "Fork"],
  ["thread_created", "New thread"], ["secret_request", "Secret request"], ["link_request", "Link request"],
  ["handoff_request", "Move request"],
]);

const notices = new Map([
  ["command", "Background command"], ["monitor", "Monitor"], ["delegated_task", "Delegated task"],
  ["system", "System notification"], ["background_task", "Background task"],
]);

function fileSummary(files, total = files.length) {
  const rows = files.slice(0, 100).map(({ path, oldPath, operation, kind = operation, additions, deletions }) => ({
    path: path.slice(0, 512),
    oldPath: oldPath?.slice(0, 512),
    kind: kind?.slice(0, 24),
    additions, deletions,
  }));
  return { files: rows, total };
}

function activity(item, checkpoints) {
  const { status } = item;
  if (item.type === "notification") {
    return { label: notices.get(item.source?.kind) ?? "Notification", status: item.outcome };
  }
  if (item.type === "dynamic_tool") {
    const name = item.toolName?.replace(/^mcp__([\w-]+?)__/, "$1.").replace(" · ", ".");
    return { label: name?.slice(0, 160) || "Tool call", status };
  }
  if (item.type === "file_search" || item.type === "web_search") {
    const label = item.type === "file_search" ? "File search" : "Web search";
    return { label: item.results ? label + " · " + item.results.length : label, status };
  }
  if (item.type === "command_execution") return { label: commandDisplayText(item.input), status, exitCode: item.exitCode };
  if (item.type === "file_change") {
    const files = item.changes?.length ? item.changes : [{ path: item.fileName }];
    return { label: "File change", status, ...fileSummary(files), additions: item.additions, deletions: item.deletions };
  }
  if (item.type === "checkpoint") {
    const snapshot = item.filesOmitted ? checkpoints.get(item.checkpointId) : item;
    if (!snapshot || snapshot.threadId !== item.threadId) return;
    const total = snapshot.filesTotal?.count;
    if (!snapshot.files.length && !total) return;
    return { label: "Checkpoint", status, ...fileSummary(snapshot.files, total) };
  }
  const label = activities.get(item.type);
  if (label) return { label, status };
}

// A queued message targets one specific turn. Never use Send now to skip compaction.
function canPromote({ thread, providerThreads, providerSessions, providerTurns, turnItems }, run, prompt) {
  if (!run || run.status === "queued" || run.status === "waiting" || (prompt && isCompactionCommandMessage(prompt))) return false;
  const turn = latestProviderTurnForAttempt((providerTurns ?? []).filter(t => t.nodeId === run.rootNodeId), run.activeAttemptId);
  if (turn?.inputAccepted === false || turnItems.some(item =>
    (turn && item.providerTurnId === turn.id && item.type === "compaction" && item.status === "running") ||
    (item.runId === run.id && item.type === "run_interrupt_request" && item.status !== "cancelled"))) return false;
  const id = run.providerThreadId ?? thread.activeProviderThreadId;
  const provider = providerThreads?.find(p => p.id === id) ??
    providerThreads?.find(p => p.appThreadId === thread.id && p.providerSessionId != null);
  const session = provider?.providerSessionId != null ? providerSessions?.find(s => s.id === provider.providerSessionId) :
    providerSessions?.findLast(s => s.status !== "stopped" && s.status !== "error");
  const turns = session?.capabilities.turns;
  if (turns && !turns.supportsActiveSteering && !(turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)) return false;
  // Seszat can hold the steer until a starting provider attaches.
  if (run.status === "preparing" || run.status === "starting") return true;
  return !!turns && turn?.status === "running";
}

export function ownQueuedMessage(run, message, subject) {
  return run && !run.startedAt && !run.workStartedAt && ownPrompt(run, message, subject);
}

// Seszat stores what the computer's owner wrote without a sender.
function ownPrompt(run, message, subject) {
  return !run.delegatedTaskId &&
    message && message.id === run.userMessageId && message.threadId === run.threadId &&
    (message.runId == null || message.runId === run.id) &&
    message.role === "user" && message.createdBy === "user" && (message.senderSubject ?? null) === (subject ?? null) &&
    !message.context?.guest && !message.scheduledTaskId && !message.notification && !message.delegatedCompletion &&
    !message.senderThreadId && !message.linkedSender && !message.workflowScript;
}

// The provider protocol appends local file paths to answers. The transcript
// already has those files by ID, including on asynchronous replies.
function questionReply(item) {
  const { answers, attachmentsByQuestionId = {} } = item.questionAnswer;
  const attachments = Object.values(attachmentsByQuestionId).flat();
  const answered = (id, label = value => value) => {
    const files = attachmentsByQuestionId[id] ?? [];
    const lines = [answers[id]].flat().filter(value => typeof value === "string").map(label).join("\n").split("\n");
    for (const file of files.toReversed()) {
      const line = lines.at(-1);
      if (line?.startsWith("Attached " + file.type + " " + JSON.stringify(file.name) + ': "') &&
          line.includes(file.id) && /[/\\]attachments[/\\]/.test(line)) lines.pop();
    }
    return lines.join("\n").trimEnd();
  };
  const text = item.questions.map(({ id, question }) => [question, answered(id)].filter(Boolean).join("\n")).join("\n\n");
  return { text, attachments, answers: item.questions.map(({ id, question, options }) => ({ question,
    // A choice is submitted as its value. The person picked its label.
    answer: answered(id, value => options?.find(option => option.value === value)?.label ?? value),
    ...((item.page || pageLost({ id: item.questionAnswer.requestId, questions: item.questions })) && answered(id) === pageBack && { handedBack: true }),
    ...(attachmentsByQuestionId[id]?.length && { fileIds: attachmentsByQuestionId[id].map(file => file.id) }) })) };
}

// Adapted from T3 Code, client-runtime/state/threadWorkflows.ts (MIT, see seszat/T3-LICENSE).
export function forkableRuns({ thread, runs, providerThreads, providerSessions, visibleTurnItems }) {
  const result = new Map();
  const completed = new Map(runs.filter(run => run.threadId === thread.id && run.status === "completed")
    .map(run => [run.id, run]));
  const sessions = new Map(providerSessions?.map(session => [session.id, session.capabilities]));
  const providers = new Map(providerThreads?.map(provider => [provider.id, sessions.get(provider.providerSessionId)]));
  for (const { item, sourceThreadId, visibility } of visibleTurnItems) {
    if (item.type !== "assistant_message" || item.status !== "completed" || item.streaming ||
        item.phase === "commentary" || item.delivery === "async" || sourceThreadId !== thread.id ||
        item.threadId !== thread.id || visibility !== "local") continue;
    const run = completed.get(item.runId);
    if (!run) continue;
    const caps = providers.get(run.providerThreadId);
    if (thread.activeRunId && !caps?.threads.canForkWhileSourceRunning) continue;
    if (caps && !caps.context.supportsFullThreadHandoff &&
        !(caps.threads.canForkThread && caps.threads.canForkFromTurn && caps.identity.nativeThreadIds === "strong")) continue;
    result.set(run.id, item.messageId);
  }
  return result;
}

// The engine's own text stays the message's text. This says what failed in a form every client can word itself.
function failureOf({ runId, failure }) {
  const { class: cause, code, resetAt } = failure;
  return { ...(runId && { runId }), cause, ...(code && { code }), ...(resetAt && { resetAt: iso(resetAt) }) };
}

// A rewind keeps the last surviving turn before the prompt. Ordinals can have
// gaps after a cancellation or an earlier rewind. Repository snapshots alone
// are never conversation boundaries.
export function rewindTargets(projection, subject) {
  const { thread, runs, messages, providerThreads, providerSessions, checkpoints, checkpointScopes } = projection;
  const targets = new Map();
  const provider = providerThreads?.find(p => p.id === thread.activeProviderThreadId);
  if (!provider?.providerSessionId || thread.activeRunId || thread.archivedAt || thread.deletedAt ||
      runs.some(r => r.threadId === thread.id && activeRunStatuses.has(r.status))) return targets;
  const caps = providerSessions?.find(s => s.id === provider.providerSessionId)?.capabilities;
  if (!caps?.threads.canRollbackThread || !caps.checkpointing.providerRollbackReturnsSnapshot ||
      !(caps.checkpointing.providerCanRollbackConversation || caps.context.canConsumeHandoffSummaries)) return targets;
  const roots = new Set(checkpointScopes?.filter(s => s.threadId === thread.id && s.kind === "root_run").map(s => s.id));
  const boundaries = new Map();
  for (const cp of checkpoints ?? []) {
    if (roots.has(cp.scopeId) && cp.status !== "stale" && (cp.appRunOrdinal || cp.ordinalWithinScope === 0))
      boundaries.set(cp.appRunOrdinal ?? 0, cp);
  }
  const own = new Map(messages.filter(m => m.threadId === thread.id).map(m => [m.id, m]));
  const attempts = new Set(projection.providerTurns?.filter(t => t.providerThreadId === provider.id && t.runAttemptId)
    .map(t => t.runAttemptId));
  const kept = runs.filter(r => r.threadId === thread.id && r.status !== "rolled_back" &&
    (r.status !== "cancelled" || r.startedAt));
  let previous;
  for (const run of kept) {
    const cp = boundaries.get(previous?.ordinal ?? 0);
    if (cp && run.providerThreadId === provider.id && (!previous || attempts.has(previous.activeAttemptId)) &&
        ownPrompt(run, own.get(run.userMessageId), subject)) {
      targets.set(run.userMessageId, { runId: run.id, latestRunId: kept.at(-1).id, checkpointId: cp.id,
        scopeId: cp.scopeId, files: !!thread.worktreePath && cp.status === "ready" && !cp.conversationOnly });
    }
    previous = run;
  }
  return targets;
}

// Sent into a running turn, but the agent has not read it yet. A provider that reports no reads never leaves one pending.
// Once the thread went on without it, the message is only history.
function waitsForAgent(item, runs, latest) {
  if (item.type !== "user_message" || item.status !== "pending" || item.createdBy === "agent" ||
      (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer")) return false;
  const run = runs.find(r => r.id === item.runId);
  return run?.status !== "rolled_back" && !(run?.ordinal < latest?.ordinal);
}

function runActivity({ thread, turnItems }, run) {
  if (thread.applicationAgent?.agentId === "tet" && run?.status === "running") {
    const item = turnItems.findLast(item => item.threadId === thread.id && item.runId === run.id &&
      item.status === "running" && (item.type === "web_search" || item.type === "dynamic_tool"));
    if (item?.type === "web_search") return "web_search";
    if (item?.toolName === "ask_memory") return "ask_memory";
    if (item?.toolName === "start_matter") return "start_work";
    if (item?.type === "dynamic_tool") return "checking";
    return "replying";
  }
  return run?.resourceWaitReason ?? run?.status;
}

function fromOthers(row, message, subject) {
  return row.agent || !!message?.context?.guest ||
    (!row.scheduled && !!message?.senderSubject && message.senderSubject !== subject);
}

// A matching filename, an earlier turn or a pending upload is not a receipt.
export function withoutPublishedLinks(text, paths, key = path => path) {
  if (!paths?.size || !text) return text;
  // Consume code before looking for links. An unclosed fence extends to the end of the reply.
  const block = /^ {0,3}(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\k<fence>[~`]*[ \t]*$|(?![\s\S]))|^(?: {4}|\t).*/;
  const inline = /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/;
  const link = /(?<!!|\\)\[(?<label>[^\[\]\n]+)\]\((?<path>\/[^()\n]+)\)/;
  const tokens = new RegExp([block, inline, link].map(pattern => pattern.source).join("|"), "gm");
  return text.replace(tokens, (token, ...args) => {
    const { label, path } = args.at(-1);
    return path && paths.has(key(path)) ? label : token;
  });
}

export function transcript(projection, environmentId, subject) {
  const { thread, runs } = projection;
  const tet = thread.applicationAgent?.agentId === "tet";
  const byId = new Map(projection.messages.filter(message => message.threadId === thread.id)
    .map(message => [message.id, message]));
  const timeline = [];
  const latest = runs.findLast(r => r.threadId === thread.id && r.status !== "rolled_back" && r.status !== "queued" &&
    (r.status !== "cancelled" || r.startedAt));
  const folds = turnFolds(projection, byId, latest);
  const attempts = supersededWork(projection);
  const forks = forkableRuns(projection);
  const checkpoints = new Map(projection.checkpoints?.map(checkpoint => [checkpoint.id, checkpoint]));
  const activeRuns = new Set(runs.filter(r => activeRunStatuses.has(r.status)).map(r => r.id));
  const interim = new Set();
  const documents = new Map();
  const publishedPaths = new Map();
  const seen = new Set();
  const replies = new Set();
  const answers = new Map();
  for (const { item, sourceThreadId } of projection.visibleTurnItems) {
    if (item.type === "user_message" && item.messageId.startsWith("async-answer:")) {
      replies.add(JSON.stringify([sourceThreadId, item.messageId]));
    } else if (item.type === "user_input_request" && item.questionAnswer) {
      const id = "async-answer:" + item.questionAnswer.requestId;
      answers.set(JSON.stringify([sourceThreadId, id]), questionReply(item));
    }
  }
  // Not only the visible rows: work the agent did meanwhile can push an unread message out of the loaded history.
  const waiting = projection.turnItems.filter(item => item.threadId === thread.id && waitsForAgent(item, runs, latest)).map(item => {
    const row = viewMessage({ ...item, ...byId.get(item.messageId), id: item.messageId, role: "user", createdAt: item.startedAt }, environmentId, item, thread.id);
    seen.add(item.messageId);
    return Object.assign(row, { waitsForAgent: true });
  });
  for (const row of projection.visibleTurnItems) {
    const { item, sourceThreadId, sourceItemId } = row;
    if (isMessage(item)) {
      const message = sourceThreadId === thread.id ? byId.get(item.messageId) : undefined;
      if (sourceThreadId === thread.id) {
        if (seen.has(item.messageId)) continue;
        seen.add(item.messageId);
      }
      const reply = answers.get(JSON.stringify([sourceThreadId, item.messageId]));
      const attachments = reply?.attachments.length ? reply.attachments :
        message?.attachments.length ? message.attachments : item.attachments;
      const text = reply?.attachments.length ? reply.text : message?.text ?? item.text;
      const streaming = message?.streaming ?? item.streaming;
      if (item.type === "assistant_message" && !streaming && !text.trim() && !attachments?.length) continue;
      const visible = viewMessage({
        ...item, ...message, id: item.messageId, threadId: sourceThreadId,
        role: item.type === "user_message" ? "user" : "assistant",
        text, attachments, streaming, answers: reply?.answers, createdAt: message?.createdAt ?? item.startedAt ?? item.updatedAt,
      }, environmentId, item, thread.id);
      if (item.type === "assistant_message" && !streaming && item.runId)
        visible.text = withoutPublishedLinks(visible.text, publishedPaths.get(JSON.stringify([sourceThreadId, item.runId])));
      if (!attachments?.length && !streaming) {
        if (folds.has(item)) visible.fold = folds.get(item);
        if (attempts.has(item)) visible.attempt = attempts.get(item);
      }
      // Until the turn ends, only a marked answer is known not to become part of its work.
      if (activeRuns.has(item.runId) && item.delivery !== "async" && !["final_answer", "partial_answer"].includes(item.phase))
        interim.add(visible);
      if (item.runId && forks.get(item.runId) === item.messageId) visible.forkRunId = item.runId;
      timeline.push(visible);
      continue;
    }
    // Only the SDK's user-visible preview in this thread. Never fetch omitted
    // text, or import previews from inherited turns and delegated threads.
    const preview = item.type === "reasoning" && row.visibility === "local" &&
      sourceThreadId === thread.id && item.threadId === thread.id &&
      item.text?.slice(0, 2048).trim();
    const step = preview ? { label: preview, status: item.status } : activity(item, checkpoints);
    if (step) {
      step.id = stepId(row);
      step.type = item.type;
      if (item.type === "file_change" && sourceThreadId === thread.id) step.runId = item.runId;
      step.expandable = expandable(row, thread.id);
      timeline.push({ step, fold: folds.get(item), attempt: attempts.get(item), runId: item.runId, sourceThreadId,
        createdAt: iso(item.startedAt ?? item.updatedAt) });
    }
    const guidance = sourceThreadId === thread.id && item.threadId === thread.id && guidanceWrite(item);
    let result = guidance ? { role: "assistant", text: "" } : publication(item, sourceThreadId, documents);
    if (item.type === "system_notice" || item.type === "run_interrupt_result")
      result = { role: "system", text: item.message };
    if (item.type === "error") result = { role: "system", text: item.failure.message };
    // The card is gone once answered, so a link or move that then failed has to say so itself.
    if ((item.type === "link_request" && item.linkStatus === "failed") || item.type === "handoff_request")
      result = item.failure && { role: "system", text: item.failure };
    if (item.type === "user_input_request" && item.questionAnswer) {
      const { requestId } = item.questionAnswer;
      // An async reply can start a later run. Keep its message position, ID and files.
      const id = "async-answer:" + requestId;
      if (byId.get(id)?.threadId === sourceThreadId || replies.has(JSON.stringify([sourceThreadId, id]))) continue;
      result = { role: "user", ...answers.get(JSON.stringify([sourceThreadId, id])) };
    }
    if (result) {
      const message = viewMessage({ ...result, id: sourceItemId, threadId: sourceThreadId,
        createdAt: item.completedAt ?? item.startedAt ?? item.updatedAt }, environmentId);
      // A synchronous answer has an item ID for navigation, but the home tracks its request ID.
      if (item.type === "user_input_request" && item.questionAnswer)
        message.answerMessageId = "async-answer:" + item.questionAnswer.requestId;
      if (item.type === "error" && tet) message.error = failureOf(item);
      if (guidance) message.guidance = guidance;
      if (result.publishedHeight) message.files[0].publishedHeight = result.publishedHeight;
      if (item.runId && message.files[0]?.delivery?.state === "confirmed" && result.role === "assistant") {
        const output = resultOf(item.output);
        const source = result.publishedHeight ? output?.htmlRender : output?.publishedFile;
        if (typeof source?.sourcePath === "string" && source.sourcePath.startsWith("/")) {
          const key = JSON.stringify([sourceThreadId, item.runId]);
          if (!publishedPaths.has(key)) publishedPaths.set(key, new Set());
          publishedPaths.get(key).add(source.sourcePath);
        }
      }
      timeline.push(message);
    }
  }

  // Some records (including system messages and a fresh stream event) have no turn item.
  // The SDK hides queued turn items, including steers that fell back to the queue.
  // Keep queued messages available for editing. A cancellation can still be
  // in the live stream after snapshots have dropped the message and its files.
  const pending = new Map(runs.filter(r => (r.status === "queued" || r.status === "cancelled") &&
    ownQueuedMessage(r, byId.get(r.userMessageId), subject)).map(r => [r.userMessageId, r]));
  const run = runs.findLast(r => r.threadId === thread.id && activeRunStatuses.has(r.status) && r.status !== "queued") ??
    // Nothing starts a held message until the person sends it or writes again.
    runs.find(r => r.threadId === thread.id && r.status === "queued" && !r.queueHeld);
  const promote = !tet && pending.size && canPromote(projection, run, byId.get(run?.userMessageId));
  const itemized = new Set(projection.turnItems.filter(isMessage).map(item => item.messageId));
  // A message sent into a running turn arrives just before the item that says whether it waits.
  const arriving = message => message.role === "user" && activeRuns.has(message.runId) &&
    !runs.some(r => r.userMessageId === message.id) &&
    !projection.turnItems.some(item => item.startedAt && Date.parse(iso(item.startedAt)) > Date.parse(iso(message.createdAt)));
  for (const message of byId.values()) {
    if (seen.has(message.id) || (itemized.has(message.id) && !pending.has(message.id)) || arriving(message)) continue;
    // Seszat replaces wake prompts with notifications. A queued agent message
    // can also be cancelled without ever reaching the visible conversation.
    if (message.notification || message.delegatedCompletion?.parentRunId != null ||
        (message.role === "user" && message.createdBy === "agent" && message.senderThreadId)) continue;
    const reply = answers.get(JSON.stringify([thread.id, message.id]));
    const row = viewMessage(reply?.attachments.length ? { ...message, ...reply } : { ...message, answers: reply?.answers }, environmentId);
    // Work timestamps can overlap several messages. Keep the original message order.
    let index = timeline.findLastIndex(other => !other.step && other.createdAt <= row.createdAt) + 1;
    while (timeline[index]?.step && timeline[index].createdAt <= row.createdAt) index++;
    timeline.splice(index, 0, row);
  }

  // Keep work out of message history. Anchor consecutive steps to the next
  // visible message, including inline results and inherited messages.
  const messages = [];
  const failed = new Set(runs.filter(r => r.threadId === thread.id && r.status === "failed").map(r => r.userMessageId));
  const workLog = [];
  let groups = [];
  let previous;
  for (const row of timeline) {
    if (row.step) {
      let group = groups.at(-1);
      if (!group || row.fold !== group.fold || row.attempt !== group.attempt ||
          previous.runId !== row.runId || previous.sourceThreadId !== row.sourceThreadId) {
        group = { id: row.step.id, entries: [], ...(row.fold && { fold: row.fold }),
          ...(row.attempt && { attempt: row.attempt }), ...(row.sourceThreadId === thread.id && { runId: row.runId }) };
        groups.push(group);
        workLog.push(group);
      }
      group.entries.push(row.step);
      previous = row;
    } else {
      if (row.role === "user" && row.id.startsWith(eventPrefix)) continue;
      const queued = row.ref.threadId === thread.id && pending.get(row.id);
      if (queued?.status === "cancelled") continue;
      for (const group of groups) group.before = row.ref;
      groups = [];
      if (row.role === "user" && !row.agent && row.ref.threadId === thread.id && failed.has(row.id)) row.failed = true;
      if (queued) {
        row.queuedRunId = queued.id;
        if (queued.queueHeld) row.held = true;
        if (promote && !queued.freshContext && queued.outputSchema === undefined) row.promoteToRunId = run.id;
      } else if (row.ref.threadId === thread.id && !row.streaming && !row.fold && !row.attempt &&
          (row.role === "assistant" ? !interim.has(row) : row.role === "user" && fromOthers(row, byId.get(row.id), subject)))
        row.incoming = true;
      messages.push(row);
    }
  }

  if (documents.size) for (const message of messages) {
    for (const file of message.files ?? []) {
      if (!file.version || !file.fileId) continue;
      const doc = documents.get(message.ref.threadId + ":" + file.fileId);
      if (doc) file.latestAttachmentId = doc.versions.get(doc.latest);
    }
  }

  // Only Tet's last turn can be tried again, with the person's own message. An answer belongs to its closed question.
  if (tet && !run && latest?.status === "failed") {
    const failure = messages.findLast(m => m.error?.runId === latest.id);
    const sent = messages.find(m => m.id === latest.userMessageId && m.failed && !m.answers && !m.id.startsWith("async-answer:"));
    if (failure && sent) failure.error.retryMessageId = sent.id;
  }
  if (!run && latest && ["completed", "interrupted", "failed", "cancelled"].includes(latest.status) &&
      ownPrompt(latest, byId.get(latest.userMessageId), subject)) {
    const prompt = messages.findLast(m => m.role === "user" && m.ref.threadId === thread.id);
    if (prompt?.id === latest.userMessageId) prompt.retryRunId = latest.id;
  }
  if (!run && projection.checkpoints?.length) {
    const targets = rewindTargets(projection, subject);
    for (const message of messages) {
      const target = message.ref.threadId === thread.id && targets.get(message.id);
      if (target) message.rewind = target;
    }
  }
  // They get their place among the messages and steps once the agent reads them.
  messages.push(...waiting.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
  // Work an ended turn left running. Stop reaches it, so the composer keeps offering it.
  const background = run ? undefined : projection.providerThreads?.filter(provider => provider.appThreadId === thread.id)
    .flatMap(provider => provider.pendingBackgroundTasks ?? []);
  const archived = thread.archivedAt != null;
  const start = run?.workStartedAt ?? run?.startedAt;
  const providerNative = !!thread.lineage && isProviderNativeSubagentThread(thread);
  const readOnly = providerNative || (thread.projectId != null && thread.workspaceRoot == null) || thread.deletedAt != null ||
    thread.handoff?.state === "departing" || thread.handoff?.state === "departed";
  return {
    messages, workLog, requests: [...pendingRequests(projection), ...pendingCards(projection)], running: Boolean(run),
    backgroundWork: background?.length ? { description: background.find(task => task.kind !== "command" && task.description)?.description } : undefined,
    latestRun: latest && { id: latest.id, status: latest.status },
    activeTurn: run && { id: run.id, messageId: run.userMessageId, startedAt: start && iso(start) },
    steerRunId: run?.status === "running" || run?.status === "waiting" ? run.id : undefined,
    workspace: { root: thread.workspaceRoot, branch: thread.branch, runtimeMode: thread.runtimeMode,
      plan: projection.visibleTurnItems.findLast(row => row.sourceThreadId === thread.id && row.item.type === "todo_list")?.item.steps },
    activity: runActivity(projection, run), model: thread.modelSelection.model,
    activeModel: run?.modelSelection,
    modelSelection: thread.modelSelection, modelLocked: thread.lineage?.relationshipToParent === "subagent",
    providerNative,
    title: thread.title, projectId: thread.projectId, archived, readOnly,
    files: [...new Set(documents.values())].map(({ threadId, title, fileId, versions }) => ({
      threadId, title, fileId,
      versions: [...versions].sort(([a], [b]) => a - b).map(([, id]) => id),
    })),
  };
}

// Resolve only transcript rows with omitted message or attachment data. Most tools also
// have outputOmitted set, but their raw output does not belong in the conversation.
export async function expandTranscript(client, projection, select = () => true, cache) {
  const local = new Map(projection.messages.map(message => [message.id, message]));
  const replacements = new Map();
  const rows = projection.visibleTurnItems.slice();
  const missing = [];
  for (const [index, row] of rows.entries()) {
    const { item, sourceThreadId, sourceItemId } = row;
    const tool = visibleTool(item);
    const omitted = isMessage(item) && item.textOmitted;
    const result = tool && resultOf(item.output);
    const needsOutput = tool && tool !== "execute" && item.outputOmitted && !result &&
      (tool !== "edit_guidance" || sourceThreadId === projection.thread.id && projection.thread.applicationAgent?.agentId !== "tet");
    const needsRevision = result?.htmlRender && !result.htmlRender.fileId && item.input?.truncated;
    if (!select(row) || !(omitted || needsOutput || needsRevision)) continue;
    const message = omitted && sourceThreadId === projection.thread.id && local.get(item.messageId);
    const key = cache && !message && item.status === "completed" && !item.streaming &&
      JSON.stringify([sourceThreadId, sourceItemId, item.id, item.updatedAt, item.status]);
    function replace(detail) {
      if (!detail || detail.threadId !== sourceThreadId || detail.id !== sourceItemId ||
          detail.type !== item.type || detail.messageId !== item.messageId ||
          detail.toolName !== item.toolName || detail.textOmitted)
        throw new Error("This part of the thread is unavailable.");
      const expanded = tool && result ? { ...detail, output: item.output } : detail;
      rows[index] = { ...row, item: expanded };
      if (sourceThreadId === projection.thread.id) replacements.set(item.id, expanded);
    }
    if (message) replace({ ...item, text: message.text, textOmitted: undefined });
    else if (key && cache.has(key)) replace(cache.get(key));
    else missing.push(async () => {
      const { item: detail } = await client.threads.getTurnItem(sourceThreadId, sourceItemId);
      replace(detail);
      if (key && detail.status === "completed" && !detail.streaming) cache.set(key, detail);
    });
  }
  if (missing.length) await parallel(missing, 6, fetch => fetch());
  if (rows.every((row, i) => row === projection.visibleTurnItems[i])) return projection;
  return { ...projection, visibleTurnItems: rows,
    turnItems: projection.turnItems.map(item => replacements.get(item.id) ?? item) };
}

function origin({ client, url }) {
  const base = new URL(url);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== "/" || base.origin !== new URL(client.httpBaseUrl).origin)
    throw new Error("Invalid attachment host.");
  return base.origin;
}

// A dynamic tool's output can contain an arbitrary ID. Seszat stores rendered
// pages under the source thread's normalized segment followed by a UUID.
export function belongsToThread(id, threadId, html = true) {
  if (html && !id.endsWith("-html")) return false;
  const segment = threadId.toLowerCase().replace(/[^a-z0-9_]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "").slice(0, 80).replace(/[-_]+$/, "");
  const match = /^(.+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:-[a-z0-9]{1,10})?$/i.exec(id);
  return match?.[1] === (segment === "pending" ? "_pending" : segment);
}

export async function findFile(client, ref) {
  const { threadId, messageId, fileId, environmentId } = ref;
  const snapshot = await client.threads.getSnapshot(threadId, { bounded: true });
  let { projection, historyCursor } = snapshot;
  if (projection.thread.id !== threadId || projection.thread.deletedAt != null) return;
  const visited = new Set();
  for (;;) {
    const expanded = await expandTranscript(client, projection, row =>
      row.sourceThreadId === threadId && row.sourceItemId === messageId &&
      visibleTool(row.item) && !resultOf(row.item.output));
    const message = transcript(expanded, environmentId).messages.find(message =>
      message.id === messageId && message.ref.threadId === threadId);
    if (message) return message.files.find(file => fileId === undefined
      ? file.publishedHeight && belongsToThread(file.id, threadId) : file.id === fileId);
    if (!historyCursor || visited.has(historyCursor)) return;
    visited.add(historyCursor);
    const page = await client.threads.getHistoryPage(threadId, { cursor: historyCursor, throughEntryId: messageId });
    // A targeted jump can land directly on an old attachment. Check that page
    // for the exact message and source, without following a disconnected cursor.
    projection = { ...projection, messages: page.messages ?? [], visibleTurnItems: page.items,
      turnItems: page.items.map(row => row.item) };
    historyCursor = !page.detached && page.hasMoreHistory ? page.nextCursor : null;
  }
}

// Streams one signed file. Over Connect the bytes use the binary lane and the direct path when there is one.
export async function readAsset(host, relativeUrl, { write, signal, allowMissing = false } = {}) {
  if (!/^\/api\/assets\/[\w-]+\.[\w-]+\/[^/?#]+$/.test(relativeUrl)) throw new Error();
  const response = await host.fetch(origin(host) + relativeUrl, {
    redirect: "error", credentials: "omit", signal: deadline(signal),
  });
  if (allowMissing && (response.status === 404 || response.status === 410)) {
    await response.body?.cancel();
    return null;
  }
  if (response.status !== 200 || !response.body) throw new Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) throw new Error();
    if (write) await write(chunk);
    else chunks.push(chunk);
  }
  return write ? { size } : { base64: Buffer.concat(chunks).toString("base64") };
}

// `known` is the file's entry when the caller has already read the thread's transcript.
export async function readAttachment(host, ref, { write, signal, version, allowMissing = false, known } = {}) {
  try {
    const { client } = host;
    if (ref.source !== "seszat" || !validId(ref.fileId) || !ref.messageId ||
        typeof ref.threadId !== "string" || !ref.threadId || /^\.{1,2}$|[\\/?#\p{Cc}]/u.test(ref.threadId) ||
        (await client.getDescriptor()).environmentId !== ref.environmentId ||
        !sessionGrantsScope(await client.getSessionState(), AuthOrchestrationReadScope))
      throw new Error();
    const file = known ?? await findFile(client, ref);
    if (!file || (file.version && !belongsToThread(file.id, ref.threadId, !!file.publishedHeight)) ||
        (version !== undefined && (!file.publishedHeight || file.version !== version))) throw new Error();
    const { relativeUrl } = await client.rpc(WS_METHODS.assetsCreateUrl, {
      resource: { _tag: "attachment", attachmentId: file.id },
    });
    const asset = /^\/api\/assets\/[\w-]+\.[\w-]+\/([\w-]+)\.[a-z0-9]+$/i.exec(relativeUrl);
    if (asset?.[1] !== file.id) throw new Error();
    const data = await readAsset(host, relativeUrl, { write, signal, allowMissing });
    if (!data) return null;
    if (!sessionGrantsScope(await client.getSessionState(), AuthOrchestrationReadScope)) throw new Error();
    return { id: file.id, name: file.name, mime: file.mime, ...wireRef(file.fileRef),
      ...(file.publishedHeight && { fileId: file.fileId, version: file.version, latestAttachmentId: file.latestAttachmentId }), ...data };
  } catch {
    // Signed URLs and server diagnostics must stay out of the view.
    throw new Error("Attachment unavailable or larger than 50 MiB.");
  }
}

function deadline(signal) {
  const timeout = AbortSignal.timeout(60000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Reject nonzero padding bits as well as stray padding and non-alphabet characters.
export function canonicalBase64(value) {
  if (value.length % 4) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (padding === 2 && !/[AQgw]/.test(value.at(-3))) return false;
  if (padding === 1 && !/[AEIMQUYcgkosw048]/.test(value.at(-2))) return false;
  return !/[^A-Za-z0-9+/]/.test(value.slice(0, value.length - padding));
}

export async function outgoing(files = [], host, signal) {
  if (!files.length) return [];
  const uploads = files.map(({ name, mime, base64, stream, size }) => {
    const binary = stream instanceof ReadableStream;
    if ((!binary && typeof base64 !== "string") || typeof name !== "string" || typeof mime !== "string")
      throw new Error("Invalid attachment.");
    const mimeType = mime.toLowerCase() || "application/octet-stream";
    const type = isProviderSendTurnSupportedImageMimeType(mimeType) ? "image" : "file";
    const sizeBytes = binary ? size : Buffer.byteLength(base64, "base64");
    const input = { name, mimeType, type, sizeBytes };
    if (!validUpload(input) || /[\\/\p{Cc}]/u.test(name) ||
        (!binary && !canonicalBase64(base64)))
      throw new Error("Invalid attachment. Use a file up to 50 MiB or an image up to 10 MiB.");
    return input;
  });
  const error = getProviderAttachmentLimitError(uploads);
  if (error) throw new Error(error);
  if (!host) throw new Error("Connect to a computer before uploading attachments.");
  const base = origin(host);
  const resolving = files.some(file => file.fileRef?.delivery === "confirmed" || file.reuse || file.forwarded);
  const config = resolving && (host.config ?? await host.client.getConfig?.());
  const attachments = [];
  try {
    // Binary files share an ordered channel. Start each timeout only when its bytes can arrive.
    const limit = files.some(file => file.stream instanceof ReadableStream) ? 1 : 4;
    await parallel(uploads, limit, async (input, index) => {
      signal?.throwIfAborted();
      const { attachmentId, relativeUrl } = await host.client.rpc(WS_METHODS.attachmentsCreateUploadUrl, input, signal);
      if (!validId(attachmentId) || !attachmentId.startsWith("pending-") ||
          !/^\/api\/attachments\/upload\/[\w-]+\.[\w-]+$/.test(relativeUrl))
        throw new Error();
      const { stream, base64 } = files[index];
      const response = await host.fetch(base + relativeUrl, {
        method: "POST", body: stream instanceof ReadableStream ? stream : Buffer.from(base64, "base64"), duplex: "half",
        redirect: "error", credentials: "omit", signal: deadline(signal),
      });
      if (response.status !== 204) throw new Error();
      const { fileRef, reuse } = files[index];
      const selected = fileRef?.delivery === "confirmed" ? fileRef : reuse;
      attachments[index] = { ...input, id: attachmentId };
      if (config?.environment?.capabilities?.fileDeliveryVersion !== 1) return;
      if (selected) {
        const { itemId, revisionId } = selected;
        if (typeof itemId !== "string" || typeof revisionId !== "string") throw new Error();
        attachments[index].reuse = { itemId, revisionId };
      } else if (files[index].forwarded === true) {
        // Tet's input is already being kept by its original conversation.
        attachments[index].forwarded = true;
      }
    });
  } catch {
    throw new Error("Could not upload the attachment. Check your connection and try again.");
  }
  return attachments;
}

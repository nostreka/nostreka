// SPDX-License-Identifier: MPL-2.0
import { AuthOrchestrationOperateScope, managedRuntimeModeDenial, sessionGrantsScope, WS_METHODS } from "@seszat/contracts";
import { controls, fail } from "../shared/seszat.mjs";
import { expandTranscript, pendingRequests, transcript } from "./transcript.mjs";
import { sensitive } from "./work-detail.mjs";

const modes = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const text = value => value && !sensitive(value) ? value : undefined;
const childOf = (thread, parent) => thread.lineage?.relationshipToParent === "subagent" &&
  thread.lineage.parentThreadId === parent && !thread.deletedAt && !thread.lineage.sideChat && !thread.lineage.workflowStep;

// Project at the host before encryption and again when reading a peer's response.
export function loadSample(resources) {
  const { sampledAt, cpuUtilization, availableMemoryBytes, totalMemoryBytes } = resources ?? {};
  if (!Number.isSafeInteger(sampledAt) || sampledAt <= 0 || !Number.isFinite(new Date(sampledAt).getTime()) ||
      (cpuUtilization !== null && (!Number.isFinite(cpuUtilization) || cpuUtilization < 0 || cpuUtilization > 1)) ||
      !Number.isSafeInteger(totalMemoryBytes) || totalMemoryBytes <= 0 ||
      !Number.isSafeInteger(availableMemoryBytes) || availableMemoryBytes < 0 || availableMemoryBytes > totalMemoryBytes) return null;
  return { sampledAt, cpuUtilization, availableMemoryBytes, totalMemoryBytes };
}

export async function readHostLoad(client, signal) {
  signal.throwIfAborted();
  const resources = await client.rpc(WS_METHODS.serverGetHostResources, {}, signal).catch(() => null);
  signal.throwIfAborted();
  return loadSample(resources);
}

export function modelLabel(config, selection) {
  if (!selection) return;
  const provider = config.providers.find(p => p.instanceId === selection.instanceId);
  const entry = provider?.models.find(m => m.slug === selection.model);
  const effort = entry && controls(entry).find(c => c.reasoning);
  const value = effort && (selection.options?.find(o => o.id === effort.id)?.value ?? effort.value);
  return [entry?.shortName || entry?.name || selection.model,
    effort?.options.find(o => o.id === value)?.label].filter(Boolean).join(" · ");
}

export async function allowedModes(host, thread, signal) {
  const { config, client } = host;
  const instanceId = thread.modelSelection.instanceId;
  const provider = config.providers.find(p => p.instanceId === instanceId);
  if (!provider?.enabled || !provider.installed || provider.availability === "unavailable" ||
      !sessionGrantsScope(await client.getSessionState(), AuthOrchestrationOperateScope)) return [];
  const cwd = thread.workspaceRoot;
  const { limits } = cwd ? await client.rpc(WS_METHODS.serverGetProviderRuntimeModeLimits,
    { instanceId, cwd }, signal) : { limits: [] };
  return modes.filter(mode => (!provider.supportedRuntimeModes || provider.supportedRuntimeModes.includes(mode)) &&
    !managedRuntimeModeDenial(config.managedPolicy, mode) && !limits.some(limit => limit.mode === mode));
}

// A task ID or provider-supplied child ID alone never grants access to another conversation.
async function childProjection(host, parent, childId) {
  const { projection } = await host.client.threads.getSnapshot(childId, { bounded: true });
  if (projection.thread.id !== childId || !childOf(projection.thread, parent))
    fail(404, "Subagent conversation unavailable.");
  return projection;
}

export async function childRequests(host, parent, childId) {
  const { threads } = await host.client.threads.getFamily(parent);
  if (!threads.some(row => row.id === childId && childOf(row, parent))) fail(404, "Subagent unavailable.");
  const projection = await childProjection(host, parent, childId);
  if (projection.thread.archivedAt || projection.thread.handoff?.state === "departed" ||
      projection.thread.handoff?.state === "departing") fail(409, "Subagent unavailable.");
  return pendingRequests(projection);
}

async function conversation(host, parent, childId) {
  const projection = await childProjection(host, parent, childId);
  const visibleTurnItems = projection.visibleTurnItems.filter(row => row.sourceThreadId === childId);
  const expanded = await expandTranscript(host.client, { ...projection, visibleTurnItems });
  const { messages, requests, archived, readOnly } = transcript(expanded, host.environmentId);
  return { threadId: childId, requests, readOnly: readOnly || archived,
    messages: messages.map(({ id, role, text, files }) => ({ id, role, text, files: files.map(f => f.name) })) };
}

function agents(host, projection, children) {
  const tasks = new Map();
  const items = new Map();
  for (const { sourceThreadId, item } of projection.visibleTurnItems) {
    if (sourceThreadId === projection.thread.id && item.type === "subagent") items.set(item.subagentId, item);
  }
  for (const task of projection.subagents) {
    if (task.threadId === projection.thread.id) tasks.set(task.id, task);
  }
  for (const [id, item] of items) if (!tasks.has(id)) tasks.set(id, item);
  const result = new Map();
  function add(id, task, shell) {
    const item = items.get(id);
    const selection = shell?.modelSelection ?? task?.modelSelection;
    const prompt = text(task?.prompt || item?.prompt);
    const progress = text(task?.progress || item?.progress);
    const request = shell?.pendingRuntimeRequest;
    const key = shell?.id ?? id;
    const previous = result.get(key);
    const startedAt = shell?.activityRunStartedAt ?? shell?.latestRunStartedAt ?? task?.startedAt ?? shell?.createdAt;
    if (previous && Date.parse(previous.startedAt) > Date.parse(startedAt)) return;
    result.set(key, { id: key, childId: shell?.id, title: text(task?.title || shell?.title || item?.title) || prompt?.slice(0, 100),
      model: modelLabel(host.config, selection) || task?.executedModel || task?.model,
      status: shell?.activityRunStatus || shell?.latestRunStatus || task?.status || shell?.status,
      request: request?.kind, startedAt, completedAt: shell?.activeRunId ? null : shell?.latestRunCompletedAt || task?.completedAt,
      prompt, progress, result: text(task?.result || item?.result) });
  }
  for (const [id, task] of tasks) add(id, task, children.get(task.childThreadId));
  for (const [id, shell] of children) if (!result.has(id)) add(id, null, shell);
  return [...result.values()];
}

export async function inspect(host, projection, childId, writable, signal) {
  const { thread } = projection;
  const { client } = host;
  const [family, resources, attached, modes] = await Promise.all([
    client.threads.getFamily(thread.id).catch(() => null),
    client.rpc(WS_METHODS.serverGetHostResources, {}, signal).catch(() => null),
    client.locations.read(thread.id).catch(() => null),
    writable ? allowedModes(host, thread, signal).catch(() => []) : [],
  ]);
  signal.throwIfAborted();
  const children = new Map(family?.threads.filter(row => childOf(row, thread.id)).map(row => [row.id, row]));
  const child = children.has(childId) ? await conversation(host, thread.id, childId) : undefined;
  const locations = attached?.threadId === thread.id ? attached.attachments
    .filter(({ attachment }) => !attachment.detachedAt && attachment.threadId === thread.id)
    .map(({ attachment, location, branch }) => ({ path: text(location.cwd), role: attachment.role, branch: text(branch) })) : null;
  const { cpuUtilization, cpuCount, availableMemoryBytes, totalMemoryBytes, diskFreeBytes } = resources ?? {};
  return { agents: agents(host, projection, children), child, locations, modes, partial: !family,
    cpuUtilization, cpuCount, availableMemoryBytes, totalMemoryBytes, diskFreeBytes };
}

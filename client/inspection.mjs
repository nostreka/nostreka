// SPDX-License-Identifier: MPL-2.0
import { AuthFilesystemWriteScope, AuthOrchestrationOperateScope, sessionGrantsScope, WS_METHODS } from "@seszat/contracts";
import { controls, fail } from "../shared/seszat.mjs";
import { offeredModes } from "./models.mjs";

export const childOf = (thread, parent) => thread.lineage?.relationshipToParent === "subagent" &&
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
  return offeredModes(config, provider).filter(mode => !limits.some(limit => limit.mode === mode));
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
    const prompt = task?.prompt || item?.prompt;
    const request = shell?.pendingRuntimeRequest;
    const key = shell?.id ?? id;
    const previous = result.get(key);
    const startedAt = shell?.activityRunStartedAt ?? shell?.latestRunStartedAt ?? task?.startedAt ?? shell?.createdAt;
    if (previous && Date.parse(previous.startedAt) > Date.parse(startedAt)) return;
    result.set(key, { id: key, childId: shell?.id, title: task?.title || shell?.title || item?.title || prompt?.slice(0, 100),
      status: shell?.activityRunStatus || shell?.latestRunStatus || task?.status || shell?.status,
      request: request?.kind, startedAt,
      ...(!shell && { model: modelLabel(host.config, task.modelSelection) || task.executedModel || task.model,
        prompt, progress: task.progress || item?.progress, result: task.result || item?.result }) });
  }
  for (const [id, task] of tasks) add(id, task, children.get(task.childThreadId));
  for (const [id, shell] of children) if (!result.has(id)) add(id, null, shell);
  return [...result.values()];
}

function sameRepository(a, b) {
  return a.location.id === b.location.id ||
    (a.location.gitCommonDirectoryIdentity &&
      a.location.gitCommonDirectoryIdentity === b.location.gitCommonDirectoryIdentity) ||
    (a.repository?.canonicalKey && b.repository?.canonicalKey &&
      a.repository.canonicalKey.toLowerCase() === b.repository.canonicalKey.toLowerCase());
}

export function preferredPrepareSource(expired, active) {
  const reference = active.find(entry => entry.attachment.role === "reference" &&
    entry.location.gitDirectory !== null && sameRepository(entry, expired));
  return reference?.location.id ?? expired.location.id;
}

export async function inspect(host, projection, writable, signal) {
  const { thread } = projection;
  const { client } = host;
  const [family, resources, attached, modes, session] = await Promise.all([
    client.threads.getFamily(thread.id).catch(() => null),
    client.rpc(WS_METHODS.serverGetHostResources, {}, signal).catch(() => null),
    client.locations.read(thread.id).catch(() => null),
    writable ? allowedModes(host, thread, signal).catch(() => []) : [],
    writable ? client.getSessionState().catch(() => null) : null,
  ]);
  signal.throwIfAborted();
  const children = new Map(family?.threads.filter(row => childOf(row, thread.id)).map(row => [row.id, row]));
  const matching = attached?.threadId === thread.id ? attached.attachments
    .filter(({ attachment }) => attachment.threadId === thread.id) : null;
  const active = matching ? matching.filter(({ attachment }) => !attachment.detachedAt) : null;
  const locations = active
    ? active.map(({ attachment, location, repository, branch }) => ({
      id: attachment.id,
      locationId: location.id,
      path: location.cwd,
      repository: repository?.displayName ?? null,
      role: attachment.role,
      branch,
    }))
    : null;
  const expiredLocations = matching
    ? matching
      .filter(({ attachment }) => Boolean(attachment.detachedAt) && attachment.role === "working")
      .map(entry => ({
        id: entry.attachment.id,
        locationId: entry.location.id,
        sourceLocationId: preferredPrepareSource(entry, active),
        path: entry.location.cwd,
        repository: entry.repository?.displayName ?? null,
        branch: entry.branch,
        detachedAt: entry.attachment.detachedAt,
      }))
    : [];
  const locationOperations = attached?.threadId === thread.id
    ? (attached.operations ?? [])
      .filter(op => op.status !== "ready")
      .map(op => ({
        commandId: op.commandId,
        status: op.status,
        error: op.error,
        sourceLocationId: op.change && "sourceLocationId" in op.change ? op.change.sourceLocationId : null,
      }))
    : [];
  const canPrepareLocations = Boolean(writable && attached?.threadId === thread.id &&
    session && sessionGrantsScope(session, AuthFilesystemWriteScope));
  const { cpuUtilization, cpuCount, availableMemoryBytes, totalMemoryBytes, diskFreeBytes } = resources ?? {};
  return { agents: agents(host, projection, children), locations, expiredLocations, locationOperations,
    canPrepareLocations, modes, partial: !family,
    cpuUtilization, cpuCount, availableMemoryBytes, totalMemoryBytes, diskFreeBytes };
}

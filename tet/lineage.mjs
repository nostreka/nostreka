// SPDX-License-Identifier: MPL-2.0
import { fail, granted, liveRef } from "../shared/seszat.mjs";

// Seszat stores the environment owner's threads without a subject. Sharing
// and operator access never transfer ownership to the person using Tet.
export function ownsThread(host, thread) {
  return (thread.ownerSubject ?? host.environmentOwnerSubject ?? null) === (host.person?.subject ?? null);
}

// A delegation follows the thread that started the work, including after a
// move. Only SDK shells supply parent links. A fork has its own Space.
export async function listThreads(host) {
  const { config } = host;
  const rows = await host.client.threads.list({
    includeArchived: true, includeOlderSettled: true, includeSubagents: true,
  });
  if (!host.ready || !granted(host) || host.config !== config) fail(503, "The connection changed.");
  const parents = new Map();
  const owned = [];
  for (const row of rows) {
    const { id, lineage, delegatedFrom, deletedAt } = row;
    if (deletedAt || !ownsThread(host, row)) {
      parents.set(id, null);
      continue;
    }
    owned.push(row);
    if (delegatedFrom) {
      parents.set(id, liveRef(delegatedFrom.environmentId, delegatedFrom.threadId));
    } else if (lineage?.relationshipToParent === "subagent" || lineage?.sideChat || lineage?.workflowStep) {
      parents.set(id, lineage.parentThreadId ? liveRef(host.environmentId, lineage.parentThreadId) : null);
    } else {
      parents.set(id, false);
    }
  }
  const shells = new Map(owned.map(row => [row.id, row]));
  const hasWork = host.lineage && host.lineage.config === config ? host.lineage.hasWork : new Set();
  host.lineage = { config, parents, shells, hasWork };
  return owned;
}

function known(host, id) {
  return host?.ready && granted(host) && host.lineage?.config === host.config && host.lineage?.parents.has(id);
}

export async function loadThreads(hosts, refs) {
  const needed = new Set();
  for (const ref of refs) {
    const host = hosts.get(ref.environmentId);
    if (host?.ready && granted(host) && !known(host, ref.threadId)) needed.add(host);
  }
  await Promise.all([...needed].map(listThreads));
}

export function sourceThread(hosts, ref) {
  if (ref.source !== "seszat") return ref;
  let current = ref;
  const seen = new Set();
  for (;;) {
    const host = hosts.get(current.environmentId);
    // A client may reserve a brand-new thread before it exists on its host.
    if (!known(host, current.threadId)) return current === ref ? undefined : null;
    const parent = host.lineage.parents.get(current.threadId);
    if (parent === false) return current;
    if (!parent || seen.has(parent)) return null;
    seen.add(parent);
    current = parent;
  }
}

export function listed(host, threadId) {
  return !!known(host, threadId) && host.lineage.parents.get(threadId) !== null;
}

export function threadShell(host, threadId) {
  return known(host, threadId) ? host.lineage.shells.get(threadId) : undefined;
}

export function hasWork(host, threadId) {
  return known(host, threadId) && host.lineage.hasWork.has(threadId);
}

export function markWork(host, threadId) {
  if (known(host, threadId)) host.lineage.hasWork.add(threadId);
}

// SPDX-License-Identifier: MPL-2.0
import { fail, granted, liveRef, ownsThread } from "../shared/seszat.mjs";

export { ownsThread };

// The list of all threads is the most expensive thing Tet asks a host for, and many callers ask at once. Whoever asks
// while it is being read shares the next read, so nobody gets a list from before their question.
const reads = new WeakMap();
export function listThreads(host) {
  const running = reads.get(host);
  if (!running || running.config !== host.config) return start(host);
  return running.next ??= running.rows.catch(() => {}).then(() => start(host));
}

function start(host) {
  const read = { config: host.config, rows: readThreads(host) };
  reads.set(host, read);
  const done = () => { if (!read.next && reads.get(host) === read) reads.delete(host); };
  read.rows.then(done, done);
  return read.rows;
}

// A delegation follows the thread that started the work, including after a
// move. Only SDK shells supply parent links. A fork has its own Space.
async function readThreads(host) {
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
  host.lineage = { config, parents };
  host.observeHandoffs?.(host, owned);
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
  // Every host settles first, so one unreachable host leaves the others' lineage loaded.
  const failed = (await Promise.allSettled([...needed].map(async host => {
    // The list being read now can already hold these threads. If not, a read that began after it answers for good.
    const running = reads.get(host);
    if (running) await running.rows.catch(() => {});
    if (refs.every(ref => hosts.get(ref.environmentId) !== host || known(host, ref.threadId))) return;
    const later = reads.get(host);
    await (later && later !== running ? later.rows : listThreads(host));
  }))).find(row => row.status === "rejected");
  if (failed) throw failed.reason;
}

export function sourceThread(hosts, ref, removed, missing) {
  if (ref.source !== "seszat") return ref;
  let current = ref;
  const seen = new Set();
  for (;;) {
    const host = hosts.get(current.environmentId);
    // A client may reserve a brand-new thread before it exists on its host.
    if (!known(host, current.threadId)) {
      if (missing) return missing(current, host);
      return current === ref ? undefined : null;
    }
    const parent = host.lineage.parents.get(current.threadId);
    if (parent === false) return current;
    if (!parent || seen.has(parent) || removed?.(parent)) return null;
    seen.add(parent);
    current = parent;
  }
}

// A known foreign or deleted thread ends the walk. An unknown ancestor may
// simply be on a computer that is still reconnecting. Never guess its Space.
export function historyRoot(hosts, ref) {
  return sourceThread(hosts, ref, undefined, (_, host) => {
    if (host && !granted(host)) return null;
    fail(503, "Waiting for the source computer.");
  });
}

export async function loadHistoryRoot(hosts, ref) {
  const tried = new Set();
  for (;;) {
    let next;
    sourceThread(hosts, ref, undefined, missing => { next = missing; });
    if (!next || tried.has(next.environmentId)) return historyRoot(hosts, ref);
    tried.add(next.environmentId);
    await loadThreads(hosts, [next]);
  }
}

// Whether a live fork still shows the start of this conversation. A fork of a deleted fork names only the family's
// first conversation, so it counts when that is all there is to go by.
export function forkedFrom(rows, threadId, rootThreadId) {
  const byId = new Map(rows.map(row => [row.id, row]));
  return rows.some(row => {
    if (row.id === threadId) return false;
    const seen = new Set();
    for (let at = row; at && !seen.has(at.id); at = byId.get(at.lineage.parentThreadId)) {
      seen.add(at.id);
      const { parentThreadId, relationshipToParent, sideChat } = at.lineage ?? {};
      if (relationshipToParent !== "fork" || sideChat) return false;
      if (parentThreadId === threadId) return true;
      if (!byId.has(parentThreadId)) return at.lineage.rootThreadId === rootThreadId;
    }
    return false;
  });
}

export function listed(host, threadId) {
  return !!known(host, threadId) && host.lineage.parents.get(threadId) !== null;
}

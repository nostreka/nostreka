// SPDX-License-Identifier: MPL-2.0
// Tells the person's Tet home which repositories an agent works in, so the thread can find its Space.
import { setTimeout as delay } from "node:timers/promises";
import { ownsThread } from "../shared/seszat.mjs";

// The repositories an agent has worked in, in the order it started. A location opened only for reading does not count.
export function workedIn(attachments) {
  const working = attachments.filter(({ attachment, repository }) => attachment.role === "working" && repository?.canonicalKey)
    .sort((a, b) => a.attachment.attachedAt.localeCompare(b.attachment.attachedAt));
  return [...new Set(working.map(row => row.repository.canonicalKey))].slice(0, 32);
}

// A delegated or side thread follows the one that started it.
const root = ({ lineage, delegatedFrom, applicationAgent, archivedAt, deletedAt, settledAt }) =>
  !delegatedFrom && lineage?.relationshipToParent !== "subagent" && !lineage?.sideChat && !lineage?.workflowStep &&
  !applicationAgent && !archivedAt && !deletedAt && !settledAt;

// `place(threadId, repositories)` answers true once the thread needs no more reports. An older home refuses the
// request with 401 or 403, which ends this watch until the next connection.
export async function watchRepositories(host, place, { signal, every = 15_000, again = 10 * 60_000 }) {
  const { client } = host;
  const placed = new Set(), waiting = new Set(), reported = new Map(); // thread → { key, until }
  let seen = new Map();
  const over = new AbortController();
  const active = AbortSignal.any([signal, over.signal]);
  async function follow() {
    while (!active.aborted) {
      try {
        for await (const { state } of client.shell.subscribe({ signal: active, omitOlderSettled: true })) {
          const threads = state.snapshot?.threads ?? [], previous = seen;
          // The SDK replaces only the shells that changed.
          seen = new Map(threads.map(thread => [thread.id, thread]));
          for (const known of [placed, waiting, reported]) for (const id of known.keys()) if (!seen.has(id)) known.delete(id);
          for (const thread of threads) {
            if (previous.get(thread.id) !== thread && !placed.has(thread.id) && root(thread) && ownsThread(host, thread)) waiting.add(thread.id);
          }
        }
      } catch { /* The engine restarted. Subscribe again. */ }
      await delay(5000, undefined, { signal: active }).catch(() => {});
    }
  }
  async function report() {
    while (!active.aborted) {
      // No project knew these repositories, or the thread was changing computers. Ask again after a while.
      for (const [id, { until }] of reported) if (Date.now() >= until && root(seen.get(id))) waiting.add(id);
      const batch = [...waiting];
      waiting.clear();
      for (const id of batch) {
        if (active.aborted) return;
        try {
          const { attachments } = await client.locations.read(id);
          const repositories = workedIn(attachments), key = JSON.stringify(repositories);
          const last = reported.get(id);
          if (last?.key === key && Date.now() < last.until) continue;
          reported.delete(id);
          if (!repositories.length) continue;
          const done = await place(id, repositories) === true;
          if (!seen.has(id)) continue; // The thread was closed in the meantime.
          if (done) placed.add(id);
          else reported.set(id, { key, until: Date.now() + again });
        } catch (error) {
          if (error?.status === 401 || error?.status === 403) return over.abort();
          if (seen.has(id)) waiting.add(id); // The home or the engine is away. Try again.
        }
      }
      await delay(every, undefined, { signal: active }).catch(() => {});
    }
  }
  await Promise.all([follow(), report()]);
}

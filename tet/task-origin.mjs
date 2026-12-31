// SPDX-License-Identifier: MPL-2.0
// A thread can discuss many tasks. Only its assignment and successful claims identify work.
import { scheduledTurn } from "./jobs.mjs";

export function taskOrigin(db, { tasks, snapshot, assigned }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_task_claims (uid TEXT PRIMARY KEY, environmentId TEXT, threadId TEXT);
    CREATE INDEX IF NOT EXISTS tet_task_claimants ON tet_task_claims(environmentId, threadId)`);
  const sql = db.createTagStore();

  function record(environmentId, uid, threadId) {
    if (environmentId && threadId) {
      sql.run`INSERT OR REPLACE INTO tet_task_claims VALUES (${uid},${environmentId},${threadId})`;
    } else sql.run`DELETE FROM tet_task_claims WHERE uid=${uid}`;
  }

  // The tasks a thread was given or has claimed.
  function tasksOf(environmentId, threadId) {
    const given = assigned(environmentId, threadId);
    const claims = sql.all`SELECT uid FROM tet_task_claims WHERE environmentId=${environmentId} AND threadId=${threadId}`;
    return { given, all: new Set([...given, ...claims.map(row => row.uid)]) };
  }

  async function parentFor(environmentId, threadId, project, signal) {
    const { given, all: candidates } = tasksOf(environmentId, threadId);
    if (candidates.size !== 1) return;
    const [source] = candidates;
    // Check the whole path, even beyond a more specific involvement setting.
    const seen = new Set();
    let uid = source;
    while (uid && !seen.has(uid) && seen.size < 32) {
      seen.add(uid);
      const { data: { issue, links } } = await tasks.request("GET", "/api/v1/issues/" + encodeURIComponent(uid), { signal });
      if (issue.uid !== uid || String(issue.project_id) !== project || issue.status !== "open" || issue.deleted_at ||
          ["together", "trust"].includes(issue.metadata?.["nostreka.involve"]) || issue.metadata?.["nostreka.paused"]) return;
      if (uid === source && !given.includes(uid) && !issue.owner) return;
      const parents = links.filter(link => link.type === "parent" && link.from.uid === uid);
      if (!parents.length) return issue.short_id;
      if (parents.length !== 1) return;
      uid = parents[0].to.uid;
    }
  }

  async function apply({ method, pathname, headers, body, environmentId }, signal) {
    const project = method === "POST" && /^\/api\/v1\/projects\/(\d+)\/issues$/.exec(pathname)?.[1];
    if (!project) return;
    const threadId = headers["x-seszat-thread-id"];
    try {
      const input = JSON.parse(body);
      const { metadata = {}, links = [] } = input;
      if (metadata["nostreka.involve"] != null || links.some(link => link.type === "parent")) return;
      if (!metadata["maintenance.key"]) {
        if (!environmentId || !threadId) return;
        const current = await snapshot(environmentId, threadId);
        if (!current || !(current.projection.scheduled || scheduledTurn(current.projection))) {
          // A retry can arrive after reassignment. Keep explicitly keyed work independent.
          if (headers["idempotency-key"] || headers["x-idempotency-key"]) return;
          // A prerequisite can depend on the prospective parent through any number of steps.
          // Adding a child would then prevent the parent from closing.
          if (links.some(link => link.type === "blocks" && link.incoming)) return;
          const parent = await parentFor(environmentId, threadId, project, signal);
          if (!parent) return;
          return Buffer.from(JSON.stringify({ ...input, links: [...links, { type: "parent", to_ref: parent }] }));
        }
      }
      return Buffer.from(JSON.stringify({ ...input, metadata: { ...metadata, "nostreka.involve": "trust" } }));
    } catch {
      // Unavailable history or incomplete links must never prevent creation.
      signal?.throwIfAborted();
    }
  }
  return { record, apply, tasksOf };
}

// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

const validRef = ref => typeof ref === "string" && /^[a-z0-9]+$/i.test(ref);
const spaceId = uid => "kata-" + uid.toLowerCase();

function task({ ref, title, owner }) {
  if (!validRef(ref) || typeof title !== "string" || (owner != null && typeof owner !== "string"))
    fail(502, "Invalid Kata task.");
  return { ref, title, owner };
}

// Close records arrive oldest first. Use the latest close per task and skip reopened work.
async function recent(read, show) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const closed = new Map();
  let cursor;
  do {
    const page = await read("kata.audit_closes", { since, limit: 100, cursor });
    for (const { issue, message } of page.rows) {
      if (!validRef(issue) || typeof message !== "string") continue;
      closed.delete(issue);
      closed.set(issue, message);
      if (closed.size > 5) closed.delete(closed.keys().next().value);
    }
    cursor = page.next_cursor;
  } while (cursor);
  const rows = [...closed].reverse();
  const issues = await Promise.all(rows.map(async ([ref, message]) => {
    const issue = await show(ref);
    if (issue?.status === "closed") return { ...task(issue), message };
  }));
  return issues.filter(Boolean);
}

async function projectTasks(call, space, issue) {
  const project = space.kataProject;
  async function read(name, args) {
    const data = await call(name, name === "kata.show" ? args : { project, ...args });
    if (data === null) return null;
    // The name might have been reused between project discovery and this read.
    if (spaceId(data.project.uid) !== space.id) fail(404, "Kata project unavailable.");
    return data;
  }
  const show = async ref => (await read("kata.show", { ref: project + "#" + ref }))?.issue;
  await call("kata.load_issue_discovery");
  if (issue !== undefined) {
    const detail = await show(issue);
    if (!detail) return null;
    return { ...task(detail), body: detail.body };
  }
  await call("kata.load_issue_lifecycle");
  const [open, ready, closed] = await Promise.all([
    read("kata.list", { status: "open", limit: 100 }),
    read("kata.ready", { unowned: true, limit: 100 }),
    recent(read, show),
  ]);
  return { inProgress: open.issues.filter(row => row.owner).map(task), ready: ready.issues.map(task),
    closed, truncated: open.truncated || ready.truncated };
}

async function decisions(call) {
  await call("kata.load_issue_discovery");
  const { project, projects, issues, truncated } = await call("kata.list", {
    status: "open", labels: ["needs-decision"], limit: 100,
  });
  const ids = new Map((projects ?? [project]).map(p => [p.name, spaceId(p.uid)]));
  return { partial: !!truncated, tasks: issues.map(issue => {
    const { ref, title } = task(issue);
    const name = project?.name ?? issue.qualified_ref.split("#")[0];
    return { spaceId: ids.get(name), ref, title };
  }) };
}

export function createKata(session) {
  return {
    projects: signal => session(signal, async call => {
      await call("kata.load_projects");
      const { projects } = await call("kata.projects");
      const rows = projects.filter(p => !p.archived).map(({ uid, name }) => {
        if (!/^[a-z0-9]{26}$/i.test(uid) || typeof name !== "string" || !name.trim()) fail(502, "Invalid Kata project.");
        return { id: spaceId(uid), name };
      });
      // A failed task read must not disconnect the project Spaces.
      return { rows, decisions: await decisions(call).catch(() => ({ tasks: [], partial: true })) };
    }),

    async tasks(space, issue, signal) {
      if (issue !== undefined && !validRef(issue)) fail(400, "Invalid task reference.");
      const result = await session(signal, call => projectTasks(call, space, issue));
      if (!result) fail(404, "Task unavailable.");
      return result;
    },
  };
}

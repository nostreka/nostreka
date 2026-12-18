// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

const validRef = ref => typeof ref === "string" && /^[a-z0-9]+$/i.test(ref);
const spaceId = uid => "kata-" + uid.toLowerCase();

function task({ ref, title, owner, metadata }) {
  if (!validRef(ref) || typeof title !== "string" || (owner != null && typeof owner !== "string"))
    fail(502, "Invalid Kata task.");
  const row = { ref, title, owner };
  const ids = metadata?.["seszat.threads"];
  if (Array.isArray(ids)) row.threadIds = [...new Set(ids.filter(id => typeof id === "string" && id && id.length <= 512))];
  return row;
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

function projectReader(call, space) {
  const project = space.kataProject;
  return async (name, args) => {
    const data = await call(name, name === "kata.show" ? args : { project, ...args });
    if (data === null) return null;
    // The name might have been reused between project discovery and this read.
    if (spaceId(data.project.uid) !== space.id) fail(404, "Kata project unavailable.");
    return data;
  };
}

async function projectTasks(call, space, issue, linked) {
  const project = space.kataProject;
  const read = projectReader(call, space);
  const show = async ref => (await read("kata.show", { ref: project + "#" + ref }))?.issue;
  await call("kata.load_issue_discovery");
  if (issue !== undefined) return show(issue);
  await call("kata.load_issue_lifecycle");
  const [open, ready, closed] = await Promise.all([
    read("kata.list", { status: "open", limit: 100 }),
    read("kata.ready", { unowned: true, limit: 100 }),
    recent(read, show),
  ]);
  function summary(row) {
    const link = linked.get(row.uid);
    return link?.spaceId === space.id ? { ...task(row), threadIds: link.threadIds } : task(row);
  }
  return { inProgress: open.issues.filter(row => row.owner).map(summary), ready: ready.issues.map(summary),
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

// List summaries omit metadata. Read only linked issues, and only when their revision changes.
async function links(call, projects, previous) {
  const list = filters => call("kata.list", { ...filters, metadata: ["seszat.threads"], limit: 100 });
  const page = await list({});
  // Once the global list fills, one busy project must not crowd out the others.
  const issues = page.truncated ? [] : page.issues;
  if (page.truncated) {
    for (const { name: project } of projects) {
      for (const status of ["open", "closed"]) issues.push(...(await list({ project, status })).issues);
    }
  }
  const next = new Map();
  for (const { uid, revision, qualified_ref } of issues) {
    const cached = previous.get(uid);
    if (cached && cached.revision === revision) {
      next.set(uid, cached);
      continue;
    }
    const result = await call("kata.show", { ref: qualified_ref, comment_limit: 1 }).catch(() => null);
    if (!result || result.issue.uid !== uid) continue;
    const { ref, title, threadIds } = task(result.issue);
    if (threadIds?.length) next.set(uid, { revision, spaceId: spaceId(result.project.uid), ref, title, threadIds });
  }
  return next;
}

export function createKata(session) {
  let linked = new Map();
  return {
    projects: signal => session(signal, async call => {
      await call("kata.load_projects");
      const { projects } = await call("kata.projects");
      const rows = projects.filter(p => !p.archived).map(({ uid, name }) => {
        if (!/^[a-z0-9]{26}$/i.test(uid) || typeof name !== "string" || !name.trim()) fail(502, "Invalid Kata project.");
        return { id: spaceId(uid), name };
      });
      // A failed task read must not disconnect the project Spaces.
      const waiting = await decisions(call).catch(() => ({ tasks: [], partial: true }));
      linked = await links(call, rows, linked).catch(() => new Map());
      return { rows, decisions: waiting, links: [...linked.values()] };
    }),

    async tasks(space, issue, signal, proposal) {
      if (issue !== undefined && !validRef(issue)) fail(400, "Invalid task reference.");
      const result = await session(signal, call => projectTasks(call, space, issue, linked));
      if (issue === undefined) return result;
      const pending = proposal(result);
      if (!result) fail(404, "Task unavailable.");
      return { ...task(result), body: result.body, proposal: pending };
    },

    candidates(space, select, signal) {
      return session(signal, async call => {
        const read = projectReader(call, space);
        await call("kata.load_issue_discovery");
        const { issues } = await read("kata.list", { status: "open", limit: 100 });
        const selected = select(issues);
        if (!selected.length) return;
        const details = await Promise.all(selected.map(async ({ ref }) =>
          (await read("kata.show", { ref: space.kataProject + "#" + ref, comment_limit: 5 }))?.issue));
        return { issues, details };
      });
    },

    resolve(space, proposal, action, current, signal) {
      return session(signal, async (call, close) => {
        if (action === "close") await call("kata.load_issue_lifecycle");
        const { ref, reason, evidence, duplicate } = proposal;
        const project = space.kataProject + "#";
        if (action === "close" && duplicate) {
          const target = await projectTasks(call, space, duplicate);
          if (target?.status !== "open" || target.uid !== proposal.duplicateUid) return false;
        }
        const issue = await projectTasks(call, space, ref);
        if (!current(issue)) return false;
        if (action !== "close") return true;
        const result = await close({ ref: project + ref, reason, message: evidence,
          evidence: reason === "done" ? [{ type: "external", account: evidence }] :
            reason === "duplicate" ? [{ type: "duplicate-of", issue_ref: project + duplicate }] : [] });
        if (result.issue.uid !== issue.uid || result.issue.status !== "closed") fail(502, "Unconfirmed Kata close.");
        return true;
      });
    },
  };
}

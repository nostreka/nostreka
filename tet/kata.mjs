// SPDX-License-Identifier: MPL-2.0
import { parallel } from "../shared/parallel.mjs";
import { fail } from "../shared/seszat.mjs";

const validRef = ref => typeof ref === "string" && /^[a-z0-9]+$/i.test(ref);
const spaceId = uid => "kata-" + uid.toLowerCase();
const LIST_LIMIT = 100;

function task(issue) {
  const ref = issue?.short_id ?? issue?.ref;
  const { title, owner, metadata } = issue ?? {};
  if (!validRef(ref) || typeof title !== "string" || (owner != null && typeof owner !== "string"))
    fail(502, "Invalid Tasks issue.");
  const row = { ref, title, owner };
  const ids = metadata?.["seszat.threads"];
  if (Array.isArray(ids)) row.threadIds = [...new Set(ids.filter(id => typeof id === "string" && id && id.length <= 512))];
  return row;
}

function normalizeLink(issueUid, link) {
  const outgoing = link?.from?.uid === issueUid;
  const peer = outgoing ? link?.to : link?.from;
  if (!peer?.qualified_id) return null;
  return {
    type: link.type,
    direction: outgoing ? "outgoing" : "incoming",
    qualified_ref: peer.qualified_id,
    status: peer.status,
  };
}

// Close records arrive oldest first. Use the latest close per task and skip reopened work.
async function recent(tasks, project, show, signal) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { data } = await tasks.request(
    "GET",
    `/api/v1/audit/closes?project_id=${project.id}&since=${encodeURIComponent(since)}`,
    { signal },
  );
  const closed = new Map();
  for (const { issue, message } of data?.rows ?? []) {
    if (!validRef(issue)) continue;
    const text = typeof message === "string" ? message : "";
    closed.delete(issue);
    closed.set(issue, text);
    if (closed.size > 5) closed.delete(closed.keys().next().value);
  }
  const rows = [...closed].reverse();
  const issues = await Promise.all(rows.map(async ([ref, message]) => {
    const issue = await show(ref);
    if (issue?.status === "closed") return { ...task(issue), message };
  }));
  return issues.filter(Boolean);
}

export function createKata(tasks) {
  let linked = new Map();

  async function activeProjects(signal, query = "") {
    const { data } = await tasks.request("GET", "/api/v1/projects" + query, { signal });
    if (!Array.isArray(data?.projects)) fail(502, "Invalid Tasks projects list.");
    return data.projects.filter(p => !p.deleted_at && !p.archived).map(p => {
      if (!Number.isSafeInteger(p.id) || p.id <= 0 || !/^[a-z0-9]{26}$/i.test(p.uid) ||
          typeof p.name !== "string" || !p.name.trim()) {
        fail(502, "Invalid Tasks project.");
      }
      return { id: p.id, uid: p.uid, name: p.name, stats: p.stats };
    });
  }

  async function resolveProject(space, signal, query) {
    const active = await activeProjects(signal, query);
    // Match both UID (Space ID) and current name so a reused name cannot cross Spaces.
    const found = active.find(p => spaceId(p.uid) === space.id && p.name === space.kataProject);
    if (!found) fail(404, "Tasks project unavailable.");
    return found;
  }

  async function showIssue(project, ref, signal) {
    const res = await tasks.request(
      "GET",
      `/api/v1/projects/${project.id}/issues/${encodeURIComponent(ref)}`,
      { signal },
    );
    if (res.status === 404 || !res.data?.issue) return null;
    const { issue, comments = [], links = [] } = res.data;
    if ((issue.project_uid && spaceId(issue.project_uid) !== spaceId(project.uid)) ||
        (issue.project_id != null && issue.project_id !== project.id)) {
      fail(404, "Tasks project unavailable.");
    }
    return {
      ...issue,
      ref: issue.short_id ?? issue.ref,
      body: typeof issue.body === "string" ? issue.body : "",
      comments: Array.isArray(comments) ? comments.slice(-5) : [],
      links: Array.isArray(links) ? links.map(link => normalizeLink(issue.uid, link)).filter(Boolean) : [],
    };
  }

  async function lists(space, project, signal) {
    const [openRes, readyRes, closed] = await Promise.all([
      tasks.request("GET", `/api/v1/projects/${project.id}/issues?status=open&limit=${LIST_LIMIT + 1}`, { signal }),
      tasks.request("GET", `/api/v1/projects/${project.id}/ready?unowned=true&limit=${LIST_LIMIT + 1}`, { signal }),
      recent(tasks, project, ref => showIssue(project, ref, signal), signal),
    ]);
    const openAll = Array.isArray(openRes.data?.issues) ? openRes.data.issues : [];
    const readyAll = Array.isArray(readyRes.data?.issues) ? readyRes.data.issues : [];
    const openIssues = openAll.slice(0, LIST_LIMIT);
    const readyIssues = readyAll.slice(0, LIST_LIMIT);
    function summary(row) {
      const rowTask = task(row);
      if (rowTask.threadIds?.length) return rowTask;
      const link = linked.get(row.uid);
      return link?.spaceId === space.id ? { ...rowTask, threadIds: link.threadIds } : rowTask;
    }
    return {
      inProgress: openIssues.filter(row => row.owner).map(summary),
      ready: readyIssues.map(summary),
      closed,
      truncated: openAll.length > LIST_LIMIT || readyAll.length > LIST_LIMIT,
    };
  }

  async function decisions(active, signal) {
    const byId = new Map(active.map(p => [p.id, spaceId(p.uid)]));
    const byName = new Map(active.map(p => [p.name, spaceId(p.uid)]));
    const { data } = await tasks.request(
      "GET",
      `/api/v1/issues?status=open&label=needs-decision&limit=${LIST_LIMIT + 1}`,
      { signal },
    );
    const raw = Array.isArray(data?.issues) ? data.issues : [];
    return {
      partial: raw.length > LIST_LIMIT,
      tasks: raw.slice(0, LIST_LIMIT).map(issue => {
        const { ref, title } = task(issue);
        const sid = byId.get(issue.project_id) ?? byName.get(issue.project_name);
        return sid ? { spaceId: sid, ref, title } : null;
      }).filter(Boolean),
    };
  }

  async function links(active, signal) {
    const byId = new Map(active.map(p => [p.id, spaceId(p.uid)]));
    const byName = new Map(active.map(p => [p.name, spaceId(p.uid)]));
    const page = await tasks.request(
      "GET",
      `/api/v1/issues?meta=seszat.threads&limit=${LIST_LIMIT + 1}`,
      { signal },
    );
    const raw = Array.isArray(page.data?.issues) ? page.data.issues : [];
    const truncated = raw.length > LIST_LIMIT;
    // Once the global list fills, one busy project must not crowd out the others.
    const issues = truncated ? [] : raw;
    if (truncated) {
      for (const project of active) {
        for (const status of ["open", "closed"]) {
          const perProject = await tasks.request(
            "GET",
            `/api/v1/projects/${project.id}/issues?status=${status}&meta=seszat.threads&limit=${LIST_LIMIT}`,
            { signal },
          );
          for (const row of perProject.data?.issues ?? []) {
            issues.push({ ...row, project_id: project.id, project_name: project.name });
          }
        }
      }
    }
    const next = new Map();
    for (const issue of issues) {
      if (!issue?.uid) continue;
      const sid = byId.get(issue.project_id) ?? byName.get(issue.project_name);
      if (!sid) continue;
      const { ref, title, threadIds } = task(issue);
      if (threadIds?.length) next.set(issue.uid, { revision: issue.revision, spaceId: sid, ref, title, threadIds,
        closed: issue.status === "closed" });
    }
    return next;
  }

  return {
    // What helps recognize an idle or legacy project, by Space ID.
    async overview(spaceIds, signal) {
      const active = (await activeProjects(signal, "?include=stats")).filter(p => spaceIds.has(spaceId(p.uid)));
      return new Map(await Promise.all(active.map(async ({ id, uid, stats }) => {
        const { data } = await tasks.request("GET", `/api/v1/projects/${id}`, { signal });
        return [spaceId(uid), {
          openTasks: stats?.open ?? 0,
          lastTaskActivity: stats?.last_event_at ?? null,
          repositories: (data?.aliases ?? []).filter(row => row.alias_kind === "git").map(row => row.alias_identity),
        }];
      })));
    },
    // The project a repository is bound to, as its Space ID.
    async projectOf(repository, signal) {
      const { data } = await tasks.request("POST", "/api/v1/projects/resolve",
        { body: { alias: { identity: repository, kind: "git" } }, signal });
      return data?.project?.uid ? spaceId(data.project.uid) : null;
    },
    async rename(space, name, signal) {
      const project = await resolveProject(space, signal);
      if ((await activeProjects(signal)).some(p => p.id !== project.id && p.name === name)) {
        fail(409, "Another Tasks project already has this name.");
      }
      const { status } = await tasks.request("PATCH", `/api/v1/projects/${project.id}`, { body: { name, actor: "nostreka" }, signal });
      if (status === 404) fail(404, "Tasks project unavailable.");
    },
    async resolveIssue(uid, signal) {
      if (typeof uid !== "string" || !/^[a-z0-9]{26}$/i.test(uid)) fail(400, "Invalid task reference.");
      const res = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
      if (res.status === 404 || !res.data?.issue) fail(404, "Task unavailable.");
      const issue = res.data.issue;
      const ref = issue.short_id ?? issue.ref;
      if (!validRef(ref) || typeof issue.title !== "string") fail(502, "Invalid Tasks issue.");
      let projectUid = typeof issue.project_uid === "string" && /^[a-z0-9]{26}$/i.test(issue.project_uid)
        ? issue.project_uid
        : null;
      if (!projectUid) {
        const active = await activeProjects(signal);
        const match = active.find(p => p.id === issue.project_id || p.name === issue.project_name);
        projectUid = match?.uid ?? null;
      }
      if (!projectUid) fail(404, "Task unavailable.");
      return { spaceId: spaceId(projectUid), issue: ref, title: issue.title, uid: issue.uid ?? uid };
    },

    async projects(signal) {
      const active = await activeProjects(signal);
      const rows = active.map(({ uid, name }) => ({ id: spaceId(uid), name }));
      // A failed task read must not disconnect the project Spaces.
      const waiting = await decisions(active, signal).catch(() => ({ tasks: [], partial: true }));
      linked = await links(active, signal).catch(() => new Map());
      return { rows, decisions: waiting, links: [...linked.values()] };
    },

    async tasks(space, issue, signal, proposal) {
      if (issue !== undefined && !validRef(issue)) fail(400, "Invalid task reference.");
      const project = await resolveProject(space, signal, issue === undefined ? "?include=stats" : "");
      const show = ref => showIssue(project, ref, signal);
      if (issue !== undefined) {
        const result = await show(issue);
        const pending = proposal(result);
        if (!result) fail(404, "Task unavailable.");
        return { ...task(result), body: result.body, proposal: pending };
      }
      return { open: project.stats?.open, ...await lists(space, project, signal) };
    },

    // The tasks of several projects at once. A project that cannot be read is left out and makes the answer partial.
    async spaceTasks(spaces, signal) {
      const active = new Map((await activeProjects(signal, "?include=stats")).map(p => [spaceId(p.uid), p]));
      const projects = [];
      let partial = false;
      await parallel(spaces, 4, async (space, index) => {
        try {
          const project = active.get(space.id);
          if (project?.name !== space.kataProject) fail(404, "Tasks project unavailable.");
          projects[index] = { id: space.id, name: space.name, open: project.stats?.open ?? 0, ...await lists(space, project, signal) };
        } catch {
          signal.throwIfAborted();
          partial = true;
        }
      });
      return { projects: projects.filter(Boolean), partial };
    },

    async candidates(space, select, signal) {
      const project = await resolveProject(space, signal);
      const { data } = await tasks.request(
        "GET",
        `/api/v1/projects/${project.id}/issues?status=open&limit=${LIST_LIMIT}`,
        { signal },
      );
      const issues = (Array.isArray(data?.issues) ? data.issues : []).map(row => ({
        ...row,
        ref: row.short_id ?? row.ref,
      }));
      const selected = select(issues);
      if (!selected.length) return;
      const details = await Promise.all(selected.map(({ ref }) => showIssue(project, ref, signal)));
      return { issues, details };
    },

    async resolve(space, proposal, action, current, signal) {
      const project = await resolveProject(space, signal);
      const { ref, reason, evidence, duplicate } = proposal;
      if (action === "close" && duplicate) {
        const target = await showIssue(project, duplicate, signal);
        if (target?.status !== "open" || target.uid !== proposal.duplicateUid) return false;
      }
      const issue = await showIssue(project, ref, signal);
      if (!current(issue)) return false;
      if (action !== "close") return true;
      const { data } = await tasks.request(
        "POST",
        `/api/v1/projects/${project.id}/issues/${encodeURIComponent(ref)}/actions/close`,
        {
          signal,
          body: {
            actor: "tet",
            reason,
            message: evidence,
            evidence: reason === "done"
              ? [{ type: "external", account: evidence }]
              : reason === "duplicate"
                ? [{ type: "duplicate-of", issue_ref: `${space.kataProject}#${duplicate}` }]
                : [],
          },
        },
      );
      if (data?.issue?.uid !== issue.uid || data?.issue?.status !== "closed") {
        fail(502, "Unconfirmed Tasks close.");
      }
      return true;
    },
  };
}

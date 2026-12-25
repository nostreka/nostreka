// SPDX-License-Identifier: MPL-2.0
import { parallel } from "../shared/parallel.mjs";
import { fail } from "../shared/seszat.mjs";
import { awaitsPerson, labelsOf, taskChange, taskState } from "./task-board.mjs";

const validRef = ref => typeof ref === "string" && /^[a-z0-9]+$/i.test(ref);
const spaceId = uid => "kata-" + uid.toLowerCase();
const LIST_LIMIT = 100;
const CLOSED_LIMIT = 300;
const week = 7 * 86400_000;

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

function boardRow(issue, project) {
  const { ref, title, threadIds } = task(issue);
  const { open, total } = issue.child_counts ?? {};
  return { project, ref, uid: issue.uid, title, ...taskState(issue), parent: issue.parent?.uid, children: total ? { open, total } : undefined,
    threadIds, createdAt: issue.created_at, updatedAt: issue.updated_at, closedAt: issue.closed_at ?? undefined };
}

const byAttention = (a, b) => (b.priority === 0) - (a.priority === 0) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const blockedBy = (issue, links) => links.some(link => link.type === "blocks" && link.to?.uid === issue.uid && link.from?.status === "open");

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
    const { issue } = res.data;
    // The ledger sends null for an empty list.
    const [comments, links, labels, children] = ["comments", "links", "labels", "children"]
      .map(key => Array.isArray(res.data[key]) ? res.data[key] : []);
    if ((issue.project_uid && spaceId(issue.project_uid) !== spaceId(project.uid)) ||
        (issue.project_id != null && issue.project_id !== project.id)) {
      fail(404, "Tasks project unavailable.");
    }
    return {
      ...issue,
      ref: issue.short_id ?? issue.ref,
      body: typeof issue.body === "string" ? issue.body : "",
      // The same fields as in a list.
      labels,
      child_counts: { open: children.filter(child => child.status === "open").length, total: children.length },
      parent: links.find(link => link.type === "parent" && link.from?.uid === issue.uid)?.to,
      blocked: blockedBy(issue, links),
      comments: comments.slice(-5),
      links: links.map(link => normalizeLink(issue.uid, link)).filter(Boolean),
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

  // Tasks that wait for the person: for a decision, or for a look at the result.
  async function decisions(active, signal) {
    const byId = new Map(active.map(p => [p.id, spaceId(p.uid)]));
    const byName = new Map(active.map(p => [p.name, spaceId(p.uid)]));
    const [labelled, said] = await Promise.all([
      tasks.request("GET", `/api/v1/issues?status=open&label=needs-decision&limit=${LIST_LIMIT + 1}`, { signal }),
      tasks.request("GET", "/api/v1/issues?status=open&meta=nostreka.now", { signal }),
    ]);
    const raw = Array.isArray(labelled.data?.issues) ? labelled.data.issues : [];
    const found = new Map(raw.slice(0, LIST_LIMIT).map(issue => [issue.uid, { ...issue, labels: ["needs-decision"] }]));
    for (const issue of Array.isArray(said.data?.issues) ? said.data.issues : []) if (!found.has(issue.uid)) found.set(issue.uid, issue);
    return {
      partial: raw.length > LIST_LIMIT,
      tasks: [...found.values()].map(issue => {
        const { stage } = taskState(issue);
        const { ref, title } = task(issue);
        const sid = byId.get(issue.project_id) ?? byName.get(issue.project_name);
        return sid && awaitsPerson(stage) ? { spaceId: sid, ref, title, ...(stage === "accept" && { accept: true }) } : null;
      }).filter(Boolean),
    };
  }

  // Every open task of a project and what was closed lately.
  async function board(space, project, signal) {
    const path = `/api/v1/projects/${project.id}/issues?status=`;
    const [open, closed] = await Promise.all([tasks.request("GET", path + "open", { signal }),
      tasks.request("GET", `${path}closed&limit=${CLOSED_LIMIT}`, { signal })]);
    if (!Array.isArray(open.data?.issues) || !Array.isArray(closed.data?.issues)) fail(502, "Invalid Tasks list.");
    return [...open.data.issues, ...closed.data.issues.filter(issue => Date.parse(issue.closed_at) > Date.now() - week)]
      .map(issue => boardRow(issue, space.id));
  }

  // Runs `read` for each project. One that cannot be read is left out and makes the answer partial.
  async function eachProject(spaces, signal, read) {
    const active = new Map((await activeProjects(signal, "?include=stats")).map(p => [spaceId(p.uid), p]));
    const rows = [];
    let partial = false;
    await parallel(spaces, 4, async (space, index) => {
      try {
        const project = active.get(space.id);
        if (project?.name !== space.kataProject) fail(404, "Tasks project unavailable.");
        rows[index] = await read(space, project);
      } catch {
        signal.throwIfAborted();
        partial = true;
      }
    });
    return { rows: rows.filter(Boolean), partial };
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
      const [labels, links] = ["labels", "links"].map(key => Array.isArray(res.data[key]) ? res.data[key] : []);
      return { spaceId: spaceId(projectUid), issue: ref, title: issue.title, uid: issue.uid ?? uid,
        state: taskState({ ...issue, labels, blocked: blockedBy(issue, links) }) };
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
        return { ...boardRow(result, space.id), ...task(result), body: result.body, proposal: pending,
          comments: result.comments.map(({ author, body, created_at }) => ({ author, body, createdAt: created_at })) };
      }
      return { open: project.stats?.open, ...await lists(space, project, signal) };
    },

    async spaceTasks(spaces, signal) {
      const { rows, partial } = await eachProject(spaces, signal, async (space, project) =>
        ({ id: space.id, name: space.name, open: project.stats?.open ?? 0, ...await lists(space, project, signal) }));
      return { projects: rows, partial };
    },

    async board(spaces, signal) {
      const { rows, partial } = await eachProject(spaces, signal, async (space, project) =>
        ({ id: space.id, name: space.name, tasks: await board(space, project, signal) }));
      return { projects: rows.map(({ id, name }) => ({ id, name })), partial, tasks: rows.flatMap(row => row.tasks).sort(byAttention) };
    },

    // Applies what the person set. A task that could not be changed is named, the others keep their change.
    async change(spaces, changes, signal) {
      if (!Array.isArray(changes) || !changes.length || changes.length > 500) fail(400, "Invalid task changes.");
      const planned = changes.map(({ project, ref, set } = {}) => {
        if (!validRef(ref)) fail(400, "Invalid task reference.");
        const space = spaces.find(space => space.id === project);
        if (!space) fail(404, "Project unavailable.");
        return { space, ref, ...taskChange(set) };
      });
      const touched = [...new Set(planned.map(row => row.space))];
      const projects = new Map(), failed = [];
      await Promise.all(touched.map(async space => {
        try { projects.set(space.id, await resolveProject(space, signal)); } catch { signal.throwIfAborted(); }
      }));
      await parallel(planned, 8, async ({ space, ref, patch, priority }) => {
        const path = `/api/v1/projects/${projects.get(space.id)?.id}/issues/${ref}`;
        const post = async (action, body) => {
          if (!(await tasks.request("POST", path + action, { signal, body: { actor: "owner", ...body } })).data?.issue) fail(404, "Task unavailable.");
        };
        try {
          if (!projects.has(space.id)) fail(404, "Tasks project unavailable.");
          if (Object.keys(patch).length) await post("/metadata", { patch });
          if (priority !== undefined) await post("/actions/priority", { priority });
        } catch {
          signal.throwIfAborted();
          failed.push({ project: space.id, ref });
        }
      });
      const wanted = new Set(planned.map(({ space, ref }) => space.id + "#" + ref));
      const rows = await Promise.all(touched.filter(space => projects.has(space.id)).map(space => board(space, projects.get(space.id), signal)));
      return { tasks: rows.flat().filter(row => wanted.has(row.project + "#" + row.ref)), failed };
    },

    // The person accepts the result, or says what they decided. The words stay on the task for whoever takes it up.
    async answer(space, { ref, action, text }, signal) {
      if (!validRef(ref) || !["accept", "answer"].includes(action) || (text !== undefined && typeof text !== "string"))
        fail(400, "Invalid task answer.");
      const said = text?.trim() ?? "";
      if ((action === "answer" && !said) || said.length > 10_000) fail(400, "Invalid task answer.");
      const project = await resolveProject(space, signal);
      const issue = await showIssue(project, ref, signal);
      if (!issue) fail(404, "Task unavailable.");
      if (issue.status !== "open") fail(409, "The task is already closed.");
      const path = `/api/v1/projects/${project.id}/issues/${ref}`;
      const actor = "owner";
      const state = taskState(issue);
      if (action === "accept") {
        // Another device may have sent the result back while this one still offered to accept it.
        if (state.stage !== "accept") fail(409, "The task has changed. Open it again.");
        if (issue.child_counts.open) fail(409, "The task has open subtasks.");
        // The ledger refuses a closing message under 40 characters, whatever the person or the agent wrote.
        const message = "The person accepted the result in Nostreka. " + (said || state.text || issue.title);
        await tasks.request("POST", path + "/actions/close", { signal, body: { actor, reason: "done", message,
          evidence: [{ type: "external", account: message }] } });
      // A repeat after a lost reply. The words are already on the task.
      } else if (state.stage !== "answered" || state.text !== said.slice(0, 2000).trim()) {
        await tasks.request("POST", path + "/comments", { signal, body: { actor, body: said } });
        if (labelsOf(issue).includes("needs-decision")) await tasks.request("DELETE", `${path}/labels/needs-decision?actor=${actor}`, { signal });
        await tasks.request("POST", path + "/metadata", { signal, body: { actor,
          patch: { "nostreka.now": { state: "answered", text: said.slice(0, 2000), at: new Date().toISOString() } } } });
      }
      const row = (await board(space, project, signal)).find(row => row.uid === issue.uid);
      if (!row || (action === "accept" && row.stage !== "done")) fail(502, "Unconfirmed task answer.");
      return row;
    },

    // The caretaker's own note on how a task stands.
    async say(space, ref, now, signal) {
      const project = await resolveProject(space, signal);
      await tasks.request("POST", `/api/v1/projects/${project.id}/issues/${ref}/metadata`,
        { signal, body: { actor: "caretaker", patch: { "nostreka.now": now } } });
    },

    async candidates(space, select, signal) {
      const project = await resolveProject(space, signal);
      const { data } = await tasks.request(
        "GET",
        `/api/v1/projects/${project.id}/issues?status=open`,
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

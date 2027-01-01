// SPDX-License-Identifier: MPL-2.0
import { parallel } from "../shared/parallel.mjs";
import { fail } from "../shared/seszat.mjs";
import { sourceOf } from "./document-links.mjs";
import { deliveryOf, pullsOf } from "./pull-reviews.mjs";
import { askedOf, awaitsPerson, caseOwner, digest, handedOver, inheritPause, labelsOf, onlyTogether, taskChange, taskState, underPlans } from "./task-board.mjs";

// Marks a task made from a friction report with the try that made it.
export const MADE_FROM = "nostreka.report";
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
  const state = taskState(issue);
  return { project, ref, uid: issue.uid, title, ...state, blocked: issue.blocked || undefined, ahead: issue.ahead, freedAt: issue.freedAt, delivery: deliveryOf(issue.metadata), asked: awaitsPerson(state.stage) ? askedOf(issue) : undefined,
    parent: issue.parent?.uid, children: total ? { open, total } : undefined,
    threadIds, createdAt: issue.created_at, updatedAt: issue.updated_at, closedAt: issue.closed_at ?? undefined };
}

const byAttention = (a, b) => (b.priority === 0) - (a.priority === 0) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const blockersOf = (issue, links) => links.filter(link => link.type === "blocks" && link.to?.uid === issue.uid && link.from?.status === "open").map(link => link.from.uid);
// A release check belongs to the predecessor. An agent's own wait can be for more work,
// even when all the pull requests it handed over so far have merged.
function canBuildOn(issue, waitForLive) {
  const { stage, involve, by } = taskState(issue);
  if (involve === "accept") return false;
  const out = stage === "accept" || stage === "live";
  const delivery = by && (stage === "waiting" || stage === "check");
  if (!out && !delivery && stage !== "release") return false;
  const pulls = deliveryOf(issue.metadata)?.pulls ?? [];
  if (out && pulls.every(p => p.state === "done" || p.state === "cancelled")) return true;
  return !waitForLive && pulls.length > 0 &&
    pulls.every(p => (p.state === "merged" || p.state === "done") && p.ci === "passed");
}

// The home's own question on a task the person handed over. The next agent finds it there and settles it.
const unasked = ({ options, ...now }) => ({ ...now, state: "working" });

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

export function createKata(tasks, questionReasons = () => undefined) {
  let linked = new Map();
  let answering = Promise.resolve();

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

  // `known` has the tasks somebody has read already.
  async function readBlockers(uids, signal, known = new Map()) {
    const rows = await Promise.all(uids.map(uid => {
      if (!known.has(uid)) known.set(uid, tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal })
        .then(({ data }) => data?.issue && { ...data.issue, labels: data.labels ?? data.issue.labels }, () => null));
      return known.get(uid);
    }));
    signal?.throwIfAborted();
    return rows;
  }
  // Only dependencies that need a running change wait for it to go live.
  async function blocking(issue, signal, { known, links } = {}) {
    const uids = links ? blockersOf(issue, links) : (issue.blocked_by ?? []).filter(row => row.status === "open").map(row => row.uid);
    const live = issue.metadata?.["nostreka.waitForLive"];
    const blockers = await readBlockers(uids, signal, known);
    const blocked = blockers.some(row => !row || !canBuildOn(row, Array.isArray(live) && live.includes(row.uid)));
    return { blocked, ahead: (!blocked && blockers.length > 0) || undefined };
  }
  // When the last blocker of a waiting task was done, unless that was before the wait began. An agent can write a time that
  // is still to come, and the ledger knows when it did.
  async function freedAt(issue, signal, known) {
    const uids = (issue.blocked_by ?? []).map(row => row.uid);
    if (!uids.length || taskState(issue).stage !== "waiting") return;
    const said = row => Math.min(...[taskState(row).at, row.updated_at].map(at => Date.parse(at)).filter(Number.isFinite));
    const last = Math.max(...(await readBlockers(uids, signal, known)).map(row => {
      if (!row) return NaN;
      if (row.status === "closed") return Date.parse(row.closed_at);
      // The last green check can arrive without a new note on a multi-PR task.
      const pulls = deliveryOf(row.metadata)?.pulls ?? [];
      return Math.max(said(row), ...pulls.map(p => Math.min(Date.parse(p.at), Date.parse(row.updated_at))));
    }));
    return last > said(issue) ? new Date(last).toISOString() : undefined;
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
      ...await blocking(issue, signal, { links }),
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
    const managed = new Set(active.filter(project => questionReasons(project.uid)).map(project => spaceId(project.uid)));
    const questions = [...found.values()].filter(issue => managed.has(byId.get(issue.project_id) ?? byName.get(issue.project_name)) &&
      issue.parent?.uid && awaitsPerson(taskState(issue).stage)).map(issue => ({ uid: issue.uid, parent: issue.parent.uid }));
    await inheritPause(tasks, questions, signal);
    for (const row of questions) if (row.paused) found.delete(row.uid);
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
    const known = new Map([...open.data.issues, ...closed.data.issues].map(issue => [issue.uid, issue]));
    const issues = await Promise.all(open.data.issues.map(async issue => {
      const state = await blocking(issue, signal, { known });
      return { ...issue, ...state, freedAt: state.blocked ? undefined : await freedAt(issue, signal, known) };
    }));
    return underPlans(tasks, [...issues, ...closed.data.issues.filter(issue => Date.parse(issue.closed_at) > Date.now() - week)]
      .map(issue => boardRow(issue, space.id)), project, signal, !!questionReasons(project.uid));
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

  // The person accepts the result, or says what they decided. The words stay on the task for whoever takes it up.
  // `asked` names the question or the result they saw. Clients from before it send none. With `involve: "trust"` the
  // answer also hands the task over.
  async function takeAnswer(space, { ref, action, text, asked, involve }, signal) {
    signal.throwIfAborted();
    if (!validRef(ref) || !["accept", "answer"].includes(action) || [text, asked].some(value => value !== undefined && typeof value !== "string"))
      fail(400, "Invalid task answer.");
    if (involve !== undefined && (involve !== "trust" || action !== "answer")) fail(400, "Invalid task answer.");
    const said = text?.trim() ?? "";
    if ((action === "answer" && !said) || said.length > 10_000) fail(400, "Invalid task answer.");
    const project = await resolveProject(space, signal);
    const path = `/api/v1/projects/${project.id}/issues/${ref}`;
    const actor = "owner", changed = "The task has changed. Open it again.";
    const read = async () => await showIssue(project, ref, signal) ?? fail(404, "Task unavailable.");
    // A question that is no longer on the task takes no answer.
    const check = async issue => {
      const row = boardRow(issue, space.id);
      if (questionReasons(project.uid)) await inheritPause(tasks, [row], signal);
      const { stage } = row;
      if (issue.status !== "open") fail(409, "The task is already closed.");
      if (!awaitsPerson(stage) || (action === "accept" && stage !== "accept") || (asked !== undefined && asked !== askedOf(issue))) fail(409, changed);
    };
    let issue = await read();
    if (action === "accept") {
      // A repeat after a lost reply finds the task closed with the same result.
      if (issue.status === "open" || asked === undefined || asked !== askedOf(issue)) {
        await check(issue);
        if (issue.child_counts.open) fail(409, "The task has open subtasks.");
        // The ledger refuses a closing message under 40 characters, whatever the person or the agent wrote.
        const message = "The person accepted the result in Nostreka. " + (said || taskState(issue).text || issue.title);
        const { data } = await tasks.request("POST", path + "/actions/close", { signal, body: { actor, reason: "done", message,
          evidence: [{ type: "external", account: message }] } });
        // The ledger closes a task whatever its revision. A result that changed just before that was never accepted.
        if (askedOf(await read()) !== askedOf(issue)) {
          // Unless somebody else had closed it.
          if (data?.changed) await tasks.request("POST", path + "/actions/reopen", { signal, body: { actor } });
          fail(409, changed);
        }
      }
    } else {
      const words = digest(involve ? [said, involve] : said);
      let to = asked;
      // Already on the task: written just now, or before a reply that got lost.
      const repeated = () => {
        const last = issue.metadata?.["nostreka.answered"];
        return last?.words === words && (to === undefined ? taskState(issue).stage === "answered" : last.to === to);
      };
      for (let tries = 0; !repeated(); tries++) {
        await check(issue);
        if (tries === 5) fail(409, changed);
        to ??= askedOf(issue);
        const at = new Date().toISOString();
        await tasks.request("POST", path + "/metadata", { signal, ifMatch: `"rev-${issue.revision}"`, body: { actor, patch: {
          "nostreka.now": { state: "answered", text: said.slice(0, 2000), at },
          "nostreka.answered": { to, words, at },
          ...(involve && { "nostreka.involve": involve }),
        } } });
        // Shows this answer, or what somebody else wrote first.
        issue = await read();
      }
      // The comment comes last, so a repeat knows whether the rest was done. An agent that went on needs neither.
      const { at } = issue.metadata["nostreka.answered"];
      if (issue.status === "open" && issue.metadata["nostreka.now"]?.state === "answered" &&
          !issue.comments.some(row => row.author === actor && row.body === said && Date.parse(row.created_at) >= Date.parse(at))) {
        if (labelsOf(issue).includes("needs-decision")) await tasks.request("DELETE", `${path}/labels/needs-decision?actor=${actor}`, { signal });
        await tasks.request("POST", path + "/comments", { signal, body: { actor, body: said } });
      }
    }
    const row = (await board(space, project, signal)).find(row => row.uid === issue.uid);
    if (!row || (action === "accept" && row.stage !== "done")) fail(502, "Unconfirmed task answer.");
    return row;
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
      const state = taskState({ ...issue, labels, ...await blocking(issue, signal, { links }) });
      const parent = links.find(link => link.type === "parent" && link.from?.uid === uid)?.to?.uid;
      if (parent && questionReasons(projectUid)) {
        const row = { ...state, uid, parent };
        await inheritPause(tasks, [row], signal);
        if (row.inheritedPause) Object.assign(state, { paused: true, stage: "paused", inheritedPause: true });
      }
      return { spaceId: spaceId(projectUid), issue: ref, title: issue.title, uid: issue.uid ?? uid, state };
    },

    // Read-only issue lookup for linking and visibility checks, including inherited "together" from ancestor plans.
    async inspectIssue(query, signal) {
      let issue, labels = [], links = [], projectUid, projectName;
      if (typeof query === "string") {
        if (!/^[a-z0-9]{26}$/i.test(query)) fail(400, "Invalid task reference.");
        const res = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(query)}`, { signal });
        if (res.status === 404 || !res.data?.issue) return null;
        issue = res.data.issue;
        labels = Array.isArray(res.data.labels) ? res.data.labels : [];
        links = Array.isArray(res.data.links) ? res.data.links : [];
        projectUid = typeof issue.project_uid === "string" && /^[a-z0-9]{26}$/i.test(issue.project_uid) ? issue.project_uid : null;
        projectName = issue.project_name ?? null;
        if (!projectUid) {
          const active = await activeProjects(signal);
          const match = active.find(p => p.id === issue.project_id || p.name === issue.project_name);
          projectUid = match?.uid ?? null;
          projectName = match?.name ?? projectName;
        }
      } else if (query?.space && validRef(query.ref)) {
        const project = await resolveProject(query.space, signal);
        const res = await tasks.request("GET", `/api/v1/projects/${project.id}/issues/${encodeURIComponent(query.ref)}`, { signal });
        if (res.status === 404 || !res.data?.issue) return null;
        issue = res.data.issue;
        labels = Array.isArray(res.data.labels) ? res.data.labels : [];
        links = Array.isArray(res.data.links) ? res.data.links : [];
        projectUid = project.uid;
        projectName = project.name;
      } else {
        fail(400, "Invalid task reference.");
      }
      if (!projectUid) return null;
      const ref = issue.short_id ?? issue.ref;
      if (!validRef(ref) || typeof issue.title !== "string") fail(502, "Invalid Tasks issue.");
      const parentUid = links.find(link => link.type === "parent" && link.from?.uid === issue.uid)?.to?.uid;
      const state = taskState({ ...issue, labels, ...await blocking(issue, signal, { links }) });
      const row = { ...state, uid: issue.uid, parent: parentUid };
      await underPlans(tasks, [row], { id: issue.project_id }, signal, !!questionReasons(projectUid));
      const { threadIds } = task(issue);
      return {
        uid: issue.uid,
        spaceId: spaceId(projectUid),
        projectName,
        ref,
        title: issue.title,
        status: issue.status,
        closedAs: issue.status === "closed" ? issue.closed_reason : undefined,
        stage: row.stage,
        paused: row.paused === true,
        together: row.together !== undefined,
        threadIds: threadIds ?? [],
      };
    },

    // The tasks kept for work with the person that can start once these are done, by their qualified references.
    async opens(uids, signal) {
      const read = async uid => (await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal })).data ?? {};
      const next = new Map((await Promise.all(uids.map(read))).flatMap(({ links }) => links ?? [])
        .filter(link => link.type === "blocks" && uids.includes(link.from?.uid) && link.to?.status === "open").map(link => [link.to.uid, link.to.qualified_id]));
      const found = await Promise.all([...next].filter(([uid]) => !uids.includes(uid)).map(async ([uid, name]) => {
        const { issue, links } = await read(uid);
        if (!issue || blockersOf(issue, links ?? []).some(blocker => !uids.includes(blocker))) return;
        const { together, stage } = await this.inspectIssue(uid, signal) ?? {};
        return together && ["ready", "blocked"].includes(stage) ? name : undefined;
      }));
      return found.filter(Boolean);
    },

    // Returns the single open task in `visibleProjectIds` explicitly linked via `seszat.threads` to any of `threadIds`.
    // Never guesses by title; returns null when zero or multiple open tasks match.
    async findTaskForThread(threadIds, visibleProjectIds, signal) {
      const wanted = new Set((threadIds ?? []).filter(id => typeof id === "string" && id));
      if (!wanted.size || !visibleProjectIds?.size) return null;
      const active = await activeProjects(signal);
      const current = await links(active, signal);
      const matches = [];
      for (const [uid, link] of current) {
        if (link.closed || !visibleProjectIds.has(link.spaceId)) continue;
        if (link.threadIds.some(id => wanted.has(id))) matches.push({ uid, spaceId: link.spaceId, ref: link.ref });
      }
      return matches.length === 1 ? matches[0] : null;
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
        const [row] = await underPlans(tasks, [boardRow(result, space.id)], project, signal, !!questionReasons(project.uid));
        return { ...row, ...task(result), canTrust: true, body: result.body, proposal: pending, source: sourceOf(result.metadata) ?? undefined,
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

    // All parts of each task, also those of other projects and those closed long ago, which a board leaves out.
    async parts(uids, signal) {
      const found = new Map();
      await parallel(uids, 8, async uid => {
        const children = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal }).then(({ data }) => data?.children, () => null);
        signal.throwIfAborted();
        if (Array.isArray(children)) found.set(uid, children.map(issue => boardRow(issue, spaceId(issue.project_uid))));
      });
      return found;
    },

    // Everything that happened to the tasks of each project, by its Space ID.
    async events(spaces, signal) {
      const found = new Map();
      const { partial } = await eachProject(spaces, signal, async (space, project) => {
        const events = [];
        for (let after = 0; ;) {
          const { data } = await tasks.request("GET", `/api/v1/projects/${project.id}/events?after_id=${after}&limit=1000`, { signal });
          if (!Array.isArray(data?.events)) fail(502, "Invalid Tasks events.");
          events.push(...data.events);
          // After a purge the ledger says from where it can go on.
          if (!(data.next_after_id > after) || (!data.reset_required && data.events.length < 1000)) break;
          after = data.next_after_id;
        }
        found.set(space.id, events);
        return space;
      });
      return { events: found, partial };
    },

    // Which of these plans are paused, by themselves or by one above them, whatever project they are in.
    async pausedPlans(uids, signal) {
      const rows = uids.map(parent => ({ parent }));
      await Promise.all(rows.map(row => inheritPause(tasks, [row], signal)));
      return new Set(rows.filter(row => row.paused).map(row => row.parent));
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

    // One at a time, so an acceptance and a refusal from two devices never mix.
    answer(...args) {
      const result = answering.then(() => takeAnswer(...args));
      answering = result.catch(() => {});
      return result;
    },

    // Whether the caretaker leaves this task to the person. A plan above it can say so too.
    async alone(space, ref, signal) {
      const issue = await showIssue(await resolveProject(space, signal), ref, signal);
      return !!issue && onlyTogether(tasks, issue, issue.parent?.uid, signal);
    },

    // The caretaker's own note on how a task stands.
    async say(space, ref, now, signal) {
      const project = await resolveProject(space, signal);
      if (now.state === "decide") {
        const issue = await showIssue(project, ref, signal);
        if (issue && await handedOver(tasks, issue, issue.parent?.uid, signal)) now = unasked(now);
      }
      await tasks.request("POST", `/api/v1/projects/${project.id}/issues/${ref}/metadata`,
        { signal, body: { actor: "caretaker", patch: { "nostreka.now": now } } });
    },

    // Every task that names this document as its source, in any project, also closed ones.
    async fromSource(key, signal) {
      const [{ data }, active] = await Promise.all([
        tasks.request("GET", "/api/v1/issues?meta=" + encodeURIComponent("nostreka.source=" + key), { signal }), activeProjects(signal)]);
      if (!Array.isArray(data?.issues)) fail(502, "Invalid Tasks list.");
      const known = new Map(data.issues.map(issue => [issue.uid, issue]));
      return (await Promise.all(data.issues.map(async issue => {
        const owner = active.find(row => row.id === issue.project_id || row.name === issue.project_name);
        if (!owner) return;
        const { ref, title } = task(issue);
        const { stage } = taskState({ ...issue, ...await blocking(issue, signal, { known }) });
        return { project: spaceId(owner.uid), ref, uid: issue.uid, title, stage };
      }))).filter(Boolean);
    },
    // Every task with a pull request that was handed over and is not merged yet.
    async handed(signal) {
      const { data } = await tasks.request("GET", "/api/v1/issues?meta=nostreka.pulls", { signal });
      const found = (Array.isArray(data?.issues) ? data.issues : []).map(issue => ({ issue, pulls: pullsOf(issue.metadata) })).filter(row => row.pulls.length);
      if (!found.length) return [];
      const active = await activeProjects(signal);
      return found.flatMap(({ issue, pulls }) => {
        const owner = active.find(row => row.id === issue.project_id || row.name === issue.project_name);
        return owner ? [{ ...boardRow(issue, spaceId(owner.uid)), pulls }] : [];
      });
    },
    async pullTask(space, ref, signal) {
      const project = await resolveProject(space, signal);
      const issue = await showIssue(project, ref, signal);
      if (!issue) fail(404, "Task unavailable.");
      const row = boardRow(issue, space.id);
      if (questionReasons(project.uid)) await inheritPause(tasks, [row], signal);
      return { ...row, pulls: pullsOf(issue.metadata) };
    },
    // What news about a task needs: the matter it belongs to and the conversation that leads it. The nearest task above it
    // names both when the task itself does not.
    async newsTask(space, ref, signal) {
      const project = await resolveProject(space, signal);
      const issue = await showIssue(project, ref, signal);
      if (!issue) fail(404, "Task unavailable.");
      let lead = caseOwner(issue.metadata), matter;
      const seen = new Set([issue.uid]);
      for (let uid = issue.parent?.uid; uid && !seen.has(uid) && (!lead || !matter);) {
        seen.add(uid);
        const { data } = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
        if (!data?.issue) break;
        matter ??= data.issue.title;
        lead ??= caseOwner(data.issue.metadata);
        uid = data.links?.find(link => link.type === "parent" && link.from?.uid === data.issue.uid)?.to?.uid;
      }
      return { uid: issue.uid, ref: issue.ref, title: issue.title, matter: matter ?? issue.title, lead };
    },
    async parentOf(uid, signal) {
      const { data } = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
      return data?.links?.find(link => link.type === "parent" && link.from?.uid === uid)?.to?.uid;
    },
    // Writes what `change` makes of the pull requests and the state of a task. Somebody else may write at the same moment, so
    // it builds on the revision it has read and starts again when there is a newer one. Nothing is written without a patch.
    async changePulls(space, ref, change, signal) {
      const project = await resolveProject(space, signal);
      const path = `/api/v1/projects/${project.id}/issues/${ref}`;
      for (let tries = 0; ; tries++) {
        const issue = await showIssue(project, ref, signal);
        if (!issue) fail(404, "Task unavailable.");
        const patch = change({ issue, metadata: issue.metadata ?? {}, pulls: pullsOf(issue.metadata) });
        if (!patch) return;
        const now = patch["nostreka.now"];
        if (now?.state === "decide" && await handedOver(tasks, issue, issue.parent?.uid, signal)) patch["nostreka.now"] = unasked(now);
        const { status } = await tasks.request("POST", path + "/metadata", { signal, ifMatch: `"rev-${issue.revision}"`, body: { actor: "nostreka", patch } });
        if (status !== 412) return;
        if (tries === 9) fail(409, "The task keeps changing. Try again.");
      }
    },
    // The task that a try to make one left behind, also a closed one.
    async findMade(attempt, signal) {
      const { data } = await tasks.request("GET", "/api/v1/issues?meta=" + encodeURIComponent(MADE_FROM + "=" + attempt), { signal });
      if (!Array.isArray(data?.issues)) fail(502, "Invalid Tasks answer.");
      return data.issues[0]?.uid;
    },
    async create(space, { title, body, metadata, once, priority, actor = "agent" }, signal) {
      const project = await resolveProject(space, signal);
      const { data } = await tasks.request("POST", `/api/v1/projects/${project.id}/issues`, { signal, once, body: { title, body, actor, metadata, priority, force_new: true } });
      if (!validRef(data?.issue?.short_id)) fail(502, "Invalid Tasks issue.");
      return data.issue.short_id;
    },
    // A repository's first task needs a project. A name that another repository uses gets the owner in front.
    async createProject(repository, signal) {
      const [owner, name] = repository.split("/").slice(-2);
      const taken = new Set((await activeProjects(signal)).map(row => row.name));
      const { data } = await tasks.request("POST", "/api/v1/projects", { signal,
        body: { name: taken.has(name) ? `${owner}-${name}` : name, alias: { identity: repository, kind: "git" }, actor: "agent" } });
      if (!data?.project?.uid) fail(502, "Invalid Tasks project.");
      return spaceId(data.project.uid);
    },
    // Creates a repository-free project for a person. Keeps Polish characters and spaces when valid;
    // falls back to a safe unique identifier if the ledger rejects or already uses that technical name.
    async createNamedProject(displayName, signal) {
      const trimmed = typeof displayName === "string" ? displayName.trim() : "";
      if (!trimmed) fail(400, "Project name is required.");
      const taken = new Set((await activeProjects(signal)).map(row => row.name.toLowerCase()));
      const base = trimmed.replaceAll("#", "-").replace(/\s+/g, " ").trim() || "project";
      let candidate = base;
      for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${base} ${i}`;
      const { data } = await tasks.request("POST", "/api/v1/projects", { signal,
        body: { name: candidate, actor: "owner" } });
      if (!data?.project?.uid || typeof data.project.name !== "string") fail(502, "Invalid Tasks project.");
      return { id: spaceId(data.project.uid), kataProject: data.project.name };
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

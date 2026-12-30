// SPDX-License-Identifier: MPL-2.0
// What a task tells the person: its stage, what is true now and how much they want to be involved.
// Every setting is its own metadata key in Tasks, so the person and an agent never overwrite each other.
import { createHash } from "node:crypto";
import { fail } from "../shared/seszat.mjs";

const flags = ["watch", "deep", "paused"];
const involvements = ["accept", "decide"];
// Why an agent may still ask about a task the person handed over.
const reasons = ["broken", "reserved", "hands"];
// What an agent can say about its work. The rest follows from the task itself.
const reported = new Set(["working", "review", "waiting", "check", "live", "release", "decide", "accept", "answered"]);
const LONGEST = 2000;
const ANSWERS = 6, LONGEST_ANSWER = 120, LONGEST_HINT = 300;

// The stages that Your turn shows.
export const awaitsPerson = stage => involvements.includes(stage);

const line = value => typeof value === "string" && value.trim() ? value.trim().slice(0, LONGEST) : undefined;

// The answers an agent offers to its question, the one it recommends first. The person's choice goes to the task as its label.
function answers(value) {
  if (!Array.isArray(value)) return;
  const rows = new Map();
  for (const row of value) {
    const label = line(typeof row === "string" ? row : row?.label), hint = line(row?.hint);
    if (label && label.length <= LONGEST_ANSWER && !rows.has(label)) rows.set(label, { label, ...(hint && { hint: hint.slice(0, LONGEST_HINT) }) });
  }
  return rows.size ? [...rows.values()].slice(0, ANSWERS) : undefined;
}

function now(value) {
  if (typeof value === "string") return { text: line(value) };
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  // An unzoned time would move the check when the home runs in a different time zone.
  const wake = value.state === "waiting" && typeof value.wakeAt === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(value.wakeAt)
    ? Date.parse(value.wakeAt) : NaN;
  return { stage: reported.has(value.state) ? value.state : undefined, text: line(value.text), next: line(value.next),
    ...(value.state === "decide" && { options: answers(value.options) }), ...(Number.isFinite(wake) && { wakeAt: new Date(wake).toISOString() }),
    // The tool that wrote this after a merge or a release. What an agent writes over it has none.
    ...(line(value.by) && { by: line(value.by) }),
    at: Number.isNaN(Date.parse(value.at)) ? undefined : new Date(value.at).toISOString() };
}

// Labels come as text in a list and as records in a single task.
export const labelsOf = issue => (Array.isArray(issue.labels) ? issue.labels : []).map(row => row?.label ?? row).filter(row => typeof row === "string");

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// Names the question or the result as the person sees it, so their answer cannot land on another one. Whatever else
// changes on the task leaves it alone. The last answer counts too, because the same words asked again are a new question.
export function askedOf(issue) {
  const { stage, text, next, options } = taskState({ ...issue, status: "open" });
  // Without options it stays what homes from before them wrote down.
  return digest([stage, text, next, text || next ? null : issue.body, issue.metadata?.["nostreka.answered"]?.at, ...(options ? [options] : [])]);
}

export function taskState(issue) {
  const metadata = issue.metadata ?? {};
  const { stage, ...said } = now(metadata["nostreka.now"]);
  const labels = labelsOf(issue);
  const involve = metadata["nostreka.involve"];
  return {
    stage: issue.status === "closed" ? "done" : metadata["nostreka.paused"] === true ? "paused" :
      labels.includes("needs-decision") ? "decide" : stage ?? (issue.blocked ? "blocked" : issue.owner ? "assigned" : "ready"),
    ...said,
    priority: Number.isInteger(issue.priority) ? issue.priority : undefined,
    ...Object.fromEntries(flags.filter(key => metadata["nostreka." + key] === true).map(key => [key, true])),
    involve: involvements.includes(involve) ? involve : undefined,
    // The person works on it only together with an agent. Under a plan set like this it is the title of the plan, or
    // empty when the plan belongs to another project. Its own field, because older clients know no other value of `involve`.
    together: involve === "together" || undefined,
    // The person handed it over and wants no questions about it. Under a plan like this it is written like `together`.
    trust: involve === "trust" || undefined,
    // The person said to get it done. The caretaker starts it.
    go: metadata["nostreka.go"] === true || undefined,
    labels: labels.length ? labels : undefined,
  };
}

// The metadata and the priority behind a change the person made. Undefined priority stays as it is.
export function taskChange(set) {
  if (!set || typeof set !== "object" || Array.isArray(set) || !Object.keys(set).length) fail(400, "Invalid task change.");
  const patch = {};
  let priority;
  for (const [key, value] of Object.entries(set)) {
    if (flags.includes(key) && typeof value === "boolean") patch["nostreka." + key] = value || null;
    else if (key === "involve" && ["report", "together", "trust", ...involvements].includes(value)) patch["nostreka.involve"] = value === "report" ? null : value;
    else if (key === "priority" && (value === null || (Number.isInteger(value) && value >= 0 && value <= 4))) priority = value;
    else fail(400, "Invalid task change.");
  }
  return { patch, priority };
}

// What the person sets on a plan covers everything under it, also what is added later or opened again below a part that is
// closed. The nearest `together` or `trust` counts. A `decide` on the way keeps the questions of that part.
export async function underPlans(tasks, rows, project, signal) {
  const { data } = await tasks.request("GET", "/api/v1/issues?meta=nostreka.involve", { signal });
  if (!Array.isArray(data?.issues)) fail(502, "Invalid Tasks list.");
  const plans = new Map(data.issues.map(issue => [issue.uid, { ...taskState(issue),
    // A plan of another project keeps its title to itself, because not everybody here may see that project.
    title: issue.project_id === project.id ? issue.title : "" }]));
  if (![...plans.values()].some(plan => plan.together || plan.trust)) return rows;
  const above = new Map(rows.map(row => [row.uid, row.parent]));
  const parentOf = async uid => {
    const { data } = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
    return data?.links?.find(link => link.type === "parent" && link.from?.uid === uid)?.to?.uid;
  };
  for (const row of rows) {
    if (row.together || row.trust) continue;
    const seen = new Set();
    let asks = row.involve === "decide";
    for (let uid = row.parent; uid && !seen.has(uid); uid = above.get(uid)) {
      seen.add(uid);
      const plan = plans.get(uid);
      if (plan?.together) row.together = plan.title;
      else if (plan?.trust && !asks) row.trust = plan.title;
      if (plan?.together || plan?.trust) break;
      asks ||= plan?.involve === "decide";
      if (!above.has(uid)) above.set(uid, await parentOf(uid));
    }
  }
  return rows;
}

// Whether the person handed this task over, by itself or with a plan above it.
export async function handedOver(tasks, issue, parent, signal) {
  const [row] = await underPlans(tasks, [{ ...taskState(issue), uid: issue.uid, parent }], { id: issue.project_id }, signal);
  return row.trust !== undefined;
}

// What an agent hears about such a task: in its order, with the person's answer and when the home refuses a question.
export const trusted = "The person trusts you to handle this without them. See it through as well as you can, decide yourself what you would otherwise ask, and record choices they might want to change, with the reason, in `nostreka.decisions`. " +
  "Check the result yourself and close the task, unless its `nostreka.involve` is `accept`. This is no order to close it unfinished, and no consent to spend money, delete the only copy of data, " +
  "write to somebody in their name, give an outsider access or risk that they lose access. Look first for a way that needs none of that, such as a copy before you delete. " +
  "Set `decide` only with one of these as `reason` in `nostreka.now`: `broken` when something that worked is broken, data is being lost or an outsider has access and you cannot repair it, " +
  "`reserved` when there is no way around something from that list, or `hands` when only the person can do it, such as typing a password only they know. " +
  "For `reserved` and `hands` finish everything else first, then ask once and only about that. Time that passed, a new version or a problem that is still unsolved is no reason.";

const questioning = /^(\/api\/v1\/projects\/[^/]+\/issues)(?:\/([^/]+)\/(?:metadata|labels))?$/;

// The task a link names: by its ID, as project#ref or as a ref in the same project.
async function linkedTask(tasks, issues, ref, signal) {
  const [, name, short] = /^([^#]+)#(.+)$/.exec(ref) ?? [];
  let path = `${issues}/${encodeURIComponent(ref)}`;
  if (/^[a-z0-9]{26}$/i.test(ref)) path = `/api/v1/issues/${ref}`;
  else if (name) {
    const project = (await tasks.request("GET", "/api/v1/projects", { signal })).data?.projects?.find(row => row.name === name);
    if (!project) return;
    path = `/api/v1/projects/${project.id}/issues/${encodeURIComponent(short)}`;
  }
  return (await tasks.request("GET", path, { signal })).data?.issue;
}

// An agent's question on a task the person handed over needs a serious reason. The home's own questions do not come this way.
export async function needsNoQuestion(tasks, method, pathname, body, signal) {
  const [, issues, ref] = method === "POST" && questioning.exec(pathname) || [];
  if (!issues) return;
  let input;
  try { input = JSON.parse(body); } catch { return; }
  const said = (ref ? input?.patch : input?.metadata)?.["nostreka.now"];
  const asks = said?.state === "decide" && !reasons.includes(said.reason);
  // The label has no place for a reason.
  if (!asks && ![input?.label, ...(Array.isArray(input?.labels) ? input.labels : [])].includes("needs-decision")) return;
  let issue, parent;
  if (ref) {
    const { data } = await tasks.request("GET", `${issues}/${ref}`, { signal });
    issue = data?.issue;
    parent = data?.links?.find(link => link.type === "parent" && link.from?.uid === issue?.uid)?.to?.uid;
  } else {
    const link = Array.isArray(input?.links) && input.links.find(link => link?.type === "parent");
    issue = { metadata: input?.metadata };
    parent = typeof link?.to_ref === "string" ? (await linkedTask(tasks, issues, link.to_ref, signal))?.uid : undefined;
  }
  if (!issue || !await handedOver(tasks, issue, parent, signal)) return;
  return { status: 409, error: { code: "handed_over", message: "Nothing was saved, because the person does not want to be asked about this. " + trusted } };
}

const closing = /^(\/api\/v1\/projects\/[^/]+\/issues\/[^/]+)\/actions\/close$/;

// An agent's close waits while the person wants to accept the result first. They accept it in Nostreka, which does not come this way.
export async function awaitsAcceptance(tasks, method, pathname, signal) {
  const [, path] = method === "POST" && closing.exec(pathname) || [];
  if (!path) return;
  const issue = (await tasks.request("GET", path, { signal })).data?.issue;
  if (issue?.status !== "open" || taskState(issue).involve !== "accept") return;
  return { status: 409, error: { code: "awaiting_acceptance", message: "The person wants to accept this result before the task closes. " +
    'Leave it open and set nostreka.now to {"state":"accept","text":"<what works now>","next":"<what to try>"}.' } };
}

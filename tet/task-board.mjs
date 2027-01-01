// SPDX-License-Identifier: MPL-2.0
// What a task tells the person: its stage, what is true now and how much they want to be involved.
// Every setting is its own metadata key in Tasks, so the person and an agent never overwrite each other.
import { createHash } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { limits, questions, recording } from "./autonomy.mjs";

const flags = ["watch", "deep", "paused"];
const involvements = ["accept", "decide"];
// Why an agent may still ask about a task the person handed over. These count on every other task too.
const serious = ["reserved", "hands", "broken"];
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

function now(value, updatedAt) {
  if (typeof value === "string") return { text: line(value) };
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  // An unzoned time would move the check when the home runs in a different time zone.
  const at = Date.parse(value.at ?? (value.consulting ? updatedAt : undefined));
  const consulting = value.state === "waiting" && value.consulting === true && Number.isFinite(at);
  const wake = consulting ? at + 3600000 : value.state === "waiting" && typeof value.wakeAt === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(value.wakeAt)
    ? Date.parse(value.wakeAt) : NaN;
  return { stage: reported.has(value.state) ? value.state : undefined, text: line(value.text), next: line(value.next),
    ...(consulting && { consulting }),
    ...(value.state === "decide" && { options: answers(value.options) }), ...(Number.isFinite(wake) && { wakeAt: new Date(wake).toISOString() }),
    // The tool that wrote this after a merge or a release. What an agent writes over it has none.
    ...(line(value.by) && { by: line(value.by) }),
    at: Number.isNaN(at) ? undefined : new Date(at).toISOString() };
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

export function caseOwner(metadata) {
  const owner = metadata?.["nostreka.caseOwner"];
  if (line(owner?.threadId) && line(owner.environmentId)) return { threadId: owner.threadId, environmentId: owner.environmentId };
}

// What a task with parts says about the whole matter: what works, what comes next and what holds it. Its own key, because
// `nostreka.now` carries questions and waits. Without a time nobody could tell what changed since.
function caseSummary(value, updatedAt) {
  const at = Date.parse(value?.at), said = Object.fromEntries(["works", "next", "holds"].map(key => [key, line(value?.[key])]).filter(([, text]) => text));
  // An agent can write a time that is still to come, which would hide later changes.
  if (Number.isFinite(at) && Object.keys(said).length) return { ...said, at: new Date(Math.min(at, Date.parse(updatedAt) || at)).toISOString() };
}

export function taskState(issue) {
  const metadata = issue.metadata ?? {};
  const { stage, ...said } = now(metadata["nostreka.now"], issue.updated_at);
  const labels = labelsOf(issue);
  const involve = metadata["nostreka.involve"], owner = caseOwner(metadata), summary = caseSummary(metadata["nostreka.summary"], issue.updated_at);
  return {
    stage: issue.status === "closed" ? "done" : metadata["nostreka.paused"] === true ? "paused" :
      labels.includes("needs-decision") ? "decide" : stage ?? (issue.blocked ? "blocked" : issue.owner ? "assigned" : "ready"),
    ...said,
    ...(owner && { caseOwner: owner.threadId }),
    ...(summary && { summary }),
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

// Finds what the person set for a task or on a plan above it. That covers everything under the plan, also what is added later
// or opened again below a part that is closed. The nearest `together` or `trust` counts. A `decide` on the way keeps the
// questions of that part, which `asks` tells.
async function plansAbove(tasks, rows, project, signal) {
  const { data } = await tasks.request("GET", "/api/v1/issues?meta=nostreka.involve", { signal });
  if (!Array.isArray(data?.issues)) fail(502, "Invalid Tasks list.");
  const plans = new Map(data.issues.map(issue => [issue.uid, { ...taskState(issue),
    // A plan of another project keeps its title to itself, because not everybody here may see that project.
    title: issue.project_id === project.id ? issue.title : "" }]));
  const above = new Map(rows.map(row => [row.uid, row.parent]));
  const parentOf = async uid => {
    const { data } = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
    return data?.links?.find(link => link.type === "parent" && link.from?.uid === uid)?.to?.uid;
  };
  const nearest = async ({ together, trust, involve, parent }) => {
    if (together || trust) return { together, trust };
    const seen = new Set();
    let asks = involve === "decide";
    for (let uid = parent; uid && !seen.has(uid); uid = above.get(uid)) {
      seen.add(uid);
      const plan = plans.get(uid);
      if (plan?.together) return { together: plan.title };
      if (plan?.trust) return asks ? { asks } : { trust: plan.title };
      asks ||= plan?.involve === "decide";
      if (!above.has(uid)) above.set(uid, await parentOf(uid));
    }
    return { asks };
  };
  return { nearest, any: [...plans.values()].some(plan => plan.together || plan.trust) };
}

export async function inheritPause(tasks, rows, signal) {
  // Keep an explicit pause intact when the parent resumes. A closed or remote parent can be absent from this board.
  const known = new Map(rows.map(row => [row.uid, row]));
  for (const row of rows) {
    if (row.stage === "done") continue;
    const seen = new Set([row.uid]);
    for (let uid = row.parent; uid && !seen.has(uid);) {
      seen.add(uid);
      if (!known.has(uid)) {
        const { data } = await tasks.request("GET", `/api/v1/issues/${encodeURIComponent(uid)}`, { signal });
        const parent = data?.links?.find(link => link.type === "parent" && link.from?.uid === uid)?.to?.uid;
        known.set(uid, { paused: data?.issue?.metadata?.["nostreka.paused"] === true, parent });
      }
      const plan = known.get(uid);
      if (plan.paused) {
        Object.assign(row, { paused: true, inheritedPause: true, stage: "paused" });
        break;
      }
      uid = plan.parent;
    }
  }
}

export async function underPlans(tasks, rows, project, signal, care = false) {
  if (care) await inheritPause(tasks, rows, signal);
  const { nearest, any } = await plansAbove(tasks, rows, project, signal);
  if (any) for (const row of rows) {
    const { together, trust } = await nearest(row);
    if (together !== undefined) row.together = together;
    if (trust !== undefined) row.trust = trust;
  }
  return rows;
}

async function settingOf(tasks, issue, parent, signal) {
  const row = { ...taskState(issue), uid: issue.uid, parent };
  return (await plansAbove(tasks, [row], { id: issue.project_id }, signal)).nearest(row);
}

// Whether the person handed this task over, by itself or with a plan above it.
export const handedOver = async (...args) => (await settingOf(...args)).trust !== undefined;

// Whether the person works on this task only together with an agent, by itself or with a plan above it.
export const onlyTogether = async (...args) => (await settingOf(...args)).together !== undefined;

// What an agent hears about such a task: in its order, with the person's answer and when the home refuses a question.
export const trusted = "The person trusts you to handle this without them. See it through as well as you can, and decide yourself what you would otherwise ask. " + recording + " " +
  `Check the result yourself and close the task, unless its \`nostreka.involve\` is \`accept\`. This is no order to close it unfinished, and no consent to ${limits}. ` +
  "Look first for a way that needs none of that, such as a copy before you delete. " + questions(serious) + "\n\n" +
  "For `reserved` and `hands` finish everything else first, then ask once and only about that. Time that passed or a new version is no reason.";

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

const refuse = (code, message) => ({ status: 409, error: { code, message: "Nothing was saved. " + message } });

// Only a conversation with the person can start a case. Workers inherit its address when adding parts.
// ntsk appends the thread on claims and comments alike. The owner can do the work alone,
// but a comment from it must never displace another worker, even on a standalone task.
export async function caseWrite(tasks, { method, pathname, body, headers }, signal, reasonsIn, conversation) {
  const [, issues, ref] = method === "POST" && questioning.exec(pathname) || [];
  if (!issues || pathname.endsWith("/labels")) return;
  let input;
  try { input = JSON.parse(body); } catch { return; }
  const metadata = ref ? input?.patch : input?.metadata;
  const ids = metadata?.["seszat.threads"];
  const threadId = headers?.["x-seszat-thread-id"];
  if (ref ? !Array.isArray(ids) || ids.length < 2 : !threadId && !input?.links?.length) return;
  const project = (await tasks.request("GET", "/api/v1/projects", { signal })).data?.projects?.find(row => String(row.id) === issues.split("/")[4]);
  if (!project || !reasonsIn(project.uid)) return;
  let owner;
  if (ref) {
    const { data } = await tasks.request("GET", `${issues}/${ref}`, { signal });
    owner = caseOwner(data?.issue?.metadata);
    if (!owner || !ids.includes(owner.threadId)) return;
  } else {
    const link = Array.isArray(input?.links) && input.links.find(link => link?.type === "parent");
    const parent = typeof link?.to_ref === "string" && await linkedTask(tasks, issues, link.to_ref, signal);
    owner = caseOwner(parent?.metadata) ?? (threadId && await conversation(threadId, metadata));
    if (!owner) return;
    input.metadata = { ...metadata, "nostreka.caseOwner": owner };
  }
  if (Array.isArray(ids) && ids.some(id => id !== owner.threadId)) {
    (ref ? input.patch : input.metadata)["seszat.threads"] = ids.filter(id => id !== owner.threadId);
  }
  return Buffer.from(JSON.stringify(input));
}

// How to ask the conversation that leads a matter, for the tasks where it can still answer.
export function consultation(lead, name) {
  if (!lead) return "";
  return `The conversation t3-thread://v1/${lead.threadId} leads the matter of ${name}. Ask it only about a choice that changes other parts, contradicts what was agreed or needs what the person meant. ` +
    `First set \`nostreka.now\` to {"state":"waiting","consulting":true,"text":"<question and options>","next":"<your recommendation>","at":"<UTC time now>"}. Then call \`seszat_thread_send\` with ` +
    JSON.stringify({ environmentId: lead.environmentId, threadId: lead.threadId, message: `${name}: <question, options, your recommendation>. Reread the case record. Answer with seszat_thread_send to thread <your thread ID>.` }) +
    " and end your turn once nothing else can go on. The home does not forward the question. The answer comes to your thread. After an hour of silence you are told to go on with your recommendation. " +
    "Ask once. A late answer changes the work only when it shows harm or contradicts the person's words. Its consent is not the person's consent, so never record it as theirs. " +
    "Send it no news of progress, except when a stage of the matter works and is checked, a date the person was given has passed or the plan has changed. Then give it the facts: what works or changed, what the person can do now and what comes next. It tells them with `share_news`. If it is closed, use `share_news` yourself.\n\n";
}

// An agent's question needs a serious reason where a caretaker is on and on every task the person handed over. Only the
// person's answer in Nostreka makes a task `answered`. The home's own writes do not come this way. `reasonsIn` tells the
// reasons that count in a project by its UID, and nothing where no caretaker is on.
export async function needsNoQuestion(tasks, method, pathname, body, signal, reasonsIn = () => undefined) {
  const [, issues, ref] = method === "POST" && questioning.exec(pathname) || [];
  if (!issues) return;
  let input;
  try { input = JSON.parse(body); } catch { return; }
  const said = (ref ? input?.patch : input?.metadata)?.["nostreka.now"];
  // The label has no place for a reason.
  const labelled = [input?.label, ...(Array.isArray(input?.labels) ? input.labels : [])].includes("needs-decision");
  const asks = said?.state === "decide" && !serious.includes(said.reason), answers = said?.state === "answered";
  if (!asks && !labelled && !answers) return;
  const found = (await tasks.request("GET", "/api/v1/projects", { signal })).data?.projects?.find(row => String(row.id) === issues.split("/")[4]);
  const reasons = found && reasonsIn(found.uid);
  if (answers && reasons) return refuse("not_answered", "Only the person's own answer in Nostreka sets `answered`. If they decided in this conversation, put their words on each task the answer covers as a comment, " +
    "write `nostreka.now` without `state`, remove the label `needs-decision`, set `nostreka.go` to true and release the claim with `ntsk unassign`. The caretaker starts from there. If you carry it out yourself, set `working`.");
  if (!asks && !labelled) return;
  let issue, parent;
  if (ref) {
    const { data } = await tasks.request("GET", `${issues}/${ref}`, { signal });
    issue = data?.issue;
    parent = data?.links?.find(link => link.type === "parent" && link.from?.uid === issue?.uid)?.to?.uid;
  } else {
    const link = Array.isArray(input?.links) && input.links.find(link => link?.type === "parent");
    issue = { metadata: input?.metadata };
    const plan = typeof link?.to_ref === "string" ? await linkedTask(tasks, issues, link.to_ref, signal) : undefined;
    parent = plan?.uid;
    if (caseOwner(plan?.metadata)) issue.metadata = { ...issue.metadata, "nostreka.caseOwner": caseOwner(plan.metadata) };
  }
  if (!issue) return;
  const setting = await settingOf(tasks, issue, parent, signal);
  const advice = () => "\n\n" + consultation(caseOwner(issue.metadata), found.name + "#" + (issue.short_id ?? "new"));
  if (setting.trust !== undefined) return refuse("handed_over", "The person does not want to be asked about this. " + trusted + (reasons ? advice() : ""));
  // The person asked to take part in these.
  if (!reasons || setting.together !== undefined || setting.asks) return;
  if (!labelled && reasons.includes(said.reason) && (said.reason !== "product" || (typeof said.notice === "string" && said.notice.trim()))) return;
  return refuse("needs_reason", (labelled ? "The label `needs-decision` has no place for a reason, so ask with `decide` in `nostreka.now`. " :
    said.reason === "product" ? "`product` needs `notice` beside it: one sentence on what the person would notice. If there is nothing to say there, decide yourself. " : "This question has no reason that counts here. ") +
    "Decide it yourself. " + recording + " If it changes other parts of the same matter, ask the conversation that leads it. " + questions(reasons) + advice());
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

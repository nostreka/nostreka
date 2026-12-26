// SPDX-License-Identifier: MPL-2.0
// What a task tells the person: its stage, what is true now and how much they want to be involved.
// Every setting is its own metadata key in Tasks, so the person and an agent never overwrite each other.
import { fail } from "../shared/seszat.mjs";

const flags = ["watch", "deep", "paused"];
const involvements = ["accept", "decide"];
// What an agent can say about its work. The rest follows from the task itself.
const reported = new Set(["working", "review", "waiting", "check", "live", "release", "decide", "accept", "answered"]);
const LONGEST = 2000;

// The stages that Your turn shows.
export const awaitsPerson = stage => involvements.includes(stage);

const line = value => typeof value === "string" && value.trim() ? value.trim().slice(0, LONGEST) : undefined;

function now(value) {
  if (typeof value === "string") return { text: line(value) };
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  // An unzoned time would move the check when the home runs in a different time zone.
  const wake = value.state === "waiting" && typeof value.wakeAt === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(value.wakeAt)
    ? Date.parse(value.wakeAt) : NaN;
  return { stage: reported.has(value.state) ? value.state : undefined, text: line(value.text), next: line(value.next),
    ...(Number.isFinite(wake) && { wakeAt: new Date(wake).toISOString() }),
    at: Number.isNaN(Date.parse(value.at)) ? undefined : new Date(value.at).toISOString() };
}

// Labels come as text in a list and as records in a single task.
export const labelsOf = issue => (Array.isArray(issue.labels) ? issue.labels : []).map(row => row?.label ?? row).filter(row => typeof row === "string");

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
    else if (key === "involve" && ["report", ...involvements].includes(value)) patch["nostreka.involve"] = value === "report" ? null : value;
    else if (key === "priority" && (value === null || (Number.isInteger(value) && value >= 0 && value <= 4))) priority = value;
    else fail(400, "Invalid task change.");
  }
  return { patch, priority };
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

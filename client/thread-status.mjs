// SPDX-License-Identifier: MPL-2.0
const time = date => Date.parse(date?.toJSON?.() ?? date) || 0;

// Seszat accepts a recovery only for the last run that started, and only for the renewal its provider named.
// Without one the conversation keeps the plain error.
function limitOf({ thread, runs, turnItems, runtimeRequests }, personal) {
  const run = runs.findLast(r => r.threadId === thread.id && r.status !== "queued" &&
    (r.status !== "cancelled" || r.startedAt));
  if (run?.status !== "failed" || thread.archivedAt || thread.settledOverride === "settled" ||
      runtimeRequests?.some(r => r.status === "pending")) return;
  const failure = turnItems.filter(item => item.type === "error" && item.status === "failed" &&
    item.runId === run.id && item.nodeId === run.rootNodeId)
    .reduce((last, item) => !last || time(item.updatedAt) >= time(last.updatedAt) ? item : last, null)?.failure;
  if (failure?.class !== "usage_limit" || time(failure.resetAt) <= time(run.completedAt ?? run.requestedAt)) return;
  const { resetAt } = failure;
  const recovery = thread.limitRecovery;
  const resumes = recovery?.runId === run.id && recovery.resetAt === resetAt && recovery.autoResume;
  const snoozedUntil = time(personal?.snoozedUntil);
  return { runId: run.id, resetAt, snoozed: snoozedUntil === time(resetAt),
    // A longer snooze also holds back the resumed work.
    resumesAt: resumes ? snoozedUntil > time(resetAt) ? new Date(snoozedUntil).toISOString() : resetAt : undefined };
}

// Adapted from T3 Code, client-runtime/state/contextWindow.ts (MIT, see seszat/T3-LICENSE).
function contextOf({ thread, runs, attempts, providerTurns, providerThreads, turnItems }) {
  const active = providerThreads?.find(p => p.id === thread.activeProviderThreadId);
  if (!active) return;
  const rewound = new Set(runs.filter(r => r.status === "rolled_back").map(r => r.id));
  const dropped = new Set(attempts?.filter(a => rewound.has(a.runId)).map(a => a.id));
  let usage = active.contextUsage && { ...active.contextUsage, updatedAt: active.updatedAt };
  const reports = providerTurns?.filter(turn => turn.tokenUsage && turn.providerThreadId === active.id &&
    !dropped.has(turn.runAttemptId)).map(turn => turn.tokenUsage) ?? [];
  if (reports.length) usage = reports.reduce((a, b) => time(b.updatedAt) >= time(a.updatedAt) ? b : a);
  const compaction = turnItems.findLast(item => item.type === "compaction" && item.status === "completed" &&
    (item.providerThreadId == null || item.providerThreadId === active.id));
  let used = usage?.usedTokens;
  // An earlier report counts what the compaction just removed.
  if (compaction && time(compaction.completedAt ?? compaction.updatedAt) > time(usage?.updatedAt)) used = compaction.afterTokenCount;
  if (!Number.isFinite(used)) return;
  const max = usage?.maxTokens || undefined;
  // Providers that compact on their own never reach the end of the window.
  return { used, max, nearlyFull: !!max && used >= 0.9 * Math.min(max, usage.autoCompactThreshold ?? max) };
}

export function threadStatus(projection, personal) {
  const { thread, providerThreads } = projection;
  const goal = providerThreads?.find(p => p.id === thread.activeProviderThreadId)?.goal;
  return { limit: limitOf(projection, personal), context: contextOf(projection),
    goal: goal ? { objective: goal.objective, status: goal.status } : undefined };
}

// What Seszat accepts from each provider. It refuses every Antigravity control, and a pause or resume of a Claude goal.
export function goalControls(goal, driver, running) {
  const pauses = driver === "codex" || driver === "opencode";
  return { canPause: pauses && goal.status === "active",
    // Resuming stops other work, so it waits until the thread is idle.
    canResume: pauses && !running && !["active", "complete"].includes(goal.status),
    canClear: pauses || driver === "claudeAgent" };
}

// `/compact` runs on the thread's own model. `/goal` goes out as a message, to the model chosen for the next one.
export function threadCommands({ started, freshContext, current, next }) {
  const offers = (provider, name) => !!provider?.slashCommands?.some(command => command.name === name);
  return { compact: started && offers(current, "compact"), clear: started && freshContext === true,
    goal: ["codex", "claudeAgent"].includes(next?.driver) || offers(next, "goal") };
}

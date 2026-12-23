---
name: parallel-agents
description: "Use to split independent work across agents, assign a review, coordinate results or hand work to another session."
for: work
---

# Parallel Agents

Delegate work that can advance independently while you keep moving. Keep
trivial or indivisible work local. The parent owns the final judgment,
integration and conversation with the user.

## Divide the work

Give each agent a distinct result to deliver. For example, one can check
an API contract while another traces its callers. Settle shared design
decisions before splitting implementation. Give writers separate worktrees
or non-overlapping files. Worktrees still share live systems, so one
coordinator sequences changes to the same deployment.

Follow Seszat's orchestration instructions and the `delegate_task` contract
for permissions, routing and task lifecycle. Choose the smallest sufficient
capability tier and honor any required model family constraints.

## Brief each agent

State the goal, scope and paths, authoritative sources, permitted edits,
constraints and expected result. Identify the work with a short title and
the appropriate role. For read-only work, say so explicitly in the brief.
Point to artifacts by path to keep unrelated history out of the conversation.

For independent review, use a fresh agent that did not produce the change.
Provide the original request, the exact range and a single file containing
the diff. When reviewing delegated work, pass the authors' task IDs in
`differentFromTaskIds` to exclude their model families. Report an unmet
independence requirement if no eligible reviewer is available.

## Coordinate and integrate

Resolve ordinary ambiguities within the brief. Surface decisions that
change scope or require additional authority. Before yielding with work
outstanding, make sure someone owns the next action and can resume it.
Keep any task claims and remaining obligations current in Tasks.

Inspect the changes and supporting evidence yourself. Reconcile conflicting
findings against the original request and verify the combined behavior
with `verifying`. Report material decisions and any remaining uncertainty.

## Hand off between sessions

Continue in the same session when the next step depends on its context.
Start fresh for unrelated work. When work moves to another session, leave
the current state, remaining work, binding decisions and relevant skills
on the ticket or in the project's Space. Link supporting artifacts and
keep secrets out of the handoff.

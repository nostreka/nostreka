---
name: orchestrating
description: "Use when the user asks to orchestrate an explicit set of Tasks tickets through one conversation."
for: work
---

# Orchestrating

The root carries the requested Tasks work through one ordinary conversation.
Task state, claims and evidence remain in Tasks. The root owns scope,
sequencing, integration and delivery. Use `nostreka-work` for the tracker and
governing project documents, and `parallel-agents` for delegated work.

## Establish the work

Read the selected tasks by their stable UIDs and inspect their current
details, dependencies and claims. A captured title or qualified reference can
have changed; the UID identifies the task. Include in-scope blockers in the
work and report external dependencies without silently expanding the request.

Attach the locations each task needs. Tasks project sources expose backlogs;
attaching one starts no work and does not make its repository writable.
Task links and queued requests survive detaching a source. Conversations may
have several sources and locations, or none.

Choose the smallest useful split. Keep work that needs the root's context
local and delegate independent slices through `delegate_task`. State the
assigned task, location scope, constraints and expected result. Shared
locations need non-overlapping edit ownership; use a separately prepared
worktree when a child needs isolation. Preparation supplies a workspace,
not permission to execute tasks outside the brief.

## Coordinate and integrate

Claim work with `ntsk` under the actual worker's identity. A parent and child
must agree which one owns each task; Seszat does not acquire a separate task
lease on their behalf. Give each child a capability tier and any required hard
family constraints, following `parallel-agents`.

A child returns its result in the final response. Continue the same task ID for
corrections, read a result when it is needed, and close the child when no
follow-up remains. An accepted or queued child is still outstanding work;
retain its handle instead of creating a duplicate. Ordinary conversation
requests can queue behind a busy turn and be withdrawn through that queue.

Inspect the actual changes and evidence before integrating. Claims and task
status are Tasks facts; a completed child run alone does not finish a task.
For an independent review, explicitly assign the landed range and use the
family constraints described by `parallel-agents`. Assess concrete findings
against the task's scope and resolve confirmed defects.

One root sequences changes to a shared live runtime. Independent source work
and builds may overlap; deployment follows the owning repository and runtime
policy, retaining any repository-specific confirmation boundary.

## Finish

Record the result and meaningful verification in Tasks and release the claim
when handing unfinished work back. Preserve the reason and next action for a
blocked task; do not mark it complete because its worker stopped.

Complete the authorized delivery path for every requested task according to
the owning repository and runtime rules. Report task outcomes, the delivered
revision and any exact remaining limitation. In every progress update to the
user, say where the set stands ("task 3 of 5") and end with the one concrete
next action.

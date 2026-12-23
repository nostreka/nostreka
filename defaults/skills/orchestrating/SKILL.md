---
name: orchestrating
description: "Use to coordinate dependent work across tasks or repositories, or to resume a multi-stage effort across sessions."
for: work
---

# Orchestrating

One coordinator owns scope, sequencing, integration and delivery. Keep a
single bounded change in `implementing`. For a larger effort, identify the
requested outcomes, what can proceed independently and which conditions
must hold before the next step.

## Establish or resume the work

Start from the request and its existing source of truth. For Tasks, use
`nostreka-work` and stable task UIDs to check dependencies and claims.
When a parent ticket spans projects, follow its links to the relevant
work. Sharing a Space does not bring other projects or their backlogs
into scope. Keep external dependencies visible without expanding the request.

When resuming, compare the handoff with current branches, open and merged
PRs, active assignments and the relevant deployed state. Check which
decisions and permissions still apply. Reuse ongoing work and resolve
unclear ownership before taking over a claim or opening a duplicate PR.

## Coordinate and integrate

Attach the locations needed by the work. Use `parallel-agents` for independent
slices. Agree who owns each task and any tracker claim. A delegated run
does not acquire a Tasks claim automatically. Inspect the changes and
evidence before integrating them.

If a shared contract or dependency changes, determine which assignments,
completed results and checks relied on the old assumption. Update affected
workers before integration and recheck those results with `verifying`.
Leave unrelated work running.

One coordinator sequences changes to a shared live system. Source work and
builds may overlap. Where versions coexist, use `migrating` to decide when
dependent changes can go live. A ready ticket alone cannot establish that
a service has been deployed.

## Finish or hand over

Follow each repository's authorized delivery path. Record outcomes and
evidence in the owning tracker when applicable. When handing unfinished
work back, release your claim as appropriate and leave the reason, next
action and who owns it.

Keep the handoff in the existing task or conversation. Link the relevant
revisions and PRs, distinguish merged work from live changes, and note
any remaining data migration, approval or verification. Keep durable
decisions in the project's documentation. Report progress in terms of
what is usable, what is blocked and what happens next.

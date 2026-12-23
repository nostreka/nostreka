---
name: implementing
description: "Use to implement a requested change, ticket, specification or delegated assignment through its authorized completion."
for: work
---

# Implementing

Build the requested outcome, verify the affected behavior and complete the
authorized delivery path. The request or assigned brief defines scope; a
session boundary does not define completion.

## Establish the work

For a ticket, claim it through `nostreka-work` and read its brief and relevant
governing decisions. For a small direct request, establish the outcome and
constraints from the conversation without creating unnecessary records.
Read the code and documentation needed for this change. Use `planning` for
unresolved consequential choices, rather than replaying decisions already made.

Use a mutable worktree for edits and checks. The runtime instructions own
location attachment, worktree preparation and git authority; follow that path
before edits and checks.

## Build the result

Follow the existing design, project conventions and settled behavior. Choose
the simplest implementation that meets the requirements. Delegate independent
slices through Seszat when useful, using `parallel-agents` to give each child
an exclusive scope while continuing work that needs your context.

Exercise meaningful completed chunks with the smallest relevant check. Reuse
valid results for unchanged content; rerun affected checks after a relevant
edit or failure. New tests follow the runtime's and repository's test policy.
A regression check observed failing before the fix can establish causality; a
feature or acceptance check written after implementation can also provide useful
evidence.

When the code or an API contradicts the plan, determine which assumption no
longer holds. Resolve ordinary implementation choices within the user's intent
and update affected documentation. Ask when an unresolved choice changes
scope, product behavior or authority; continue independent work meanwhile.
Work that standing access and the configured path cover end to end is part of
the task; asking permission for routine authorized steps is noise. When the
normal path is missing (an absent grant, an unconfigured integration, a
credential that does not exist), report the gap instead of improvising around it.
When an approach stops producing progress, investigate with `debugging` instead
of repeating the same attempt or guessing an architectural cause from a count.

## Verify and deliver

Use `verifying` to connect completion claims to actual evidence. For a warranted
independent review, use `reviewing`, assess its findings against the requested
scope, and resolve the confirmed defects before delivery.

The runtime and repository instructions own the delivery boundary. Continue
through the authorized delivery path rather than stopping at an intermediate
draft when delivery is in scope. Where full delivery authority is granted,
continue through CI and merge; where confirmation is required before push,
merge, or release, prepare the edits and checks and ask at that exact boundary.
Limited requests, drafts and discardable experiments end at their stated
boundary.

Track existing CI runs and pull requests by their run or revision identities,
and fix failures caused by the change. Where `watch_pull_request` is available,
it is the way to wait for a pull request, and with `until: "merge-checks"` also
for the base branch's CI after the merge. If completion needs unavailable
access or a human-only step, report exactly what is proved, what remains and
the next action. A session handoff must transfer the remaining obligation
explicitly.

Close the ticket with the result and meaningful evidence once its requested
outcome is delivered and you have checked it. A remaining check that only the
owner can make does not keep it open; `nostreka-work` says how to hand it over.

## Good scout

When the work exposes recurring friction (an unprepared worktree, a broken
bootstrap or test command, a stale path, a mechanical repository mistake, a
missing basic tool), fix its cause in the owning source so the next agent gets
the correction. Apply an obvious, trivial, in-scope fix on the spot and mention
it in the report. When the correction needs design, broader changes, or
authority you lack, create or update an actionable ticket in the owning
project's Work record before closing the task: symptom, trigger, any workaround
used and the expected durable fix. Reuse an existing ticket for the same problem.
A normal documented setup step is not a defect; missing or broken setup
automation is.

A workaround that unblocks the task leaves that obligation open; shell history,
session notes and a passing retry do not discharge it. Make tool and setup
corrections through their owning source, never by ad-hoc installation or by
editing generated configuration.

## Integration and report

For merge or rebase conflicts, read the intent on both sides and preserve both
where compatible. Where they conflict, resolve according to the task's goal
and report a material trade-off. Check the affected integrated behavior and
finish the authorized operation; do not treat a difficult conflict as completion.

Report the concrete change, verification result, delivery state and any
material interpretation or remaining limitation. Keep routine implementation
details in the artifact rather than turning them into a long completion report.

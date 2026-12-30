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

Establish the requested outcome, acceptance criteria and delivery boundary.
For a ticket, read its brief and decisions and follow its own tracker's
claim rules. Use `nostreka-work` for Tasks. A direct request can stay in
the conversation.

Read the relevant code and documentation. Use `researching` to trace an
unfamiliar flow when the affected callers are unclear. Before a risky change,
use `verifying` to identify what must keep working. Use `migrating` for
changes to stored formats or contracts shared by coexisting versions.
Reserve `planning` for unresolved consequential choices.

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

Use `verifying` to connect completion claims to actual evidence. Look at an
interface you have changed. A pull request gets its independent review once you
hand it over, so arrange none before. Arrange one with `reviewing` for work
without a pull request that is costly to get wrong, or when the answer to
handing over asks you to.

The runtime and repository instructions own the delivery boundary. Continue
through the authorized delivery path rather than stopping at an intermediate
draft when delivery is in scope. Where full delivery authority is granted, hand
the pull request over or, where nothing takes it, continue through CI and merge;
where confirmation is required before push, merge, or release, prepare the
edits and checks and ask at that exact boundary. Limited requests, drafts and
discardable experiments end at their stated boundary.

Track existing CI runs and pull requests by their run or revision identities,
and fix failures caused by the change.

Hand over a finished and tested pull request with the tool the person's rules
name for that, otherwise with `hand_over_pull_request` where it is available.
The answer says whether somebody reviews it and what you do next. Once the tool
accepts a pull request, leave its review and delivery to the tool. Continue any
work already requested in this thread that can proceed without the result, even
within the same task. End the turn when no such work remains. If a review
sends faults back, check each one, repair what is right, push and hand the pull
request over again. If you leave one out because it is wrong, say why in a
comment on the task, where the next reviewer reads it. When all are wrong,
change nothing: have a fresh subagent judge that. It records its own verdict
for the same commit with `record_review`.

Leave a pull request alone that the person wants to choose from or look at
first. Set its task to `decide` with the reason `product`, name it in your
report and say which one you would take. Close the others once they have
picked.

When you do have to wait for a pull request yourself, `watch_pull_request` is
the way where it is available, and with `until: "merge-checks"` also for the
base branch's CI after the merge. If completion needs unavailable access or a
human-only step, report exactly what is proved, what remains and the next
action. A session handoff must transfer the remaining obligation explicitly.

Make the relevant checks you can perform yourself. Close a ticket with
evidence once the requested work is delivered and checked, unless the rule
`agent-autonomy` leaves finished tasks to the owner. If only the
owner can make a further check, give concrete steps in the closing message
and report so they can reopen the ticket if needed. Keep it open when
that check is an explicit acceptance condition or a prerequisite for
dependent work. A step needed to make the result work, such as registering
an account, is still outstanding work.

## Good scout

A normal documented setup step needs no follow-up. If a broken bootstrap,
stale path or similar problem has an obvious, authorized fix within scope,
fix it at the source and mention the change in your report.

For side issues follow `craft-standards`. Use `report_friction` when available
unless the person or project specifies another route. A failed call ends the
attempt. Only when the tool is absent, describe recurring problems in the
owning tracker when authorized, otherwise in the reply. Include the trigger,
workaround and expected fix if known.

A passing retry can hide a recurring problem. Make tool and setup corrections
through their owning source, never by ad-hoc installation or by editing
generated configuration.

## Integration and report

For merge or rebase conflicts, read the intent on both sides and preserve both
where compatible. Where they conflict, resolve according to the task's goal
and report a material trade-off. Check the affected integrated behavior and
finish the authorized operation; do not treat a difficult conflict as completion.

Report the concrete change, verification result, delivery state and any
material interpretation or remaining limitation. Keep routine implementation
details in the artifact rather than turning them into a long completion report.

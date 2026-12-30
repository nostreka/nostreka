---
name: ticketing
description: "Use when breaking a settled plan or spec into independently buildable tickets or sequencing a body of work."
for: work
---

# Ticketing

Turn settled work into the smallest useful set of independently verifiable
outcomes. Prefer a narrow end-to-end slice when that makes a behavior usable;
an atomic or horizontal slice is appropriate when the work is mechanical,
shared, or safer to land together.

Size tickets for the available context and ownership, not a mandatory session
count. Each ticket names its outcome, governing plan, verification, and
blocking edges. Sequence blockers first and keep each intermediate state
workable.

Make approval a blocker only when the person asked for it. Quote their
words, even when carrying the requirement over from a plan. Standing rules
apply without a ticket entry. Use existing access for the task without
asking. It alone does not authorize reading someone else's private content.

Keep a mechanical rename together if all callers can switch at once. For
changes to stored formats or contracts across versions, use `migrating`.
Distinguish work that can start after a merge from work that needs a live
capability or the end of support for older clients. In Spaces, mark blockers
that must be live in `nostreka.waitForLive` on the dependent ticket as
described in `nostreka-work`. Record other external conditions explicitly.

For a proposed breakdown, return the tickets and dependencies in the reply.
When publication is authorized, use the project's tracker (`nostreka-work`
for Tasks). Link existing issues instead of creating duplicates.

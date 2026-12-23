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

Keep a mechanical rename together if all callers can switch at once. For
changes to stored formats or contracts across versions, use `migrating`.
Distinguish work that can start after a merge from work that needs a live
capability or the end of support for older clients. Make that condition
explicit in the blocking task or as an external dependency so the next
step cannot start early.

For a proposed breakdown, return the tickets and dependencies in the reply.
When publication is authorized, use the project's tracker (`nostreka-work`
for Tasks). Link existing issues instead of creating duplicates.

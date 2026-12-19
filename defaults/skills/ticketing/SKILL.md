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
workable. Publish mechanics and quality rules through `nostreka-work`.

A broad rename or retyped shared symbol is one atomic change when you own both
ends. Coordinate changes to dependent owned repositories through their delivery
paths. Use an expand-contract migration only when the owning repository
explicitly preserves a stable contract, such as persisted user data or a
published compatibility guarantee. Repository count alone does not justify a
compatibility layer.

Before publishing, show the proposed tickets and dependencies when the user is
in the loop; otherwise publish the useful breakdown and report it. A ticket is
complete when its named outcome and evidence exist, not because its shape fits
a template.

---
name: reviewing
description: "Use when reviewing code, plans, skills, or artifacts, or when actionable review feedback arrives."
for: work
---

# Reviewing

Give a calibrated answer about the requested artifact. A review may find defects,
find only suggestions, or find no significant issues. Every finding needs a
concrete pointer and a realistic consequence.

## Scope and evidence

Identify the exact range or artifact and the intent it serves. For a change,
confirm the merge base or named revision and read the surrounding code. For a
plan or instruction, read its callers, neighbors, references, and governing
runtime rules. Do not require a non-empty diff when reviewing an existing plan
or artifact.

Separate two questions:

- **Intent:** does it meet the requested behavior and constraints?
- **Quality:** is the result sound, maintainable, efficient, and appropriately
  simple on its own terms?

Use only the lenses that fit: behavior and blast radius, contracts at callers
and callees, reuse, unnecessary complexity, performance, test seams, and
security or lifecycle risks. For skills, also check selector precision,
context cost, conditional references, authority, completion, and portability.

For changes to permissions or safeguards, does the product honor the scope
and duration the person chose? Flag unnecessary friction and silent changes
to access with a concrete user journey.

When a change also alters tests or CI, check whether the original failure
would still be caught. A weaker assertion, narrower fixture or skipped job
needs a reason grounded in the requirement. On another review round, focus
on the new changes, their effects and unresolved findings.

Read the cited lines before reporting a finding. Distinguish defects from
uncertain concerns and optional suggestions. A stylistic preference does not
block a sound result.

## Receiving feedback

Read all feedback first, then verify each item against the current artifact.
Clarify an item when its meaning changes the requested correction; independent
accepted findings may proceed while one item is clarified. Do not let an
ambiguous comment block unrelated work. Feedback changes stay within the
original scope except for corrections allowed by the Good scout rule in
`implementing`.

## Completion

Fix accepted in-scope defects when implementation is part of the request, then
run the smallest check that supports the combined result. A review-only request
ends with findings and evidence.

An independent review is especially useful for shared contracts and changes
that are hard to reverse. For work produced in this session, use a fresh
Seszat reviewer through `parallel-agents` when independent review is needed.
A leaf returns that request to its parent. Review advice does not grant
approval to merge. Report the scope, prioritized findings, verification
gaps and disposition.

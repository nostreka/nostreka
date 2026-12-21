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
ends with findings and evidence. Independent review of work produced in this
session uses a fresh Seszat child as required by `parallel-agents`; a leaf
returns the request to its parent. Report what was examined, findings by
priority, verification gaps, and the resulting disposition.

---
name: prototyping
description: "Use when a design question needs a runnable throwaway answer, such as a UI, state model, or interaction experiment."
for: work
---

# Prototyping

Build the smallest runnable artifact that answers one stated design question.
The question determines the vehicle: an existing page, isolated HTML, CLI,
notebook, or another native surface. Keep it marked experimental, cheap to
run, and within the resources authorized for this task.

Use realistic data and surrounding context when they affect the answer; keep
state in memory when persistence is incidental. Add only handling needed for
safe execution and useful observation. Do not impose a framework, variant
count, route shape, or production architecture unrelated to the question.

Follow the runtime's presentation policy. Apply brand and domain skills
when their constraints affect the question.

## Observe the decision

Expose state and outcomes after actions. For logic, a pure reducer or state
machine plus a small caller often makes alternatives easy to compare. Include
ordinary use and the edge or invalid action that could change the decision.
For UI, make alternatives structurally different when comparison is useful;
a single proposal is enough for a narrow question. A query parameter or
switcher is a convenience, not a contract.

Exercise the prototype enough to answer the question. A single interaction
may settle a navigation choice. For timing or intermittent behavior, compare
repeated observations under comparable conditions. Report the observed
answer, assumptions and remaining uncertainty. Production readiness needs
its own verification.

## Boundary

A prototype-only request ends with the runnable artifact and findings. Keep it
available unless deletion was requested. When production implementation is
already authorized, carry the validated decision into the real code, remove
experimental controls you own, and verify the production result. Record a
substantial decision in the project's documentation when that falls within
scope (`nostreka-work` for Nostreka documents).

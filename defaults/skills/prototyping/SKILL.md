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

For a self-contained HTML experiment, including interactive controls, use
Seszat's `html_preview`, then `html_render`. Use `preview_*` for live web apps,
dev servers and browser workflows, Devices for simulators/emulators, and
native desktop automation where available for other native UI; keep the same
view for feedback. An unavailable shared surface is a reported blocker. Apply
brand and domain skills when their constraints affect the question.

## Observe the decision

Expose state and outcomes after actions. For logic, a pure reducer or state
machine plus a small caller often makes alternatives easy to compare. Include
ordinary use and the edge or invalid action that could change the decision.
For UI, make alternatives structurally different when comparison is useful;
a single proposal is enough for a narrow question. A query parameter or
switcher is a convenience, not a contract.

Exercise the question once and record the observed answer, assumptions, and
remaining uncertainty. Tests are optional and follow runtime and repository
rules; a prototype is not production readiness evidence.

## Boundary

A prototype-only request ends with the runnable artifact and findings. Keep it
available unless deletion was requested. When production implementation is
already authorized, carry the validated decision into the real code, remove
experimental controls you own, and verify the production result. Record a
substantial decision through `nostreka-work` when that falls within scope.

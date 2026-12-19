---
name: debugging
description: "Use to investigate a bug, regression, incident, flaky behavior or performance problem whose cause is not yet clear."
for: work
---

# Debugging

Find the failing boundary and gather evidence for the cause, then correct it
in the owning source. An obvious typo or missing import needs a direct fix
and an appropriate check; it does not need an investigation ceremony.

## Establish the evidence

Start from the reported symptom, relevant changes, and the available code,
logs, configuration or runtime observations. Distinguish what was observed
from an explanation still being tested. On a shared machine, investigate your
own changes first when something that worked stops working during the task.

Build a useful feedback loop where practical: an existing failing test, a
CLI or API invocation, replay of a captured input, a focused browser check,
or a comparison between known working and failing revisions. The check should
reach the actual symptom. Minimize the scenario when that helps distinguish
causes; a perfectly minimal or deterministic reproducer is not a prerequisite
for inspecting code or making progress.

For intermittent faults, use relevant traces, timing or repeated observations
to narrow the conditions. For performance claims, measure the affected path
and compare against a meaningful baseline. Avoid adding stress to a shared
live service without the applicable authority.

If execution is unavailable, continue useful source and evidence analysis.
Ask for the specific missing artifact or access only when it blocks the next
needed step. State what remains unverified instead of presenting a static
explanation as an observed runtime result.

## Distinguish causes

Locate the boundary among source, generated state, deployed configuration,
credentials or session context, dependencies, network and service behavior.
A healthy sibling or the last working revision can expose a relevant difference.
Source/live disagreement is evidence to investigate through their owning
authorities; it does not by itself end an authorized repair.

Form falsifiable hypotheses from that evidence. Test a well-supported one
directly; keep alternatives when they explain the observations. Use an experiment
whose result changes what you believe. A debugger, a focused log or a temporary
probe should distinguish causes, not merely generate more output.

When repeated attempts add no information, revisit the assumptions and choose
a different investigation. A fixed attempt count cannot establish an
architectural cause. Surface a design question when the evidence points to one,
and stop at an actual unresolved authority or access boundary.

## Fix and finish

Make the smallest source change that removes the supported cause. Keep
unrelated cleanup separate. New regression tests follow the runtime's and
repository's test rules and must exercise the real failure through an
appropriate interface. When practical, reproduce the failure before the fix
and verify that the same check passes afterward; use other evidence honestly
when that comparison is unavailable.

Remove temporary instrumentation you added and exercise the original affected
behavior at the scale needed for the claim. Use `verifying` for evidence and
`implementing` for the authorized delivery path. An investigation-only request
ends with findings and the next action; a fix request continues through its
requested result. Record a durable follow-up through `nostreka-work` when
recurring tooling or architectural friction cannot be corrected within scope.

Keep secret values out of diagnostics. Shared-process ownership, destructive
actions, repository confirmation rules, and release freezes retain their
runtime and domain-specific boundaries.

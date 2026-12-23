# Technical-Design Lens

Shape the technical solution — identify the handful of decisions that will
govern most of the downstream implementation, and fit the solution to the
actual system rather than an idealized one.

## Pay attention to

- Existing codebase patterns, reusable structures, and codebase fit
- Major architectural choices and the constraints that shape them
- Boundaries, responsibilities, interfaces, and data flow (the
  `codebase-design` vocabulary applies)
- Data model implications and lifecycle concerns
- Simplicity versus extensibility
- Failure modes, resilience, and operational constraints

## Pressure-test

Use concrete scenarios, not generic architecture talk:

- Trace a request through the proposed design end to end
- For a staged rollout, trace the intermediate states too. Which clients,
  workers and data formats can coexist? What happens if the rollout stops
  there, and what observation makes the next step safe?
- Change a requirement and see what ripples through
- Inject failures at the important points; check what breaks and what
  recovers
- Check the approach is simpler than the alternatives while still adequate
- Check abstractions and boundaries are grounded in the actual codebase

If an approach sounds elegant but is hard to trace through real flows, data
movement, or failure cases, it is still under-specified.

## Surface

Uncertainties that would materially change the architecture, integration
points, or sequencing — which structures to extend versus replace, which
constraints are load-bearing versus incidental, which decisions must be made
now versus stay flexible. A minor technical unknown with a reasonable
default is not a blocking design question.

## Good output

Explicit major decisions with rationale and trade-offs; clear boundaries and
integration points; enough specificity to guide implementation without
drowning in detail. It answers *why the solution has this shape* — not just
which components connect.

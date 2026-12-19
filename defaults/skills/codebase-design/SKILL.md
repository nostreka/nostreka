---
name: codebase-design
description: "Use when designing a module interface, choosing a seam, restructuring code or making behavior testable."
for: work
---

# Codebase Design

Prefer useful behavior behind an interface callers can understand and tests
can exercise. Choose boundaries from the actual codebase, ownership and
requirements; a design heuristic is evidence for a choice, not a verdict.

## Vocabulary

- **Module:** an interface and its implementation, from a function to a subsystem.
- **Interface:** everything a caller must know, including signatures, invariants,
  ordering, errors and required configuration.
- **Depth:** how much behavior an interface provides relative to what the
  caller must learn. A large implementation can still have a small interface.
- **Seam:** a boundary where an implementation or behavior can be substituted
  without changing its callers.
- **Adapter:** a concrete implementation at that seam.
- **Leverage:** the benefit shared callers and tests get from one implementation.
- **Locality:** concentrating related change and knowledge in one owning place.

## Choose useful boundaries

Ask what would happen if a layer were removed. If complexity merely moves into
several callers, the layer may earn its place; if nothing useful is lost, a
pass-through abstraction may be unnecessary. Public compatibility, resource
ownership and lifecycle can justify boundaries even with one current adapter.
Actual variation is useful evidence for a port, but adapter count alone does
not decide its value.

Keep related behavior together and hide implementation choices that callers do
not need. Tests usually exercise the same interface as production callers.
Internal seams can still support a deep module's own tests when that boundary
captures meaningful behavior.

Accept a dependency when its ownership, variability or lifecycle belongs with
the caller. Construct a private implementation detail locally when exposing it
would burden that interface. Prefer returned results where they simplify logic;
keep side effects at the boundary that owns them.

Use real internal code or a local stand-in when it provides reliable behavioral
coverage. Mock an external dependency, time or randomness when controlling it
helps exercise the relevant behavior. An internal substitute can be justified
by cost, nondeterminism or the contract under test; avoid coupling assertions
to incidental method calls.

## Explore consequential choices

When an interface choice is difficult and expensive to change, compare distinct
shapes by depth, locality, ownership and fit with existing callers. Delegate
independent exploration through `parallel-agents` when useful. An ordinary
change with an adequate established pattern needs no fixed number of designs.

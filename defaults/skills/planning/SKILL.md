---
name: planning
description: "Use to settle consequential design or product decisions before implementation, or to produce a requested plan."
for: work
---

# Planning

Settle the decisions that materially shape the requested outcome. Ground the
approach in the existing system and record enough rationale that implementation
can proceed without inventing product behavior. Ordinary coding choices remain
with the implementer.

## Choose the needed depth

An explicit planning or discussion request ends with the requested plan or
decisions. During an implementation task, use planning only for decisions that
need it, then continue the authorized work. Selecting this skill does not turn
an implementation request into a mandatory interview or an approval gate.

Include an approval step only when the person requested it and quote
their words. Standing rules apply without a step in the plan. Use access
you already have to check the facts without asking. This does not grant
permission to read someone else's private content.

A bounded change may need only a brief explanation of the approach. A substantial
architectural or product change benefits from a durable plan. Use `wayfinding`
when the destination is known but the work is too uncertain to plan as one
coherent change. Use `prototyping` when a specific uncertainty needs a runnable
answer, keeping the experiment within its requested scope.

## Resolve the decisions

Read the code, relevant project decisions, and established precedents needed
to distinguish the options. Start with uncertainties that affect the rest.
Read [technical-design.md](technical-design.md) for architectural boundaries
and failure handling, or [user-behavior.md](user-behavior.md) for user-visible
flows and states; neither is a required document stack for every plan.

Use the user's choices, existing contracts and project conventions to settle
what they already answer. For a missing decision that changes scope, behavior
or a consequential trade-off, present the meaningful options and a recommendation.
Ask one question at a time using `grilling` when a structured discussion helps.
Continue independent investigation while a decision is pending. Do not ask the
user to decide facts that accessible source or documentation can establish.

Push back on unsupported assumptions, duplicated capabilities and unnecessarily
complex designs with concrete evidence. Once the answer resolves the choice,
carry it forward. Drafting a requested plan or continuing settled implementation
does not require another confirmation. Clearly label unresolved decisions and
keep dependent implementation pending when their answers are necessary.

## Record the plan

Explain the outcome, major decisions and rationale, important boundaries,
constraints, and the condition that finishes the work. Prefer stable interface
and behavior names with links to owning sources over code transcriptions or
line-by-line editing instructions. Include a short code example only when it
captures a decision more precisely than prose.

For each material risk, name a check that would reveal failure. One check
can cover several risks. Describe sequencing where dependencies require it.
Split documents only when the topics have useful independent scope.

Return a proposal in the conversation unless the request or standing workflow
calls for publication. Use the project's documentation system for durable
plans (`nostreka-work` for Nostreka documents). Use `ticketing` when the
settled work needs independently executable assignments.

Use the project's established language. Resolve overloaded terms when they
obscure a real decision, and update an existing glossary when the newly settled
meaning belongs there.

## Respond to discovery

When new evidence invalidates an assumption, revise the choices that rest on
it. If the person confirmed one of them, propose the change and keep theirs
until they agree. Resolve implementation details within existing intent; ask
when the change requires an unresolved product choice, different scope or
missing authority. Update affected plans and open tickets within the authorized
scope so later agents see one current direction. Reconsider completed work only
where the new requirement changes it.

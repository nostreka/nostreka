---
name: writing-for-agents
description: "Use when authoring or reviewing skills, AGENTS.md, CLAUDE.md, or other reusable agent instructions."
for: work
---

# Writing For Agents

Give a capable agent the context, constraints, and completion boundary it
needs to achieve the requested outcome. Leave ordinary execution decisions
to the agent. Reliable results matter more than repeating the same process.

## Write what changes a decision

Keep non-obvious project facts, conventions, fragile operational invariants,
and useful routes to authoritative material. Remove generic encouragement,
duplicated policy, stale workarounds, and guidance the intended models no
longer need. Check an instruction's purpose before deleting it: a safety
boundary or a required contract can remain necessary even when rarely used.

State the desired behavior in plain language. Use an example when it resolves
an ambiguity; use a template when the output has a real required structure.
Prefer outcomes and decision criteria for open-ended work. Fixed sequences,
hard gates, and exact parameters belong where deviation causes a concrete
correctness, safety, or authorization problem. Explain that reason briefly.

Treat a failure from one task or model as evidence for that case, not a
universal rule. These instructions serve several models and runtimes. Keep
shared guidance portable; put model-specific workarounds behind an explicit
condition and revisit them when models or tools change.

## Keep discovery precise

A skill's name and description spend context before its body is selected.
Describe its capability and the actual tasks that need it, as briefly as
clarity permits. Put execution steps in the body. Add an exclusion only when
it prevents a plausible routing mistake; avoid broad subject-word catchalls.

For example, a migration skill applies when adding or changing a database
migration or reviewing its rollout. "Use for databases, queries, models, or
persistence" also attracts unrelated work.

Read descriptions beside their neighbors: overlapping triggers can load
several competing workflows. A task should select the useful skill or
complementary layers without loading the entire catalog. Preserve the
platform's invocation policy unless changing it is part of the request.

## Load detail when it becomes relevant

Keep shared purpose, essential constraints, and selection criteria in the
entrypoint. For several substantial workflows, route to focused references
or scripts with a clear condition for each. A short, self-contained skill
needs no extra routing layer. Moving text to another heading in the same
file does not save the context spent reading that file.

A useful pointer tells the agent when to follow it. For example: "Read
deployment.md when preparing a deployment." An instruction to read
architecture, database, and deployment docs before every edit makes a typo
fix pay for unrelated context. Required material needs a discoverable
pointer, not automatic loading on every task.

Keep each concept's rules and caveats together and maintain one source of
truth. Reference runtime policy instead of copying it. Use tool help and
owning configuration for current flags and values; document the convention
or gotcha the agent cannot discover there. Cross-reference sibling skills
by name when their capability is needed, with the condition for using them.

## Make authority and completion clear

Describe the authorized workflow and the result that finishes it. Where
the request includes implementation and delivery, the agent continues
through the relevant check, fixes failures caused by its change, and follows
the established delivery path. Analysis, drafts, and throwaway experiments
end at their requested boundary. A skill does not expand that scope.

Carry forward standing authorization. Ask when a missing decision changes
what should be built, or when an actual access or authority gap blocks the
next action. Place any required approval at that specific boundary, after
the authorized preparation makes the result reviewable. A generic "ask
before proceeding" or "stop after the first implementation" can interrupt
work the user already requested.

Keep real restrictions explicit: secret handling, destructive operations,
shared-machine ownership, repository confirmation rules, and release freezes
retain their owning policy. Confidence in a newer model does not grant
permission.

## Check the instruction at the task's scale

Read the final text against its callers and neighboring instructions for
conflicting triggers, duplicated requirements, and unintended stopping
points. For a skill edit, validate its metadata and affected references,
then exercise a representative use where practical. Report what was
actually checked; static review does not prove behavior across models.

Use focused behavioral comparisons when a consequential rule is new or a
real failure persists. Compare the relevant decision with and without the
guidance, inspect the outputs, and revise from observed failures. Choose
the scope for the uncertainty; ordinary edits need no fixed repetition
count or evaluation campaign. Recheck after relevant changes or failures,
rather than adding repeated test gates at every process step.

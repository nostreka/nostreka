---
name: grilling
description: "Use when the user wants to stress-test a plan, design or decision, or work through its open questions."
for: work
---

# Grilling

Ask only questions whose answers could change behavior, scope, architecture, or
another consequential choice. Map prerequisites so each question is answerable
without guessing. Ask one at a time with concise options, a recommendation,
and why; batch only when the user requests it.

Facts are the agent's job. Read the code, configuration, authoritative docs, or
live state, or dispatch a lookup through `parallel-agents`. Continue questions
that do not depend on an outstanding lookup. Use reasonable defaults for minor
choices and record them rather than creating a round trip.

Recompute the next question after every answer because it may settle or remove
other branches. Stop when no material open question remains. State the resulting
understanding when useful and act within the authorized scope; do not add a
second confirmation merely to acknowledge the discussion.

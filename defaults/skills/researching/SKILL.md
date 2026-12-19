---
name: researching
description: "Use when a question needs investigating against documentation, source code, specs, or other primary sources, and the reading legwork can run as a background agent while other work continues."
for: work
---

# Researching

A quick lookup — one doc page, one API signature — gets answered inline and
leaves no file behind. This skill is for questions whose answer is worth a
durable, cited record. As a parent, dispatch a Seszat child through
`delegate_task` (`parallel-agents`) to do the reading while you keep working.
As a delegated leaf, perform the assigned research yourself. The research task:

1. Investigate the question against **primary sources** — official docs,
   source code, specs, first-party APIs — following every claim back to the
   source that owns it, not to a write-up of it.
2. Write the findings as one Markdown document, each claim cited.
3. Land it in the project's Space documents (see `nostreka-work`) and link
   it from the ticket that asked, when one exists.

Research feeds the thinking — into `planning`, `grilling`, or a wayfinding
decision ticket — it doesn't replace it.

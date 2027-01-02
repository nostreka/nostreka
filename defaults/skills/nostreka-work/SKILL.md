---
name: nostreka-work
description: "Use for Nostreka Tasks tickets and projects, when the person asks how the work in a Space stands or hands work over to it, or to find, read and maintain files and documents in a Space or project."
for: work
---

# Nostreka Work

Use the project's existing system of record. A request to investigate, plan
or propose tickets can be answered in the conversation. Follow the owner's
request and standing workflow for publication. An external issue stays in
its tracker unless the owner wants it tracked here too.

A Space is a broad area for the person, with conversations, files and any
number of projects. Each project belongs to one Space and keeps its own
tickets, documents and decisions. A conversation's Space alone cannot
identify which project owns the work.

- Read [Tasks](tasks.md) to select a project, coordinate work across
  projects, claim tickets, link dependencies or close work with evidence,
  and to tell the person how the work in a Space stands.
- Read [Documents](documents.md) to find a file or version, cite evidence,
  or update plans, research, specs and durable decisions.

Require approval in a task or plan only if the person asked for it. Quote
their words. Standing rules apply without repeating them. Use existing
access for the work without asking. It does not by itself permit reading
someone else's private content.

Keep execution state and evidence on the ticket and code-adjacent material
such as READMEs and glossaries in the repository. Link to the owning
record instead of copying it.

## When a service is unavailable

Tasks and documents can be available independently. Check the service the
work needs. A new home may simply have no projects yet.

- Run `ntsk` only if `NTSK_SERVER` or a configured wrapper selects the
  ledger. Otherwise the CLI may start a separate empty one. Check the variable
  with `printenv NTSK_SERVER`. Don't list or search the whole environment,
  because that prints the access token into the conversation. Never start a
  second ledger or redirect the connection to work around an outage.
- Document tools can be absent, disabled or visible without a working
  connection to the home. Use the result of the requested operation to
  determine what succeeded. A refusal alone does not identify the cause.

Continue independent work. If a required read or claim is unavailable, say
which step depends on it. If a write fails, preserve successful updates,
return the unsaved content in the reply or a Markdown attachment and say
what was recorded. Check for an existing result before retrying an
uncertain write.

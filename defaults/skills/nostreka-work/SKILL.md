---
name: nostreka-work
description: "Use for Nostreka Tasks tickets, projects and metaprojects, or for reading and maintaining Space documents."
for: work
---

# Nostreka Work

Use the project's existing system of record. A request to investigate, plan
or propose tickets can be answered in the conversation. Follow the owner's
request and standing workflow for publication. An external issue stays in
its tracker unless the owner wants it tracked here too.

Read the relevant guide when using Nostreka Work:

- [Tasks](tasks.md) for projects, claims, dependencies, decision maps and
  closing tickets with evidence.
- [Space documents](documents.md) for reading and updating plans, research,
  specs and durable decisions.
- [Metaprojects](metaprojects.md) for grouping work across projects and
  following links to their documents and repositories.

Keep execution state and evidence on the ticket, durable decisions in the
project's Space and code-adjacent material such as READMEs and glossaries
in the repository. Link to the owning record instead of copying it.

## When a service is unavailable

Tasks and documents can be available independently. Check the service the
work needs. A new home may simply have no projects yet.

- Run `ntsk` only if `NTSK_SERVER` or a configured wrapper selects the
  ledger. Otherwise the CLI may start a separate empty one. Never start a
  second ledger or redirect the connection to work around an outage.
- Document tools can be absent, disabled or visible without a working
  connection to the home. Use the result of the requested operation to
  determine what succeeded. A refusal alone does not identify the cause.

Continue independent work. If a required read or claim is unavailable, say
which step depends on it. If a write fails, preserve successful updates,
return the unsaved content in the reply or a Markdown attachment and say
what was recorded. Check for an existing result before retrying an
uncertain write.

---
name: nostreka-work
description: "Use when managing work tickets or metaprojects, reading or recording project docs or decisions, or when another skill says to publish to the tracker or the project documents. The single binding for Nostreka Work: Tasks tickets (`ntsk`) and the project Spaces' documents."
for: work
---

# Nostreka Work

Nostreka Work is the shared record for engineering work across harnesses. Both
halves live in the owner's Nostreka home: **Tasks** (`ntsk`) holds the work
items, and each project's **Space documents** hold its docs and decisions.
Flow skills say *what* to record; this skill says *where and how*. There is no
parallel record — thread notes are pointers into Nostreka Work, never a second
source of truth.

## Without a Nostreka home

A host that no Tet home is connected to has neither half. Check before you
first record something:

- **Tasks**: a connected host sets `NTSK_SERVER`, or its `ntsk` is a wrapper
  that selects the ledger. When neither names a ledger, don't run `ntsk`: it
  would start a separate, empty one on this computer.
- **Documents**: the tools under [Space documents](#space-documents--docs-and-decisions)
  are missing.

Then finish the work and put the ticket, plan or document in your reply in
full, or attach it as a Markdown file. Say once that this host is not connected
to a Nostreka home, so nothing was recorded.

## Tasks — the tracker

Tasks is Nostreka's agent-first ticket tracker with native dependencies,
driven with the `ntsk` command. The model:

- A **ticket** describes one piece of work. Tickets **block** each other
  through native dependencies; the **frontier** is the set of open tickets
  whose blockers are all closed (`ready`) — that is where new work is taken.
- A session **claims** a ticket before working it, so concurrent sessions
  skip it. Claim first, then work.
- Closing a ticket carries **evidence**: what was done and the check that
  proves it (`ntsk` supports typed evidence on close — a test command, a
  message). Close with the proof, not just a status flip.
- **Close a ticket once its work is delivered and you have checked it** where
  it runs. Make every check you can make yourself. If one is left that only
  the owner can make, such as on their device or account, close the ticket
  anyway: tell the owner in your report how to check it, in a few concrete
  steps, and put the same steps in the closing message. They reopen it if
  something is wrong. Keep it open while work, delivery or your own check
  remains. A step the result depends on is work, not a check, even if only the
  owner can do it, such as registering an account.

Exact commands and flags come from `ntsk --help` on the machine — the CLI is
the source of truth, this document is not a flag reference. Use the configured
`ntsk` / `NTSK_SERVER` connection and record the actor through it. If it cannot
reach the ledger, report the gap. Never track work somewhere else, start a
separate `ntsk` daemon, or repoint `NTSK_SERVER` elsewhere: a second ledger
splits the backlog.

## Projects

One Tasks project per real project. Resolve the project from the repository's
remote or an explicit `--project <name>`; if neither settles it, ask. Avoid
using a catch-all project for unrelated repositories. A new home has no
projects or Spaces: `ntsk projects create <name>` creates both for the first
one.

When working in a repository where you must not commit personal tooling files
(such as an external or shared team repository), use `ntsk --project <name> ...`
rather than committing workspace binding files.

## Metaprojects

Tasks owns metaproject identity, purpose and task membership. They group
continuing topics across projects; they do not replace project bindings.
A task can belong to zero or several metaprojects and keeps one UID, status,
history and claim. Use `ntsk metaprojects --help` for the current commands;
repeatable `ntsk list --metaproject` filters form a union, deduplicated by UID.
Do not create copies of tasks or regroup existing work automatically.

Seszat stores optional conversation links to these groups. Attaching context
does not execute its backlog or prepare worktrees. Detaching context leaves
independently linked tasks and ongoing work intact. Removing a Tasks
metaproject deletes only the grouping, preserving tasks and their history.

Space documents remain the document authority. Seszat reads metaproject
metadata `work.documents` as an array of `<project>/<document>`
references and `work.repositories` as an array of repository web URLs. A
document reference names an existing document in that project's Space; `.md`
is optional in the reference. Follow these links when that context matters,
without copying documents into metadata or creating metaproject documents.

## Ticket quality

A ticket must stand alone for the agent that picks it up, possibly weeks
later, in a codebase that has moved:

- **Behavioral, not procedural** — what the system should do afterwards, not
  which lines to edit. The implementer explores the codebase fresh.
- **No file paths or line numbers** — they go stale. Name interfaces, types,
  commands, and behaviors instead. Exception: a prototype-derived snippet
  that encodes a decision more precisely than prose — trimmed to the
  decision-rich part.
- **Checkable acceptance criteria** — each independently verifiable; the
  implementer must be able to tell done from not-done.
- **Explicit out-of-scope** where an implementer could plausibly gold-plate.
- **In-scope dependencies declared** as blocking edges, not prose.
- **Governing decisions linked** — the plan or decisions the ticket flows
  from, as links, so the implementer can find the why without it being
  copied in.

In everything the user reads, refer to tickets **by name** followed by the
qualified reference, as in *Keep thread links after a restart* (`project#5y81`):
the project name, `#`, and `.issue.short_id` from
`ntsk --project <project> show <ref> --json`. Write no invented web URL for a
ticket; the user opens it in the project's Space.

## Wayfinding operations

How the `wayfinding` skill's map lands on Tasks:

- **Map** — one parent ticket holding the map body (destination, notes,
  decisions index, fog, out-of-scope). Its decision tickets are children
  linked to it.
- **Blocking** — native dependencies; the frontier query is the
  ready view scoped to the map's children.
- **Claim** — assignment on the ticket, made before any work.
- **Resolve** — the answer goes on the ticket at close; the map's
  decisions index gets one line: name, reference, one-line gist.

## Space documents — docs and decisions

Every Tasks project has a Space in Nostreka, and its library holds the
project's documents with revisions. The user reads them in the Space tab;
agents use the document tools of the `nostreka` MCP server (some hosts name it
`nostreka-documents`), where `space` is the exact Tasks project name:

- `list_documents({space})` — document names and revision IDs.
- `read_document({space, name})` — the text and its current `revisionId`.
- `write_document({space, name, text, baseRevisionId})` — saves the full
  text. Pass `null` to create a document, otherwise the `revisionId` you
  read. A conflict means someone wrote in between: read again, merge both
  edits and write against the new revision. Never overwrite a document you
  have not read.

Refer to a document as `<project>/<name>`, such as `myapp/decisions.md`.
Names are flat: `decisions.md` plus one document per topic, as Markdown
(`.md`) or an HTML page (`.html`, for mockups). No folders, no per-date or
per-session documents: a new note lands in the existing topic document it
belongs to, or starts a new topic with a durable name. Link to another
document in the same Space with a relative link such as `[Plan](plan.md)`.
A document that stops being true is rewritten, never archived beside its
replacement.

If a call fails, report the gap and include the text in your reply. Never keep
project documents anywhere else in the meantime.

- **Docs are maintained current state.** Edit the document so it reads as one
  coherent, current source of truth. Appending errata or dated correction
  bullets to a living doc is a defect — rewrite the section instead. History
  lives in the document's revisions, not in the prose.
- **`<project>/decisions.md`** holds the project's settled decisions, one
  short entry each: what was decided, why, in one to three sentences. When a
  decision is superseded, rewrite its entry — the file always states the
  current position. Record a decision only when all three gates hold:
  1. **Hard to reverse** — changing course later costs something real.
  2. **Surprising without context** — a future reader would wonder why.
  3. **A real trade-off** — genuine alternatives existed.
  Anything failing a gate isn't worth an entry; it will be obvious or
  cheaply revisited.
- **Research findings** (from the `researching` skill) land in a document in
  the project's Space, cited, and get linked from the ticket that asked.

## What goes where

- **Repo** — everything code-adjacent that agents need while editing: the
  glossary (`CONTEXT.md`: project terms, one or two sentences each, with
  terms to avoid), READMEs, code comments.
- **Space documents** — project docs, decisions, research findings, specs
  and plans.
- **Tasks** — work items, their dependencies, their resolutions and evidence.

# Tasks

Use `ntsk --help` for current commands and flags on the configured ledger.
Record the actor through that connection. A task's UID remains stable when
its title or qualified reference changes.

## Projects

`ntsk` can resolve a project from the repository remote. Use
`ntsk --project <name>` to select a Tasks project explicitly. If the binding
is unclear, check the project's Git aliases. Where `list_spaces` is available,
match the remote against `repositories` and use the row's `project` value.
Its optional `space` field names the containing area. Ask only if the
target is still ambiguous.

In shared repositories, use `--project` to keep personal bindings out of
tracked files. When project creation is in scope, use
`ntsk projects create <name>`. The home handles placement. Leave the
person's organization of Spaces and threads intact unless asked to change it.

For a tracked effort spanning projects, use an ordinary parent ticket in
the project that owns the outcome. Link the relevant tickets in their
own projects. Keep claims, status and evidence on those tickets. Record
actual blockers separately from the links that group the work.

## Taking and closing work

The `ready` view shows open tickets whose blockers are closed. Claim the
ticket before work so concurrent sessions skip it. Resolve an existing
claim with its owner before taking over.

Close with the delivered outcome and evidence for the agreed acceptance
criteria. Use typed evidence where useful, such as a test command and its
result. Confirm prerequisites before closing a blocker. For example, an
API that needs to be live requires a deployment check. For implementation
tickets, follow `implementing` on handing over owner-only checks.

## Ticket quality

Write for someone picking up the ticket weeks later in a changed codebase.
Describe the behavior, checkable acceptance criteria and any likely scope
confusion. Name interfaces, types, commands and behaviors. Link a specific
revision when evidence would otherwise be hard to find. Avoid relying on
line numbers in a moving branch. Declare dependencies as blocking edges
and link the governing decisions.

Refer to tickets by name and qualified reference, as in *Keep thread links
after a restart* (`project#5y81`). Use the project name, `#` and
`.issue.short_id` from `ntsk --project <project> show <ref> --json`.
The user opens the ticket in its project. Never invent a web URL.

## Decision maps

For a `wayfinding` map use one parent ticket with the destination, context,
open questions, decisions index and exclusions. Link focused decision
tickets as children. Use native dependencies and the ready view scoped to
those children. At close, record the answer on the child and add its name,
reference and a one-line summary to the parent's index.

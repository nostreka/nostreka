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

When your change touches an area, look through its open tickets before you
finish. You can tell now which ones the change settled, and nobody will be
able to check that as cheaply later. Close those with evidence and correct
the ones whose facts changed. Leave out tickets that are paused. On one that
somebody else has claimed, leave a comment instead.

## Show how the work stands

The person follows the work on the task board, without reading comments.
Keep `nostreka.now` on the ticket you work on current. Replace it whenever
the stage changes and write it in the person's language.

```sh
ntsk --project <project> meta set <ref> nostreka.now --json-value \
  '{"state":"waiting","text":"What is true now.","next":"What happens next.","at":"<UTC time>"}'
```

- `state` is `working`, `review`, `waiting` (for a result outside your
  control), `check` (you still have to verify it), `release` (merged, only a
  release is missing), `live`, `decide` (the person has to choose) or
  `accept` (ready for the person to try).
- `text` says in one to three sentences what works, what does not and since
  when. `next` says what comes next.
- When a wait has a known time to check again, set `state` to `waiting`
  and include `"wakeAt":"2026-12-27T03:00:00Z"` with the actual UTC time.
  Keep `at` as the time of the update. The caretaker reads `wakeAt` from
  the task, never from the prose. Remove or replace it when the wait changes.
  Leave it out for a release that will report back on its own.
- For `decide` write one question with your recommendation. If the wish is old,
  first remind the person when and what they asked for. Before you call it
  outdated, check what does that job now.
- For `accept` list every step only the person can do and what should happen.
  Accepting closes the ticket, so a step missing here is lost.
- The person reads this without opening anything else. Say what a finding or
  another ticket is about instead of giving only its reference.
- A result from CI or an app store is a fact to wait for. A planned release
  is an arrangement. Verify every required part before calling the task ready.
- `answered` means the person has decided. Their words are in `text` and in
  the last comment. Follow them and set `working` when you take it up.
- The label `needs-decision` shows the ticket as waiting for the person
  whatever `nostreka.now` says. Remove it once they have decided.

A Space can have a caretaker. When the person has decided, it passes their
words to the thread that asked. It starts a thread when that one is closed,
when work stopped halfway, when something waits to be checked, once for all
changes in `release`, and now and then to see whether old tickets still make
sense. It goes by `nostreka.now`, so an outdated state makes it
start work that somebody already does. Before you end a turn to wait for a
check or a build, set `waiting`.

When the person says to get on with a Space without naming a task, set its
`caretaker` to `act` with `edit_space`. Set it back when they ask.

Record a merge, a release or a finding on the ticket it concerns. Message
another thread only when it has a step to take, never just to inform it.

## When the person asks how things stand

Call `space_status`. For long sections use `byStage` for counts. Pass
`nextOffset` as `offset` to see the next page of open tasks. Check all
pages for decisions, approvals and outdated waits before ruling them out.
The home keeps the answer ready, so don't read threads or task lists for it.

- Start with one sentence: whether anything needs them or has got stuck. Then
  name what waits for them, what stands still and what goes on by itself.
  Leave out the rest and offer no list of everything.
- Keep it to what fits on a phone screen, one line for a task. Give a number
  for tasks that only wait to be checked or released.
- Say what a task is about and link its title with the `link` you got. The
  link shows its state, so leave out its reference and stage.
- Name a wait that no longer has a reason. Before changing it to `check`,
  confirm that every required release is out and the task still waits.
  Keep its verification steps and use `--if-match` with the issue revision
  you read so a newer decision wins.
- Say it when the status is incomplete.

When several tasks wait for the same choice, ask the person once and say
which tasks it covers. Put their answer on each of them as a comment, set
`answered` in `nostreka.now`, and clear `nostreka.paused` if they want it done.

When they hand something over that isn't this thread's work, put it on the
task that covers it, in their words, or create one. Set `nostreka.go` to true
and tell them which task it is. The caretaker leads it from there and they
can close the conversation. If the caretaker is off, ask whether to switch it
on, or to start on it here. Work they ask of this thread itself stays here.

## Follow the person's settings

Read the ticket's metadata before you claim it. These keys belong to the
person. Change them only when they ask for it.

- `nostreka.paused`: leave the ticket alone until the person resumes it. When
  they tell you in a conversation to put work on hold, set it to true on its
  tickets.
- `nostreka.go`: the person said to get this done. Set it to true when they
  tell you so and you leave the work to somebody else.
- `nostreka.involve` is `accept`: finish the work, set `accept` in
  `nostreka.now` and leave the ticket open. Closing it is refused until the
  person accepts the result.
- `nostreka.involve` is `decide`: bring the important choices to the person
  as `decide` before you build on them. Without this key make them yourself
  and report the result.
- `nostreka.deep`: compare real alternatives and test the assumptions before
  you settle on a solution.
- `nostreka.watch`: the person follows this ticket closely.
- Priority 0 is first in line, ahead of every other ticket.

## Ticket quality

Write the title, description, comments and closing message in the language
the person uses with you, and keep identifiers and quoted messages as they
are. The title names the effect on people, so that the person understands it
in a list three months later. Quote the person's own request in the
description beside your acceptance criteria. The next agent can then check
the wish itself and not only your reading of it.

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

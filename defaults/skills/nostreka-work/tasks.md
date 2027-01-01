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

`ntsk ready` lists tickets whose blockers are closed. In Spaces the caretaker
can also start work once every pull request of a blocker has merged and
passed CI and only delivery or verification remains. Build on the merged
code. The predecessor stays open for its own check after release. A result
in `live` or `accept` can still be used while it awaits a final look.
If the person asked to accept the blocker first (`nostreka.involve` is
`accept`), wait for them. Claim the ticket before work so concurrent sessions
skip it. Resolve an existing claim with its owner before taking over.

A task that comes from a document names it when you create it:

```sh
ntsk --project <project> create "<title>" --meta nostreka.source=<space>/<path> \
  --meta nostreka.sourceRevision=<revisionId>
```

Name the plan, or the idea when there is no plan. The home checks both and
stores `<space>/<itemId>`, which survives a new name. To open the source of a
task, pass that ID and revision to `read_document`. Without a revision the link
keeps the version this conversation read last, or the current one. In a conversation that opened documents, a create without a
source is refused and nothing is saved. Use `nostreka.source=none` for a task
that comes from none of them. `ntsk list --all --status all --meta
nostreka.source=<space>/<itemId>` lists what came from a document. To link an
existing task use `ntsk meta set <ref> nostreka.source <space>/<path>`.

When the rule `agent-autonomy` leaves every finished task to the person, set
`accept` in `nostreka.now` instead of closing yours. When you close, do it
with the delivered outcome and evidence for the agreed acceptance
criteria. Use typed evidence where useful, such as a test command and its
result. Confirm prerequisites before closing a blocker. For example, an
API that needs to be live requires a deployment check. For implementation
tickets, follow `implementing` on handing over owner-only checks.

When your change touches an area, look through its open tickets before you
finish. You can tell now which ones the change settled, and nobody will be
able to check that as cheaply later. Close those with evidence and correct
the ones whose facts changed. Leave out tickets that are paused. On one that
somebody else has claimed, leave a comment instead.

## The conversation that leads a case

In a Space with a caretaker, a task created in conversation with the person
keeps that conversation in `nostreka.caseOwner`. Creating a task sends no
message. For several tasks about one goal, create their parent in that
conversation and link the parts with `--parent`. Keep the goal in the
person's words on the parent. Read it and its decisions before working.
A pause on any ancestor pauses this part too.

Decide ordinary details yourself. If a choice affects another part,
contradicts an agreement or depends on what the person meant, consult the
case owner once. Save the question and your recommendation first:

```json
{"state":"waiting","consulting":true,"text":"Question and alternatives","next":"Recommendation and reason","at":"<UTC time>"}
```

Call `seszat_thread_send` with the owner's `environmentId` and `threadId`,
the task reference, question, alternatives, recommendation and your own
return address. The home sends nothing for you. The reply resumes your
thread. Set `working` and continue. After an hour of silence the caretaker
resumes you to follow your recommendation. Silence never settles `product`
or `reserved`. Change course for a late reply only if it shows harm or a
conflict with the person's words.

When you lead the case, reread the parent's goal and decisions on every
consultation. Record the choice, reason and who decided in
`nostreka.decisions` on the parent. Reply directly with `seszat_thread_send`.
Your answer is advice, never the person's consent or an `answered` state.
Bring related product choices to the person together. Keep independent
ones separate. If the conversation has closed, the worker asks the person
directly under the usual rules. When all parts close, check the original
goal before closing the parent.

## Keep the state of a case

A task with parts says how the whole matter stands in `nostreka.summary`,
so that nobody has to read its parts to know. It is separate from
`nostreka.now`, which carries questions and waits. Leave that one as it is.

```sh
ntsk --project <project> meta set <parent> nostreka.summary --json-value \
  '{"works":"What people can use now.","next":"What comes next.","holds":"What holds it, if anything.","at":"<UTC time now>"}'
```

- Whoever brings a piece of news writes it: the conversation that leads the
  case, or without one the thread that confirmed the result. Do it when a
  stage of the matter starts to work, when its plan or date changes and when
  something starts or stops holding it. A claim, a pull request or a fix on
  the way is no news.
- Check the parts first, and write the summary after your other changes to
  them. `at` is the time of that check, and everything that changes on a part
  later counts as not yet included.
- Write one or two plain sentences for each field, in the person's language
  and about what they can do, without references to tickets. Leave out
  `holds` when nothing holds it, and the number of finished parts, which is
  counted live.
- When you split a task into parts, write the first summary on it.

## Tell the person the news they wait for

Hand over news with `share_news` when something the person waits for works
and is checked, when a date they were given has passed or when the plan has
changed. The test is whether they would be sorry to find out by accident a
week later. Fixes, updates, single tasks, maintenance and merged pull
requests are no news, unless the person reported the problem. Write the
summary of the case first.

- The conversation that leads the case sends it. Without one, or when it is
  closed, whoever confirmed the result sends what is finished, and whoever
  works on it now sends a delay or a new plan. A worker gives a finished
  stage to an open leading conversation with `seszat_thread_send`.
- Say what works or changed, what the person can do now and what comes
  next, in their language and without references to tickets. Tet chooses
  the words and the moment, and the home adds the link.
- Each piece waits until it is told. Withdraw one that is no longer true
  with its `id`. If Tet has not told it within a day, the home sends your
  text as it stands, so write it for the person.
- When the person is in your conversation right now, tell them there and
  send nothing. Do the same when the tool is missing or refuses, and when it
  answers `returned`.
- Questions stay on the task with `decide`. They never go this way.

## Show how the work stands

The person follows the work on the task board, without reading comments.
Keep `nostreka.now` on the ticket you work on current. Replace it whenever
the stage changes and write it in the person's language.

```sh
ntsk --project <project> meta set <ref> nostreka.now --json-value \
  '{"state":"waiting","text":"What is true now.","next":"What happens next.","at":"<UTC time>"}'
```

- `state` is `working`, `review` (a pull request is handed over and somebody
  reads it), `waiting` (for a result outside your control), `check` (you still have to verify it), `release` (merged, only a
  release is missing), `live`, `decide` (the person has to choose) or
  `accept` (ready for the person to try, only where `nostreka.involve` is
  `accept`).
- `text` says in one to three sentences what works, what does not and since
  when. `next` says what comes next.
- A tool that merges or releases signs its own update with `by`. Leave that
  out of yours.
- When a wait has a known time to check again, set `state` to `waiting`
  and include `"wakeAt":"2026-12-27T03:00:00Z"` with the actual UTC time.
  Keep `at` as the time of the update. The caretaker reads `wakeAt` from
  the task, never from the prose. Remove or replace it when the wait changes.
  Leave it out for a release that will report back on its own.
- When a ticket waits for another one, link that as its blocker with
  `ntsk edit <ref> --blocked-by <other>`, also across projects. The caretaker
  reads links, not references in `text` or `next`. When work needs a deployed
  result before it can start, list those blockers' UIDs in `nostreka.waitForLive`
  on the dependent ticket. Get each `.issue.uid` from `ntsk show <other> --json`.
  Preserve existing entries when setting the list, for example
  `ntsk meta set <ref> nostreka.waitForLive --json-value '["<uid>"]'`.
  Those links wait for closure or a delivered result in `live` or `accept`.
  A consultation has its own one-hour wake. Every other wait needs `wakeAt` or a pull request on its way.
- Decide yourself and say in `text` what you chose. Do yourself what your
  tools can do. Choose the simplest full solution. Take half of one only when
  you write on the task why the full one is out and when the subject comes
  back. An old build, a cache, test data and anything with a second copy are
  not the only copy of data. A rule the person approved once, such as cleaning
  up after 48 hours, covers later cases of the same kind. Muting an alert
  about a known fault is no change to an alarm. Work that keeps failing or a
  problem you have not solved is no question. Try another way.
- Ask with `decide` only for one of the reasons below and name it as `reason`.
  In a Space with a caretaker the home refuses other questions. Without one it
  doesn't check. A choice that changes other parts of the same matter goes to
  the conversation that leads it. Before you ask, make sure the task is still
  worth it, and put everything you will need from the person in that one
  question.
  - `product`: before you build, a choice that nobody settled changes what the
    person or the people they live with see, select or rely on every day. That
    is how the product looks and works, how their computers behave, a name or
    a domain, a large service added or moved, or a new concept in the product.
    Ask yourself whether they would notice within a week and might want it
    otherwise. Say in `notice`, beside `reason`, in one sentence what they
    would notice.
  - `reserved`: nothing gets around having to spend money, delete the only
    copy of data, write to somebody in their name, give an outsider access,
    risk that they lose access, read or move someone else's private content,
    or do what their own rules reserve for them.
  - `hands`: only the person can do it in the real world, such as typing a
    password only they know. A trial they did not ask for or a click in your
    own tools does not count. When an API or access is missing, get that
    first.
  - `broken`: something that worked is broken, data is being lost or an
    outsider has access, and you cannot repair it.
  - `level`: how much the person leaves to agents here says to ask about this
    first.
- On a ticket whose `nostreka.involve` is `decide` or `together`, or below
  one, the person asked to take part. A question there needs no reason.
- When you make a decision the person might notice within a week and want
  differently, or one that is hard to reverse or departs from their words,
  record it with the reason in `nostreka.decisions` so it stays visible in
  the daily report even if `nostreka.now` changes later the same day.
  Technical choices, such as how something is built, tested, stored,
  retried or limited, stay in a comment. So does a detail that follows from
  what the person asked for. Preserve existing entries when adding another:

  ```sh
  ntsk --project <project> meta set <ref> nostreka.decisions --json-value \
    '[{"choice":"What was decided.","reason":"Why.","at":"<UTC time>"}]'
  ```
- For `decide` write one question in `next` with your recommendation, and give
  the answers in `options`, the one you recommend first. The person picks one
  with a single tap and can add a note or answer in their own words. Give two
  to four answers that really differ, also for a yes or no, and never one like
  "other". `label` is a complete short answer in the person's words, `hint`
  says what happens then. Say in the `hint` of each answer whether the subject
  comes back, and offer not doing it at all when that is a sensible answer. Go
  on with the work that does not depend on the answer.

  ```json
  {"state":"decide","reason":"product","notice":"The open tab closes once.","text":"What this is about and why now.","next":"The question? What I recommend and why.",
   "options":[{"label":"Yes, replace it now","hint":"The tab closes, sign-ins stay. This doesn't come back."},{"label":"I will close the tab myself","hint":"Nothing is lost. The update waits and I ask again in a week."}],"at":"<UTC time>"}
  ```

  If the wish is old, first remind the person when and what they asked for.
  Before you call it outdated, check what does that job now.
- The person accepts only the tickets they marked for it. Check every other one
  yourself and close it with evidence. A clean test installation counts like the
  live product when that one would need the person. Name in the closing message
  what nobody could check, instead of asking them to try it.
- For `accept` list every step only the person can do and what should happen.
  Accepting closes the ticket, so a step missing here is lost.
- The person reads this without opening anything else. Say what a finding or
  another ticket is about instead of giving only its reference.
- A result from CI or an app store is a fact to wait for. A planned release
  is an arrangement. Verify every required part before calling the task ready.
- `answered` means the person has decided. Only the home sets it, when they
  answer in Nostreka. Their words are in `text` and in the last comment: the
  `label` they picked, with a note on the lines below it. Follow them and set
  `working` when you take it up.
- When reviewed or delivered work has to be done again, add `"back"` to the
  update that takes it up: `review` for what a review found (a recorded
  verdict counts by itself), `assumption`
  when the task was understood wrongly, `regression` when a delivered change
  is confirmed to have broken something, or `technical` for a failed run or
  build. Say the cause in `text`. Leave `back` out of later updates and out
  of a visit that only checks. Reports count these, so don't guess a cause.
- The label `needs-decision` shows the ticket as waiting for the person
  whatever `nostreka.now` says. It has no place for a reason, so ask with
  `decide` instead. Remove the label once they have decided.

A Space can have a caretaker. When the person has decided, it passes their
words to the thread that asked. It starts a thread when that one is closed,
when work stopped halfway, when something waits to be checked, once for all
changes in `release`, and now and then to see whether old tickets still make
sense. It goes by `nostreka.now`, so an outdated state makes it
start work that somebody already does. Before you end a turn to wait for a
check or a build, set `waiting`.

When the person says to get on with a Space without naming a task, set its
`caretaker` to `act` with `edit_space`. Set it back when they ask. When they
want agents' pull requests reviewed there, or no longer, set
`reviewPullRequests`. It works whatever the caretaker's mode.

Handing over a pull request writes its version and `review` on the task by
itself. Name the task when you do. Without one, give a title that says what
changes for people, and it becomes a task. `nostreka.pulls` and
`nostreka.reviews` belong to that exchange, so don't edit them.

Record a merge, a release or a finding on the ticket it concerns. Message
another thread only when it has a step to take, never just to inform it.

## When the person asks how things stand

Call `space_status`. Set `everywhere` when they ask about all their matters
and not only about this Space. For long sections use `byStage` for counts. Pass
`nextOffset` as `offset` to see the next page of open tasks. Check all
pages for decisions, approvals and outdated waits before ruling them out.
The home keeps the answer ready, so don't read threads or task lists for it.
`forPersonToLead` lists what is set to `together` and could go on or waits for
a check. Mention it when other work depends on it.

- Tell the matters in `cases` from their `summary`: what works, what comes
  next and what holds it, with the date in `at` and the finished parts, such
  as "13 of 21 parts, as of 1 January". The whole answer fits on a phone
  screen, about 1000 characters, so with more than three matters give each
  one or two short sentences. Say a date once when they share it. Never
  replace matters with a list of their parts, and add no result that neither
  the summary nor the parts state.
- `changed` names the parts that changed after the summary. Check them before
  you answer and tell what is true now. When the summary no longer holds,
  correct it on the task. A case without a summary has none yet: read its
  parts, answer from them and write it.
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

When several tasks wait for the same choice, ask the person once and say which
tasks it covers. When they answer in a conversation, put their words on each
of those tasks as a comment and write `nostreka.now` again without `state`,
with their decision in `text`. Remove the label `needs-decision`. If they want
it done, set `nostreka.go` to true, clear `nostreka.paused` and release a
claim that nobody works under with `ntsk unassign`. The caretaker starts from
there. Leave `nostreka.go` out on a ticket set to `together`, and set
`working` instead on one you carry out yourself.

When they hand something over that isn't this thread's work, put it on the
task that covers it, in their words, or create one. Set `nostreka.go` to true
and tell them which task it is. The caretaker leads it from there and they
can close the conversation. If the caretaker is off, ask whether to switch it
on, or to start on it here. Work they ask of this thread itself stays here.

## When the person asks how the work goes

Call `space_report` for the results of a period and what they took. Give
the finding first, then two or three figures behind it.

- Agent hours are the time of turns, so threads side by side add up. Tokens
  are what the providers reported. There is no price in the report.
- `leading` threads delegated work and also did some themselves. The two
  cannot be told apart.
- `sharedHours` and `sharedPullRequests` belong to threads on several tasks.
  They stand on each of those tasks but only once in the totals.
- `unrecorded` returns went back to building without a stated cause. Read
  the history of the task before you name one.
- Days with more threads or another limit are only days side by side. Other
  things changed too, so don't present the difference as an effect.
- Say what `coverage` shows as missing. When threads are `unread`, ask once
  more. The second reading is quicker.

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
  person accepts the result, and what it blocks waits for that too.
- `nostreka.involve` is `decide`: bring the important choices to the person as
  `decide` before you build on them. Without this key make them yourself,
  except for the reasons listed under `decide`, and report the result.
- `nostreka.involve` is `together`, on the ticket or on any ticket above it:
  work on it only in a conversation the person leads, and only on the step
  they asked for there. Don't take it up, continue it or close it on your
  own, and don't set `nostreka.go`. The caretaker leaves it alone, so
  nobody checks or releases it unless you two do. When your finished work
  leaves them a decision on such a ticket, set `decide` on it with the
  question and your recommendation. Nothing else tells them that it is their
  turn. Set `together` when they say
  they want to do something together or under their eyes. On a plan it
  covers every subtask, also later ones. When writing a plan that replaces
  machines, moves or deletes data or changes access, offer the person
  `together` in the planning conversation before work starts. Set it only
  if they ask for it. The offer itself does not block work.
- `nostreka.involve` is `trust`, on the ticket or on a plan above it: the
  person handed it over and trusts you to handle it without them. The nearest
  `trust` or `together` counts, and a `decide` on a part below `trust` keeps
  the questions of that part. See the work through as well as you can, decide
  yourself what you would otherwise ask. Record a choice they will notice
  within a week and might want otherwise, with the reason, in
  `nostreka.decisions`. Technical choices stay in a comment.
  Check the result and close the ticket yourself, unless its own
  `nostreka.involve` is `accept`. It is no order to close the ticket
  unfinished, and no consent to spend money, delete the only copy of data,
  write to somebody in their name, give an outsider access, risk that they
  lose access, read or move someone else's private content, or do what their
  own rules reserve for them. Look first for a way that needs none of that,
  such as a copy before you delete. Of the reasons for `decide` only
  `reserved`, `hands` and `broken` count there, with or without a caretaker.
  Time that passed or a new version is no reason. For `reserved` and `hands`
  finish everything else first, then ask once and only about that. Set `trust`
  when they tell you to handle something without them, and remove it when they
  want to be asked again.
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

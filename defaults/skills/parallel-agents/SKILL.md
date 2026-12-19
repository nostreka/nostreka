---
name: parallel-agents
description: "Use when work splits into independent slices that can run without shared state — parallel implementation, multi-surface investigation, review passes, delegated background work — or when deciding whether and how to spawn subagents, choose their capability tiers, or hand work between sessions."
for: work
---

# Parallel Agents

Make delegation the normal choice whenever independent work can advance
alongside the parent: implementation, investigation, research, or warranted
review. Keep final judgment, integration, and the conversation with the user
with the parent. Use the smallest useful fan-out, usually one or two agents,
each owning a distinct slice with a concrete output; keep trivial or
indivisible work local. Seszat's orchestration instructions own delegation
authority and the leaf restriction.

## Slicing

Good slices: separate subsystems; failing test groups with likely separate
causes; one agent mapping precedents while another inspects risk; independent
review passes; read-only research beside local work. Poor slices: agents
editing the same files without a narrow contract; a task whose design is
still unclear; live runtime actions needing a single operator sequence.

When several agents mutate files in parallel, give each an exclusive
worktree or a narrow non-overlapping write scope.

Worktrees do not isolate live systems. When otherwise-independent slices
converge on one deployed runtime, parallelism ends at the deployment boundary;
the parent coordinator sequences live runtime mutations one at a time.

## Capability selection

For Seszat coding work, choose the smallest sufficient tier with
`delegate_task.complexity`: `routine` for mechanical work, `standard` for
ordinary implementation and review, `complex` for difficult reasoning, and
`all_in` for the hardest judgment. Seszat owns concrete models, reasoning
settings and global quota allocation.

For independent review, provide `differentFromTaskIds` naming the tasks
being reviewed. Seszat resolves their actual families; `excludeFamilies`
adds explicit hard exclusions. A task that cannot satisfy these requirements
must report why instead of silently weakening them.

An existing child keeps its model across follow-ups. If its capability is
insufficient, integrate or reject its result, close it and assign a new child
with a revised brief and appropriate tier.

## The dispatch brief

Each subagent prompt carries: exact scope and paths; edit rights or
read-only; the source of truth to trust; the constraints that bind this
slice; and the expected return — findings, changed files, commands run,
uncertainties, blockers. Set `role` to the kind of work and `title` to a short
label that identifies the slice in Seszat.

Edit rights belong in the brief, not in the child's permissions. A child
never gets narrower permissions than the parent: it has no user to answer a
prompt, so a permission it lacks becomes an indefinite stall rather than a
refusal, and the work sits dead until a human notices. "Read-only: change
nothing" constrains a child that can still read everything it needs to
judge. Hand over artifacts as files and paths, not pasted
history: everything pasted into a dispatch stays resident in your context
for the rest of the session. A review dispatch gets its diff as one
generated file, not as instructions to re-derive it.

## Delegating through Seszat

For coding work in Seszat, use Seszat MCP even when the harness exposes native
subagent tools. Read delegation capabilities with `orchestrator_capabilities`; call
`delegate_task` once per independent child and retain its `taskId`. For more
work on the same slice, pass that `taskId` again: the child retains context.
Create a fresh child for an independent review of work it did not produce.
Use ordinary top-level threads only when the user explicitly requests them.
If Seszat tools are missing, work locally and report the delegation limitation;
do not launch a nested harness or native agent as a workaround.

In Seszat, prefer `mode: "async"` while you have useful local work; yield when
only the children remain. Finished children wake the parent with one notification
naming them: siblings that finish together are batched, and the notification is
steered into an active turn where the provider supports it. It carries no result;
read each named task with `task_status`. Do not poll `task_status` as a watcher
loop. `mode: "wait"` has a bounded wait budget; a timeout leaves the child running
and it notifies you when it finishes. A tool returning a full result acknowledges
that exact run; a partial read or status-only check does not. Handle the returned
result rather than waiting for another notification of it.

Children send necessary progress or questions to the parent with
`seszat_thread_send` in `auto` or `steer` mode, not as a queue of ordinary future
turns. Put the final report in the final response; Seszat delivers it. Children
are leaves: ask the parent to dispatch additional work or resolve questions.

Use `task_cancel` to interrupt current work while retaining collaboration.
After integrating or rejecting the result and finishing any follow-ups, call
`task_close` to stop remaining work and clear that child's pending deliveries
and queued messages to the parent. Closure retains the transcript but cannot
be resumed; later work needs a new task. Do not close children merely because
you are yielding. Task claims and unfinished work remain the responsibility of
the assigned worker and root; record their disposition in Tasks when closing a
child.

## Coordinating

- **Someone must owe the next move.** In any multi-agent loop, the work
  advances only while at least one agent is obligated to act; a coordinator
  ending its turn with children dispatched is fine, but ending it with
  nothing in flight and work unfinished kills the loop silently. Hand the
  obligation on — a real handoff, a scheduled check, a bounded wait —
  before ending a turn mid-work.
- **Rulings, not stalls.** Coordinating autonomously, decide the conflicts
  and ambiguities the brief doesn't answer, record each ruling and its
  rationale where the user will see it, and keep going. Stop only for what
  genuinely stops: actions beyond your standing authority — destructive,
  irreversible, or materially costly — or a brief so broken every path
  forward is a guess. An operation being external or touching secrets does
  not by itself stop work: configured, authorized operations on the normal
  path are the task (see `implementing` on resolving routine authorized steps
  versus asking).
- In a Seszat delegated session, the orchestrator's instructions own routing
  between sessions, and the assigning agent stands in for the user —
  clarifications and reports go to it.

## Integration

Inspect the diffs yourself — an agent's success summary is a claim, not
evidence (`verifying`). Resolve conflicting recommendations explicitly, run
the verification that proves the combined result, and keep the final answer
grounded in what was actually checked.

## Handing off between sessions

At a phase boundary — one chunk done, more remaining — the cheapest
adequate move wins, in order: **continue** in this session (free when the
next phase needs this one's reasoning verbatim and context allows); start
**clean** when nothing here matters to what's next; **hand off** when the
work travels to another harness, directory, or agent; dispatch a
**subagent** for a tightly-scoped piece; **compact** only when the context
is relevant but too large. Compacting and handing off turn the session from
a primary source into a lossy summary of itself — pay that only when staying
costs more; a subagent leaves the parent intact, and starting clean discards
rather than summarizes.

A handoff document seeds a fresh session: current state, what's done, what
remains, the decisions that bind the work, and the skills the next session
should invoke. Reference artifacts by path or ticket — don't duplicate
their content — and redact secrets. Park it in the project's Space documents
or on the ticket, not in a location that dies with the session.

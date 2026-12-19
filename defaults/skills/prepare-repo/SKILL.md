---
name: prepare-repo
description: "Use when assigned to prepare or onboard a repository for agent work, or to periodically review its preparation. Isolated setup failures during ordinary coding follow Good scout in `implementing`."
for: work
invocation: explicit
---

# Preparing A Repo

Leave the next agent a working environment and clear commands for the work
this repository supports. Preparation establishes that workflow; worktree
setup reproduces it without another audit. A repository that already works
may need no changes. A documentation or configuration repository may need no
installation, build, or development server.

## 1. Understand the existing workflow

Read the repository's purpose, scripts, manifests, CI, ignore rules, local
agent instructions (including those in subdirectories), and applicable global
instructions. Resolve the remote and fetch its default branch before creating
a separate worktree.

Identify the required toolchain, local setup, verification commands and their
execution costs **before running them**. Inspect installation hooks too:
dependency installation can compile native code or require specific runtimes.
Exercise the existing workflow to find actual gaps. Preserve working
arrangements; a periodic pass repairs differences, not the repository from
scratch.

## 2. Prepare the environment and commands

Prefer existing package scripts, tool configuration and CI jobs. Add a helper
only when it removes a concrete manual step. Make setup, applicable checks
and any development server discoverable through the repository's normal
scripts or documentation.

Where setup is needed, provide one repeatable command that prepares only the
local working environment, is cheap to repeat and exits non-zero on failure.
Account for files absent from a fresh worktree: dependencies, local config,
Git LFS objects and hooks. Never commit secrets; document required environment
variables or secret sources without printing values. Avoid writable links or
absolute paths into another checkout. Give concurrent worktrees distinct ports
and operation-owned containers or databases where needed.

Where the repository is tracked in Nostreka Work, verify that its Tasks
project and Space documents are connected cleanly (`nostreka-work`). Respect
repository ownership: in external or shared team repositories, keep personal
work bindings out of tracked files and retain repository confirmation rules.

### Generated data

Account for dependencies, caches, outputs and temporary resources created by
the prepared commands. Match them to the worktree lifecycle, protecting active
users. Worktree removal covers files inside it, but does not bound growth
while it remains active. Custom cache paths and resources outside the tree
need their own coverage. Add a cleanup script only for a concrete gap, limited
to operation-owned disposable resources and connected to their lifecycle.
"Remember to clean up" is not an implementation.

## 3. Minimize local agent instructions

Use `writing-for-agents`. **The default is no local `AGENTS.md`.** Keep a local
instruction only when it prevents a concrete, non-obvious mistake specific to
this repository or subtree. Check existing files against the global and
ancestor instructions, actual scripts and current source:

- Remove duplicated global/ancestor rules and stale claims. Use executable
  configuration for behavior and ordinary project documentation for material
  humans also need; avoid copying their contents into agent instructions.
- A useful pointer earns its place when agents would otherwise miss relevant
  material. Do not create an instruction file merely to list obvious commands.
- Keep justified instructions concise. Remove files with no remaining purpose.
  Apply this to nested files too, preserving only actual subtree differences.

`AGENTS.md` is the sole source of local agent guidance. Where that guidance is
needed and a repository also supports Claude Code directly, `CLAUDE.md`
contains only an import of the corresponding `AGENTS.md` (e.g. `@AGENTS.md`
beside it), with no independent instructions. Where no local guidance is
needed, neither file is required. Explain retained local guidance briefly in
the report; do not add justification boilerplate to the files.

## 4. Connect setup to Seszat

Inspect the actual project's setup configuration and current Seszat tools.
Where setup is required, connect its command to automatic worktree creation
(`runOnWorktreeCreate`). Prefer supported repository configuration such as
`t3.json` for portability, and verify that Seszat actually consumes it;
file presence alone is not proof of registration or synchronization.

Confirm that required setup finishes successfully before ordinary agent work
starts. A terminal reporting that a command was started is not completion.
When no setup is needed, do not add an empty script to satisfy a template.

## 5. Verify and deliver

Prove the resulting workflow in a fresh disposable worktree:

- Setup runs through the intended automatic path, completes successfully and
  can be repeated without damaging the environment. State when none is needed.
- The applicable verification command works as expected against the prepared
  changes.
- Generated resources have working cleanup coverage. Exercise new or changed
  cleanup on resources from this verification, protecting other work.

Clean up your disposable verification resources. Follow `verifying` and the
repository's authorized delivery rule. Report what changed, what was
exercised, why any local instructions remain, and any concrete unresolved
preparation gaps. Partial proof stays partial; no readiness marker or
certificate substitutes for a working path.

## Scope

This skill prepares one repository: setup, verification commands, local
instructions and their integration with Seszat and Nostreka Work. Unrelated
dependency upgrades, product changes and code-quality work are follow-ups,
not prerequisites invented by this pass.

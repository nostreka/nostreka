---
name: verifying
description: "Use to define evidence before a high-risk change or verify claims that work is fixed, passing, delivered or live."
for: work
---

# Verifying

Match each material claim to evidence for the actual revision and behavior
in question. Read the result yourself, including delegated work, before
reporting it as proved.

## Choose the proof

Before an expensive or hard-to-reverse change, name the observable outcome
and what must remain true. Capture a baseline while the old behavior is
available. For example, a successful new login does not show that existing
sessions survived an upgrade.

Use the smallest meaningful check that supports the user-visible claim.
Broaden it when shared behavior or a concrete risk warrants it. Suitable
evidence may be a focused test, a command result, an inspected artifact, a
running interaction or the owning system's readback.

Check meaningful completed chunks, rather than every line or process step.
A passing result remains usable for the unchanged content it tested; opening
a PR or preparing a commit does not inherently require rerunning it. Recheck
after relevant changes, failures or changed prerequisites. Claims about current
live state need a current observation of that state, not an old build result.

Do not infer success from a command's exit code when its contract requires
separate result readback. Inspect the actual output and compare it with the
requested outcome. Failed or partial verification must stay visible.

## Match evidence to the work

- **Code and configuration:** exercise the affected behavior using the
  repository's supported checks. Compilation proves compilation; it does not
  prove a user interaction, visual behavior or runtime integration.
- **Behavior that must survive a change:** compare old and new results on the
  same inputs. For a rule that must hold across inputs, try boundary cases.
  When partial failure matters, exercise the failure and retry. Use
  `migrating` for stored formats or contracts shared across versions.
- **Documents and skills:** read the final text against relevant callers and
  neighboring rules; check metadata and affected references. Render when
  layout matters, and exercise a representative instruction where useful.
- **UI:** inspect the running result and exercise the requested interactions
  through the runtime's shared-browser or device workflow.
- **Infrastructure and authentication:** compare the owning desired state
  with live readback, then check the affected service or client behavior.

Use the runtime's and repository's rules for adding tests and placing builds.
Verification creates no recurring drill, evidence-file requirement, fixed
freshness window or extra approval gate.

## Completion and reporting

Distinguish verified implementation from completed delivery. Follow the
request's actual boundary and the runtime and repository instructions: where
full delivery authority applies, verify through CI and merge, or hand over to
the person's tool for that; where explicit confirmation is required, stop at the prepared, verified change; analysis and
experiments can have a narrower requested result.

Report what passed, the relevant revision or artifact, and material limits.
If a device, native IDE or owner-only account is needed for an unexercised
part, identify that exact remaining action. Describe a static check as static
and an unavailable check as unavailable. Neither a plausible explanation nor
another agent's success summary substitutes for evidence.

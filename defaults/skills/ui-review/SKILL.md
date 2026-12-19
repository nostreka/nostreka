---
name: ui-review
description: "Use when reviewing the visual or interaction quality of a web/app interface, screenshot, UI mockup or interactive prototype."
for: work
---

# UI Review

Judge how well the interface serves its intended task and how deliberately its
visual design is executed. Inspect what the user sees. Give concrete, actionable
findings; an attractive screenshot, brand compliance and working interactions
are separate kinds of evidence.

Use `reviewing` for review scope and calibration. This skill contributes the UI
design lens, not a requirement to run a separate review on every edit.

## Establish the target and intent

Identify the screen or flow, the audience, its primary job and the requested
fidelity. Read the brief and the relevant existing context. For a revision,
compare the affected region with its prior state when available. For an options
board, use the proposal's stable identifier in findings.

Separate settled constraints from proposals under exploration. In an extension,
compare with the actual component and design vocabulary. In a redesign or
rebranding exploration, judge against its current brief rather than rejecting
every departure from the old interface. Apply the governing brand instructions
where relevant, and report a conflict instead of silently deciding new policy.

## Inspect the actual surface

For a running interface, follow the runtime's interaction policy: Seszat's shared
browser for web UI, Devices for simulators/emulators, and native desktop
automation where available for other native applications. Observe the current
state, inspect screenshots, and exercise the main requested flow plus an
alternative state that matters. Check relevant console errors, asset loading
and whether the visible behavior matches its labels. Use `preview_resize` and
`preview_set_appearance` for relevant responsive/theme checks, and
`preview_recording_start` and `preview_recording_stop` when motion is useful
evidence. Keep the view available for discussion.

For self-contained HTML artifacts, including interactive controls, use
`html_preview` to inspect them and `html_render` to publish the result.

For a supplied screenshot or static mockup, assess only what it shows. For a
source-only review, distinguish code evidence from unobserved appearance.
Identify the viewport and state represented, and name missing evidence that
materially limits the assessment. Do not infer mobile behavior, keyboard access,
successful interactions or measured contrast from a single image.

## Use the lenses that matter

- **Task and hierarchy:** can the user identify where they are, understand the
  important content and find the next action? Does prominence follow importance,
  or do decorative controls and secondary information compete with the task?
- **Content and density:** is the copy specific and understandable? Are labels
  and actions consistent? Preserve supplied copy unless rewriting is requested.
  Look for filler, unsupported statistics, redundant headings and layouts that
  use extra content to disguise weak composition.
- **Composition and craft:** assess alignment, grouping, spacing rhythm, type
  roles, line lengths, palette, imagery and component states together. Point out
  clipping, unintended wrapping, inconsistent treatments or a weak hierarchy
  with a concrete consequence. A familiar font, gradient or card is not a defect
  by itself; judge its suitability for this product and brief.
- **Interaction and states:** does the requested prototype behave like its
  apparent UI? Inspect navigation, selection, forms and feedback where relevant,
  including the empty, loading, error or success state that changes the decision.
  Temporary comparison controls should read as exploration tools, not product
  features. Mark static interactions or simulated data honestly.
- **Responsive and accessible use:** inspect relevant narrow or expanded layouts,
  content growth, readable contrast, focus, keyboard use, touch targets and motion
  where evidence permits. Normal text typically needs 4.5:1 contrast, large text
  3:1; measure when asserting a violation. For touch web UI, 44 CSS px is a useful
  target area benchmark, with the actual platform's conventions governing.
- **Identity and consistency:** distinguish compliance with settled tokens and
  assets from design quality. A compliant screen can still have poor hierarchy
  or readability; a promising exploration is not automatically a brand violation.
  If a brand rule causes a concrete usability problem, explain that problem and
  propose a change to the owning source instead of silently overriding it.

## Report and follow through

Lead with the overall assessment and the highest-impact supported findings.
For each finding, identify the screen, option, state or element; say what is
wrong, how it affects the user, what evidence supports it and the smallest
useful correction. Separate observed defects, uncertain concerns and optional
aesthetic suggestions. Do not manufacture findings to fill a checklist.

Scale the report to the request. A narrow copy edit does not justify a full
redesign. A broad critique can compare directions and suggest combinations,
using stable option identifiers, without changing the artifact unasked.

For a review-only request, finish with findings and relevant evidence limits.
When fixes are authorized, correct accepted in-scope defects and inspect the
affected result once. Follow the existing implementation and delivery workflow;
this skill introduces no extra approval stage or mandatory verifier agent.

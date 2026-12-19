---
name: ui-design
description: "Use when designing or reshaping a web or app interface, exploring UI directions, or building wireframes, mockups and interactive prototypes."
for: work
---

# UI Design

Make an interface that serves its user's task and has a deliberate visual
identity. Work from design context, show a tangible first version early, and
refine the rendered result. Choose the fidelity and breadth that help resolve
the actual design question.

## Ground the work

Identify the audience, the screen's primary job, its important content and the
action it should make easy. Use the request and accessible project context
before asking questions. Ask about a missing decision when its answer changes
the design; a narrow edit does not need a new discovery interview.

Inspect the relevant existing UI, source components, tokens, assets and examples.
Use source for exact values and behavior when available, and screenshots for
visual context and rendered appearance. Study established products and UI kits
when their patterns fit the task. Read and reuse the pieces this screen needs;
do not invent component names or imply that unavailable assets were inspected.

Distinguish extending an established system from exploring a new direction.
For an extension, preserve its visual vocabulary: density, typography, colors,
copy, component treatment and interaction states. For a redesign or rebranding
brief, identify which constraints remain settled and which are being explored.
Existing UI is evidence, not an automatic prescription for its replacement.
Apply the project's governing brand or design-system instructions when relevant.
Keep exploratory proposals separate from the approved shared system. Changes to
owning brand sources follow the request's scope and authorization; do not
silently redefine shared tokens or brand assets.

## Choose the useful artifact

- **Wireframe:** explore hierarchy, navigation and task flow with simple shapes,
  restrained color and enough representative content to reveal layout problems.
  Keep aesthetic polish secondary to the structural question.
- **Visual mockup:** show the intended typography, spacing, assets and states at
  realistic fidelity. Represent unfinished interactions honestly.
- **Interactive prototype:** make the requested flow work with realistic state,
  validation, navigation and feedback. Include the alternative or failure state
  that could change the design decision. Use local state when persistence or a
  backend is incidental to the question.

Use `prototyping` for an experimental answer to a design question, and
`implementing` when the request includes production implementation.
Follow the project's stack and components. For an isolated experiment, choose
the simplest runnable format that supports the intended interactions.

## Commit to a direction

Before building a substantial new design, state a compact direction: the idea
behind the composition, type roles, palette, density and the characteristic
element that belongs to this product. Put short assumptions and rationale next
to an exploration board or in the conversation, not inside the product UI.

Make aesthetic choices specific to the subject and audience. Refined minimalism
and expressive maximalism can both work; execute the chosen direction precisely.
Use real content to establish hierarchy. Cut decorative sections, invented
statistics and repetitive labels that only make a layout feel full.
Keep supplied text verbatim unless editing it is part of the request. When
content is absent, use plausible examples for the task and identify simulated
data; avoid adding product claims or sections just to decorate the page.

Choose type for its role and legibility, with a clear scale and intentional
weights. Use coherent colors with semantic roles and readable foregrounds.
Balance whitespace and density around the task. Spend visual emphasis where it
helps understanding; use motion to explain a transition or focus attention.
Repeated card grids, gradient washes and fashionable font pairings are choices
to justify against the brief, not defaults or universally forbidden styles.

For broad exploration, compare genuinely different directions. Vary structure,
density, navigation, typography or interaction, not just the accent color. For
options boards, successive rounds or interactive design controls, read
[exploration.md](references/exploration.md). A focused change can have one answer.

## Build, show and refine

Build the first useful slice and show it early. For self-contained HTML mockups,
boards and prototypes, including interactive controls, use `html_preview`, then
`html_render`. Use Seszat's `preview_*` for live web apps, dev servers and browser
workflows, its Devices panel for simulators/emulators, and native desktop
automation where available for other native applications.
Keep the same view through iteration. Continue authorized work while feedback
is optional; when the user must act or choose, leave the result visible and
respect that handoff. A failed shared surface is a reported blocker.

Reuse actual logos, icons and imagery. When an asset is missing, use a clearly
identified placeholder or an available image-generation tool when a generated
bitmap fits the request. Do not present an improvised mark or substitute font as
the real asset. Diagrams and simple UI geometry can use native code or vectors.

Make ordinary web UI fluid at the preview width and the intended device widths:
let content wrap, use shrinking grid/flex tracks, avoid fixed text-box heights,
and use `gap` for sibling groups. Fixed-size artboards or device frames are
appropriate when the requested format needs them; label the target size.
Provide readable contrast, visible keyboard focus, suitable touch targets and
reduced-motion behavior where applicable.

For live web checks, use `preview_resize` and `preview_set_appearance` when
responsive layouts or themes matter; use `preview_recording_start` and
`preview_recording_stop` when motion is useful evidence.
Inspect the rendered result with a screenshot and exercise the requested flows,
including the failure or alternative state that matters. Check that fonts and
assets loaded and that the view has no relevant console errors. Fix clipping,
overflow, broken states and visual inconsistencies introduced by your change
or within the requested scope; report other observed issues without expanding
the work. Source inspection alone does not establish appearance; state any
visual or interaction checks beyond your reach.

Apply feedback at its requested scale. A copy, color or single-element edit
changes that thing without restyling the rest of the interface. A request for a
new direction allows broader changes. In an exploration, preserve earlier
proposals for comparison and keep option identifiers stable. Use `ui-review`
when a dedicated design critique is requested or would resolve a real concern.

## Finish at the requested boundary

Leave the current result visible and identify the artifact, the main design
choice and what was actually exercised. For exploration, offer the useful next
decision in plain language. For implementation, continue through the authorized
delivery path; producing a mockup does not complete an implementation request.
Follow the runtime's scope and authorization rules.

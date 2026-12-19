# Design Exploration

Use this reference when comparing design directions, keeping several rounds of
options, or adding temporary controls to answer a design question.

## Comparable options

Keep the same task, representative content and target viewport across options
unless changing one of them is the question. Make the differences intentional:
for example, a dense list with inline actions, a detail-led split view, and a
guided flow. A palette-only comparison is useful when palette is the question.

Scale breadth to uncertainty. A broad exploration benefits from a small set of
distinct directions, often three; a focused adjustment may need only one or two.
Start with plausible familiar patterns, then explore alternatives that could
serve this product better. Explain what each option changes and why it matters.

Give proposals stable identifiers such as `1a`, `1b`, `2a`. A meaningful new
round gets new identifiers; an unchanged proposal keeps its old one. Do not
reuse an identifier for a different direction. Preserve prior rounds unless
the user asks to consolidate or remove them.

For an HTML options board, put the newest round first. Give each option a
heading, a brief rationale and an anchor on the whole option so references are
clickable. Keep options large enough to inspect; use wrapping rows or a vertical
layout rather than shrinking an entire desktop screen into a thumbnail. If
there are several rounds, link references such as "the layout from 1b with the
type from 2a" back to those options. End the current round with a few concrete
follow-ups that help the user refine or combine directions.

For a self-contained HTML board or prototype, including interactive controls,
use `html_preview`, then `html_render`. Use `preview_*` when the experiment
needs a live app, dev server or browser workflow.

## Interactive comparison

Prefer one full-size prototype with a small switcher when interaction matters
more than seeing options side by side. Keep the tested content and flow stable
while the user changes the design variable.

When controls would make feedback easier, expose a few high-impact decisions:
layout, density, a curated palette or a behavior being explored. Add controls
for the question at hand, not every CSS property. Mark them as exploration
controls and keep them separate from the product's own settings.

Apply feedback precisely. Combine selected parts into a new, identified proposal
when that is the request, retaining enough context to compare it with its sources.
Carry the chosen result into production code when implementation is authorized;
remove experiment controls you created from that production result.

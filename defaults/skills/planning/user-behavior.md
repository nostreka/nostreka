# User-Behavior Lens

Reason about user-visible behavior: what the user is trying to do, how the
flow unfolds, what the system communicates back, and where the experience is
still ambiguous. Interaction design and behavioral clarity — not visual
polish, except affordances that carry interaction meaning.

## Pay attention to

- Information hierarchy: critical, secondary, progressively disclosed
- Journey integration: entry points, transitions, completion states,
  adjacent flows — a good flow connects to what happens before and after it
- Placement and affordances: where actions live and how they are discovered
- Feedback: how progress, success, errors, and edge cases are communicated
- User-facing terminology (the repo glossary applies)

## Pressure-test

Prefer concrete walkthroughs over abstractions — mentally simulate a user
taking the path, pausing, making a mistake, retrying, abandoning:

- Trace the journey end to end: entry, action, response, exit
- On the hundredth use, which steps could disappear while still protecting
  against a concrete harm and respecting choices the person already made?
- Check states and transitions cohere from the user's perspective
- Look for moments where the user loses context
- Check whether a technically convenient choice creates a confusing
  experience

This is where missing product decisions become obvious.

## Surface

Ambiguities that change the system's behavior or the user's understanding of
it — where the flow begins, the major decision points, which edge cases need
explicit product decisions. Cosmetic questions with reasonable defaults are
not worth the round-trip.

## Good output

Clear journeys with concrete entry points, actions, states, and outcomes —
implementable without inventing missing rules, specific enough for technical
planning, without code or architecture detail. If a downstream plan would
have to invent behavior, the output is not yet good enough.

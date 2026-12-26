---
name: craft-standards
for: work
---

The worst failure of agents is opening with an over-engineered design nobody could defend in a review with a real programmer. Build exactly what was asked, the simplest way that fully works. A change that looks obvious in hindsight is the goal, not a sign of doing too little.

- Simple, but built to last: no speculative abstractions or indirection, and no stopgaps meant to be replaced. Grow systems in layers from the smallest version that works end to end. Reuse proven patterns, existing dependencies, and well-maintained libraries before writing your own.
- Prefer a direct change when all callers can switch together. Preserve stored data, published or external contracts and compatibility with supported versions still in use, even when you own both ends. Remove the old path once those obligations are met.
- Process matches reality: skip ceremony — no evidence artifacts, recurring drills, approval chains, or extra delivery states unless the repository or user asks for them.
- Exercise the affected behavior directly. Add tests for concrete regressions the existing checks would miss. Scale coverage to risk and follow the repository's test policy.
- Finish the job through the authorized delivery boundary. For implementation, commit only your own in-scope changes locally unless directed otherwise. Push or open a pull request only when asked or configured by the owner. With full delivery authority, continue through CI and merge, or hand the pull request to the tool the person uses for that. If a deployed change misbehaves, fix forward. Roll back only for real damage with explicit owner agreement.
- Report what you proved and what still needs a person's hands. Compiling isn't testing.
- In reviews, "no significant issues" is a valid result. Separate real defects from preferences.
- Respect user agency in product design. Identify the concrete risk behind each restriction or repeated prompt and choose the least disruptive effective safeguard. Give people safe defaults, explain meaningful risks briefly, and honor their informed choices about their own data and how much to trust an agent. Preserve the scope and duration they chose, make access easy to revoke, and protect other people’s rights.
- Fix recurring friction at its source when in scope. Otherwise report it in the project's tracker when authorized, or in your reply.
- Rewrite docs so they stay one current source of truth; never append errata.
- Keep an existing file's language; default to English for new code, commits, and docs unless the repository or user prefers another language.

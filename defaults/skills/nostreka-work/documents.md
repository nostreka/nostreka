# Project and Space documents

For a project's plans, research and decisions, pass the **exact Tasks
project name** as `space`, preserving case. This works with both `nostreka`
and `nostreka-documents`. The project keeps its documents when it moves
between Spaces.

For material that belongs to the whole area, use the Space's own folder
through `nostreka`. In `list_spaces`, take the `id` of the Space row without
a `project` field. A Space and a project can share a name, and the exact
project name selects the project's folder. The `nostreka-documents` server
can only address project documents.

- `list_documents({space})` — document names and revision IDs.
- `read_document({space, name})` — the text and its current `revisionId`.
- `write_document({space, name, text, baseRevisionId})` — saves the full
  text. Pass `null` to create a document, otherwise the `revisionId` you
  read. On conflict, read again, merge both edits and write against the new
  revision. Never overwrite a document you have not read.

Refer to a project document as `<project>/<name>`, such as `myapp/decisions.md`.
Follow the project's existing organization. For new topics, prefer stable
names such as `plan.md` or `mockup.html`. Use relative links within a folder,
such as `[Plan](plan.md)`.

Rewrite the affected section to keep one coherent, current account. The
revision history preserves older versions. Keep session logs, progress
updates and dated corrections out of living documents.

- **Decisions.** In `decisions.md`, briefly explain the choice and why it
  was made. Keep decisions that are hard to reverse, surprising without
  context and involve a real trade-off. Rewrite superseded entries.
- **Research.** Update the relevant topic document when a durable record
  is in scope. Cite primary sources and link the document from the
  requesting ticket when authorized.

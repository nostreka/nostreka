# Metaprojects

Tasks owns metaproject identity, purpose and task membership. They group
continuing topics across projects. They do not replace project bindings.
A task can belong to zero or several metaprojects and keeps one UID, status,
history and claim. Use `ntsk metaprojects --help` for the current commands.
Repeatable `ntsk list --metaproject` filters form a union, deduplicated by UID.
Do not create copies of tasks or regroup existing work automatically.

Seszat stores optional conversation links to these groups. Attaching context
does not execute its backlog or prepare worktrees. Detaching context leaves
independently linked tasks and ongoing work intact. Removing a Tasks
metaproject deletes only the grouping, preserving tasks and their history.

Space documents remain the document authority. Seszat reads metaproject
metadata `work.documents` as an array of `<project>/<document>`
references and `work.repositories` as an array of repository web URLs. A
document reference names an existing document in that project's Space. `.md`
is optional in the reference. Follow these links when that context matters,
without copying documents into metadata or creating metaproject documents.

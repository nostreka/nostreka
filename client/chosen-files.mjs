// SPDX-License-Identifier: MPL-2.0
// Files chosen in Files for a message. A draft keeps only which version was chosen, never its content.
export function chosenDraft({ name, spaceId, collection, itemId, path, revisionId, version }) {
  return { id: crypto.randomUUID(), name, mime: "application/octet-stream",
    revision: { spaceId, itemId, revisionId, collection, path, version } };
}

// The library can hand over a delivered version again without a second copy, only within its own Space. Every other file
// goes along as a reference that the agent opens itself.
export const attachable = ({ revision }, { canAttachRevision, spaceId }) =>
  !revision || !revision.collection || revision.collection === "delivery" && !!canAttachRevision && revision.spaceId === spaceId;

export function splitChosen(files = [], destination) {
  return {
    files: files.filter(file => attachable(file, destination)),
    selected: files.filter(file => file.revision).map(file => {
      const { spaceId, collection = "delivery", itemId, path, revisionId, version } = file.revision;
      return { name: path ?? file.name, space: spaceId, collection, itemId, revisionId, version, attached: attachable(file, destination) };
    }),
  };
}

// The other way, for a message that returns to the draft.
export const fromSelected = rows => (rows ?? []).filter(row => !row.attached).map(({ name, space, collection, itemId, revisionId, version }) =>
  chosenDraft({ name: name.split("/").at(-1), spaceId: space, collection, itemId, revisionId, version, path: collection === "folder" ? name : undefined }));

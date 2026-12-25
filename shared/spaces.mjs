// SPDX-License-Identifier: MPL-2.0
// A project follows the switches of the Space that holds it and is always reachable from work there.
// The page and the browser keep the same rule in client/view/integration.js.
export const sees = (reader, source) => (reader.parentId ?? reader.id) === (source.parentId ?? source.id) ||
  !!(reader.seesOthers && source.visibleToOthers);

// The projects a Space shows. One the person archived stays folded away, unless the whole Space is archived.
export const heldProjects = (spaces, id) => {
  const all = !!spaces.find(space => space.id === id)?.archived;
  return spaces.filter(space => space.kataProject && space.parentId === id && (all || !space.archived));
};

// Work in an open Space goes on from the last catalog while the home is away, as in Personal.
// Only the home can check access to any other Space.
export const isOpen = space => space.id === "personal" || !!(space.seesOthers && space.visibleToOthers);

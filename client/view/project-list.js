// SPDX-License-Identifier: MPL-2.0
// The projects of a Space the way a person looks for one: pinned, used lately, all and archived.

// Like the search in Files, "zolw" finds "żółw".
const fold = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ł", "l");
const recentCount = 5, spacesInRow = 7;

export const nameHas = (name, query) => fold(query).split(/\s+/).every(word => fold(name).includes(word));

// The Spaces that stay in sight when a row cannot hold them all: the pinned ones and the one on screen. Without pins, the first ones.
export function nearSpaces(spaces, open) {
  if (spaces.length <= spacesInRow) return spaces;
  const pinned = spaces.filter(s => s.pinned);
  const near = new Set((pinned.length ? pinned : spaces).slice(0, spacesInRow - 1).map(s => s.id)).add(open);
  return spaces.filter(s => near.has(s.id));
}

// Creation and files come from the home, conversations from the list of threads.
export const activeAt = (project, talked = {}) => Math.max(Date.parse(project.activityAt) || 0, talked[project.id] ?? 0);

// `found` takes the place of the groups while there is something to look for. An archived Space shows its projects as they are.
export function groupProjects(projects, { query = "", talked, archivedSpace = false, compare = (a, b) => a.localeCompare(b) } = {}) {
  const rows = projects.map(project => ({ ...project, archived: !!project.archived && !archivedSpace, at: activeAt(project, talked) }));
  const byName = (a, b) => compare(a.name, b.name), byTime = (a, b) => b.at - a.at || byName(a, b);
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length) {
    const named = row => words.every(word => fold(row.name).includes(word));
    return { found: rows.filter(row => words.every(word => fold(row.name + " " + (row.description ?? "")).includes(word)))
      .sort((a, b) => a.archived - b.archived || named(b) - named(a) || byTime(a, b)) };
  }
  const open = rows.filter(row => !row.archived);
  return { pinned: open.filter(row => row.pinned).sort(byName),
    recent: open.filter(row => !row.pinned && row.at).sort(byTime).slice(0, recentCount),
    all: open.toSorted(byName), archived: rows.filter(row => row.archived).sort(byTime) };
}

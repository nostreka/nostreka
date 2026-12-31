// SPDX-License-Identifier: MPL-2.0
// One list of the files in a Space: its folders, the versions saved from conversations and the documents of its projects.
// `key` names a file across sources, `revisionId` the exact version that was listed.
import { parentPath } from "./space-path.js";

const picture = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?)$/i;
const day = at => new Date(at).toDateString();
// Like the library's own search, "zolw" finds "żółw".
const words = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ł", "l");

export const folderKey = path => "folder:" + path;
export const savedKey = id => "saved:" + id;
export const projectKey = (spaceId, path) => JSON.stringify([spaceId, path]);

const folderFile = (spaceId, entry) => ({ key: folderKey(entry.path), kind: "folder", spaceId, name: entry.name, path: entry.path,
  revisionId: entry.revisionId, at: entry.mtimeMs, size: entry.size, entry });

// A confirmed version is kept by the library itself, wherever its record came from.
const inFolder = ({ fileRef }) => fileRef?.origin === "file" && fileRef.delivery !== "confirmed";

export function collection({ space, projects = [], listing, library = [], documents = [] }) {
  const files = [...listing?.entries ?? [], ...listing?.nested ?? []].filter(entry => entry.kind === "file")
    .map(entry => folderFile(space.id, entry));
  // A file moved from the library into the folder keeps its ID.
  const known = new Set([...listing?.entries ?? [], ...listing?.nested ?? []].map(entry => entry.itemId).filter(Boolean));
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  // A result of a conversation stays in its Space and shows in the project of that conversation too.
  const held = item => item.spaceId === space.id || names.has(item.spaceId) || item.projectIds?.includes(space.id);
  const saved = library.filter(item => !inFolder(item) && item.kind !== "note" && !known.has(item.id) && held(item))
    .map(item => ({ key: savedKey(item.id), kind: "saved", spaceId: item.spaceId, project: names.get(item.spaceId), name: item.title,
      revisionId: item.revisionId, at: Date.parse(item.createdAt), versions: item.versions ?? [], projectIds: item.projectIds, item }));
  // The library also lists what it knows from folders. The folder itself answers for this Space, so only the projects count here.
  const others = new Map([...library.filter(inFolder).map(item => ({ spaceId: item.spaceId, name: item.title, revisionId: item.revisionId, updatedAt: item.createdAt })),
    ...documents].filter(row => names.has(row.spaceId)).map(row => {
    const key = projectKey(row.spaceId, row.name);
    return [key, { key, kind: "project", spaceId: row.spaceId, project: names.get(row.spaceId), name: row.name.split("/").at(-1), path: row.name,
      revisionId: row.revisionId, at: Date.parse(row.updatedAt) }];
  }));
  return [...files, ...saved, ...others.values()];
}

// The project a thread about these files belongs to: one that all of them share. `home` is their Space and `preferred` the
// project on screen, which wins when a file is in several.
export function sharedProject(files, home, preferred) {
  const [first = [], ...rest] = files.map(({ spaceId, projectIds = [] }) => spaceId === home ? projectIds : [spaceId, ...projectIds]);
  const shared = first.filter(id => rest.every(ids => ids.includes(id)));
  return shared.includes(preferred) ? preferred : shared.length === 1 ? shared[0] : undefined;
}

// The name a file had before, when only that one matches.
export function match(file, query) {
  const wanted = words(query).split(/\s+/).filter(Boolean);
  const inside = text => { const found = words(text); return wanted.every(word => found.includes(word)); };
  const place = [file.path ?? file.name, file.project].filter(Boolean).join(" ");
  if (inside(file.name) || inside(place)) return {};
  const before = file.versions?.find(version => version.name !== file.name && inside(version.name + " " + place));
  return before && { before: before.name };
}

export function sorted(files, order, direction, compareNames) {
  return files.toSorted((a, b) => direction * ((order === "name" ? 0 : (a[order] ?? 0) - (b[order] ?? 0)) || compareNames(a.name, b.name)));
}

// Three or more pictures in a row from the same day and place take one line until somebody opens it.
export function series(files, expanded = new Set()) {
  const place = file => picture.test(file.name) && JSON.stringify([file.kind, file.spaceId, file.path && parentPath(file.path), day(file.at)]);
  const rows = [];
  for (let i = 0; i < files.length;) {
    const key = place(files[i]);
    let end = i + 1;
    while (key && end < files.length && place(files[end]) === key) end++;
    const group = files.slice(i, end);
    if (group.length < 3) rows.push(...group);
    else rows.push({ series: key, files: group, open: expanded.has(key) }, ...(expanded.has(key) ? group : []));
    i = end;
  }
  return rows;
}

// Choosing keeps the version that was on the list, whatever is searched or opened later.
export function selection(changed, initial = []) {
  const chosen = new Map(initial.map(file => [file.key, file]));
  return {
    has: key => chosen.has(key),
    get size() { return chosen.size; },
    files: () => [...chosen.values()],
    toggle(file, on = !chosen.has(file.key)) {
      if (on) chosen.set(file.key, file);
      else chosen.delete(file.key);
      changed();
    },
    set(files, on) {
      for (const file of files) {
        if (on) chosen.set(file.key, file);
        else chosen.delete(file.key);
      }
      changed();
    },
    clear() { chosen.clear(); changed(); },
    // Another version of a file that is chosen already takes its place.
    change(file) { if (chosen.has(file.key)) { chosen.set(file.key, file); changed(); } },
    // What is gone from a complete list cannot stay chosen. The list says nothing about files found elsewhere.
    keep(keys) { for (const [key, file] of [...chosen]) if (!keys.has(key) && !file.outside) chosen.delete(key); },
  };
}

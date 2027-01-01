// SPDX-License-Identifier: MPL-2.0
// Search in Files by the home, and by the words of messages on computers that only this device can read.
import { chosenDraft } from "../chosen-files.mjs";
import { folderKey, projectKey, savedKey } from "./file-collection.js";
import { sees } from "./integration.js";
import { el, locale, request, t } from "./ui.js";

const shortDate = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });

const pageSize = 100;
// A scope is `{ kind }` with what it needs. The names of its options are drawn by `scopeSelect`.
function paramsOf(scope) {
  switch (scope.kind) {
    case "all": return { everywhere: true };
    case "space": return { space: scope.id };
    case "project": return { projectId: scope.id, space: scope.id };
    case "folder": return { path: scope.path };
    default: return {};
  }
}

// All Spaces means those that the asking Space may see. The home leaves the others out without a word, so they are named here.
export function unseenSpaces(from, spaces) {
  const open = space => ({ ...space, seesOthers: space.seesOthers !== false, visibleToOthers: space.visibleToOthers !== false });
  const reader = spaces.find(space => space.id === from);
  return reader ? spaces.filter(space => !space.parentId && !space.archived && !sees(open(reader), open(space))).map(space => space.name) : [];
}

// `find` answers with rows of the home. Each names the exact version that matched, also when a newer one exists.
export async function findFiles({ query, scope, offset = 0 }, { limit = pageSize, unseen = [] } = {}) {
  const params = paramsOf(scope), q = { ...(query && { query }), offset, limit };
  const ids = scope.kind === "thread" ? scope.revisionIds ?? [] : [];
  const lists = await Promise.all([
    request("fileSearch", { ...params, ...q, ...(scope.kind === "thread" && { thread: { source: "seszat", environmentId: scope.environmentId, threadId: scope.threadId } }) }),
    offset === 0 && ids.length && request("fileSearch", { everywhere: true, revisionIds: ids.slice(0, 100), ...(query && { query }), limit: 100 }),
    offset === 0 && query && scope.kind !== "folder" && inMessages(query, scope, params),
  ].map(async read => await read || { items: [] }));
  const seen = new Set(), items = [];
  for (const item of lists.flatMap(list => list.items)) {
    const key = JSON.stringify([item.spaceId, item.itemId ?? item.path, item.itemId && item.collection !== "folder" ? "" : item.revisionId]);
    if (seen.has(key) || item.kind === "note") continue;
    seen.add(key);
    items.push(item);
  }
  // Without the thread itself the home knows only the messages that were on screen.
  const early = scope.kind === "thread" && scope.more && !lists[0].items.length;
  return { items, content: lists[0].content, nextOffset: lists[0].nextOffset ?? null, gaps: lists.flatMap(list => list.gaps ?? []), missed: lists[2].missed ?? [],
    early, ...reach(scope.kind === "all" ? unseen : [], early || lists.some(list => list.incomplete || list.partial)) };
}

// Asking again helps only with what could have answered.
const reach = (unseen, retry) => ({ unseen, retry, incomplete: retry || unseen.length > 0 });

async function inMessages(query, scope, params) {
  const { hits, partial, missed } = await request("messageFiles", { query, ...(scope.kind === "thread" && { thread: { environmentId: scope.environmentId, threadId: scope.threadId } }) })
    .catch(error => { if (error.name === "AbortError") throw error; return { hits: [], partial: true, missed: [] }; });
  const from = new Map();
  for (const { ref, text, revisionIds } of hits) for (const id of revisionIds) if (!from.has(id)) from.set(id, { kind: "message", text, ref });
  const ids = [...from.keys()];
  // The home decides which of them may be seen here. A deleted or hidden one does not come back.
  const known = ids.length ? await request("fileSearch", { ...(scope.kind === "thread" ? { everywhere: true } : params), revisionIds: ids.slice(0, 100), limit: 100 }) : { items: [] };
  return { items: known.items.map(item => ({ ...item, match: from.get(item.revisionId) ?? item.match })), gaps: known.gaps,
    partial: partial || known.incomplete || ids.length > 100, missed };
}

// One found item as a file of the list. `known` is the same file from the page, which has more to it.
export function foundFile(item, { spaceId, project, known }) {
  const { collection, name, path, itemId, revisionId, version, versionCount, mime, size, updatedAt, match, fileRef } = item;
  const at = Date.parse(updatedAt), hit = { match, revisionId, version, name, older: !!fileRef && fileRef.currentRevisionId !== revisionId };
  const place = item.spaceId === spaceId ? undefined : project ?? item.spaceName;
  const { projectIds } = item;
  if (known) return { ...known, project: known.project ?? place, projectIds: projectIds ?? known.projectIds, itemId, hit };
  if (collection !== "folder") return { key: savedKey(itemId), kind: "saved", collection, spaceId: item.spaceId, project: place, name, revisionId: fileRef?.currentRevisionId ?? revisionId,
    at, versionCount, itemId, versions: [{ id: revisionId, name, createdAt: updatedAt, version }], item: { id: itemId, mime, fileRef, kind: "file" }, projectIds, outside: true, hit };
  if (item.spaceId === spaceId) return { key: folderKey(path), kind: "folder", spaceId, name, path, revisionId, at, size, itemId, hit,
    entry: { kind: "file", name, path, itemId, revisionId, mime, size, mtimeMs: at, dataless: item.dataless } };
  return { key: projectKey(item.spaceId, path), kind: item.projectId ? "project" : "space", spaceId: item.spaceId, project: place, name, path, revisionId, at, size, itemId, outside: true, hit };
}

export const foundKey = (item, spaceId) => item.collection !== "folder" ? savedKey(item.itemId) :
  item.spaceId === spaceId ? folderKey(item.path) : projectKey(item.spaceId, item.path);

// What explains a hit that its name does not.
export function reason(match) {
  if (!match || ["name", "path", "recent"].includes(match.kind)) return;
  const text = match.text?.replace(/\s+/g, " ").trim();
  const label = { previousName: t("Earlier name: ", "Dawna nazwa: "), statement: t("In your note: ", "W Twojej notatce: "),
    message: t("In a message: ", "W wiadomości: ") }[match.kind];
  if (label) return label + (match.kind === "previousName" ? text : "“" + text + "”");
  const where = match.page ? t("Page " + match.page, "Strona " + match.page) : match.section?.title ?? (typeof match.section === "string" ? match.section : undefined);
  const source = match.ocr === "uncertain" ? t("Uncertain OCR · Check dates in the original", "Niepewny OCR · Sprawdź daty w oryginale") :
    match.ocr && t("OCR · Check the original", "OCR · Sprawdź oryginał");
  return [where ?? t("In the text", "W treści"), source, text && "“" + text + "”"].filter(Boolean).join(": ");
}

const sources = { folder: t("folders", "foldery"), messages: t("messages", "wiadomości"), library: t("changed files", "zmienione pliki"),
  content: t("the text of some documents", "treść części dokumentów") };
// Says what stayed unsearched, by name.
export function gapText({ gaps, content, missed, early, unseen = [], retry }, spaceName) {
  const hidden = unseen.length ? t("Not searched, because they can’t be seen from here: " + unseen.join(", ") + ". Open such a Space to search it.",
    "Nie przeszukano, bo stąd ich nie widać: " + unseen.join(", ") + ". Otwórz taki Space, żeby w nim szukać.") : "";
  const coverage = [
    content?.ocrPages && t("Pages read with OCR: ", "Strony odczytane przez OCR: ") + content.ocrPages + ".",
    content?.blankPages && t("Pages without readable text: ", "Strony bez czytelnego tekstu: ") + content.blankPages + ".",
  ].filter(Boolean).join(" ");
  const summary = [coverage, hidden].filter(Boolean).join(" ");
  if (!retry) return summary;
  const places = [...Map.groupBy(gaps, gap => gap.source)].map(([source, rows]) => {
    const names = [...new Set(rows.map(row => spaceName(row.spaceId)).filter(Boolean))];
    return sources[source] + (names.length ? " (" + names.slice(0, 3).join(", ") + (names.length > 3 ? "…" : "") + ")" : "");
  });
  if (missed.length) places.push(t("messages on ", "wiadomości na: ") + missed.join(", "));
  if (early) places.push(t("earlier messages of this conversation", "wcześniejsze wiadomości tej rozmowy"));
  return t("Not everything could be searched", "Nie wszystko udało się przeszukać") + (places.length ? ": " + places.join(", ") : "") +
    t(". Something can be missing.", ". Czegoś może brakować.") + (summary && " " + summary);
}

export const scopeKey = scope => JSON.stringify([scope.kind, scope.id, scope.path, scope.threadId]);

export function scopeSelect(scopes, current, change) {
  const select = el("select", "file-scope");
  select.ariaLabel = t("Where to search", "Gdzie szukać");
  const option = scope => {
    const node = new Option(scope.name, scopeKey(scope));
    node.selected = scopeKey(scope) === scopeKey(current);
    return node;
  };
  const projects = scopes.filter(scope => scope.kind === "project");
  select.append(...scopes.filter(scope => scope.kind !== "project").map(option));
  if (projects.length) {
    const group = Object.assign(el("optgroup"), { label: t("Projects", "Projekty") });
    group.append(...projects.map(option));
    select.append(group);
  }
  select.onchange = () => change(scopes.find(scope => scopeKey(scope) === select.value));
  return select;
}

// The version a person sees chosen: what the reader shows, what matched, or the current one.
export function chosenFile(file, revisionId = file.hit?.revisionId ?? file.revisionId) {
  const version = file.versions?.find(row => row.id === revisionId);
  const current = revisionId === file.revisionId;
  const { hit } = file;
  return { ...file, chosen: { revisionId, name: version?.name ?? (hit?.revisionId === revisionId ? hit.name : file.name),
    version: version?.version ?? (hit?.revisionId === revisionId ? hit.version : undefined), current, at: version && Date.parse(version.createdAt) } };
}

// The version belongs to the name only where there is another one.
export function chosenLabel(file) {
  const { name, version, current, at } = (file.chosen ? file : chosenFile(file)).chosen;
  return name.split("/").at(-1) + (version && (!current || file.versions?.length > 1) ? " v" + version : !current && at ? " · " + shortDate.format(at) : "");
}

const collectionOf = file => file.kind === "saved" ? file.collection ?? (file.item.fileRef?.delivery === "confirmed" ? "delivery" : "saved") : "folder";
export function draftOf(file) {
  const { revisionId, name, version } = (file.chosen ? file : chosenFile(file)).chosen;
  return chosenDraft({ name: name.split("/").at(-1), spaceId: file.spaceId, collection: collectionOf(file), revisionId, version,
    itemId: file.kind === "saved" ? file.item.id : file.entry?.itemId ?? file.itemId, path: file.kind === "saved" ? undefined : file.path });
}

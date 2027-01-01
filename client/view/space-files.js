// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, hostError, icon, locale, notice, report, request, t, tool } from "./ui.js";
import { eachFile, moveFiles, reversed } from "../file-batch.mjs";
import { collection, folderKey, match, projectKey, savedKey, selection, series, sorted, sharedProject } from "./file-collection.js";
import { dragFiles } from "./file-drag.js";
import { chosenFile, chosenLabel, draftOf, findFiles, foundFile, foundKey, gapText, reason, scopeKey, scopeSelect } from "./file-finder.js";
import { passageOf } from "./file-passage.js";
import { childPath, parentPath } from "./space-path.js";
import { downloadStream } from "../space-download.mjs";
import { createLink, showLinks } from "./space-links.js";
import { sizeLabel } from "./size-label.js";
import { filesCount } from "./file-count.js";
import { showOutcome } from "./file-outcome.js";
import { forgetThumbnails, thumbnails } from "./file-thumbnails.js";
import { corrections, delivered, fileVersions } from "./file-versions.js";
import { chooseFolder } from "./folder-chooser.js";
import { uploadFile } from "./space-upload.js";
import { savedDownload } from "./saved-download.js";

const cloud = t("Cloud only", "Tylko w chmurze");
const downloadLabel = t("Download", "Pobierz");
const removeLabel = t("Delete", "Usuń");
const compareNames = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
const shortDate = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
export { sizeLabel };

export async function download(entry, text, ask) {
  try {
    await saveDownload(entry, text, ask);
  } catch (error) {
    if (error.status === 409 || error.status === 416)
      throw Object.assign(new Error(t("File changed. Refresh the view and try again.", "Plik się zmienił. Odśwież widok i spróbuj ponownie.")), { status: 409 });
    throw error;
  }
}

const desktop = () => document.documentElement.hasAttribute("data-desktop");

// Several files in a row go to one folder. Only one can ask where to save it.
async function saveDownload(entry, text, ask = true) {
  if (desktop())
    return text === undefined
      ? request("downloadSpaceFile", { path: entry.path, revisionId: entry.revisionId, ...(!ask && { chosen: true }) })
      : request("downloadSpaceText", { path: entry.path, text });
  const view = document.querySelector("main");
  const save = ask && window.showSaveFilePicker && await window.showSaveFilePicker({ suggestedName: entry.name });
  if (!view.isConnected) return;
  document.querySelector("dialog[open]")?.close();
  const sink = save ? await save.createWritable() : undefined;
  const stream = text !== undefined ? new Blob([text]).stream() : downloadStream((method, params) => {
    if (!view.isConnected) throw new DOMException("View changed", "AbortError");
    return request(method, params);
  }, entry, offset => notice(entry.name + " · " + sizeLabel(offset) + " / " + sizeLabel(entry.size)));
  if (sink) await stream.pipeTo(sink);
  else {
    // A Response would hide why its stream ended, such as a file that changed. Each part goes to a Blob, which can leave memory.
    const parts = [];
    for (const reader = stream.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(new Blob([value]));
    }
    const blob = new Blob(parts);
    const link = el("a");
    link.download = entry.name;
    link.href = URL.createObjectURL(blob);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }
  notice();
}

function chooseReplacements(collisions) {
  const list = el("div", "stack upload-paths");
  const all = Object.assign(el("input"), { type: "checkbox" });
  const checks = collisions.map(({ path, entry }) => {
    const check = Object.assign(el("input"), { type: "checkbox" });
    list.append(el("label", "row", check, el("span", "", path, el("br"), details(entry))));
    return check;
  });
  const skip = button(t("Skip all", "Pomiń wszystkie"), () => box.close());
  const replace = button(t("Replace selected", "Zastąp zaznaczone"), () => box.close("replace"), "primary");
  function update() {
    const count = checks.filter(check => check.checked).length;
    replace.disabled = count === 0;
    all.checked = count === checks.length;
    all.indeterminate = count > 0 && !all.checked;
  }
  list.onchange = update;
  all.onchange = () => { for (const check of checks) check.checked = all.checked; update(); };
  update();
  const box = dialog(t("Files already exist", "Pliki już istnieją"),
    el("p", "", t("Select the files to replace. The rest will be skipped.", "Zaznacz pliki do zastąpienia. Pozostałe zostaną pominięte.")),
    checks.length > 1 && el("label", "row", all, t("Select all", "Zaznacz wszystkie")), list,
    el("div", "row wrap end", skip, replace));
  skip.focus();
  return new Promise(resolve => box.addEventListener("close", () => {
    resolve(collisions.filter((_, i) => box.returnValue === "replace" && checks[i].checked));
  }));
}

async function* dropped(entry, folder) {
  const path = childPath(folder, entry.name);
  if (entry.isFile) {
    yield { path, file: await new Promise((resolve, reject) => entry.file(resolve, reject)) };
    return;
  }
  yield { path };
  const reader = entry.createReader();
  for (;;) {
    const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!children.length) return;
    for (const child of children) yield* dropped(child, path);
  }
}

function details(entry) {
  return el("small", "", sizeLabel(entry.size), " · ", date(entry.mtimeMs), entry.dataless && " · " + cloud);
}

function compare(conflict, entries) {
  // Sync clients may insert the machine name before "-safeBackup-".
  const prefix = conflict.name.split(/-safeBackup-/i)[0];
  const files = entries.filter(entry => entry.kind === "file");
  const candidates = files.filter(({ name }) => {
    const stem = name.replace(/\.[^.]+$/, "");
    return prefix === name || prefix === stem || prefix.startsWith(stem + "-");
  }).sort((a, b) => b.name.length - a.name.length);
  const select = el("select");
  select.ariaLabel = t("Compare with", "Porównaj z");
  select.append(new Option(select.ariaLabel, ""), ...files.map(file => new Option(file.name, file.path)));
  select.value = candidates[0]?.path ?? "";
  const left = el("div", "stack");
  const right = el("div", "stack");
  const box = dialog(t("Compare copies", "Porównaj kopie"), select, el("div", "copy-columns", left, right));
  box.classList.add("copy-dialog");
  async function show(node, entry) {
    node.replaceChildren();
    if (!entry) return;
    const body = el("div");
    node.append(el("strong", "", entry.name), details(entry),
      button(downloadLabel, () => download(entry), "secondary", "down"), body);
    if (entry.dataless || entry.size > 1024 * 1024) return;
    try {
      const file = await request("spaceFilesRead", { path: entry.path });
      if (file.text !== undefined) body.append(el("pre", "", file.text));
      else if (file.mime.startsWith("image/")) body.append(Object.assign(el("img"),
        { alt: entry.name, src: "data:" + file.mime + ";base64," + file.base64 }));
    } catch (error) { body.textContent = error.message; }
  }
  select.onchange = () => show(left, files.find(file => file.path === select.value));
  select.onchange();
  void show(right, conflict);
}

const pageSize = 100;

// Where the person was in Files before a message or a new thread opened from there. Coming back uses it once.
const left = new Map();
export function forgetFilePlaces() { left.clear(); forgetThumbnails(); }

// How the files are shown, on this device. The pages of the desktop have a new address after each start, so it keeps the choice.
const layouts = [["list", t("List", "Lista"), "list"], ["compact", t("Compact list", "Zwarta lista"), "lines"], ["grid", t("Thumbnails", "Miniatury"), "grid"]];
let layout, layoutRead;
const known = value => layouts.some(([key]) => key === value) ? value : undefined;
async function readLayout() {
  try { return known(desktop() ? await request("fileLayout") : localStorage.getItem("nostreka.fileLayout")); } catch {}
}
function keepLayout(value) {
  layout = value;
  try { if (desktop()) void request("fileLayout", { value }).catch(() => {}); else localStorage.setItem("nostreka.fileLayout", value); } catch {}
}

// `projects` gives the projects of this Space and `all` the Spaces, on the page of every Space. `pane` holds the reader.
// `about` tells where the files are kept. `keepsDeliveries` says that the home keeps the files of conversations.
export function spaceFiles(container, space, { folder: initial, fileList, pane, refreshStorage = () => {}, projects = () => [], all, about, keepsDeliveries, copiesFiles, searches, parent, thread = () => {}, access, holder = id => id, unseen = () => [],
  moved = () => {} } = {}) {
  const spot = all ? "all" : space.id;
  const before = left.get(spot);
  left.delete(spot);
  if (!fileList && before?.access === access) fileList = before;
  const filter = field("");
  filter.type = "search";
  filter.value = fileList?.filter ?? "";
  filter.className = "grow";
  const crumbs = el("nav", "row wrap file-path");
  crumbs.ariaLabel = t("Folder", "Folder");
  const table = el("div", "file-list");
  const conflicts = el("div", "stack file-conflicts");
  const actions = el("div", "row file-tools", filter);
  const places = el("div", "file-places");
  const heading = el("div", "row wrap file-heading");
  const picked = el("div", "row wrap file-picked");
  picked.role = "group";
  picked.ariaLabel = t("Selected files", "Wybrane pliki");
  const status = el("small");
  status.role = "status";
  const gaps = el("p", "warning file-gaps");
  gaps.role = "status";
  const area = el("div", "stack file-area", actions, crumbs, status, gaps, conflicts, picked, places, heading, table);
  container.replaceChildren(area);
  let undoPath;
  let folder = initial ?? fileList?.folder ?? "", listing, library, documents, generation = 0, uploading = false, limit = fileList?.limit ?? pageSize;
  // Recent files start with the newest, a folder with the first name.
  let order = fileList?.order, direction = fileList?.direction, wanted = fileList?.open;
  const expanded = new Set(fileList?.expanded);
  const chosen = selection(() => drawChosen(), fileList?.chosen);
  let copies = new Map();
  let reader, opened, version, passage, shownRows = [], listedFiles = [], anchor, batch;
  const seriesFiles = new Map(), pictures = thumbnails();
  const layoutNow = () => layout ?? "list";
  const pickable = !all || !!searches;
  // What the home found, for the words and the scope it was asked about. The names on the page answer meanwhile.
  const here = () => folder ? { kind: "folder", path: folder, name: t("This folder", "Ten folder") } : all ? { kind: "all", name: t("All Spaces", "Wszystkie Spaces") } :
    { kind: "here", name: parent ? t("This project", "Ten projekt") : t("This Space", "Ten Space") };
  let scope = fileList?.scope ?? here(), found, finding, searchTimer, searchError, lookups = 0;
  const scoped = () => scopeKey(scope) !== scopeKey(here());
  const scopes = () => [here(), ...(thread() ? [{ ...thread(), kind: "thread", name: t("This conversation", "Ta rozmowa") }] : []),
    ...(folder ? [{ kind: "space", id: space.id, name: space.name }] : []), ...(parent ? [{ kind: "space", id: parent.id, name: parent.name }] : []),
    ...(all ? [] : [{ kind: "all", name: t("All Spaces", "Wszystkie Spaces") }]),
    ...projects().map(({ id, name }) => ({ kind: "project", id, name }))];
  const scopeBox = el("span", "file-scope-box");
  actions.append(scopeBox);
  function drawScope() {
    if (!searches) return;
    const options = scopes();
    if (!options.some(option => scopeKey(option) === scopeKey(scope))) options.push(scope);
    const at = scopeBox.contains(document.activeElement);
    scopeBox.replaceChildren(...(options.length > 1 ? [scopeSelect(options, scope, next => { scope = next; limit = pageSize; found = undefined; look(0); render(); })] : []));
    if (at) scopeBox.firstChild?.focus({ preventScroll: true });
  }
  const asks = () => !!searches && (!!filter.value.trim() || scoped());
  // Late answers belong to words that are gone.
  function look(delay = 250) {
    clearTimeout(searchTimer);
    const current = ++lookups;
    searchError = undefined;
    finding = asks();
    if (!finding) { found = undefined; return drawGaps(); }
    searchTimer = setTimeout(() => void lookUp(current), delay);
    drawGaps();
  }
  async function lookUp(current, offset = 0) {
    const query = filter.value.trim();
    try {
      const result = await findFiles({ query, scope, offset }, { unseen: unseen() });
      if (current !== lookups || !area.isConnected) return;
      if (offset) result.items = [...found.items, ...result.items];
      if (offset) result.gaps = [...found.gaps, ...result.gaps], result.missed = found.missed, result.early = found.early, result.incomplete ||= found.incomplete, result.retry ||= found.retry;
      found = { ...result, query };
    } catch (error) {
      if (current !== lookups || !area.isConnected || error.name === "AbortError") return;
      searchError = error;
    }
    finding = false;
    render();
    drawGaps();
  }
  const spaceNames = () => new Map([[space.id, space.name], ...(parent ? [[parent.id, parent.name]] : []), ...projects().map(({ id, name }) => [id, name]),
    ...(all ? all().map(({ id, name }) => [id, name]) : [])]);
  let loadGaps = "";
  function drawGaps() {
    const names = spaceNames();
    const text = asks() ? searchError ? t("Files could be searched only by the names on this page. ", "Udało się przeszukać tylko nazwy z tej strony. ") + hostError(searchError.message) :
      found ? gapText(found, id => names.get(id)) : "" : "";
    gaps.replaceChildren(...(text ? [text + " ", ...(searchError || found?.retry ? [button(t("Retry", "Spróbuj ponownie"), () => look(0), "accent")] : [])] : loadGaps ? [loadGaps] : []));
  }
  // What the search found joins the files of the page. The same file appears once, with the version that matched.
  function listed(query) {
    const own = files();
    if (!asks()) return own.filter(file => !query || match(file, query));
    const known = new Map(own.map(file => [file.key, file])), names = spaceNames(), rows = new Map();
    const inScope = file => !scoped() || scope.kind === "all" || (scope.kind === "project" ? file.spaceId === scope.id : scope.kind === "space" && scope.id === file.spaceId);
    if (query || scope.kind === "project") for (const file of own) if (inScope(file) && (!query || match(file, query))) rows.set(file.key, file);
    for (const item of found?.items ?? []) {
      if (item.kind === "folder" || (scope.kind === "folder" && item.spaceId !== space.id)) continue;
      const key = foundKey(item, all ? undefined : space.id);
      rows.set(key, foundFile(item, { spaceId: all ? undefined : space.id, project: names.get(item.spaceId), known: known.get(key) }));
    }
    return [...rows.values()];
  }
  // Only what the person opened or closed lasts.
  const unfolded = {};
  const home = () => !folder;
  const sorting = () => order ? { order, direction } : home() ? { order: "at", direction: -1 } : { order: "name", direction: 1 };

  async function load(path = folder) {
    const current = ++generation;
    if (path !== folder) {
      filter.value = "";
      order = direction = undefined;
      limit = pageSize;
      listing = null;
      folder = path;
      scope = here();
    }
    folder = path;
    drawPath();
    drawScope();
    look(0);
    if (!listing) {
      conflicts.replaceChildren();
      heading.replaceChildren();
      places.hidden = true;
      table.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
    }
    // Each source draws as it arrives. One that fails hides no other.
    const failed = [];
    const settle = async (read, use) => {
      let value, error;
      try { value = await read; } catch (caught) { error = caught; }
      if (current !== generation || !area.isConnected || error?.name === "AbortError") return;
      use(value, error);
      if (listing || all) render();
    };
    // An older home knows neither the library nor the documents here.
    const other = (value, error) => { if (error && ![403, 404].includes(error.status)) failed.push(error); return value; };
    let broken;
    await Promise.all([
      !all && settle(request("spaceFilesList", { path, ...(!path && { recursive: true }) }), (value, error) => {
        if (error) broken = error;
        else {
          listing = value;
          drawConflicts();
        }
      }),
      copiesFiles && !all && settle(request("fileCopies"), (value, error) => {
        copies = new Map((other(value, error) ?? []).map(row => [row.itemId, row]));
      }),
      !path && !all && settle(request("library"), (value, error) => { library = other(value, error) ?? (error ? library : []); }),
      !path && (all || !space.kataProject) && settle(request("spaceDocuments"), (value, error) => {
        documents = other(value, error)?.documents ?? (error ? documents : []);
        if (value?.partial) failed.push(value);
      }),
    ]);
    if (current !== generation || !area.isConnected) return;
    // Files from other places can still be read while the computer with the folders is away.
    if (broken) {
      listing = null;
      conflicts.replaceChildren();
      if (path || !library?.length && !documents?.length)
        table.replaceChildren(el("p", "warning", hostError(broken.message)), button(t("Retry", "Spróbuj ponownie"), () => load(), "secondary"));
      else render();
    }
    loadGaps = [broken && !home() ? "" : broken ? t("The folders of this Space couldn’t be loaded. ", "Nie udało się wczytać folderów tego Space. ") + hostError(broken.message) :
      failed.length || listing?.nestedTruncated ? t("Not every file could be loaded, so something can be missing here.", "Nie wszystkie pliki udało się wczytać, więc czegoś może tu brakować.") :
      !path && listing && !listing.nested && listing.entries.some(entry => entry.kind === "directory") ?
        t(`Files in subfolders aren’t included until Nostreka on ${computerName()} is updated.`,
          `Bez plików z podfolderów, dopóki Nostreka na komputerze ${computerName()} nie zostanie zaktualizowana.`) : ""].filter(Boolean).join(" ");
    drawGaps();
    if (!broken && !failed.length && home() && !listing?.nestedTruncated) chosen.keep(new Set(files().map(file => file.key)));
    if (listing || all) render();
    if (wanted) {
      const target = wanted;
      wanted = undefined;
      reveal(target);
    } else if (opened) {
      const now = files().find(file => file.key === opened.key);
      // Search can reach another Space or a deeper folder than the current listing.
      if (passage?.ocr && !now) {
        const file = opened, revision = version;
        const visible = await scanVisible(file, revision);
        if (!visible && current === generation && opened === file && version === revision) close();
        return;
      }
      if (now && now.revisionId !== opened.revisionId) open(now, { version: version === opened.revisionId ? undefined : version });
    }
  }

  async function scanVisible(file, revision) {
    try {
      if (file.kind === "saved") {
        const { items } = await request("fileSearch", { everywhere: true, revisionIds: [revision] });
        return items.some(item => item.itemId === file.item.id && item.spaceId === file.spaceId && item.revisionId === revision);
      }
      const entry = file.kind === "project" ? await request("projectDocuments", { project: file.spaceId, name: file.path }) :
        await request("spaceFilesStat", { path: file.path });
      return entry.revisionId === revision;
    } catch (error) {
      return ![401, 403, 404, 410].includes(error.status);
    }
  }

  const files = () => all ? (documents ?? []).map(row => ({ key: projectKey(row.spaceId, row.name), kind: "space", spaceId: row.spaceId,
    project: all().find(({ id }) => id === row.spaceId)?.name, name: row.name, path: row.name, revisionId: row.revisionId, at: Date.parse(row.updatedAt) })) :
    collection({ space, projects: projects(), listing, ...(home() && { library, documents }) });

  function drawPath() {
    crumbs.hidden = home();
    filter.placeholder = filter.ariaLabel = all && !searches ? t("Filter recent documents and Spaces", "Filtruj ostatnie dokumenty i Spaces") : home() || searches ? t("Search files", "Szukaj w plikach") : t("Filter this folder", "Filtruj ten folder");
    let parent = "";
    const names = folder ? folder.split("/") : [];
    crumbs.replaceChildren(button(t("Files", "Pliki"), () => load(""), "accent"), ...names.flatMap(name => {
      const target = parent = childPath(parent, name);
      const step = button(name, () => load(target), "accent");
      if (target === folder) step.ariaCurrent = "location";
      step.dataset.folder = target;
      return ["/", step];
    }));
    crumbs.firstChild.dataset.folder = "";
  }

  function drawConflicts() {
    conflicts.replaceChildren(...listing.conflicts.map(file => el("div", "row wrap file-conflict",
      el("div", "grow", el("strong", "", t("Sync conflict", "Konflikt synchronizacji")),
        el("small", "", file.name, file.dataless && " · " + cloud)),
      button(t("Compare", "Porównaj"), () => compare(file, listing.entries), "accent"),
      button(removeLabel, () => remove(file), "danger"))));
  }

  // The list as it stands, for the way back from a full page.
  const place = () => ({ access, scope, folder, filter: filter.value, order, direction, limit, expanded: [...expanded], scroll: scroller()?.scrollTop,
    chosen: chosen.files(), open: opened && { key: opened.key, versionId: version, passage, file: opened.outside ? opened : undefined } });
  const scroller = () => area.closest?.(".scroll");

  const computerName = () => listing?.computer?.name || t("the storage computer", "komputerze z plikami");
  const isUncertainError = error => !error?.status || error.status === 502 || error.status === 503 || error.status === 504;

  function openRestoreCollision(origPath, revisionId, suggestedName, onRestored) {
    const dir = parentPath(origPath);
    const origName = origPath.split("/").pop();
    const input = field(t("File name", "Nazwa pliku"), false, suggestedName);
    const box = confirm(t(`“${origName}” already exists`, `Plik „${origName}” już istnieje`), [
      el("p", "", t("It will stay as it is. Enter a name for the restored file.",
        "Zostanie bez zmian. Podaj nazwę dla przywracanego pliku.")),
      input,
    ], t("Restore", "Przywróć"), async () => {
      const value = input.value.trim();
      if (!value || /[/\\]/.test(value)) throw new Error(t("Enter a name.", "Podaj nazwę."));
      const toPath = childPath(dir, value);
      const res = await request("spaceFilesUndoRestore", { path: origPath, revisionId, toPath });
      if (res?.outcome === "exists") {
        input.value = res.suggestedName || value;
        input.select();
        throw new Error(t(`“${value}” already exists. Try another name.`,
          `Plik „${value}” już istnieje. Podaj inną nazwę.`));
      }
      void refreshStorage();
      await load();
      onRestored?.(res?.path || toPath);
    });
    input.select();
    return box;
  }

  async function restoreFromUndo(origPath, revisionId, { fromTrash = false, onRestored } = {}) {
    const res = await request("spaceFilesUndoRestore", { path: origPath, revisionId, toPath: origPath });
    if (res?.outcome === "exists") {
      openRestoreCollision(origPath, revisionId, res.suggestedName, restoredPath => {
        if (onRestored) return onRestored(restoredPath);
        const name = restoredPath.split("/").pop();
        notice(fromTrash
          ? t(`Restored “${name}” from text history. The copy in the Trash is still there.`,
              `Przywrócono „${name}” z historii tekstu. Kopia w Koszu została.`)
          : t(`Restored “${restoredPath}”.`, `Przywrócono „${restoredPath}”.`),
        button(t("Open", "Otwórz"), () => request("openSpace", { spaceId: space.id, document: { name: restoredPath } }), "accent"));
      });
      return false;
    }
    void refreshStorage();
    undoPath = undefined;
    await load();
    const restoredPath = res?.path || origPath;
    if (onRestored) {
      onRestored(restoredPath);
    } else {
      const name = restoredPath.split("/").pop();
      notice(fromTrash
        ? t(`Restored “${name}” from text history. The copy in the Trash is still there.`,
            `Przywrócono „${name}” z historii tekstu. Kopia w Koszu została.`)
        : t(`Restored “${restoredPath}”.`, `Przywrócono „${restoredPath}”.`),
      button(t("Open", "Otwórz"), () => request("openSpace", { spaceId: space.id, document: { name: restoredPath } }), "accent"));
    }
    return true;
  }

  function showTrashedNotice(entry, result) {
    const host = result?.computer?.name || computerName();
    const loc = result?.location || t("Trash", "Kosz");
    const undoRevisionId = result?.undoRevisionId;
    undoPath = undoRevisionId && entry.path;
    const undo = undoRevisionId && button(t("Undo", "Cofnij"), async () => {
      try {
        await restoreFromUndo(entry.path, undoRevisionId, { fromTrash: true });
      } catch (error) {
        report(error);
      }
    }, "accent");
    const msg = t(`Moved “${entry.name}” to the Trash on ${host}: ${loc}`,
      `Przeniesiono „${entry.name}” do Kosza na komputerze ${host}: ${loc}`);
    const detail = undo ? " " + t("Undo restores the text from Nostreka’s history, not from the Trash.",
      "„Cofnij” przywraca tekst z historii Nostreki, nie z Kosza.") : "";
    notice(msg + detail, ...(undo ? [undo] : []));
  }

  function showPermanentDeletedNotice(entry, result) {
    const undoRevisionId = result?.undoRevisionId;
    undoPath = undoRevisionId && entry.path;
    const undo = undoRevisionId && button(t("Undo", "Cofnij"), async () => {
      try {
        await restoreFromUndo(entry.path, undoRevisionId, { fromTrash: false });
      } catch (error) {
        report(error);
      }
    }, "accent");
    notice(t(`Permanently deleted “${entry.name}”.`, `Usunięto trwale „${entry.name}”.`), ...(undo ? [undo] : []));
  }

  // Nothing can be read, moved or selected any more under a path that is gone.
  function forget({ path }) {
    const gone = file => file.kind === "folder" && (file.path === path || file.path.startsWith(path + "/"));
    if (opened && gone(opened)) close();
    for (const file of chosen.files()) if (gone(file)) chosen.toggle(file, false);
  }

  // Files kept from conversations, by their ID in the library.
  const kept = fileVersions({ files, reload: () => load(),
    show: (id, versionId) => { if (area.isConnected && home()) reveal({ id, versionId }); },
    gone(file) {
      if (opened?.key === file.key) close();
      chosen.toggle(file, false);
    } });

  // What the home knows about a file in a folder that was saved there as a copy of a delivered version.
  function copyOf(file) {
    const row = file.kind === "folder" && copies.get(file.entry?.itemId);
    if (!row) return;
    const { source } = row, changed = row.revisionId !== file.revisionId, from = source?.version ? "v" + source.version : "";
    return { ...row, changed, label: changed ? from ? t("Changed copy of ", "Zmieniona kopia wersji ") + from : t("Changed copy", "Zmieniona kopia") :
      from ? t("Independent copy of ", "Niezależna kopia wersji ") + from : t("Independent copy", "Niezależna kopia") };
  }

  function goTo(path, target) {
    wanted = target;
    filter.value = "";
    scope = path === folder ? here() : scope;
    return load(path);
  }
  const showOriginal = ({ source }) => goTo("", { id: source.id, versionId: source.revisionId });

  const sendOnce = corrections(request);
  async function saveCopy(file) {
    const { revisionId } = exact(file).chosen;
    const target = await chooseFolder({ title: t("Save a copy in folder", "Zapisz kopię w folderze"), subject: chosenLabel(exact(file)), root: space.name, start: folder,
      note: t("The copy is a separate file. Changes to the copy won’t update the original.", "Kopia to osobny plik. Zmiany w kopii nie zmienią oryginału."),
      label: t("Save here", "Zapisz tutaj") });
    if (target === undefined) return;
    notice(t("Saving a copy…", "Zapisuję kopię…"));
    let made;
    try { made = await sendOnce("copyFile", { id: file.item.id, revisionId, folder: target }); } catch (error) { notice(); throw error; }
    void refreshStorage();
    if (!area.isConnected) return;
    await load();
    notice(t("Saved a separate copy: ", "Zapisano osobną kopię: ") + made.path, button(t("Show", "Pokaż"), () => goTo(target, { path: made.path }), "accent"));
  }

  function useCopy(file, { source }) {
    confirm(t("Add this copy as a new version?", "Dodać tę kopię jako nową wersję?"), [
      el("p", "", t(`What the copy holds now becomes the current version of “${source.name}”. You can undo it.`,
        `Obecna treść kopii stanie się bieżącą wersją pliku „${source.name}”. Możesz to cofnąć.`)),
      source.revisionId !== source.currentRevisionId && el("p", "warning", t("The original has a newer version than the one this copy was made from. It stays in the history.",
        "Oryginał ma nowszą wersję niż ta, z której powstała kopia. Zostanie w historii.")),
      el("p", "muted", t("Messages keep opening the version they were sent with. The copy stays in its folder.",
        "Wiadomości nadal otwierają wersję, z którą je wysłano. Kopia zostaje w swoim folderze.")),
    ], t("Add version", "Dodaj wersję"), async () => {
      let answer;
      try {
        answer = await sendOnce("useFileCopy", { itemId: file.entry.itemId, revisionId: file.revisionId, baseRevisionId: source.currentRevisionId });
      } catch (error) {
        if (error.status !== 409) throw error;
        await load();
        return queueMicrotask(() => notice(t("The copy or the original changed in the meantime. Nothing was added.", "Kopia albo oryginał zmieniły się w międzyczasie. Nic nie dodano.")));
      }
      await kept.finish(answer, t(`Added a new version of “${source.name}”.`, `Dodano nową wersję pliku „${source.name}”.`));
    });
  }

  async function checkDeletionStatus(entry, operationId, mode) {
    notice(t(`Checking whether “${entry.name}” was deleted…`, `Sprawdzam, czy „${entry.name}” usunięto…`));
    try {
      const st = await request("spaceFilesDeletionStatus", { operationId, path: entry.path });
      if (st?.state === "done" && st.result) {
        void refreshStorage();
        if (st.result.outcome !== "not-trashed") forget(entry);
        await load();
        if (st.result.outcome === "trashed") return showTrashedNotice(entry, st.result);
        if (st.result.outcome === "deleted") return showPermanentDeletedNotice(entry, st.result);
        if (st.result.outcome === "partial") {
          return notice(t(`Only part of “${entry.name}” was deleted. Files left: ${st.result.remaining}.`,
            `Usunięto tylko część folderu „${entry.name}”. Zostało plików: ${st.result.remaining}.`));
        }
        if (st.result.outcome === "not-trashed") return openPermanentDelete(entry, st.result);
      }
      if (st?.state === "not-done" || st?.exists) {
        await load();
        return notice(t(`“${entry.name}” is still here. Nothing was deleted.`,
          `„${entry.name}” nadal tu jest. Nic nie usunięto.`),
        button(t("Try again", "Spróbuj ponownie"), () => mode === "trash" ? trashEntry(entry) : openPermanentDelete(entry), "accent"));
      }
      forget(entry);
      await load();
      notice(t(`“${entry.name}” is no longer here, but it’s unclear whether it’s in the Trash.`,
        `„${entry.name}” już tu nie ma, ale nie wiadomo, czy jest w Koszu.`));
    } catch {
      const host = computerName();
      notice(t(`It’s unclear whether “${entry.name}” was deleted. ${host} is offline.`,
        `Nie wiadomo, czy „${entry.name}” usunięto. ${host} jest offline.`),
      button(t("Check", "Sprawdź"), () => void checkDeletionStatus(entry, operationId, mode), "accent"));
    }
  }

  function formatSummary(entry, summary) {
    const directory = entry.kind === "directory";
    const lines = [];
    if (directory) {
      lines.push(el("p", "", t(
        `Everything inside will be gone. Files: ${summary.files} · Folders: ${summary.folders} · ${sizeLabel(summary.bytes)}`,
        `Zniknie cała zawartość. Pliki: ${summary.files} · Foldery: ${summary.folders} · ${sizeLabel(summary.bytes)}`,
      )));
    } else {
      lines.push(el("p", "", t(`This file will be gone (${sizeLabel(summary.bytes)}).`,
        `Zniknie ten plik (${sizeLabel(summary.bytes)}).`)));
    }
    if (summary.textsKept > 0 && summary.textsKept >= summary.files && summary.files > 0) {
      lines.push(el("p", "muted", t("The text stays in Nostreka’s history.", "Tekst zostanie w historii Nostreki.")));
    } else if (summary.textsKept > 0) {
      lines.push(el("p", "muted", t(
        `Texts kept in Nostreka’s history: ${summary.textsKept}. The rest can’t be recovered.`,
        `W historii Nostreki zostaną teksty: ${summary.textsKept}. Reszty nie da się odzyskać.`,
      )));
    } else {
      lines.push(el("p", "muted", t("Nostreka won’t keep a copy.", "Nostreka nie zachowa kopii.")));
    }
    return lines;
  }

  function reasonLine(entry, reason, detail, host) {
    const directory = entry.kind === "directory";
    if (reason === "no-trash") {
      return directory
        ? t(`The drive with this folder on ${host} has no Trash.`, `Dysk z tym folderem na komputerze ${host} nie ma Kosza.`)
        : t(`The drive with this file on ${host} has no Trash.`, `Dysk z tym plikiem na komputerze ${host} nie ma Kosza.`);
    }
    if (reason === "no-access") {
      return t(`Nostreka can’t access the Trash on ${host}.`, `Nostreka nie ma dostępu do Kosza na komputerze ${host}.`);
    }
    return t(`Couldn’t move this to the Trash on ${host}. ${detail || ""}`,
      `Nie udało się przenieść do Kosza na komputerze ${host}. ${detail || ""}`).trim();
  }

  function openChangedDeleteDialog(entry, changed) {
    const directory = entry.kind === "directory";
    const title = directory
      ? t(`The contents of “${entry.name}” changed`, `Zawartość „${entry.name}” się zmieniła`)
      : t(`“${entry.name}” changed`, `„${entry.name}” zmienił się`);
    const sections = [el("p", "", t("Nothing was deleted. Since you confirmed:", "Nic nie usunięto. Od potwierdzenia:"))];
    function addGroup(label, group) {
      if (!group?.count) return;
      const items = group.paths.map(p => el("div", "", p));
      if (group.count > group.paths.length) {
        items.push(el("small", "muted", t(`and ${group.count - group.paths.length} more`,
          `i jeszcze ${group.count - group.paths.length}`)));
      }
      sections.push(el("div", "stack upload-paths", el("strong", "", label), ...items));
    }
    addGroup(t("New", "Nowe"), changed.added);
    addGroup(t("Modified", "Zmienione"), changed.modified);
    addGroup(t("Removed", "Usunięte"), changed.removed);
    confirm(title, sections, t("Delete permanently anyway", "Usuń trwale mimo zmian"), async () => {
      await executePermanentDelete(entry, changed.confirmToken);
    }, true);
  }

  async function executePermanentDelete(entry, confirmToken) {
    const operationId = crypto.randomUUID();
    try {
      const result = await request("spaceFilesDeletePermanently", {
        path: entry.path,
        confirmToken,
        operationId,
      });
      if (result?.outcome === "changed") {
        queueMicrotask(() => openChangedDeleteDialog(entry, result));
        return;
      }
      void refreshStorage();
      forget(entry);
      await load();
      if (result?.outcome === "partial") {
        notice(t(`Only part of “${entry.name}” was deleted. Files left: ${result.remaining}.`,
          `Usunięto tylko część folderu „${entry.name}”. Zostało plików: ${result.remaining}.`));
        return;
      }
      showPermanentDeletedNotice(entry, result);
    } catch (error) {
      if (isUncertainError(error)) {
        queueMicrotask(() => void checkDeletionStatus(entry, operationId, "permanent"));
        return;
      }
      throw error;
    }
  }

  function openPermanentDelete(entry, initial = null) {
    const body = el("div", "stack");
    let token = initial?.confirmToken ?? null;
    if (initial) {
      const host = initial.computer?.name || computerName();
      if (initial.reason) {
        body.append(el("p", "warning", reasonLine(entry, initial.reason, initial.detail, host)),
          el("p", "muted", t("Nothing was deleted.", "Nic nie usunięto.")));
      }
      body.append(...formatSummary(entry, initial.summary));
    } else {
      body.append(el("p", "muted", t("Checking contents…", "Sprawdzam zawartość…")));
    }
    const box = confirm(t(`Delete “${entry.name}” permanently?`, `Usunąć trwale „${entry.name}”?`),
      [body], t("Delete permanently", "Usuń trwale"), async () => {
        if (!token) throw new Error(t("Still checking contents.", "Trwa sprawdzanie zawartości."));
        await executePermanentDelete(entry, token);
      }, true);
    const accept = box.querySelector(".danger, .primary");
    if (!token && accept) {
      accept.disabled = true;
      const directory = entry.kind === "directory";
      void request("spaceFilesDeletePreview", {
        path: entry.path,
        expectedKind: directory ? "folder" : "file",
      }).then(preview => {
        if (!box.isConnected) return;
        token = preview.confirmToken;
        body.replaceChildren(...formatSummary(entry, preview.summary));
        accept.disabled = false;
      }, error => {
        if (!box.isConnected) return;
        body.replaceChildren(el("p", "warning", hostError(error.message)));
      });
    }
  }

  async function trashEntry(entry) {
    if (!listing?.trash) {
      const host = computerName();
      return notice(t(`Update Nostreka on ${host} to delete files to the Trash.`,
        `Zaktualizuj Nostrekę na komputerze ${host}, żeby usuwać pliki do Kosza.`));
    }
    const directory = entry.kind === "directory";
    const operationId = crypto.randomUUID();
    try {
      const result = await request("spaceFilesTrash", {
        path: entry.path,
        expectedKind: directory ? "folder" : "file",
        baseRevisionId: entry.revisionId,
        operationId,
      });
      if (result?.outcome === "not-trashed") {
        openPermanentDelete(entry, result);
        return;
      }
      void refreshStorage();
      forget(entry);
      await load();
      showTrashedNotice(entry, result);
    } catch (error) {
      if (error?.status === 409) {
        await load();
        return notice(t(`“${entry.name}” changed in the meantime. Nothing was deleted.`,
          `„${entry.name}” zmienił się w międzyczasie. Nic nie usunięto.`));
      }
      if (isUncertainError(error)) {
        await checkDeletionStatus(entry, operationId, "trash");
        return;
      }
      report(error);
    }
  }

  function remove(entry) {
    void trashEntry(entry);
  }

  function openDeletedTexts() {
    const filterInput = field(t("Filter deleted texts", "Filtruj usunięte teksty"));
    filterInput.type = "search";
    const listEl = el("div", "version-list scroll");
    const previewEl = el("div", "version-diff scroll");
    const restoreBtn = button(t("Restore", "Przywróć"), async () => {
      if (!selectedRow) return;
      restoreBtn.disabled = true;
      try {
        const done = await restoreFromUndo(selectedRow.path, selectedRow.revisionId, {
          fromTrash: false,
          onRestored: restoredPath => {
            box.close();
            notice(t(`Restored “${restoredPath}”.`, `Przywrócono „${restoredPath}”.`),
              button(t("Open", "Otwórz"), () => request("openSpace", { spaceId: space.id, document: { name: restoredPath } }), "accent"));
          },
        });
        if (!done) restoreBtn.disabled = false;
      } catch (error) {
        restoreBtn.disabled = false;
        report(error);
      }
    }, "primary");
    if (restoreBtn) restoreBtn.disabled = true;
    const header = el("p", "muted", t(
      `Text history in Nostreka. For other files, look in the Trash on ${computerName()}.`,
      `Historia tekstu w Nostrece. Innych plików szukaj w Koszu na komputerze ${computerName()}.`,
    ));
    const body = el("div", "version-body", listEl, previewEl);
    const controls = el("div", "row", filterInput, restoreBtn);
    filterInput.className = "grow";
    const box = dialog(t("Deleted texts", "Usunięte teksty"), header, controls, body);
    let allRows = [];
    let selectedRow = null;

    async function selectRow(row) {
      selectedRow = row;
      if (restoreBtn) restoreBtn.disabled = true;
      for (const btn of listEl.querySelectorAll("button")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.rev === row.revisionId));
      }
      previewEl.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
      try {
        const snap = await request("spaceFilesUndoRead", { path: row.path, revisionId: row.revisionId });
        if (selectedRow?.revisionId !== row.revisionId || !box.isConnected) return;
        if (snap.binary) {
          previewEl.replaceChildren(el("p", "muted", t("No preview available.", "Podgląd niedostępny.")));
        } else {
          const pre = el("pre", "deleted-text-preview");
          pre.textContent = snap.text ?? "";
          previewEl.replaceChildren(el("small", "muted", row.path + " · " + date(row.deletedAt)), pre);
        }
        if (restoreBtn) restoreBtn.disabled = false;
      } catch (error) {
        previewEl.replaceChildren(el("p", "warning", hostError(error.message)));
      }
    }

    function renderRows() {
      const q = filterInput.value.trim().toLocaleLowerCase();
      const visible = allRows.filter(r => r.path.toLocaleLowerCase().includes(q));
      if (!visible.length) {
        listEl.replaceChildren(el("p", "muted", q ? t("No matches.", "Brak wyników.") : t("No deleted texts.", "Brak usuniętych tekstów.")));
        previewEl.replaceChildren();
        selectedRow = null;
        if (restoreBtn) restoreBtn.disabled = true;
        return;
      }
      listEl.replaceChildren(...visible.map(r => {
        const name = r.path.split("/").pop();
        const dir = parentPath(r.path);
        const btn = button(el("span", "stack",
          el("strong", "truncate", name),
          el("small", "muted", [dir, date(r.deletedAt), sizeLabel(r.size)].filter(Boolean).join(" · "))),
        () => void selectRow(r));
        btn.dataset.rev = r.revisionId;
        btn.setAttribute("aria-pressed", String(selectedRow?.revisionId === r.revisionId));
        return btn;
      }));
      if (!selectedRow || !visible.some(r => r.revisionId === selectedRow.revisionId)) {
        void selectRow(visible[0]);
      }
    }

    filterInput.oninput = renderRows;
    listEl.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
    void request("spaceFilesDeletedTexts", {}).then(res => {
      if (!box.isConnected) return;
      if (res?.computer?.name) {
        header.textContent = t(
          `Text history in Nostreka. For other files, look in the Trash on ${res.computer.name}.`,
          `Historia tekstu w Nostrece. Innych plików szukaj w Koszu na komputerze ${res.computer.name}.`,
        );
      }
      allRows = res?.rows ?? [];
      renderRows();
    }, error => {
      if (!box.isConnected) return;
      listEl.replaceChildren(el("p", "warning", hostError(error.message)));
    });
  }

  function edit(entry, directory = false) {
    const inside = entry ? parentPath(entry.path) : folder;
    const title = entry ? t("Rename", "Zmień nazwę") : directory ? t("New folder", "Nowy folder") : t("New text file", "Nowy plik tekstowy");
    const name = field(t("Name", "Nazwa"), false, entry?.name);
    const text = !entry && !directory && field(t("File contents", "Treść pliku"), true);
    if (text) text.rows = 7;
    confirm(title, [name, text], entry ? title : t("Create", "Utwórz"), async () => {
      let value = name.value.trim();
      if (!value || /[/\\]/.test(value)) throw new Error(t("Enter a name.", "Podaj nazwę."));
      if (text && !value.includes(".")) value += ".txt";
      const path = childPath(inside, value);
      if (entry) await moveEntry(entry, path);
      else if (directory) await request("spaceFilesMkdir", { path });
      else await request("spaceFilesWrite", { path, text: text.value, baseRevisionId: null });
      if (undoPath && (undoPath === path || (entry?.kind === "directory" && undoPath.startsWith(entry.path + "/")))) {
        undoPath = undefined;
        notice();
      }
      if (!entry) filter.value = "";
      if (entry && opened?.path === entry.path) close();
      await load();
    });
    name.select();
  }

  const moveEntry = (entry, to) => request("spaceFilesMove", {
    from: entry.path, to, baseRevisionId: entry.revisionId, expectedKind: entry.kind === "directory" ? "folder" : "file",
  });
  // Only the files of this Space's own folders lie in one.
  const movable = file => file.kind === "folder" && file.spaceId === space.id && file.entry?.kind !== "directory";
  const moving = file => ({ key: file.key, name: file.name, from: file.path, revisionId: file.revisionId });

  async function chooseTarget(entries) {
    const parents = new Set(entries.map(({ path }) => parentPath(path)));
    return chooseFolder({ title: t("Move", "Przenieś"), subject: entries.length === 1 ? entries[0].name : filesCount(entries.length), root: space.name,
      start: parents.size === 1 ? [...parents][0] : "", useless: path => parents.size === 1 && parents.has(path),
      hidden: path => entries.some(entry => entry.path === path) });
  }
  async function moveFolder(entry) {
    const target = await chooseTarget([entry]);
    if (target === undefined) return;
    await moveEntry(entry, childPath(target, entry.name));
    undoPath = undefined;
    notice();
    await load();
  }
  async function moveTo(files, target) {
    target ??= await chooseTarget(files);
    if (target === undefined) return;
    const rows = files.filter(file => parentPath(file.path) !== target).map(file => ({ ...moving(file), to: childPath(target, file.name) }));
    chosen.set(files.filter(file => parentPath(file.path) === target), false);
    if (rows.length) await move(rows);
  }

  // Runs one action over many files. The bar of the chosen ones shows how far it is and can stop it.
  async function inBatch(label, rows, work) {
    if (batch) return void notice(t("Wait until the files before are done.", "Poczekaj, aż skończą się poprzednie pliki."));
    const stop = new AbortController();
    const current = batch = { label, done: 0, total: rows.length, stop };
    drawChosen();
    try {
      return await work({ signal: stop.signal, progress(done) { current.done = done; drawBatch(); } });
    } finally {
      batch = undefined;
      if (area.isConnected) drawChosen();
    }
  }

  // `before` holds what earlier attempts moved and what they left, so the outcome and Undo cover all of it.
  async function move(rows, { rename = false, undoing = false, before = { moved: [], left: [] } } = {}) {
    const results = await inBatch(undoing ? t("Undoing", "Cofam") : t("Moving", "Przenoszę"), rows, options => moveFiles(rows, { rename, ...options,
      move: (from, to, baseRevisionId) => request("spaceFilesMove", { from, to, baseRevisionId, expectedKind: "file" }),
      stat: path => request("spaceFilesStat", { path }) }));
    if (!results) return;
    if (undoing) for (const row of results) if (row.state === "changed") row.state = "newer";
    const now = results.filter(({ state }) => state === "done"), moved = [...before.moved, ...now];
    const left = [...before.left, ...results.filter(({ state }) => state !== "done")];
    undoPath = undefined;
    chosen.set(results.filter(({ state }) => ["done", "gone", "other"].includes(state)), false);
    if (opened && now.some(({ from }) => from === opened.path)) close();
    await load();
    if (!area.isConnected) return;
    for (const [row, file] of renewed(left)) row.revisionId = file.revisionId;
    const undo = !undoing && moved.length && (() => move(reversed(moved).map(row => ({ ...row, key: folderKey(row.from) })), { undoing: true }));
    const done = (undoing ? t("Moved back: ", "Przywrócono na miejsce: ") : t("Moved: ", "Przeniesiono: ")) + filesCount(moved.length);
    if (!left.length) return notice(done, ...(undo ? [button(t("Undo", "Cofnij"), undo, "accent")] : []));
    notice();
    const go = (rows, options) => move(rows, { undoing, ...options, before: { moved, left: left.filter(row => !rows.includes(row)) } });
    showOutcome(done + t(" of ", " z ") + (moved.length + left.length), left, { undo, again: rows => go(rows), both: rows => go(rows, { rename: true }) });
  }

  // Trying again takes the version that is there now, also for what stays chosen.
  function renewed(left) {
    const now = new Map(files().map(file => [file.key, file]));
    const pairs = left.filter(({ state }) => state === "changed").map(row => [row, now.get(row.key)]).filter(([, file]) => file);
    for (const [, file] of pairs) chosen.change(exact(file));
    return pairs;
  }

  async function saveAll(rows, { again = false, before = 0 } = {}) {
    if (rows.length === 1 && !again) return save(rows[0]);
    // The desktop asks once for a folder, and only its own window can name one.
    if (desktop() && !await request("chooseDownloadFolder", { again })) return;
    const results = await inBatch(t("Downloading", "Pobieram"), rows, options => eachFile(rows, async file => { await save(file, false); }, options));
    if (!results) return;
    const left = results.filter(({ state }) => state !== "done"), saved = before + results.length - left.length;
    if (left.some(({ state }) => state === "changed")) await load();
    if (!area.isConnected) return;
    for (const [row, file] of renewed(left)) Object.assign(row, exact(file));
    const done = t("Downloaded: ", "Pobrano: ") + filesCount(saved);
    if (!left.length) return notice(done);
    showOutcome(done + t(" of ", " z ") + (saved + left.length), left, { again: rows => saveAll(rows, { again: true, before: saved }) });
  }

  function link(entry) {
    if (!listing?.links) {
      const host = computerName();
      return notice(t(`Update Nostreka on ${host} to share by link.`, `Zaktualizuj Nostrekę na komputerze ${host}, żeby udostępniać przez link.`));
    }
    createLink(entry);
  }

  // One menu for a file, wherever it is listed. A folder has only the actions of its entry.
  function actionsFor(file) {
    const { entry } = file;
    const source = file.hit?.match?.ref;
    const about = [source && [t("Go to the message", "Przejdź do wiadomości"), () => openSource(source), "threads"],
      searches && entry?.kind !== "directory" && [t("Ask about this file…", "Zapytaj o ten plik…"), () => ask([exact(file)]), "threads"]].filter(Boolean);
    if (file.kind === "project" || file.kind === "space") return [...about, [file.kind === "space" ? t("Open in its Space", "Otwórz w jego Space") : t("Open in the project", "Otwórz w projekcie"), () => openPage(file), "open"]];
    if (file.kind === "saved") return [...about, [downloadLabel, () => save(file), "down"],
      ...(copiesFiles && delivered(file) && !file.outside ? [[t("Save a copy in folder…", "Zapisz kopię w folderze…"), () => saveCopy(file), "folder", false,
        t("A separate file. Changes to it won’t update the original.", "Osobny plik. Zmiany w nim nie zmienią oryginału.")]] : []),
      ...(delivered(file) && !file.outside ? [[t("Versions…", "Wersje…"), () => kept.versions(file, opened?.key === file.key ? version : undefined), "history"],
        [removeLabel + "…", () => kept.remove(file), undefined, true]] : [])];
    const directory = entry.kind === "directory", copy = copyOf(file);
    return [
      ...about,
      copy?.source && [t("Show the original", "Pokaż oryginał"), () => showOriginal(copy), "open"],
      copy?.source && copy.changed && [t("Add as a new version of the original…", "Dodaj jako nową wersję oryginału…"), () => useCopy(file, copy), "add"],
      !directory && [t("Open full page", "Otwórz na całej stronie"), () => openPage(file), "open"],
      !directory && [downloadLabel, () => download(entry), "down"],
      !directory && home() && parentPath(entry.path) && [t("Show in its folder", "Pokaż w folderze"), () => load(parentPath(entry.path)), "folder"],
      [directory ? t("Receive files by public link", "Zbieraj pliki przez link publiczny") : t("Share by public link", "Udostępnij przez link publiczny"), () => link(entry), "globe", false,
        directory ? t("Anyone with the link can send files here, without an account.", "Każdy, kto ma link, może tu przysłać pliki, także bez konta.") :
          t("Anyone with the link can open it, without an account.", "Każdy, kto ma link, może go otworzyć, także bez konta.")],
      [t("Rename", "Zmień nazwę"), () => edit(entry)],
      [t("Move", "Przenieś"), () => directory ? moveFolder(entry) : moveTo([file]), undefined, false,
        directory ? undefined : t("The same file in another folder.", "Ten sam plik w innym folderze.")],
      [removeLabel, () => remove(entry), undefined, true],
      [t("Delete permanently…", "Usuń trwale…"), () => openPermanentDelete(entry), undefined, true],
    ].filter(Boolean);
  }

  // The version on the screen, when this file is open.
  const exact = file => chosenFile(file, opened?.key === file.key ? version : undefined);
  const leave = async (method, params) => {
    // The desktop opens a tab of its own and leaves this page as it is.
    if (!document.documentElement.hasAttribute("data-desktop")) left.set(spot, place());
    // Another view takes over before the answer arrives, and that is no failure.
    try { await request(method, params); } catch (error) { if (error.name !== "AbortError") left.delete(spot); throw error; }
  };
  const openSource = ref => leave("openFileSource", { ref });

  // Opens a draft. Nothing is sent, and the files stay where they are.
  function ask(rows) {
    const homes = new Set(rows.map(file => holder(file.spaceId)));
    if (homes.size > 1) return void dialog(t("Files from several Spaces", "Pliki z kilku Spaces"), el("p", "",
      t("A thread belongs to one Space, and its agent may not see the others. Choose files from one Space.",
        "Wątek należy do jednego Space, a jego agent może nie widzieć pozostałych. Wybierz pliki z jednego Space.")));
    const [home] = homes;
    return leave("askFiles", { spaceId: home, spaceProjectId: sharedProject(rows, home, scope.kind === "project" ? scope.id : space.id), files: rows.map(draftOf) });
  }

  const hinted = (label, hint) => hint ? el("span", "choice-text", el("span", "", label), el("small", "", hint)) : label;
  function menu(file) {
    const box = dialog(file.name, file.entry && file.entry.kind !== "directory" && details(file.entry),
      ...actionsFor(file).map(([label, action, symbol, danger, hint]) => button(hinted(label, hint), () => {
        // A next dialog replaces this one by itself.
        if (danger || !["down", "globe", undefined].includes(symbol)) box.close();
        return action();
      }, "choice" + (danger ? " danger" : ""), symbol)));
  }

  async function saveVersion(id, versionId, name, ask) {
    if (desktop() && !ask) return request("downloadSavedFile", { id, versionId, name });
    let data;
    try { data = await request("previewSaved", { id, versionId }); } catch (error) {
      if (error.status !== 413) throw error;
      data = { name, blob: await savedDownload(offset => request("savedChunk", { id, versionId, offset })) };
    }
    saveBytes(data);
  }
  async function save(file, ask = true) {
    if (file.kind !== "saved") return download(file.entry, undefined, ask);
    const { revisionId } = file.chosen ?? exact(file).chosen;
    return saveVersion(file.item.id, revisionId, file.versions.find(version => version.id === revisionId)?.name ?? file.name, ask);
  }
  function saveBytes(data) {
    const link = el("a");
    link.download = data.name;
    link.href = URL.createObjectURL(data.blob ?? new Blob([Uint8Array.fromBase64(data.base64)], { type: "application/octet-stream" }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  // What can be done with everything chosen at once.
  function bulkActions(rows) {
    const own = rows.filter(movable), here = rows.filter(file => file.kind === "folder" || file.kind === "saved");
    // Without a number it is about all of them.
    const some = (label, part) => part.length === rows.length ? label : label + " (" + part.length + ")";
    return [
      searches && [t("Ask about these", "Zapytaj o wybrane"), () => ask(rows), "threads"],
      own.length && [some(t("Move", "Przenieś"), own), () => moveTo(own), "folder"],
      here.length && [some(downloadLabel, here), () => saveAll(here), "down"],
    ].filter(Boolean);
  }

  const bar = Object.assign(el("progress"), { max: 1 }), count = el("strong");
  function drawBatch() {
    if (!batch) return;
    const { label, done, total } = batch;
    count.textContent = label + " " + Math.min(done + 1, total) + t(" of ", " z ") + total;
    bar.ariaLabel = label;
    bar.value = done / total;
  }

  function drawChosen() {
    const rows = chosen.files();
    area.classList.toggle("choosing", !!rows.length);
    picked.hidden = !rows.length && !batch;
    const at = picked.contains(document.activeElement);
    const rest = listedFiles.filter(file => !chosen.has(file.key));
    drawBatch();
    picked.replaceChildren(...(batch ? [el("span", "grow file-picked-names", count, bar),
      button(t("Stop", "Zatrzymaj"), () => { batch?.stop.abort(); }, "secondary", "stop")] :
      rows.length ? [el("span", "grow file-picked-names", el("strong", "", t("Selected: ", "Wybrano: ") + rows.length),
        el("small", "", rows.slice(0, 20).map(chosenLabel).join(", ") + (rows.length > 20 ? "…" : ""))),
      ...bulkActions(rows).map(([label, action, symbol]) => button(label, action, "secondary", symbol)),
      rest.length && button(t("Select all", "Zaznacz wszystkie") + " (" + listedFiles.length + ")", () => chosen.set(listedFiles.map(exact), true), "accent"),
      button(t("Clear", "Wyczyść"), () => chosen.clear(), "accent")].filter(Boolean) : []));
    for (const box of table.querySelectorAll("input[type=checkbox]")) {
      const { file } = box.closest("[data-file]").dataset, group = seriesFiles.get(file);
      const some = group?.some(row => chosen.has(row.key));
      box.checked = group ? group.every(row => chosen.has(row.key)) : chosen.has(file);
      box.indeterminate = !!some && !box.checked;
    }
    if (at) (picked.hidden ? filter : picked.contains(document.activeElement) ? undefined : picked.querySelector("button"))?.focus({ preventScroll: true });
  }

  // Shift reaches from the file chosen before to this one, over what is listed between them.
  const visible = () => shownRows.filter(row => !row.series);
  function chooseRow(key, on = !chosen.has(key), reach = false) {
    const rows = visible(), to = rows.findIndex(row => row.key === key), from = rows.findIndex(row => row.key === anchor);
    if (to < 0) return;
    chosen.set((reach && from >= 0 ? rows.slice(Math.min(from, to), Math.max(from, to) + 1) : [rows[to]]).map(exact), on);
    if (!reach || from < 0) anchor = key;
  }
  function checkbox(label, change) {
    const pick = Object.assign(el("input"), { type: "checkbox", ariaLabel: label });
    // The change that follows a click does not tell which keys were held.
    let reach = false;
    const node = el("label", "file-pick", pick);
    node.onclick = event => { reach ||= event.shiftKey; };
    pick.onchange = () => { change(pick.checked, reach); reach = false; };
    return node;
  }

  const kindIcon = file => /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|heic)$/i.test(file.name) ? "picture" : "file";
  function origin(file) {
    if (file.kind === "folder") return (home() || file.hit) && parentPath(file.path);
    return [file.project, file.kind !== "saved" && parentPath(file.path), file.kind === "saved" && t("From a conversation", "Z rozmowy")].filter(Boolean).join(" · ");
  }

  function fileRow(file) {
    const { key, name, versions, at, size } = file;
    const { hit } = file;
    const facts = [copyOf(file)?.label, origin(file), shortDate.format(at), size !== undefined && sizeLabel(size), hit?.older ?
      (hit.version ? t("Older version v" + hit.version, "Starsza wersja v" + hit.version) : t("Older version", "Starsza wersja")) : versions?.length > 1 &&
      (versions[0].version != null ? "v" + versions[0].version : t(versions.length + " versions", "Wersje: " + versions.length)), file.entry?.dataless && cloud];
    const before = filter.value.trim() && match(file, filter.value)?.before;
    const why = filter.value.trim() && (reason(hit?.match) ?? (before && t("Earlier name: ", "Dawna nazwa: ") + before));
    const openRow = button(el("span", "file-tile"), () => open(file), "file-open");
    openRow.firstChild.dataset.type = /\.(\w{1,4})$/.exec(name)?.[1].toLowerCase() ?? "";
    openRow.firstChild.append(icon(kindIcon(file)));
    openRow.append(el("span", "grow", el("span", "file-name", name), el("small", "", facts.filter(Boolean).join(" · ")),
      why && el("small", "file-why", why)));
    openRow.title = file.path ?? name;
    if (opened?.key === key) openRow.ariaCurrent = "true";
    if (layoutNow() === "grid") pictures.add(openRow.firstChild, file);
    const line = el("div", "file-row", pickable && checkbox(t("Select ", "Wybierz ") + name, (on, reach) => chooseRow(key, on, reach)), openRow,
      hit?.match?.ref && filter.value.trim() && tool(t("Go to the message", "Przejdź do wiadomości") + " · " + name, "threads", () => openSource(hit.match.ref)),
      pickable && tool(t("Actions", "Opcje") + " · " + name, "more", () => menu(file)));
    line.dataset.file = key;
    return line;
  }

  const folderMenu = entry => tool(t("Actions", "Opcje") + " · " + entry.name, "more",
    () => menu({ key: folderKey(entry.path), kind: "folder", name: entry.name, entry }));

  function folderRow(entry) {
    const openRow = button(el("span", "file-tile folder", icon("folder")), () => load(entry.path), "file-open");
    openRow.append(el("span", "grow", el("span", "file-name", entry.name)));
    const line = el("div", "file-row", openRow, folderMenu(entry));
    line.dataset.file = folderKey(entry.path);
    line.dataset.folder = entry.path;
    return line;
  }

  function seriesRow({ series: key, files, open }) {
    const toggle = button(el("span", "file-tile", icon("picture")), () => {
      if (open) expanded.delete(key);
      else expanded.add(key);
      render();
      [...table.children].find(node => node.dataset?.file === key)?.querySelector(".file-open").focus({ preventScroll: true });
    }, "file-open");
    toggle.append(el("span", "grow", el("span", "file-name", t("Pictures", "Zdjęcia") + " · " + files.length),
      el("small", "", [origin(files[0]), shortDate.format(files[0].at)].filter(Boolean).join(" · "))));
    toggle.ariaExpanded = String(open);
    const line = el("div", "file-row file-series", pickable && checkbox(t("Select pictures: ", "Wybierz zdjęcia: ") + files.length, on => chosen.set(files.map(exact), on)), toggle);
    line.dataset.file = key;
    seriesFiles.set(key, files);
    return line;
  }

  // Projects lead to their own files. Folders are the ones of this Space. Neither passes for the other.
  function drawPlaces(query) {
    const byName = (a, b) => compareNames.compare(a.name, b.name);
    const named = row => !query || match(row, query);
    const shortcuts = (all ? all().filter(row => !row.parentId) : home() ? projects() : []).filter(named).sort(all ? () => 0 : byName);
    const folders = home() ? (listing?.entries ?? []).filter(entry => entry.kind === "directory" && named(entry)).sort(byName) : [];
    // Many of them would push the first file off the page, so they start folded.
    const group = (key, label, rows, draw) => {
      if (!rows.length) return;
      const node = el("details", "file-group", el("summary", "", label + " (" + rows.length + ")"),
        Object.assign(el("nav", "", ...rows.map(draw)), { ariaLabel: label }));
      node.open = !!query || (unfolded[key] ?? (rows.length <= 8 && (container.clientWidth ?? 0) >= 620));
      node.firstChild.onclick = () => { unfolded[key] = !node.open; };
      return node;
    };
    const groups = [
      group("projects", all ? "Spaces" : t("Projects", "Projekty"), shortcuts, ({ id, name }) =>
        button(el("span", "truncate", name), () => request("openSpace", { spaceId: id, show: { tab: "files" } }), "file-place", all ? "spaces" : "list")),
      group("folders", t("Folders", "Foldery"), folders, entry => {
        const node = el("span", "file-folder", button(el("span", "truncate", entry.name), () => load(entry.path), "file-place", "folder"), folderMenu(entry));
        node.dataset.folder = entry.path;
        return node;
      }),
    ].filter(Boolean);
    // Elsewhere, such as in one conversation, they would lead away from what is listed.
    places.hidden = !groups.length || scoped();
    places.replaceChildren(...groups);
  }

  function render() {
    const query = filter.value.trim();
    const matches = listed(query);
    const by = sorting();
    const list = sorted(matches, by.order, by.direction, compareNames.compare);
    const folders = home() || scoped() ? [] : (listing?.entries ?? []).filter(entry => entry.kind === "directory" && (!query || match(entry, query)))
      .sort((a, b) => (by.order === "name" ? by.direction : 1) * compareNames.compare(a.name, b.name));
    drawPlaces(query);
    const active = document.activeElement, held = table.contains(active) && active.closest("[data-file]")?.dataset.file;
    const part = held && ["input", ".file-open", ".tool"].find(part => active.matches(part));
    const grid = layoutNow() === "grid";
    const rows = home() && !query && !scoped() && by.order === "at" && !grid ? series(list, expanded) : list;
    shownRows = rows.slice(0, limit);
    listedFiles = list;
    pictures.clear();
    seriesFiles.clear();
    for (const [key] of layouts) table.classList.toggle(key, key !== "list" && key === layoutNow());
    const sort = (key, label) => {
      const current = by.order === key;
      const choice = button(label + (current ? by.direction === 1 ? " ↑" : " ↓" : ""), () => {
        direction = current ? -by.direction : key === "name" ? 1 : -1;
        order = key;
        render();
        heading.querySelector("[aria-pressed=true]").focus({ preventScroll: true });
      }, "file-sort");
      choice.ariaPressed = String(current);
      return choice;
    };
    heading.replaceChildren(el("h2", "grow", query ? t("Results", "Wyniki") : scoped() ? scope.name : home() ? t("Recent", "Ostatnie") : folder.split("/").at(-1),
      el("small", "", list.length + folders.length + (asks() && finding ? t(" · searching…", " · szukam…") : ""))),
      ...(list.length ? [sort("at", t("Date", "Data")), sort("name", t("Name", "Nazwa")), ...(all ? [] : [sort("size", t("Size", "Rozmiar"))])] : []),
      ...(list.length || folders.length ? [drawLayouts()] : []));
    const further = asks() && !finding && found?.nextOffset != null;
    const more = (rows.length > limit || further) && button(t("Show more", "Pokaż więcej"), async () => {
      if (rows.length <= limit) await lookUp(lookups, found.nextOffset);
      const next = shownRows.length + folders.length;
      limit += pageSize;
      render();
      table.children[next]?.querySelector(".file-open")?.focus({ preventScroll: true });
    }, "space-more");
    const loading = home() && [!all && library, (all || !space.kataProject) && documents].includes(undefined);
    table.replaceChildren(...folders.map(folderRow), ...shownRows.map(row => row.series ? seriesRow(row) : fileRow(row)), ...(more ? [more] : []));
    if (!list.length && !folders.length) table.append(el("p", "muted", asks() && finding ? t("Searching…", "Szukam…") : loading ? t("Loading…", "Wczytywanie…") :
      asks() && (searchError || found?.incomplete) ? t("Nothing found in what could be searched.", "Nic nie znaleziono w tym, co udało się przeszukać.") :
      asks() ? t("Nothing found. ", "Nic nie znaleziono. ") :
      query && all ? t("No matches among recent documents. Open a Space to search all its files.",
        "Brak wyników wśród ostatnich dokumentów. Otwórz Space, żeby przeszukać wszystkie jego pliki.") :
      query ? t("No matches. Try another word from the name.", "Brak wyników. Spróbuj innego słowa z nazwy.") :
      !home() ? t("This folder is empty.", "Ten folder jest pusty.") : all ? t("No recent documents.", "Nie ma ostatnich dokumentów.") :
      t("Nothing here yet. Upload a file, or drop one here.", "Tu jeszcze nic nie ma. Prześlij plik albo upuść go tutaj.")));
    const step = asks() && !finding && !list.length && wider();
    if (step) table.lastElementChild.append(step);
    if (held) [...table.children].find(node => node.dataset?.file === held)?.querySelector(part || ".file-open")?.focus({ preventScroll: true });
    drawChosen();
  }
  function drawLayouts() {
    const group = el("span", "file-layouts", ...layouts.map(([key, label, symbol]) => {
      const choice = tool(label, symbol, () => {
        keepLayout(key);
        limit = pageSize;
        render();
        heading.querySelector(".file-layouts [aria-pressed=true]").focus({ preventScroll: true });
        if (opened) rowOf(opened.key)?.scrollIntoView({ block: "nearest" });
      });
      choice.ariaPressed = String(key === layoutNow());
      return choice;
    }));
    group.role = "group";
    group.ariaLabel = t("View", "Widok");
    return group;
  }
  // One step out of a narrow scope.
  function wider() {
    const next = scope.kind === "all" ? undefined : scope.kind === "here" && !parent || scope.kind === "space" ? scopes().find(option => option.kind === "all") :
      scopes().find(option => option.kind === "space") ?? (home() && !parent ? here() : scopes().find(option => option.kind === "all"));
    return next && button(t("Search in: ", "Szukaj w: ") + next.name, () => { scope = next; found = undefined; drawScope(); look(0); render(); filter.focus({ preventScroll: true }); }, "accent");
  }
  filter.oninput = () => { limit = pageSize; found = undefined; look(); render(); };

  // The arrows move between the files, also with the reader open beside them. With Shift they choose them on the way.
  area.onkeydown = event => {
    const rows = [...table.querySelectorAll(".file-open")], active = document.activeElement;
    const at = rows.indexOf(active.closest?.(".file-row")?.querySelector(".file-open"));
    const { key } = event, held = event.ctrlKey || event.metaKey;
    if (held && !event.altKey && !event.shiftKey && key.toLowerCase() === "a" && at >= 0 && pickable) {
      event.preventDefault();
      return chosen.set(listedFiles.map(exact), true);
    }
    if (key === "Escape" && !opened && chosen.size && !batch && !(active === filter && filter.value)) {
      event.preventDefault();
      return chosen.clear();
    }
    const grid = layoutNow() === "grid", next = { ArrowDown: 1, ArrowUp: -1, ...(grid && { ArrowRight: 1, ArrowLeft: -1 }) }[key];
    if (!next || held || event.altKey) return;
    if (at < 0 && !(active === filter && key === "ArrowDown") || at >= 0 && active !== rows[at] && !active.matches("input[type=checkbox]")) return;
    let to = at + next;
    if (grid && at >= 0 && (key === "ArrowDown" || key === "ArrowUp")) {
      // The nearest one in the next line above or below.
      const { left, top } = rows[at].getBoundingClientRect(), lines = rows.map(row => row.getBoundingClientRect());
      to = at;
      do to += next; while (lines[to] && (Math.abs(lines[to].top - top) < 4 || next > 0 && lines[to].left < left - 4 && lines[to + 1]?.top === lines[to].top ||
        next < 0 && lines[to].left > left + 4));
    }
    event.preventDefault();
    const target = rows[to];
    if (!target) return to < 0 ? filter.focus() : undefined;
    target.focus();
    const fileOf = row => row.closest("[data-file]").dataset.file;
    if (event.shiftKey && pickable && at >= 0) {
      if (!chosen.has(fileOf(rows[at]))) chooseRow(fileOf(rows[at]), true);
      chooseRow(fileOf(target), true, true);
    }
  };
  // Held keys choose files instead of opening them, as in any list of files.
  table.addEventListener("click", event => {
    const row = event.target.closest?.(".file-open")?.closest("[data-file]");
    if (!row || !pickable || !(event.shiftKey || event.ctrlKey || event.metaKey) || !visible().some(file => file.key === row.dataset.file)) return;
    event.preventDefault();
    event.stopPropagation();
    chooseRow(row.dataset.file, event.shiftKey ? true : undefined, event.shiftKey);
  }, true);
  const endDrag = area.addEventListener && dragFiles(area, {
    take(row) {
      const file = visible().find(({ key }) => key === row.dataset.file);
      const files = (file && chosen.has(file.key) ? chosen.files() : file ? [file] : []).filter(movable);
      if (!files.length || batch) return;
      return { label: files.length === 1 ? files[0].name : filesCount(files.length), drop: path => void moveTo(files, path).catch(report),
        into: path => files.some(file => parentPath(file.path) !== path) };
    },
    begin() {
      const folders = places.querySelector(".file-folder")?.closest("details");
      if (folders) folders.open = true;
    },
  });

  // The reader stands beside the list. Where both do not fit it covers the list, which keeps its place underneath.
  const covers = () => getComputedStyle(pane).position === "absolute";
  // On the web the browser's own Back closes a reader that covers the list. The desktop asks the page itself.
  // Leaving an entry takes a moment, and a file opened meanwhile gets its own only after that.
  let entered = false, leaving = false;
  function enter() {
    if (entered || leaving || !covers() || document.documentElement.hasAttribute("data-desktop")) return;
    history.pushState({ fileReader: true }, "");
    entered = true;
  }
  function onBack() {
    if (history.state?.fileReader) return;
    if (leaving) {
      leaving = false;
      if (opened) enter();
    } else if (entered) {
      entered = false;
      close();
    }
  }
  const fit = () => { const list = scroller(); if (list) list.inert = !!opened && covers(); };
  const rowOf = key => [...table.children].find(node => node.dataset?.file === key)?.querySelector(".file-open");
  function mark() {
    for (const node of table.querySelectorAll(".file-open[aria-current]")) node.ariaCurrent = null;
    const row = opened && rowOf(opened.key);
    if (row) row.ariaCurrent = "true";
  }

  function openPage(file, at = passageOf(file, found?.query)) {
    if (file.kind !== "folder") return request("openSpace", { spaceId: file.spaceId, show: { tab: "files", file: { path: file.path, passage: at } } });
    return request("openSpace", { spaceId: space.id, document: { name: file.path, ...at, revisionId: undefined, ...(at?.ocr && { scanRevision: at.revisionId }), fileList: place() } });
  }

  async function open(file, { version: chosenVersion, passage: at = passageOf(file, found?.query) } = {}) {
    // The home reads only the plain documents of a project from here. The others open where they are.
    if (file.kind === "space" || !pane || file.kind === "project" && !/^[^/]+\.(?:md|html|png|jpe?g|svg|pdf)$/i.test(file.path)) return openPage(file, at);
    opened = file;
    passage = at;
    version = chosenVersion ?? chosen.files().find(row => row.key === file.key)?.chosen?.revisionId ?? file.hit?.revisionId ?? file.revisionId;
    mark();
    if (!reader) {
      const { fileReader } = await import("./file-reader.jsx");
      if (!area.isConnected || opened !== file) return;
      reader ??= fileReader(pane);
    }
    pane.hidden = false;
    fit();
    draw();
    moved();
    // Beside the list the focus stays in it, so the next file is one key away.
    enter();
    if (covers()) pane.querySelector(".reader-close").focus({ preventScroll: true });
    else rowOf(file.key)?.scrollIntoView({ block: "nearest" });
  }

  function draw() {
    const file = opened;
    const openDocument = position => request("openSpace", { spaceId: file.spaceId, document: { ...position, fileList: place() } });
    const copy = copyOf(file);
    reader.show({ file, version, passage: passage?.revisionId === version ? passage : undefined, close,
      copy: copy && { label: copy.label, original: copy.source && (() => showOriginal(copy)) },
      change(next) { version = next; chosen.change(exact(file)); draw(); },
      openPage: file.kind === "saved" ? undefined : () => openPage(file, passage),
      more: file.kind === "project" ? undefined : () => menu(file),
      save: file.kind === "folder" ? () => download(file.entry) : () => openPage(file),
      links: file.kind === "saved" ? { canRead: () => false, findFile() {},
        missing: () => notice(t("This link leads to a file that isn’t here.", "Ten link prowadzi do pliku, którego tu nie ma.")) } :
        { openDocument, path: file.path, project: file.kind === "folder" ? space.kataProject : undefined, images: file.kind === "folder" } });
  }

  function close() {
    if (!opened) return;
    const { key } = opened, within = pane.contains(document.activeElement) || covers();
    opened = version = passage = undefined;
    reader?.clear();
    pane.hidden = true;
    fit();
    mark();
    moved();
    if (entered) {
      entered = false;
      leaving = true;
      history.back();
    }
    if (within) (rowOf(key) ?? filter).focus({ preventScroll: true });
  }

  // From a link, a card in a conversation or the way back from a full page.
  function reveal(target) {
    const key = target.key ?? (target.id ? savedKey(target.id) : folderKey(target.path));
    const file = files().find(row => row.key === key || (target.id && row.entry?.itemId === target.id)) ?? target.file;
    if (!file) return notice(t("This file isn’t in Files any more, or you can’t open it from here.", "Tego pliku nie ma już w Plikach albo nie można go stąd otworzyć."));
    void open(file, { version: target.versionId, passage: target.passage });
    rowOf(file.key)?.scrollIntoView({ block: "nearest" });
  }

  const onKey = event => {
    if (event.key !== "Escape" || !opened || event.defaultPrevented || document.querySelector("dialog[open]") || event.target === filter && filter.value) return;
    event.preventDefault();
    close();
  };
  if (pane) {
    window.addEventListener("resize", fit);
    window.addEventListener("keydown", onKey);
    window.addEventListener("popstate", onBack);
  }

  async function upload(items) {
    if (uploading) return notice(t("An upload is already in progress.", "Przesyłanie już trwa."));
    uploading = true;
    const call = async (method, params) => {
      // A refreshed list can still cancel its upload. A closed view is cleaned up by the workspace.
      if (!container.isConnected || (!area.isConnected && method !== "spaceFilesUploadAbort"))
        throw new DOMException("View changed", "AbortError");
      return request(method, params);
    };
    const collisions = [], skipped = [], changed = [], failed = [];
    let uploaded = 0;
    async function transfer({ path, file, entry }) {
      status.textContent = t("Uploading ", "Przesyłanie ") + path;
      try {
        if (!file) return await call("spaceFilesMkdir", { path });
        const existing = await uploadFile(call, path, file, offset => {
          status.textContent = path + " · " + sizeLabel(offset) + " / " + sizeLabel(file.size);
        }, entry?.revisionId);
        if (existing?.dataless) skipped.push(path + " · " + cloud);
        else if (existing) collisions.push({ path, file, entry: existing });
        else uploaded++;
      } catch (error) {
        if (error.name === "AbortError") throw error;
        if (file && error.status === 409) {
          const now = await call("spaceFilesStat", { path }).catch(e => e.status === 404 ? null : undefined);
          if (entry && now !== undefined && now?.revisionId !== entry.revisionId) return changed.push(path);
          if (!entry && now?.kind === "file") return changed.push(path);
        }
        failed.push(path + " · " + hostError(error.message));
      }
    }
    try {
      for await (const item of items) await transfer(item);
      if (collisions.length && area.isConnected) {
        const selected = new Set(await chooseReplacements(collisions));
        for (const item of collisions) {
          if (selected.has(item)) await transfer(item);
          else skipped.push(item.path);
        }
      }
      if (!area.isConnected) return;
      const summary = t("Uploaded ", "Przesłano ") + uploaded;
      const groups = [[t("Changed again", "Zmienione ponownie"), changed], [t("Failed", "Nieudane"), failed],
        [t("Skipped", "Pominięte"), skipped]].filter(([, paths]) => paths.length);
      const message = [summary, ...groups.map(([label, paths]) => label + " " + paths.length)].join(" · ");
      if (!groups.length) return notice(message);
      notice(message, button(t("Details", "Szczegóły"), () => {
        const sections = groups.map(([label, paths]) =>
          el("div", "stack upload-paths", el("strong", "", label), ...paths.map(path => el("div", "", path))));
        dialog(summary, ...sections);
      }));
    } catch (error) { report(error); } finally {
      uploading = false;
      status.textContent = "";
      if (uploaded) void refreshStorage();
      if (area.isConnected) await load();
    }
  }

  const pick = Object.assign(el("input"), { type: "file", multiple: true, hidden: true });
  pick.onchange = () => {
    void upload([...pick.files].map(file => ({ path: childPath(folder, file.webkitRelativePath || file.name), file })));
    pick.value = "";
  };
  function choose(directory) {
    pick.webkitdirectory = directory;
    pick.click();
  }
  const option = (label, action, symbol, hint) => button(hinted(label, hint), () => {
    document.querySelector("dialog[open]")?.close();
    return action();
  }, "choice", symbol);
  // Everything that leaves the home or brings text back says so by name, instead of a lone globe and clock.
  const send = button(el("span", "", t("Upload", "Prześlij")), () => choose(false), "primary", "send");
  send.title = send.ariaLabel = t("Upload files", "Prześlij pliki");
  if (!all) actions.append(pick, send,
    tool(t("New", "Utwórz"), "add", () => dialog(t("New", "Utwórz"),
      option(t("New folder", "Nowy folder"), () => edit(null, true), "folder"),
      option(t("New text file", "Nowy plik tekstowy"), () => edit(null), "file"),
      option(t("Upload folder", "Prześlij folder"), () => choose(true), "send"))),
    tool(t("More about files", "Więcej o plikach"), "more", () => dialog(t("Files", "Pliki"),
      option(t("Public links", "Linki publiczne"), () => listing?.links ? showLinks(space) : link(), "globe",
        t("See what is shared outside and take it back.", "Zobacz, co jest udostępnione na zewnątrz, i cofnij to.")),
      option(t("Receive files by public link", "Zbieraj pliki przez link publiczny"),
        () => link({ kind: "directory", path: folder, name: folder.split("/").pop() || space.name }), "globe",
        t("Anyone with the link can send files to this folder.", "Każdy, kto ma link, może przysłać pliki do tego folderu.")),
      option(t("Deleted texts", "Usunięte teksty"), openDeletedTexts, "history",
        t("Bring back a text deleted from a folder.", "Odzyskaj tekst usunięty z folderu.")),
      keepsDeliveries && option(t("Trash", "Kosz"), () => kept.trash(new Map(projects().map(({ id, name }) => [id, name]))), "history",
        t("Bring back a file from a conversation.", "Odzyskaj plik z rozmowy.")),
      about && option(t("Where these files are kept", "Gdzie są te pliki"), about, "fleet"))));
  area.ondragover = event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    area.classList.add("dropping");
  };
  area.ondragleave = event => { if (!area.contains(event.relatedTarget)) area.classList.remove("dropping"); };
  area.ondrop = event => {
    event.preventDefault();
    area.classList.remove("dropping");
    const entries = [...event.dataTransfer.items].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return void upload([...event.dataTransfer.files].map(file => ({ path: childPath(folder, file.name), file })));
    const path = folder;
    void upload((async function* () { for (const entry of entries) yield* dropped(entry, path); })());
  };
  layoutRead ??= readLayout().then(value => { layout ??= value; });
  if (!layout) void layoutRead.then(() => { if (layout && layout !== "list" && area.isConnected && (listing || all)) render(); });
  let restored = fileList?.scroll;
  return {
    // The conversation that led here can change while the page stays open.
    drawScope,
    async load(target) {
      if (target) {
        wanted = target;
        folder = "";
        filter.value = "";
        scope = here();
      }
      await load();
      if (restored) scroller().scrollTop = restored;
      restored = undefined;
    },
    get reading() { return opened?.name; },
    close,
    dispose() {
      generation++;
      lookups++;
      clearTimeout(searchTimer);
      batch?.stop.abort();
      endDrag?.();
      pictures.clear();
      window.removeEventListener("resize", fit);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onBack);
      reader?.dispose();
    },
  };
}

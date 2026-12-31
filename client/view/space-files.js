// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, hostError, icon, locale, notice, report, request, t, tool } from "./ui.js";
import { collection, folderKey, match, projectKey, savedKey, selection, series, sorted } from "./file-collection.js";
import { chosenFile, chosenLabel, draftOf, findFiles, foundFile, foundKey, gapText, reason, scopeKey, scopeSelect } from "./file-finder.js";
import { childPath, parentPath } from "./space-path.js";
import { downloadStream } from "../space-download.mjs";
import { createLink, showLinks } from "./space-links.js";
import { sizeLabel } from "./size-label.js";
import { filesCount } from "./file-count.js";
import { delivered, fileVersions } from "./file-versions.js";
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
      throw new Error(t("File changed. Refresh the view and try again.", "Plik się zmienił. Odśwież widok i spróbuj ponownie."));
    throw error;
  }
}

// Several files in a row go to the folder for downloads. Only one can ask where to save it.
async function saveDownload(entry, text, ask = true) {
  if (document.documentElement.hasAttribute("data-desktop"))
    return text === undefined
      ? request("downloadSpaceFile", { path: entry.path, revisionId: entry.revisionId })
      : request("downloadSpaceText", { path: entry.path, text });
  const view = document.querySelector("main");
  const save = ask && window.showSaveFilePicker && await window.showSaveFilePicker({ suggestedName: entry.name });
  if (!view.isConnected) return;
  document.querySelector("dialog[open]")?.close();
  const sink = await save?.createWritable();
  const stream = text !== undefined ? new Blob([text]).stream() : downloadStream((method, params) => {
    if (!view.isConnected) throw new DOMException("View changed", "AbortError");
    return request(method, params);
  }, entry, offset => notice(entry.name + " · " + sizeLabel(offset) + " / " + sizeLabel(entry.size)));
  if (sink) await stream.pipeTo(sink);
  else {
    // Firefox and Safari consume the binary stream as a browser-managed Blob.
    const blob = await new Response(stream).blob();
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
export function forgetFilePlaces() { left.clear(); }

// `projects` gives the projects of this Space and `all` the Spaces, on the page of every Space. `pane` holds the reader.
// `about` tells where the files are kept. `keepsDeliveries` says that the home keeps the files of conversations.
export function spaceFiles(container, space, { folder: initial, fileList, pane, refreshStorage = () => {}, projects = () => [], all, about, keepsDeliveries, searches, parent, thread = () => {}, access, holder = id => id, unseen = () => [],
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
  let reader, opened, version, shownRows = [];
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
      // A file that moved out of sight stays open. One that changed shows its new content.
      if (now && now.revisionId !== opened.revisionId) open(now, { version: version === opened.revisionId ? undefined : version });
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
      return ["/", step];
    }));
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
    chosen: chosen.files(), open: opened && { key: opened.key, versionId: version, file: opened.outside ? opened : undefined } });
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

  function edit(entry, move = false, directory = false) {
    const several = Array.isArray(entry) && entry;
    if (several) entry = several.length === 1 ? several[0] : { name: filesCount(several.length), path: several[0].path };
    const inside = entry ? parentPath(entry.path) : folder;
    const title = entry ? move ? t("Move", "Przenieś") : t("Rename", "Zmień nazwę") :
      directory ? t("New folder", "Nowy folder") : t("New text file", "Nowy plik tekstowy");
    const name = move ? el("select") : field(t("Name", "Nazwa"), false, entry?.name);
    const text = !entry && !directory && field(t("File contents", "Treść pliku"), true);
    if (text) text.rows = 7;
    const box = confirm(title, [move && el("small", "", entry.name), name, text],
    entry ? title : t("Create", "Utwórz"), async () => {
      let value = move ? name.value : name.value.trim();
      if (!move && (!value || /[/\\]/.test(value))) throw new Error(t("Enter a name.", "Podaj nazwę."));
      if (text && !value.includes(".")) value += ".txt";
      const path = move ? childPath(value, entry.name) : childPath(inside, value);
      if (several) {
        const failed = [], moving = several.filter(file => parentPath(file.path) !== value);
        for (const file of moving) {
          try {
            await request("spaceFilesMove", { from: file.path, to: childPath(value, file.name), baseRevisionId: file.revisionId, expectedKind: "file" });
            chosen.toggle({ key: folderKey(file.path) }, false);
          } catch (error) {
            if (error.name === "AbortError") throw error;
            failed.push(file.name + " · " + hostError(error.message));
          }
        }
        await load();
        const done = t("Moved: ", "Przeniesiono: ") + filesCount(moving.length - failed.length);
        return queueMicrotask(() => failed.length ? dialog(done, el("p", "", t("These stayed where they were:", "Te zostały na swoim miejscu:")),
          el("div", "stack upload-paths", ...failed.map(line => el("div", "", line)))) : notice(done));
      }
      if (entry) await request("spaceFilesMove", {
        from: entry.path, to: path, baseRevisionId: entry.revisionId, expectedKind: entry.kind === "directory" ? "folder" : "file",
      });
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
    if (!move) return name.select();
    name.ariaLabel = t("Destination folder", "Folder docelowy");
    const accept = box.querySelector(".primary");
    async function browse(path) {
      accept.disabled = name.disabled = true;
      box.querySelector("[role=alert]").textContent = "";
      try {
        const { entries } = path === folder && listing ? listing : await request("spaceFilesList", { path });
        name.replaceChildren(new Option(path || space.name, path));
        if (path) name.append(new Option("↑ " + (parentPath(path) || space.name), parentPath(path)));
        for (const child of entries) {
          if (child.kind === "directory" && child.path !== entry.path)
            name.append(new Option("↳ " + child.name, child.path));
        }
      } catch (error) {
        name.selectedIndex = 0;
        report(error);
      } finally {
        accept.disabled = (several || [entry]).every(file => parentPath(file.path) === name.value);
        name.disabled = false;
        name.focus();
      }
    }
    name.onchange = () => browse(name.value);
    void browse(inside);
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
      ...(delivered(file) && !file.outside ? [[t("Versions…", "Wersje…"), () => kept.versions(file, opened?.key === file.key ? version : undefined), "history"],
        [removeLabel + "…", () => kept.remove(file), undefined, true]] : [])];
    const directory = entry.kind === "directory";
    return [
      ...about,
      !directory && [t("Open full page", "Otwórz na całej stronie"), () => openPage(file), "open"],
      !directory && [downloadLabel, () => download(entry), "down"],
      !directory && home() && parentPath(entry.path) && [t("Show in its folder", "Pokaż w folderze"), () => load(parentPath(entry.path)), "folder"],
      [directory ? t("Receive files by public link", "Zbieraj pliki przez link publiczny") : t("Share by public link", "Udostępnij przez link publiczny"), () => link(entry), "globe"],
      [t("Rename", "Zmień nazwę"), () => edit(entry)],
      [t("Move", "Przenieś"), () => edit(entry, true)],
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
    return leave("askFiles", { spaceId: [...homes][0], files: rows.map(draftOf) });
  }

  function menu(file) {
    const box = dialog(file.name, file.entry && file.entry.kind !== "directory" && details(file.entry),
      ...actionsFor(file).map(([label, action, symbol, danger]) => button(label, () => {
        // A next dialog replaces this one by itself.
        if (danger || !["down", "globe", undefined].includes(symbol)) box.close();
        return action();
      }, "choice" + (danger ? " danger" : ""), symbol)));
  }

  async function saveVersion(id, versionId, name) {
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
    return saveVersion(file.item.id, revisionId, file.versions.find(version => version.id === revisionId)?.name ?? file.name);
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
    const own = rows.every(file => file.kind === "folder" && file.spaceId === space.id);
    // The desktop asks where to save each file of a folder, one window after another.
    const asks = document.documentElement.hasAttribute("data-desktop") && rows.some(file => file.kind === "folder") && rows.length > 1;
    return [
      searches && [t("Ask about these", "Zapytaj o wybrane"), () => ask(rows), "threads"],
      own && [t("Move", "Przenieś"), () => edit(rows.map(file => file.entry), true), "folder"],
      !asks && rows.every(file => file.kind === "folder" || file.kind === "saved") && [downloadLabel, async () => {
        const failed = [];
        for (const file of rows) {
          try { await save(file, rows.length === 1); } catch (error) {
            if (error.name === "AbortError") throw error;
            failed.push(file.name + " · " + hostError(error.message));
          }
        }
        if (failed.length) dialog(t("Couldn’t download everything", "Nie wszystko udało się pobrać"),
          el("div", "stack upload-paths", ...failed.map(line => el("div", "", line))));
      }, "down"],
    ].filter(Boolean);
  }

  function drawChosen() {
    const rows = chosen.files();
    area.classList.toggle("choosing", !!rows.length);
    picked.hidden = !rows.length;
    const at = picked.contains(document.activeElement);
    picked.replaceChildren(...(rows.length ? [el("span", "grow file-picked-names", el("strong", "", t("Selected: ", "Wybrano: ") + rows.length),
        el("small", "", rows.map(chosenLabel).join(", "))),
      ...bulkActions(rows).map(([label, action, symbol]) => button(label, action, "secondary", symbol)),
      button(t("Clear", "Wyczyść"), () => chosen.clear(), "accent")] : []));
    for (const box of table.querySelectorAll("input[type=checkbox]")) box.checked = chosen.has(box.closest("[data-file]").dataset.file);
    if (at && !rows.length) filter.focus({ preventScroll: true });
  }

  const kindIcon = file => /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|heic)$/i.test(file.name) ? "picture" : "file";
  function origin(file) {
    if (file.kind === "folder") return (home() || file.hit) && parentPath(file.path);
    return [file.project, file.kind !== "saved" && parentPath(file.path), file.kind === "saved" && t("From a conversation", "Z rozmowy")].filter(Boolean).join(" · ");
  }

  function fileRow(file) {
    const { key, name, versions, at, size } = file;
    const { hit } = file;
    const facts = [origin(file), shortDate.format(at), size !== undefined && sizeLabel(size), hit?.older ?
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
    const pick = Object.assign(el("input"), { type: "checkbox", checked: chosen.has(key) });
    pick.ariaLabel = t("Select ", "Wybierz ") + name;
    pick.onchange = () => chosen.toggle(exact(file), pick.checked);
    const line = el("div", "file-row", (!all || searches) && el("label", "file-pick", pick), openRow,
      hit?.match?.ref && filter.value.trim() && tool(t("Go to the message", "Przejdź do wiadomości") + " · " + name, "threads", () => openSource(hit.match.ref)),
      (!all || searches) && tool(t("Actions", "Opcje") + " · " + name, "more", () => menu(file)));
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
    const line = el("div", "file-row file-series", toggle);
    line.dataset.file = key;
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
      group("folders", t("Folders", "Foldery"), folders, entry => el("span", "file-folder",
        button(el("span", "truncate", entry.name), () => load(entry.path), "file-place", "folder"), folderMenu(entry))),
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
    const rows = home() && !query && !scoped() && by.order === "at" ? series(list, expanded) : list;
    shownRows = rows.slice(0, limit);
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
      ...(list.length ? [sort("at", t("Date", "Data")), sort("name", t("Name", "Nazwa")), ...(all ? [] : [sort("size", t("Size", "Rozmiar"))])] : []));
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
  // One step out of a narrow scope.
  function wider() {
    const next = scope.kind === "all" ? undefined : scope.kind === "here" && !parent || scope.kind === "space" ? scopes().find(option => option.kind === "all") :
      scopes().find(option => option.kind === "space") ?? (home() && !parent ? here() : scopes().find(option => option.kind === "all"));
    return next && button(t("Search in: ", "Szukaj w: ") + next.name, () => { scope = next; found = undefined; drawScope(); look(0); render(); filter.focus({ preventScroll: true }); }, "accent");
  }
  filter.oninput = () => { limit = pageSize; found = undefined; look(); render(); };

  // Up and down move between the files, also with the reader open beside them.
  area.onkeydown = event => {
    const next = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!next || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const rows = [...table.querySelectorAll(".file-open")], at = rows.indexOf(document.activeElement);
    if (at < 0 && !(document.activeElement === filter && next === 1)) return;
    event.preventDefault();
    (rows[at + next] ?? (at + next < 0 ? filter : undefined))?.focus();
  };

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

  function openPage(file) {
    if (file.kind !== "folder") return request("openSpace", { spaceId: file.spaceId, show: { tab: "files", file: { path: file.path } } });
    return request("openSpace", { spaceId: space.id, document: { name: file.path, fileList: place() } });
  }

  async function open(file, { version: chosenVersion } = {}) {
    // The home reads only the plain documents of a project from here. The others open where they are.
    if (file.kind === "space" || !pane || file.kind === "project" && !/^[^/]+\.(?:md|html|png|jpe?g|svg|pdf)$/i.test(file.path)) return openPage(file);
    opened = file;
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
    reader.show({ file, version, close,
      change(next) { version = next; chosen.change(exact(file)); draw(); },
      openPage: file.kind === "saved" ? undefined : () => openPage(file),
      more: file.kind === "project" ? undefined : () => menu(file),
      save: file.kind === "folder" ? () => download(file.entry) : () => openPage(file),
      links: file.kind === "saved" ? { canRead: () => false, findFile() {},
        missing: () => notice(t("This link leads to a file that isn’t here.", "Ten link prowadzi do pliku, którego tu nie ma.")) } :
        { openDocument, path: file.path, project: file.kind === "folder" ? space.kataProject : undefined, images: file.kind === "folder" } });
  }

  function close() {
    if (!opened) return;
    const { key } = opened, within = pane.contains(document.activeElement) || covers();
    opened = version = undefined;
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
    void open(file, { version: target.versionId });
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
  const option = (label, action, symbol) => button(label, () => {
    document.querySelector("dialog[open]")?.close();
    return action();
  }, "choice", symbol);
  // Everything that leaves the home or brings text back says so by name, instead of a lone globe and clock.
  const send = button(el("span", "", t("Upload", "Prześlij")), () => choose(false), "primary", "send");
  send.title = send.ariaLabel = t("Upload files", "Prześlij pliki");
  if (!all) actions.append(pick, send,
    tool(t("New", "Utwórz"), "add", () => dialog(t("New", "Utwórz"),
      option(t("New folder", "Nowy folder"), () => edit(null, false, true), "folder"),
      option(t("New text file", "Nowy plik tekstowy"), () => edit(null), "file"),
      option(t("Upload folder", "Prześlij folder"), () => choose(true), "send"))),
    tool(t("More about files", "Więcej o plikach"), "more", () => dialog(t("Files", "Pliki"),
      option(t("Public links", "Linki publiczne"), () => listing?.links ? showLinks(space) : link(), "globe"),
      option(t("Receive files by public link", "Zbieraj pliki przez link publiczny"),
        () => link({ kind: "directory", path: folder, name: folder.split("/").pop() || space.name }), "globe"),
      option(t("Deleted texts", "Usunięte teksty"), openDeletedTexts, "history"),
      keepsDeliveries && option(t("Trash", "Kosz"), () => kept.trash(new Map(projects().map(({ id, name }) => [id, name]))), "history"),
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
      window.removeEventListener("resize", fit);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onBack);
      reader?.dispose();
    },
  };
}

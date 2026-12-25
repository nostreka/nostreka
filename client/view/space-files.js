// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, hostError, locale, notice, report, request, t, tool } from "./ui.js";
import { childPath, parentPath } from "./space-path.js";
import { downloadStream } from "../space-download.mjs";
import { uploadFile } from "./space-upload.js";

const cloud = t("Cloud only", "Tylko w chmurze");
const downloadLabel = t("Download", "Pobierz");
const removeLabel = t("Delete", "Usuń");
const compareNames = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
const shortDate = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

export function sizeLabel(size) {
  let unit = 0;
  while (size >= 1024 && unit < 4) { size /= 1024; unit++; }
  return number.format(size) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

export async function download(entry, text) {
  try {
    await saveDownload(entry, text);
  } catch (error) {
    if (error.status === 409 || error.status === 416)
      throw new Error(t("File changed. Refresh the view and try again.", "Plik się zmienił. Odśwież widok i spróbuj ponownie."));
    throw error;
  }
}

async function saveDownload(entry, text) {
  if (document.documentElement.hasAttribute("data-desktop"))
    return text === undefined
      ? request("downloadSpaceFile", { path: entry.path, revisionId: entry.revisionId })
      : request("downloadSpaceText", { path: entry.path, text });
  const view = document.querySelector("main");
  const save = window.showSaveFilePicker && await window.showSaveFilePicker({ suggestedName: entry.name });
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

export function spaceFiles(container, space, initial, fileList, refreshStorage) {
  const writable = !space.archived;
  const filter = field(t("Filter files", "Filtruj pliki"));
  filter.type = "search";
  filter.value = fileList?.filter ?? "";
  filter.className = "grow";
  const crumbs = el("nav", "row wrap file-path");
  const table = el("div", "file-list");
  const conflicts = el("div", "stack file-conflicts");
  const actions = el("div", "row file-tools", filter);
  const status = el("small");
  status.role = "status";
  const area = el("div", "stack file-area", crumbs, actions, status, conflicts, table);
  container.replaceChildren(area);
  let undoPath;
  let folder = initial ?? "", listing, generation = 0, uploading = false;
  let { order = "name", direction = 1 } = fileList ?? {};

  async function load(path = folder) {
    const current = ++generation;
    if (path !== folder) filter.value = "";
    folder = path;
    crumbs.replaceChildren(button(path ? space.name : t("Files", "Pliki"), () => load(""), "accent", "folder"));
    let parent = "";
    for (const name of path ? path.split("/") : []) {
      const target = parent = childPath(parent, name);
      crumbs.append("/", button(name, () => load(target), "accent"));
    }
    crumbs.lastChild.ariaCurrent = "location";
    listing = null;
    conflicts.replaceChildren();
    table.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
    try {
      const result = await request("spaceFilesList", { path });
      if (current !== generation || !area.isConnected) return;
      listing = result;
      for (const file of result.conflicts) {
        conflicts.append(el("div", "row wrap file-conflict",
          el("div", "grow", el("strong", "", t("Sync conflict", "Konflikt synchronizacji")),
            el("small", "", file.name, file.dataless && " · " + cloud)),
          button(t("Compare", "Porównaj"), () => compare(file, result.entries), "accent"),
          writable && button(removeLabel, () => remove(file), "danger")));
      }
      render();
    } catch (error) {
      if (current === generation && error.name !== "AbortError")
        table.replaceChildren(el("p", "warning", hostError(error.message)), button(t("Retry", "Spróbuj ponownie"), () => load()));
    }
  }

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

  async function checkDeletionStatus(entry, operationId, mode) {
    notice(t(`Checking whether “${entry.name}” was deleted…`, `Sprawdzam, czy „${entry.name}” usunięto…`));
    try {
      const st = await request("spaceFilesDeletionStatus", { operationId, path: entry.path });
      if (st?.state === "done" && st.result) {
        void refreshStorage();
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
    const restoreBtn = writable && button(t("Restore", "Przywróć"), async () => {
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
      const path = move ? childPath(value, entry.name) : childPath(folder, value);
      if (entry) await request("spaceFilesMove", {
        from: entry.path, to: path, baseRevisionId: entry.revisionId, expectedKind: entry.kind === "directory" ? "folder" : "file",
      });
      else if (directory) await request("spaceFilesMkdir", { path });
      else await request("spaceFilesWrite", { path, text: text.value, baseRevisionId: null });
      if (undoPath && (undoPath === path || (entry?.kind === "directory" && undoPath.startsWith(entry.path + "/")))) {
        undoPath = undefined;
        notice();
      }
      filter.value = "";
      await load();
    });
    if (!move) return name.select();
    name.ariaLabel = t("Destination folder", "Folder docelowy");
    const accept = box.querySelector(".primary");
    async function browse(path) {
      accept.disabled = name.disabled = true;
      box.querySelector("[role=alert]").textContent = "";
      try {
        const { entries } = path === folder ? listing : await request("spaceFilesList", { path });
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
        accept.disabled = name.value === folder;
        name.disabled = false;
        name.focus();
      }
    }
    name.onchange = () => browse(name.value);
    void browse(folder);
  }

  function row(entry) {
    const directory = entry.kind === "directory";
    const open = button(el("span", "truncate", entry.name), () => directory ? load(entry.path) :
      request("openSpace", { spaceId: space.id, document: {
        name: entry.path, fileList: { filter: filter.value, order, direction },
      } }), "project-file", directory ? "folder" : "file");
    open.title = entry.name;
    if (entry.dataless) open.append(el("small", "cloud-only", cloud));
    const modified = el("small", "", shortDate.format(entry.mtimeMs));
    modified.title = date(entry.mtimeMs);
    const menu = tool(t("Actions", "Opcje") + " · " + entry.name, "more", () => {
      const box = dialog(entry.name, !directory && details(entry),
        !directory && button(downloadLabel, () => download(entry), "choice", "down"),
        writable && button(t("Rename", "Zmień nazwę"), () => edit(entry), "choice"),
        writable && button(t("Move", "Przenieś"), () => edit(entry, true), "choice"),
        writable && button(removeLabel, () => { box.close(); remove(entry); }, "choice danger"),
        writable && button(t("Delete permanently…", "Usuń trwale…"), () => { box.close(); openPermanentDelete(entry); }, "choice danger"));
    });
    return el("div", "file-row", open, el("small", "", !directory && sizeLabel(entry.size)), modified,
      writable ? menu : !directory && tool(downloadLabel + " · " + entry.name, "down", () => download(entry)));
  }

  function render() {
    if (!listing) return;
    const query = filter.value.trim().toLocaleLowerCase();
    const files = listing.entries.filter(entry => entry.name.toLocaleLowerCase().includes(query));
    files.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      const delta = order === "name" ? 0 : a[order] - b[order];
      return direction * (delta || compareNames.compare(a.name, b.name));
    });
    function heading(key, label) {
      const active = order === key;
      return button(label + (active ? direction === 1 ? " ↑" : " ↓" : ""), () => {
        direction = active ? -direction : 1;
        order = key;
        render();
        table.querySelector(".file-sort .accent").focus({ preventScroll: true });
      }, active ? "accent" : "muted");
    }
    table.replaceChildren(el("div", "file-row file-sort", heading("name", t("Name", "Nazwa")),
      heading("size", t("Size", "Rozmiar")), heading("mtimeMs", t("Modified", "Zmieniono"))), ...files.map(row));
    if (!files.length) table.append(el("p", "muted", query ? t("No matches.", "Brak wyników.") :
      t("This folder is empty.", "Ten folder jest pusty.")));
  }
  filter.oninput = render;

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

  actions.append(tool(t("Deleted texts", "Usunięte teksty"), "history", openDeletedTexts));
  if (writable) {
    const pick = Object.assign(el("input"), { type: "file", multiple: true, hidden: true });
    pick.onchange = () => {
      void upload([...pick.files].map(file => ({ path: childPath(folder, file.webkitRelativePath || file.name), file })));
      pick.value = "";
    };
    function choose(directory) {
      pick.webkitdirectory = directory;
      pick.click();
    }
    actions.append(pick, button(t("Upload", "Prześlij"), () => choose(false), "secondary", "send"),
      tool(t("New", "Utwórz"), "add", () => dialog(t("New", "Utwórz"),
        button(t("Upload folder", "Prześlij folder"), () => {
          document.querySelector("dialog").close();
          choose(true);
        }, "choice", "send"),
        button(t("New folder", "Nowy folder"), () => edit(null, false, true), "choice", "folder"),
        button(t("New text file", "Nowy plik tekstowy"), () => edit(null), "choice", "file"))));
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
  }
  return () => load();
}

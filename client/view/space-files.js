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

  function remove(entry) {
    const directory = entry.kind === "directory";
    const history = t("You can restore this file from its text history.", "Plik możesz przywrócić z historii tekstu.");
    const bin = t("Recovery depends on your cloud provider’s recycle bin or a folder backup.",
      "Odzyskanie zależy od kosza w chmurze lub kopii zapasowej folderu.");
    confirm(removeLabel + " “" + entry.name + "”?", [
      el("p", "", directory && t("This deletes everything in the folder. ", "Usuniesz całą zawartość folderu. "), entry.canUndoDelete ? history : bin),
    ], removeLabel, async () => {
      const { path } = entry;
      const { undoRevisionId } = await request("spaceFilesRemove", {
        path, expectedKind: directory ? "folder" : "file", baseRevisionId: entry.revisionId, recursive: directory,
      });
      void refreshStorage();
      undoPath = undoRevisionId && path;
      const undo = undoRevisionId && button(t("Undo", "Cofnij"), async () => {
        await request("spaceFilesUndoRestore", { path, revisionId: undoRevisionId, baseRevisionId: null });
        void refreshStorage();
        undoPath = undefined;
        notice();
        await load();
      }, "accent");
      notice(t("Deleted ", "Usunięto ") + entry.name + ". " + (undo ? history : bin), ...(undo ? [undo] : []));
      await load();
    }, true);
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
      dialog(entry.name, !directory && details(entry),
        !directory && button(downloadLabel, () => download(entry), "choice", "down"),
        writable && button(t("Rename", "Zmień nazwę"), () => edit(entry), "choice"),
        writable && button(t("Move", "Przenieś"), () => edit(entry, true), "choice"),
        writable && button(removeLabel, () => remove(entry), "choice danger"));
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

// SPDX-License-Identifier: MPL-2.0
// Deleting, restoring and correcting the files kept from conversations. The home checks each change against the version
// that was on screen.
import { button, confirm, date, dialog, el, field, notice, report, request, t } from "./ui.js";
import { sizeLabel } from "./size-label.js";

export const delivered = file => file.kind === "saved" && file.item.fileRef?.delivery === "confirmed";
// Files of another Space or project have other readers, so they are never offered.
export const mergeTargets = (file, files) => files.filter(row => delivered(row) && row.spaceId === file.spaceId && row.key !== file.key);

const changed = t("This file changed in the meantime. Nothing was changed.", "Plik zmienił się w międzyczasie. Nic nie zmieniono.");
const restored = t("Restored to Files. Messages still don’t show it.", "Przywrócono do Plików. W wiadomościach nadal go nie widać.");
const undoLabel = t("Undo", "Cofnij");
const versionName = version => "v" + version;

// The same decision asked again after a lost answer keeps its ID, so it happens once.
export function corrections(ask) {
  const ids = new Map();
  return async (method, params) => {
    const key = JSON.stringify([method, params]);
    if (!ids.has(key)) ids.set(key, crypto.randomUUID());
    try {
      const answer = await ask(method, { operationId: ids.get(key), ...params });
      ids.delete(key);
      return answer;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) ids.delete(key);
      throw error;
    }
  };
}

// `reload` draws the list again. `show` opens a version by its document, `gone` closes what is no longer there.
export function fileVersions({ files, reload, show, gone }) {
  const correct = corrections(request);

  function remove(file) {
    const { id } = file.item, count = file.versions.length;
    confirm(t(`Delete “${file.name}”?`, `Usunąć „${file.name}”?`), [
      el("p", "", (count > 1 ? t(`The file goes to the trash with all its versions (${count}).`, `Plik trafi do kosza ze wszystkimi wersjami (${count}).`) :
        t("The file goes to the trash.", "Plik trafi do kosza.")) + " " +
        t("Messages it was sent in will no longer show it.", "Zniknie też z wiadomości, w których go wysłano.")),
      el("p", "muted", t("Copies in folders and versions saved separately stay.", "Kopie w folderach i osobno zapisane wersje zostaną.")),
    ], t("Delete", "Usuń"), async () => {
      try { await request("deleteFile", { id, revisionId: file.revisionId }); } catch (error) {
        if (error.status !== 409) throw error;
        await reload();
        return queueMicrotask(() => notice(t(`“${file.name}” has a newer version. Nothing was deleted.`, `„${file.name}” ma nowszą wersję. Nic nie usunięto.`)));
      }
      gone(file);
      await reload();
      notice(t(`Moved “${file.name}” to the trash.`, `Przeniesiono „${file.name}” do kosza.`), button(undoLabel, async () => {
        await request("restoreFile", { id });
        await reload();
        notice(restored);
      }, "accent"));
    }, true);
  }

  function trash(spaces) {
    const list = el("div", "stack trash-list", el("p", "muted", t("Loading…", "Wczytywanie…")));
    const box = dialog(t("Trash", "Kosz"), el("p", "muted", t("Files from conversations. They stay here until you delete them for good.",
      "Pliki z rozmów. Zostają tu, dopóki nie usuniesz ich na zawsze.")), list);
    async function draw() {
      const rows = await request("deletedFiles");
      if (!box.isConnected) return;
      list.replaceChildren(...rows.map(({ id, name, spaceId, deletedAt }) => el("div", "row wrap trash-row",
        el("div", "grow", el("strong", "", name), el("small", "", [spaces.get(spaceId), date(deletedAt)].filter(Boolean).join(" · "))),
        button(t("Restore", "Przywróć"), async () => {
          await request("restoreFile", { id });
          await reload();
          notice(restored);
          await draw();
        }, "accent"),
        button(t("Delete permanently…", "Usuń trwale…"), () => confirm(t(`Delete “${name}” permanently?`, `Usunąć trwale „${name}”?`), [
          el("p", "", t("All versions will be gone. This can’t be undone. Backups made earlier can still have them.",
            "Znikną wszystkie wersje i nie da się tego cofnąć. Mogą zostać we wcześniejszych kopiach zapasowych.")),
        ], t("Delete permanently", "Usuń trwale"), async () => {
          await request("purgeFile", { id });
          // An offer to undo the deletion can still be there.
          notice();
          queueMicrotask(() => trash(spaces));
        }, true), "danger"))));
      if (!rows.length) list.append(el("p", "muted", t("The trash is empty.", "Kosz jest pusty.")));
    }
    void draw().catch(error => { if (box.isConnected) { list.replaceChildren(); report(error); } });
  }

  // Every change ends here: the list and the reader follow the version, and one tap takes the change back.
  async function finish({ files: [file], correction }, message, revisionId = file.revisionId) {
    await reload();
    show(file.itemId, revisionId);
    if (!correction) return notice(t("This is already the current content.", "To już jest bieżąca treść."));
    notice(message, button(undoLabel, () => undo(correction.id), "accent"));
  }

  async function undo(id) {
    let answer;
    try { answer = await request("undoFileCorrection", { id }); } catch (error) {
      if (error.status !== 409) throw error;
      await reload();
      throw new Error(changed);
    }
    await reload();
    show(answer.files.at(-1).itemId);
    notice(t("Change undone.", "Cofnięto zmianę."));
  }

  function versions(file, viewed = file.revisionId) {
    const body = el("div", "stack", el("p", "muted", t("Loading…", "Wczytywanie…")));
    const box = dialog(t("Versions", "Wersje") + " · " + file.name, body);
    box.classList.add("versions-dialog");
    let open = viewed;
    async function draw() {
      const history = await request("fileHistory", { id: file.item.id, revisionId: viewed });
      if (!box.isConnected) return;
      const { itemId: id, currentRevisionId, versions, corrections: made } = history;
      // A refused change shows what is true now, with the reason under it.
      const change = async (method, params, message, revisionId) => {
        let answer;
        try { answer = await correct(method, params); } catch (error) {
          if (error.status !== 409) throw error;
          await reload();
          await draw();
          throw new Error(changed);
        }
        box.close();
        await finish(answer, message, revisionId);
      };
      const several = versions.length > 1;
      const base = { id, baseRevisionId: currentRevisionId };
      const row = version => {
        const { revisionId, name, createdAt, size, current } = version, label = versionName(version.version);
        const line = el("details", "version-row", el("summary", "", el("strong", "", label),
          el("span", "grow", el("span", "", name), el("small", "", date(createdAt) + " · " + sizeLabel(size))),
          current && el("small", "version-current", t("Current", "Bieżąca"))),
        el("div", "row wrap",
          button(t("Open", "Otwórz"), () => { box.close(); show(id, revisionId); }, "secondary"),
          !current && button(t("Make current", "Ustaw jako bieżącą"), () => change("chooseFileVersion", { ...base, revisionId },
            t(`${label} is current now.`, `Bieżąca jest teraz ${label}.`)), "secondary"),
          !current && button(t("Restore as a new version", "Przywróć jako nową wersję"), () => change("restoreFileVersion", { ...base, revisionId },
            t(`Restored ${label} as a new version.`, `Przywrócono ${label} jako nową wersję.`)), "secondary"),
          several && button(t("This is a separate file", "To osobny plik"), () => change("separateFile", { id, revisionId },
            t(`${label} is a separate file now.`, `${label} jest teraz osobnym plikiem.`)), "secondary")));
        line.name = "file-version";
        line.open = revisionId === open;
        line.addEventListener("toggle", () => { if (line.open) open = revisionId; });
        return line;
      };
      const last = made.find(({ canUndo }) => canUndo);
      const targets = mergeTargets({ ...file, key: "saved:" + id }, files());
      const kinds = { separate: t("a version was separated", "wydzielono wersję"), merge: t("files were combined", "połączono pliki"),
        choose: t("the current version was chosen", "wybrano bieżącą wersję"), restore: t("a version was restored", "przywrócono wersję"),
        copy: t("a version was added from a copy", "dodano wersję z kopii") };
      body.replaceChildren(el("div", "version-rows", ...versions.map(row)),
        el("p", "muted", t("Messages keep opening the version they were sent with.", "Wiadomości nadal otwierają wersję, z którą je wysłano.")),
        ...[last && el("div", "row wrap", el("small", "grow", t("Last change: ", "Ostatnia zmiana: ") + (kinds[last.kind] ?? "") + " · " + date(last.createdAt)),
          button(undoLabel, async () => { await undo(last.id); box.close(); }, "accent")),
        targets.length > 0 && button(t("This is a version of…", "To wersja innego pliku…"),
          () => chooseTarget({ ...file, revisionId: currentRevisionId, item: { ...file.item, id } }, versions.find(row => row.current), targets), "secondary")].filter(Boolean));
    }
    void draw().catch(error => { if (box.isConnected) { body.replaceChildren(); report(error); } });
  }

  function chooseTarget(file, current, targets) {
    const filter = field(t("Search files", "Szukaj w plikach")), list = el("div", "stack merge-targets");
    filter.type = "search";
    const draw = () => {
      const found = targets.filter(row => row.name.toLocaleLowerCase().includes(filter.value.trim().toLocaleLowerCase()));
      list.replaceChildren(...found.map(row => button(el("span", "stack", el("span", "", row.name), el("small", "", date(row.item.createdAt))),
        () => merge(file, current, row), "choice")), ...(found.length ? [] : [el("p", "muted", t("No matches.", "Brak wyników."))]));
    };
    filter.oninput = draw;
    draw();
    dialog(t("Which file is it a version of?", "Którego pliku to wersja?"), el("p", "muted", file.name), filter, list);
    filter.focus();
  }

  function merge(file, current, target) {
    const option = (revisionId, name, detail, checked) => el("label", "row", Object.assign(el("input"),
      { type: "radio", name: "current-version", value: revisionId, checked }), el("span", "", name, el("br"), el("small", "", detail)));
    const box = confirm(t("Combine these files?", "Połączyć te pliki?"), [
      el("p", "", t(`“${file.name}” becomes a version of “${target.name}”, with its whole history. You can undo it.`,
        `„${file.name}” stanie się wersją pliku „${target.name}”, razem z całą swoją historią. Możesz to cofnąć.`)),
      el("fieldset", "stack", el("legend", "", t("Current version", "Bieżąca wersja")),
        option(target.revisionId, target.name, date(target.item.createdAt), true),
        option(file.revisionId, file.name, date(current.createdAt), false)),
    ], t("Combine", "Połącz"), async () => {
      const currentRevisionId = box.querySelector("input:checked").value;
      let answer;
      try {
        answer = await correct("mergeFiles", { id: file.item.id, revisionId: file.revisionId, intoId: target.item.id, intoRevisionId: target.revisionId, currentRevisionId });
      } catch (error) {
        if (error.status !== 409) throw error;
        await reload();
        return queueMicrotask(() => notice(changed));
      }
      await finish(answer, t("Files combined.", "Połączono pliki."));
    });
  }

  return { remove, trash, versions, finish };
}

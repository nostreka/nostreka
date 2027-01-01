// SPDX-License-Identifier: MPL-2.0
// Where to put files: the folders of a Space, one level at a time.
import { button, dialog, el, field, report, request, t } from "./ui.js";
import { childPath } from "./space-path.js";

// `useless(path)` tells where nothing would change and `hidden(path)` which folders are no choice. Answers with a path, or nothing.
export function chooseFolder({ title, subject, note, label = t("Move here", "Przenieś tutaj"), root, start = "", useless = () => false, hidden = () => false }) {
  let folder = start, current = 0;
  const crumbs = el("nav", "row wrap file-path");
  crumbs.ariaLabel = t("Folder", "Folder");
  const list = el("div", "folder-choices");
  const create = el("div", "row folder-new");
  const accept = button(label, () => box.close("chosen"), "primary");
  const box = dialog(title, el("small", "", subject), note && el("p", "", note), crumbs, list, create,
    el("div", "row wrap end", button(t("Cancel", "Anuluj"), () => box.close()), accept));
  box.classList.add("folder-chooser");
  const alert = box.querySelector("[role=alert]");

  function offerNew() {
    create.replaceChildren(button(t("New folder", "Nowy folder"), () => {
      const name = field(t("Folder name", "Nazwa folderu"));
      name.className = "grow";
      const add = button(t("Create", "Utwórz"), async () => {
        const value = name.value.trim();
        if (!value || /[/\\]/.test(value)) throw new Error(t("Enter a name.", "Podaj nazwę."));
        const path = childPath(folder, value);
        await request("spaceFilesMkdir", { path });
        await browse(path);
      }, "secondary");
      name.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); add.click(); } };
      create.replaceChildren(name, add);
      name.focus();
    }, "accent", "add"));
  }

  async function browse(path) {
    const turn = ++current;
    folder = path;
    accept.disabled = true;
    alert.textContent = "";
    offerNew();
    let parent = "";
    crumbs.replaceChildren(...[["", root], ...(path ? path.split("/") : []).map(name => [parent = childPath(parent, name), name])].flatMap(([target, name], i) => {
      const step = button(name, () => browse(target), "accent");
      if (target === path) step.ariaCurrent = "location";
      return i ? ["/", step] : [step];
    }));
    list.replaceChildren(el("p", "muted", t("Loading…", "Wczytywanie…")));
    try {
      const { entries } = await request("spaceFilesList", { path });
      if (turn !== current) return;
      const folders = entries.filter(entry => entry.kind === "directory" && !hidden(entry.path));
      list.replaceChildren(...folders.map(entry => button(el("span", "truncate", entry.name), () => browse(entry.path), "folder-choice", "folder")));
      if (!folders.length) list.append(el("p", "muted", t("No folders here.", "Nie ma tu folderów.")));
      accept.disabled = useless(path);
      (list.querySelector("button") ?? (accept.disabled ? crumbs.querySelector("button") : accept)).focus();
    } catch (error) {
      if (turn !== current || !box.isConnected) return;
      list.replaceChildren(button(t("Retry", "Spróbuj ponownie"), () => browse(path), "secondary"));
      report(error);
    }
  }
  void browse(start);
  return new Promise(resolve => box.addEventListener("close", () => resolve(box.returnValue === "chosen" ? folder : undefined)));
}

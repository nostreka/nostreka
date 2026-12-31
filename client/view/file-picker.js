// SPDX-License-Identifier: MPL-2.0
// Choosing files for a message, with the same search as in Files.
import { savedKey, selection } from "./file-collection.js";
import { chosenFile, chosenLabel, draftOf, findFiles, foundFile, foundKey, gapText, reason, scopeSelect, unseenSpaces } from "./file-finder.js";
import { button, date, dialog, el, field, hostError, icon, request, t } from "./ui.js";

// `searches` is false for a home that keeps deliveries but cannot search them yet. Its list answers then.
export function chooseFiles({ spaceId, spaces, thread, everywhere, searches, add }) {
  const scopes = [{ kind: "here", name: t("This Space", "Ten Space") }, ...(thread ? [{ ...thread, kind: "thread", name: t("This conversation", "Ta rozmowa") }] : []),
    ...(everywhere ? [{ kind: "all", name: t("All Spaces", "Wszystkie Spaces") }] : []),
    ...spaces.filter(space => space.parentId === spaceId && !space.archived).map(({ id, name }) => ({ kind: "project", id, name }))];
  let scope = scopes[0], files = [], found, timer, lookups = 0, versions = new Map(), loading = true, failed;
  const names = new Map(spaces.map(({ id, name }) => [id, name]));
  const query = field(t("Search files", "Szukaj w plikach"));
  query.type = "search";
  query.className = "grow";
  const list = el("div", "file-list picker-list");
  const gaps = el("p", "warning file-gaps"), status = el("small", "picker-count");
  gaps.role = status.role = "status";
  const chosen = selection(() => drawCount());
  const accept = button("", () => {
    box.close();
    add(chosen.files().map(draftOf));
  }, "primary");
  function drawCount() {
    accept.textContent = chosen.size ? t("Add ", "Dodaj ") + chosen.size : t("Add", "Dodaj");
    accept.disabled = !chosen.size;
    status.textContent = chosen.files().map(chosenLabel).join(", ");
  }

  function row(file) {
    const picked = chosen.files().find(other => other.key === file.key);
    const { chosen: shown } = picked ?? chosenFile(file);
    const check = Object.assign(el("input"), { type: "checkbox", checked: !!picked });
    const facts = el("small", "", [file.project, file.path?.includes("/") && file.path.slice(0, file.path.lastIndexOf("/")), date(file.at),
      !picked && file.hit?.older && (shown.version ? t("Older version v" + shown.version, "Starsza wersja v" + shown.version) : t("Older version", "Starsza wersja"))].filter(Boolean).join(" · "));
    const why = query.value.trim() && reason(file.hit?.match);
    const line = el("div", "file-row", el("label", "row grow picker-file", check, icon("file"),
      el("span", "grow", el("span", "file-name", shown.name.split("/").at(-1)), facts, why && el("small", "file-why", why))));
    line.dataset.file = file.key;
    let revisionId = shown.revisionId;
    check.onchange = () => chosen.toggle(chosenFile(file, revisionId), check.checked);
    if (file.versions?.length > 1) {
      const version = el("select", "picker-version");
      version.ariaLabel = t("Version of ", "Wersja pliku ") + file.name;
      version.append(...file.versions.map(entry => {
        const option = new Option((entry.version ? "v" + entry.version : date(entry.createdAt)) + (entry.id === file.revisionId ? t(" (current)", " (aktualna)") : ""), entry.id);
        option.selected = entry.id === revisionId;
        return option;
      }));
      version.onchange = () => {
        revisionId = version.value;
        chosen.toggle(chosenFile(file, revisionId), true);
        check.checked = true;
      };
      line.append(version);
    }
    return line;
  }

  function draw() {
    const active = document.activeElement, held = list.contains(active) && active.closest("[data-file]")?.dataset.file;
    list.replaceChildren(...files.map(row));
    if (!files.length) list.append(el("p", "muted", loading ? t("Searching…", "Szukam…") : failed || found?.incomplete ?
      t("Nothing found in what could be searched.", "Nic nie znaleziono w tym, co udało się przeszukać.") : t("Nothing found.", "Nic nie znaleziono.")));
    else if (found?.nextOffset != null) list.append(button(t("Show more", "Pokaż więcej"), () => look(found.nextOffset), "space-more"));
    const text = failed ? hostError(failed.message) : found ? gapText(found, id => names.get(id)) : "";
    gaps.replaceChildren(...(text ? [text + " ", ...(failed || found.retry ? [button(t("Retry", "Spróbuj ponownie"), () => look(), "accent")] : [])] : []));
    if (held) [...list.children].find(node => node.dataset.file === held)?.querySelector(active.matches("select") ? "select" : "input")?.focus({ preventScroll: true });
  }

  async function look(offset = 0) {
    const current = ++lookups;
    failed = undefined;
    try {
      const result = searches ? await findFiles({ query: query.value.trim(), scope, offset }, { limit: 50, unseen: unseenSpaces(spaceId, spaces) }) : { items: [], nextOffset: null, gaps: [], missed: [] };
      const known = await saved;
      if (current !== lookups || !box.isConnected) return;
      const rows = searches ? result.items.filter(item => item.kind !== "folder").map(item => {
        const key = foundKey(item, spaceId), file = foundFile(item, { spaceId, project: item.spaceId === spaceId ? undefined : names.get(item.spaceId) });
        return { ...file, versions: known.get(key)?.versions ?? file.versions };
      }) : [...known.values()].filter(file => file.versions.some(version => version.name.toLowerCase().includes(query.value.trim().toLowerCase())));
      files = offset ? [...files, ...rows] : rows;
      found = result;
    } catch (error) {
      if (current !== lookups || !box.isConnected || error.name === "AbortError") return;
      failed = error;
    }
    loading = false;
    draw();
  }

  // Only the library knows the earlier versions of a delivered file.
  const saved = request("library").catch(() => []).then(items => versions = new Map(items.filter(item => item.fileRef?.delivery === "confirmed" &&
    (searches || item.spaceId === spaceId)).map(item => [savedKey(item.id), { key: savedKey(item.id), kind: "saved", collection: "delivery", spaceId: item.spaceId,
    name: item.title, revisionId: item.revisionId, at: Date.parse(item.createdAt), versions: item.versions, item }])));
  query.oninput = () => { clearTimeout(timer); timer = setTimeout(() => void look(), 250); };
  const box = dialog(t("Choose from Files", "Wybierz z Plików"),
    el("div", "row file-tools", query, searches && scopes.length > 1 && scopeSelect(scopes, scope, next => { scope = next; void look(); })),
    gaps, list, el("div", "row picker-end", el("span", "grow truncate", status), accept));
  box.classList.add("file-picker");
  box.addEventListener("close", () => { clearTimeout(timer); lookups++; });
  drawCount();
  draw();
  void look();
  query.focus();
}

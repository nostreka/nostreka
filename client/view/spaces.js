// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, flash, hostError, icon, locale, notice, openSpaceButton, report, request, requestMove, reset, t, tool } from "./ui.js";
import { place } from "./bridge.js";
import { storageTitle, storageView } from "./storage.js";
import { note, result } from "./content.js";
import { showMemory } from "./memory.js";
import { tetSettings, tetSettingsTitle } from "./tet-settings.js";
import { isWorkingMoveError, moveByPlan, moveChangedNote, moveChangesAccess, movedNote, moveMatter, moveReaders, sees, spaceLabel, workingMoveNote } from "./integration.js";

function names(spaces) {
  return spaces.map(s => s.name).join(", ");
}

// People choose from Spaces. A project shows inside the Space that holds it.
export const onlySpaces = spaces => spaces.filter(s => !s.parentId);

const others = (state, space) => onlySpaces(state.spaces).filter(s => s.id !== space.id);
const sources = (state, space) => others(state, space).filter(s => sees(space, s));

// Which other Spaces the switches reach now, both ways, folded under a line that sums it up. An edited form shows its
// unsaved choice through show().
function accessDetails(state, space) {
  const summary = el("summary"), from = el("p"), to = el("p");
  const details = el("details", "muted space-access", summary, from, to);
  details.show = space => {
    const used = sources(state, space), users = others(state, space).filter(s => sees(s, space));
    const all = others(state, space).length;
    summary.replaceChildren((!used.length ? t("Sees only itself", "Widzi tylko siebie") :
      used.length === all ? t("Sees all other Spaces", "Widzi wszystkie inne Spaces") :
      t("Sees ", "Widzi ") + used.length + (used.length === 1 ? " Space" : " Spaces")) + " · " +
      (!users.length ? t("Hidden", "Niewidoczny") :
      users.length === all ? t("Visible to all", "Widoczny dla wszystkich") :
      t("Visible to ", "Widoczny dla ") + users.length));
    from.replaceChildren(!space.seesOthers && !used.length ?
      t("Agents here use only this Space, even after you add others.", "Agenci stąd korzystają tylko z tego Space, także gdy dodasz nowe.") :
      (used.length ? t("Agents here can search, read context and change files in: ", "Agenci stąd mogą przeszukiwać, czytać kontekst i zmieniać pliki w: ") + names(used) + "." :
        t("Agents here can’t use any other Space yet.", "Agenci stąd nie mogą jeszcze korzystać z innych Spaces.")) +
      (space.seesOthers ? t(" This includes visible Spaces you add later.", " Dotyczy to też widocznych Spaces dodanych później.") : ""));
    to.replaceChildren(!space.visibleToOthers && !users.length ?
      t("Agents in other Spaces can’t search this one, read its context or change its files. This includes Spaces you add later.",
        "Agenci z innych Spaces nie mogą przeszukiwać tego Space, czytać jego kontekstu ani zmieniać w nim plików. Dotyczy to też Spaces dodanych później.") :
      (users.length ? t("Agents from these Spaces can search this one, read its context and change its files: ", "Agenci z tych Spaces mogą przeszukiwać ten Space, czytać jego kontekst i zmieniać w nim pliki: ") + names(users) + "." :
        t("No other Space uses this one yet.", "Żaden inny Space jeszcze z niego nie korzysta.")) +
      (space.visibleToOthers ? t(" This includes Spaces you add later.", " Dotyczy to też Spaces dodanych później.") : ""));
  };
  details.show(space);
  return details;
}

function archive(space) {
  const { id, name, parentId } = space;
  return confirm(t("Archive ", "Zarchiwizować ") + name + "?", [el("p", "", parentId ?
    t("This folds the project away. Its tasks, files and links stay in place.", "Projekt zniknie z głównej listy. Zadania, pliki i linki pozostaną bez zmian.") :
    t("This hides the Space from everyday choices. Its contents and access settings stay in place.", "Space zniknie z listy wyboru. Zawartość i ustawienia dostępu pozostaną bez zmian."))],
  t("Archive", "Archiwizuj"), () => request("editSpace", { id, archived: true }));
}

function restore({ id }, done) {
  return button(t("Restore", "Przywróć"), async () => {
    await request("editSpace", { id, archived: false });
    done?.();
  });
}

// Spaces that can hold this project. An older project is still a Space of its own.
function holderChoice(state, { parentId }) {
  const space = el("select");
  if (!parentId) space.append(new Option(t("A Space of its own", "Osobny Space"), ""));
  for (const s of onlySpaces(state.spaces).sort((a, b) => !!a.archived - !!b.archived)) {
    if (s.id === parentId || !s.kataProject) space.append(new Option(spaceLabel(s, t), s.id));
  }
  space.value = parentId ?? "";
  return space;
}

// Shows who else could read a project and which threads and files stay behind, before it moves. Nothing when the person stops.
async function reviewProjectMove(state, id, parentId) {
  if (state.projectsVersion !== 1) return {};
  const { readers, detachedThreads, detachedFiles, preview } = await request("previewProjectMove", { id, parentId });
  if (!readers.length && !detachedThreads && !detachedFiles) return { preview };
  const agreed = await new Promise(resolve => {
    confirm(t("Move project to another Space?", "Przenieść projekt do innego Space?"), [
      readers.length > 0 && el("p", "warning", t("New access: ", "Nowy dostęp: ") + readers.join(", ")),
      detachedThreads > 0 && el("p", "muted", t("Threads that stay in the current Space, outside the project: ",
        "Wątki, które zostaną w obecnym Space, już poza projektem: ") + detachedThreads),
      detachedFiles > 0 && el("p", "muted", t("Files that stay in the current Space, outside the project: ",
        "Pliki, które zostaną w obecnym Space, już poza projektem: ") + detachedFiles),
    ].filter(Boolean), t("Move project", "Przenieś projekt"), () => resolve(true)).addEventListener("close", () => resolve(false), { once: true });
  });
  return agreed && { preview };
}

// The Space holding a project decides about access, so the form of a project has no switches.
function editProject(state, project) {
  const { id, name, parentId } = project;
  const holder = state.spaces.find(s => s.id === parentId);
  const description = field(t("Description (optional)", "Opis (opcjonalnie)"), true, project.description);
  description.maxLength = 500;
  const space = holderChoice(state, project);
  const box = confirm(name, [el("label", "stack", "Space", space), description,
    !holder?.archived && el("div", "row", project.archived ? restore(project, () => box.close()) : button(t("Archive…", "Archiwizuj…"), () => archive(project)))],
  t("Save changes", "Zapisz zmiany"), async () => {
    const moved = space.value !== parentId, reviewed = moved ? await reviewProjectMove(state, id, space.value) : {};
    if (reviewed) await request("editSpace", { id, description: description.value.trim(), ...(moved && { parentId: space.value }), ...reviewed });
  });
}

// The projects of a Space, each a link to its tasks and files. Those without an open task that an agent took up,
// or waiting for the person, are folded away with the archived ones.
export function projectList(state, space, manage, disclosures) {
  const projects = state.spaces.filter(s => s.parentId === space.id).sort((a, b) => a.name.localeCompare(b.name));
  const active = new Set(state.activeProjects);
  function line(project) {
    const open = button(project.name, () => request("openSpace", { spaceId: project.id }), "accent");
    open.title = t("Tasks and files", "Zadania i pliki");
    const edit = manage && button(t("Edit", "Edytuj"), () => editProject(state, project));
    if (edit) edit.ariaLabel = t("Edit ", "Edytuj ") + project.name;
    return el("div", "project-line row", open, el("small", "truncate grow",
      [project.archived && !space.archived && t("Archived", "W archiwum"), project.description].filter(Boolean).join(" · ")), edit);
  }
  const shown = projects.filter(p => (space.archived || !p.archived) && active.has(p.id));
  const quiet = projects.filter(p => !shown.includes(p)).sort((a, b) => a.archived - b.archived);
  const fold = quiet.length > 0 && el("details", "", el("summary", "", (!quiet.some(p => p.archived && !space.archived) ?
    t("Quiet projects", "Nieaktywne projekty") : t("Quiet and archived projects", "Projekty nieaktywne i w archiwum")) + ` (${quiet.length})`),
  ...quiet.map(line));
  if (fold) disclosures?.set("projects:" + space.id, fold);
  return projects.length > 0 && el("div", "space-projects", ...shown.map(line), fold);
}

function deleteSpaceFlow(space) {
  function blockerSummary(blockers) {
    const parts = [];
    if (blockers.projects) parts.push(t("Projects: ", "Projekty: ") + blockers.projects);
    if (blockers.threads) parts.push(t("Threads: ", "Wątki: ") + blockers.threads);
    if (blockers.files) parts.push(t("Files: ", "Pliki: ") + blockers.files);
    if (blockers.saved) parts.push(t("Saved: ", "Zapisane: ") + blockers.saved);
    return parts.join(" · ");
  }
  function deletedNotice(result) {
    const host = result?.computer?.name;
    const folder = result?.folder;
    const place = host && folder ? `${host} · ${folder}` : (folder || host || "");
    notice(place
      ? t(`Deleted the Space “${space.name}”. Its folder is still on disk: ${place}`,
          `Usunięto Space „${space.name}”. Folder na dysku został: ${place}`)
      : t(`Deleted the Space “${space.name}”. Its folder is still on disk.`,
          `Usunięto Space „${space.name}”. Folder na dysku został.`));
  }
  async function handlePreview(preview) {
    if (!preview.available) {
      const host = preview.computer?.name || t("The storage computer", "Komputer z plikami");
      dialog(t(`Delete the Space “${space.name}”?`, `Usunąć Space „${space.name}”?`),
        el("p", "warning", t(`${host} is offline, so we can’t check whether the Space is empty.`,
          `${host} jest offline. Nie można sprawdzić, czy Space jest pusty.`)));
      return;
    }
    const total = preview.blockers.projects + preview.blockers.threads + preview.blockers.files + preview.blockers.saved;
    if (preview.personal || preview.isProject || total > 0) {
      const box = dialog(t(`Delete the Space “${space.name}”?`, `Usunąć Space „${space.name}”?`),
        el("p", "", t("This Space can’t be deleted because it isn’t empty.",
          "Tego Space nie można usunąć, bo nie jest pusty.")),
        total > 0 && el("p", "muted", blockerSummary(preview.blockers)),
        !space.archived && !preview.personal && button(t("Archive", "Archiwizuj"), () => {
          box.close();
          archive(space);
        }));
      return;
    }
    if (!preview.versions) {
      const result = await request("deleteSpace", { id: space.id, versions: 0 });
      if (result?.outcome === "changed" && result.preview) return handlePreview(result.preview);
      deletedNotice(result);
      return;
    }
    confirm(t(`Delete the Space “${space.name}”?`, `Usunąć Space „${space.name}”?`), [
      el("p", "", t(`Saved file versions that will be lost: ${preview.versions}. The folder on disk stays.`,
        `Przepadną zachowane wersje plików: ${preview.versions}. Folder na dysku zostanie.`)),
    ], t("Delete Space", "Usuń Space"), async () => {
      const result = await request("deleteSpace", { id: space.id, versions: preview.versions });
      if (result?.outcome === "changed" && result.preview) {
        queueMicrotask(() => void handlePreview(result.preview));
        return;
      }
      deletedNotice(result);
    }, true);
  }
  void request("spaceDeletePreview", { id: space.id }).then(handlePreview, error => {
    if (error?.status === 400 || error?.status === 404) {
      notice(t("Update Nostreka on your home computer to delete Spaces safely.",
        "Zaktualizuj Nostrekę na komputerze domowym, żeby bezpiecznie usuwać Spaces."));
    } else report(error);
  });
}

function edit(state, space, afterCreate) {
  const name = field(t("Space name", "Nazwa Space"), false, space?.name);
  name.readOnly = !!space?.kataProject;
  const description = field(t("Description (optional)", "Opis (opcjonalnie)"), true, space?.description);
  description.maxLength = 500;
  const fields = [name, description];
  const holder = space?.kataProject && holderChoice(state, space);
  if (holder) fields.push(el("label", "stack", "Space", holder));
  function toggle(id, label, detail, checked) {
    const input = Object.assign(el("input"), { type: "checkbox", role: "switch", checked, ariaLabel: label });
    const hint = Object.assign(el("small", "", detail), { id });
    input.setAttribute("aria-describedby", id);
    fields.push(el("label", "row", el("span", "grow", label, hint), input));
    return input;
  }
  const seesOthers = toggle("sees-others-hint", t("Sees other Spaces", "Widzi inne Spaces"),
    t("Agents here can search other visible Spaces, read their context and change their files. This includes Spaces you add later.",
      "Agenci stąd mogą przeszukiwać inne widoczne Spaces, czytać ich kontekst i zmieniać w nich pliki. Dotyczy to też Spaces dodanych później."),
    space?.seesOthers ?? true);
  const visibleToOthers = toggle("visible-to-others-hint", t("Visible to other Spaces", "Widoczny dla innych Spaces"),
    t("Agents in other Spaces can search this one, read its context and change its files. This includes Spaces you add later.",
      "Agenci z innych Spaces mogą przeszukiwać ten Space, czytać jego kontekst i zmieniać w nim pliki. Dotyczy to też Spaces dodanych później."),
    space?.visibleToOthers ?? true);
  const switches = () => ({ seesOthers: seesOthers.checked, visibleToOthers: visibleToOthers.checked });
  const chosen = () => ({ ...space, ...switches(), ...(holder?.value && { parentId: holder.value }) });
  const access = accessDetails(state, chosen());
  fields.push(access);
  seesOthers.onchange = visibleToOthers.onchange = () => access.show(chosen());
  // A project moved into a Space follows its switches. Its own choice comes back when it stays a Space of its own.
  let own;
  if (holder) holder.onchange = () => {
    if (!seesOthers.disabled) own = switches();
    const shown = state.spaces.find(s => s.id === holder.value) ?? own;
    seesOthers.checked = shown.seesOthers;
    visibleToOthers.checked = shown.visibleToOthers;
    seesOthers.disabled = visibleToOthers.disabled = !!holder.value;
    access.show(chosen());
  };
  const box = confirm(space ? t("Edit Space", "Edytuj Space") : t("Create a Space", "Utwórz Space"), fields, space ? t("Save changes", "Zapisz zmiany") : t("Create", "Utwórz"), async () => {
    const params = { name: name.value.trim(), description: description.value.trim(), ...switches() };
    if (!params.name) throw new Error(t("Enter a Space name.", "Podaj nazwę Space."));
    // A project in a Space follows its switches and refuses its own.
    if (holder?.value) {
      const reviewed = holder.value === space.parentId ? {} : await reviewProjectMove(state, space.id, holder.value);
      if (reviewed) await request("editSpace", { id: space.id, description: params.description, parentId: holder.value, ...reviewed });
    } else if (space) await request("editSpace", { id: space.id, ...params });
    else {
      const created = await (afterCreate ? requestMove : request)("createSpace", params);
      if (afterCreate) await afterCreate(created);
    }
  });
  if (space && space.id !== "personal" && !space.kataProject) {
    box.querySelector(".row.end")?.prepend(button(t("Delete Space", "Usuń Space"), () => {
      box.close();
      deleteSpaceFlow(space);
    }, "danger"));
  }
}

export function newProjectDialog(state, spaceId, onCreated) {
  const space = (state.spaceMove ?? state).spaces.find(s => s.id === spaceId);
  const name = field(t("Project name", "Nazwa projektu"), false, "");
  const hint = el("small", "muted", t(
    "A project keeps conversations, files and decisions about one subject together. Files here are available to agents who have access to this Space.",
    "Projekt zbiera razem rozmowy, pliki i ustalenia na jeden temat. Pliki tutaj są dostępne dla agentów mających dostęp do tego Space.",
  ));
  confirm(t("New project", "Nowy projekt") + (space ? ` · ${spaceLabel(space, t)}` : ""), [name, hint], t("Create", "Utwórz"), async () => {
    const trimmed = name.value.trim();
    if (!trimmed) throw new Error(t("Enter a project name.", "Podaj nazwę projektu."));
    const created = await request("createProject", { name: trimmed, parentId: spaceId });
    if (onCreated) await onCreated(created);
  });
}

export function threadProject(state) {
  const { spaceId, spaces, projectsVersion, spaceProjectId } = state.spaceMove ?? state;
  return projectsVersion === 1 && spaceProjectId ? spaces.find(s => s.id === spaceProjectId && s.parentId === spaceId) : undefined;
}

export function chooseThreadProject(state) {
  const space = currentSpace(state);
  if (!space) return;
  const { spaces } = state.spaceMove ?? state;
  const projects = spaces.filter(s => s.parentId === space.id && !s.archived)
    .sort((a, b) => a.name.localeCompare(b.name));
  const currentId = threadProject(state)?.id ?? null;
  const choices = el("div", "choices");
  const box = dialog(currentId ? t("Change project", "Zmień projekt") : t("Continue as a project", "Kontynuuj jako projekt"),
    el("p", "muted", t(
      "Choose an existing project in this Space or create a new one. Your conversation stays in this Space and no files are copied.",
      "Wybierz istniejący projekt w tym Space lub utwórz nowy. Rozmowa zostaje w tym Space i żadne pliki nie są kopiowane.",
    )),
    choices);
  for (const project of projects) {
    const row = button(project.name + (project.id === currentId ? t(" · Current", " · Obecny") : ""), async () => {
      if (project.id !== currentId) await request("setThreadProject", { projectId: project.id });
      box.close();
    }, "choice", "folder");
    if (project.id === currentId) row.disabled = true;
    choices.append(row);
  }
  choices.append(button(t("New project…", "Nowy projekt…"), () => {
    box.close();
    newProjectDialog(state, space.id, async created => {
      await request("setThreadProject", { projectId: created.id });
    });
  }, "choice", "add"));
  if (currentId) {
    choices.append(button(t("Remove from project", "Odepnij projekt"), async () => {
      await request("setThreadProject", { projectId: null });
      box.close();
    }, "choice"));
  }
}

export function currentSpace(state) {
  const source = state.spaceMove ?? state;
  return source.spaces.find(s => s.id === source.spaceId);
}

const archivedTitle = count => t("Archived Spaces", "Zarchiwizowane Spaces") + ` (${count})`;
const archivedFold = list => el("details", "archived-spaces", el("summary", "", archivedTitle(list.childElementCount)), list);

// A project carries the name of its Space, because two Spaces can hold files of one name.
function spacePath(spaces, id) {
  const space = spaces.find(s => s.id === id), holder = space?.parentId && spaces.find(s => s.id === space.parentId);
  return (holder ? holder.name + " › " : "") + (space ? spaceLabel(space, t) : "");
}

const itemGone = t("This item is no longer there. The list is up to date now.", "Tej rzeczy już tam nie ma. Lista jest już aktualna.");

// What the move to this Space changes, under its name. Longer lists say how many and give the names on demand.
function reachLines(plan, name) {
  const readers = moveReaders(plan, name), { unavailable = [] } = plan;
  const line = (label, count, list) => ({ warning: true, text: list.length > 2 ? count + list.length : label + list.join(", "),
    ...(list.length > 2 && { names: label + list.join(", ") }) });
  const matter = moveMatter(plan, t);
  return [
    readers.length ? line(t("New access: ", "Nowy dostęp: "), t("Other Spaces with new access: ", "Inne Spaces z nowym dostępem: "), readers) :
      { text: t("No other Space gains access", "Żaden inny Space nie zyska dostępu") },
    unavailable.length && line(t("The thread loses access to: ", "Wątek straci dostęp do: "),
      t("Saved items the thread loses access to: ", "Zapisane rzeczy, do których wątek straci dostęp: "), unavailable),
    plan.clearsProject && { text: t("Detaches project: ", "Odepnie projekt: ") + plan.clearsProject },
    matter && { text: matter, warning: !plan.matter.continues },
  ].filter(Boolean);
}

// Moves a thread, or a saved item, to the Space the person picks. Every row shows its consequences first, so the pick is
// the whole decision. `at` puts the focus on one Space. With `first`, the preview of that Space for a person who has just
// created it for this, the move goes on by itself unless there is something to see. Archived Spaces wait in a fold, and
// their consequences are read once it opens.
function chooseDestination(state, item, onMoved, at, first) {
  const source = item ? state : (state.spaceMove ?? state);
  const from = item ? item.spaceId : source.spaceId;
  const target = item ? { id: item.id, from } : {};
  const opened = item && state.spaces.find(s => s.id === state.spaceId);
  const spaces = [...new Set([opened, ...onlySpaces(source.spaces)])].filter(Boolean);
  const rows = [], choices = el("div", "choices"), archived = el("div", "choices");
  let picked = false;

  const show = (row, lines) => {
    const names = lines.filter(line => line.names);
    row.reach.replaceChildren(...lines.map(line => el("small", line.warning ? "warning" : "", line.text)));
    row.more.replaceChildren(...(names.length ? [el("details", "muted", el("summary", "", t("Show names", "Pokaż nazwy")),
      ...names.map(line => el("p", "", line.names)))] : []));
  };
  const enable = row => { row.choice.disabled = picked || !row.ready; };
  const preview = row => requestMove("previewMove", { ...target, spaceId: row.space.id });
  async function look(row, asked) {
    row.looked = true;
    row.plan = undefined;
    row.ready = false;
    enable(row);
    show(row, [{ text: t("Checking access…", "Sprawdzam dostęp…") }]);
    try {
      row.plan = await (asked ?? preview(row));
      show(row, reachLines(row.plan, row.space.name));
    } catch (error) {
      if (error.name === "AbortError") throw error;
      // An older home previews only a thread at rest. Picking the Space waits for that.
      if (isWorkingMoveError(error)) show(row, [{ text: workingMoveNote(t) }]);
      else {
        show(row, [{ text: hostError(error.message), warning: true }]);
        row.more.replaceChildren(button(t("Try again", "Spróbuj ponownie"), () => look(row), "accent"));
        return;
      }
    }
    row.ready = true;
    enable(row);
  }
  const say = message => { box.querySelector("[role=alert]").textContent = message; };
  async function move(row) {
    for (;;) {
      try {
        if (!row.plan) {
          row.plan = await preview(row);
          show(row, reachLines(row.plan, row.space.name));
          // These consequences were not on the row when the person picked it.
          if (moveChangesAccess(row.plan, row.space.name)) return say(moveChangedNote(t));
        }
        const { moved, changed } = await moveByPlan(row.plan, () => preview(row), preview =>
          requestMove(item ? "moveSaved" : "move", { ...target, spaceId: row.space.id, preview }));
        if (moved) {
          box.close();
          return movedNotice(state, item, onMoved, { from, to: row.space, plan: row.plan, undo: moved.undo });
        }
        row.plan = changed;
        show(row, reachLines(changed, row.space.name));
        return say(moveChangedNote(t));
      } catch (error) {
        if (item && error.status === 404) {
          box.close();
          onMoved();
          return notice(itemGone);
        }
        if (!isWorkingMoveError(error)) throw error;
        if (wait.hidden) {
          wait.hidden = false;
          wait.querySelector("button").focus();
        }
        await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]);
        if (!box.open) return;
      }
    }
  }
  async function pick(row) {
    picked = true;
    say("");
    rows.forEach(enable);
    row.choice.ariaPressed = "true";
    try {
      await move(row);
    } finally {
      picked = false;
      wait.hidden = true;
      row.choice.ariaPressed = null;
      rows.forEach(enable);
      if (box.open) row.choice.focus();
    }
  }

  for (const space of spaces) {
    const reach = el("span", "stack move-reach");
    // The Space whose files are on screen stays at the top, wherever it is filed.
    const row = { space, reach, more: el("div", "move-names"), filed: space.archived && space !== opened };
    row.choice = button(el("span", "grow", row.filed ? space.name : spacePath(source.spaces, space.id), reach), () => pick(row), "choice", "spaces");
    (row.filed ? archived : choices).append(el("div", "", row.choice, row.more));
    if (space.id === from) {
      row.choice.disabled = true;
      show(row, [{ text: t("Already here", "Jest tutaj") }]);
    } else {
      rows.push(row);
      enable(row);
    }
  }
  if (state.libraryAvailable) choices.append(button(t("Create a Space", "Utwórz Space"), () => edit(state, null, async created => {
    const spaces = [...source.spaces.filter(s => s.id !== created.id), created];
    const next = { ...state, spaces, ...(state.spaceMove && { spaceMove: { ...state.spaceMove, spaces } }) };
    await chooseDestination(next, item, onMoved, created.id, requestMove("previewMove", { ...target, spaceId: created.id }));
  }), "choice", "add"));
  const fold = archived.childElementCount > 0 && archivedFold(archived);
  if (fold) {
    choices.append(fold);
    fold.ontoggle = () => { if (fold.open) for (const row of rows) if (!row.looked) look(row).catch(() => {}); };
  }

  const wait = el("div", "stack move-wait", el("p", "", t("This moves when the thread finishes its work. Keep this window open.",
    "Przeniosę, gdy wątek skończy pracę. Zostaw to okno otwarte.")), el("div", "row end wrap",
    button(t("Cancel", "Anuluj"), () => box.close()),
    button(t("Stop it now", "Zatrzymaj teraz"), () => requestMove("stop", { targetRunId: state.steerRunId }), "secondary", "stop")));
  wait.role = "status";
  wait.hidden = true;
  const box = dialog(t("Move to…", "Przenieś do…"), el("p", "muted", item ?
    t(`“${item.title}” moves with all its saved versions.`, `„${item.title}” przejdzie ze wszystkimi zapisanymi wersjami.`) :
    t("The whole thread moves with its history, quotes and attachments. Saved items stay in their Spaces.",
      "Cały wątek przejdzie z historią, cytatami i załącznikami. Zapisane rzeczy zostaną w swoich Spaces.")), choices, wait);
  box.classList.add("move");
  const closed = new Promise(resolve => box.addEventListener("close", resolve, { once: true }));
  let going;
  for (const row of rows) {
    const chosen = row.space.id === at;
    if (row.filed && !chosen) continue;
    if (row.filed) fold.open = true;
    const looked = look(row, chosen ? first : undefined).then(() => {
      if (!chosen || picked) return;
      if (first && row.plan && !moveChangesAccess(row.plan, row.space.name)) return pick(row);
      row.choice.focus();
    });
    if (chosen && first) going = looked;
    else looked.catch(() => {});
  }
  return going;
}

function movedNotice(state, item, onMoved, { from, to, plan, undo }) {
  onMoved?.();
  notice(movedNote(spaceLabel(to, t), plan, t), button(t("Undo", "Cofnij"), async () => {
    const back = { ...(item && { id: item.id, from: to.id }), spaceId: from };
    try {
      const preview = undo ?? (await requestMove("previewMove", back)).preview;
      await requestMove(item ? "moveSaved" : "move", { ...back, preview });
    } catch (error) {
      if (error.status !== 409) throw error;
      // Access changed since, or the thread works again. The chooser shows the way back as it is now, and can wait.
      const now = item ? state : { ...state, spaceId: to.id, ...(state.spaceMove && { spaceMove: { ...state.spaceMove, spaceId: to.id } }) };
      return void chooseDestination(now, item && { ...item, spaceId: to.id }, onMoved, from);
    }
    flash(t("Move undone", "Cofnięto przeniesienie"));
    onMoved?.();
  }));
}

export function chooseSpace(state, item, onMoved) {
  if (item || (state.mode === "thread" && state.threadId)) return void chooseDestination(state, item, onMoved);
  const source = state.spaceMove ?? state;
  const destination = async space => {
    await request("switchSpace", { spaceId: space.id, section: state.section });
    box.close();
  };
  const choices = el("div", "choices"), archived = el("div", "choices");
  for (const space of onlySpaces(source.spaces)) {
    const choice = button(space.name, () => destination(space), "choice grow", "spaces");
    choice.disabled = space.id === source.spaceId;
    (space.archived ? archived : choices).append(el("div", "row", choice, openSpaceButton(space, async () => {
      await request("openSpace", { spaceId: space.id });
      box.close();
    })));
  }
  if (state.libraryAvailable || state.spaceMove) choices.append(button(t("Create a Space", "Utwórz Space"), () => edit({ ...state, spaces: source.spaces }, null, destination), "choice", "add"));
  if (archived.childElementCount) choices.append(archivedFold(archived));
  const box = dialog(t("Choose Space", "Wybierz Space"), choices);
}

function settings(state, disclosures) {
  const list = el("section", "", el("div", "row", el("h2", "grow", t("Manage Spaces", "Zarządzaj Spaces")),
    button(t("Create a Space", "Utwórz Space"), () => edit(state), "primary", "add")));
  const archived = el("details", "archived-spaces");
  const spaces = onlySpaces(state.spaces);
  for (const space of spaces) {
    const actions = el("div", "row wrap",
      openSpaceButton(space, () => request("openSpace", { spaceId: space.id })),
      button(t("Edit", "Edytuj"), () => edit(state, space)));
    if (space.id !== "personal") {
      const id = space.id;
      if (space.archived) {
        actions.append(restore(space));
        if (!space.kataProject) actions.append(button(t("Delete", "Usuń"), () => deleteSpaceFlow(space), "danger"));
      } else {
        actions.append(button(t("Archive", "Archiwizuj"), () => archive(space)));
      }
    }
    const location = el("small");
    location.dataset.spaceLocation = space.id;
    const details = accessDetails(state, space);
    disclosures.set(space.id, details);
    (space.archived ? archived : list).append(el("section", "item space-row",
      el("div", "row wrap", el("div", "grow",
        el("h3", "", button(space.name, () => request("openSpace", { spaceId: space.id }), "accent")),
        space.description ? el("p", "truncate", space.description) : null, location), actions),
      details, projectList(state, space, true, disclosures)));
  }
  if (archived.childElementCount) {
    archived.prepend(el("summary", "", archivedTitle(archived.childElementCount)));
    disclosures.set(null, archived);
    list.append(archived);
  }
  return list;
}

export function notifications(state) {
  return (state.notifications || []).filter(n => !n.readAt).map(n => el("section", "notification",
    el("div", "row", icon("watch"), el("strong", "grow", t("Release ", "Wydanie ") + n.release.version),
      tool(t("Mark as read", "Oznacz jako przeczytane"), "close", () => request("readNotification", { id: n.id }))),
    el("p", "", n.agreement),
    el("div", "row wrap", button(t("Original message", "Oryginalna wiadomość"), () => request("openRef", { ref: n.ref }), "accent"),
      /^https?:\/\//i.test(n.release.url) && URL.canParse(n.release.url) &&
        button(t("Release notes", "Informacje o wydaniu"), () => request("openLink", { url: n.release.url }), "", "open"))));
}

const weekdays = t(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], ["Pon", "Wt", "Śr", "Czw", "Pt", "Sob", "Niedz"]);

function editReminder({ title, task, onlyNews, repeat, at, duringQuietHours }, change) {
  const message = field(task ? t("Name", "Nazwa") : t("Reminder", "Przypomnienie"), !task, title);
  const time = field(t("Time", "Godzina"));
  const work = task && field(t("What to do", "Co zrobić"), true, task);
  if (work) work.rows = 12;
  const fields = [message, ...(work ? [work] : []), time];
  let schedule;
  if (repeat) {
    time.type = "time";
    time.value = repeat.time;
    const zone = field(t("Time zone", "Strefa czasowa"), false, repeat.timeZone);
    const days = weekdays.map((name, i) => {
      const day = el("input");
      day.type = "checkbox";
      day.checked = repeat.days.includes(i + 1);
      return day;
    });
    fields.push(el("div", "row wrap", ...days.map((day, i) => el("label", "row", day, weekdays[i]))), zone);
    schedule = () => {
      const timeZone = zone.value.trim();
      try { new Intl.DateTimeFormat("en", { timeZone }); }
      catch {
        zone.focus();
        throw new Error(t("Enter a valid time zone, e.g. Europe/Warsaw.", "Podaj poprawną strefę czasową, np. Europe/Warsaw."));
      }
      const selected = days.flatMap((day, i) => day.checked ? [i + 1] : []);
      if (!selected.length) throw new Error(t("Choose a weekday.", "Wybierz dzień tygodnia."));
      return { repeat: { time: time.value, timeZone, days: selected } };
    };
  } else {
    time.type = "datetime-local";
    const local = date => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const original = local(new Date(at));
    time.value = original;
    schedule = () => {
      if (time.value === original) return { at };
      const date = new Date(time.value);
      if (local(date) !== time.value) {
        time.focus();
        throw new Error(t("This local time does not exist.", "Ta godzina nie istnieje w lokalnej strefie czasowej."));
      }
      return { at: date.toISOString() };
    };
  }
  const exception = el("input");
  exception.type = "checkbox";
  exception.checked = !!duringQuietHours;
  const news = el("input");
  news.type = "checkbox";
  news.checked = !!onlyNews;
  if (task) fields.push(el("label", "row", news, t("Only tell me when there is something new", "Pisz tylko, gdy jest coś nowego")));
  fields.push(el("label", "row", exception, task ? t("Notify my phone during quiet hours", "Powiadamiaj telefon w godzinach ciszy")
    : t("Allow this reminder during quiet hours", "Zezwól na to przypomnienie w godzinach ciszy")));
  const box = confirm(task ? t("Edit task", "Edytuj zadanie") : t("Edit reminder", "Edytuj przypomnienie"), fields, t("Save", "Zapisz"), async () => {
    if (!message.value.trim() || !time.value || (work && !work.value.trim()))
      throw new Error(t("Enter a message and schedule.", "Podaj treść i termin."));
    await change("edit", { title: message.value.trim(), ...schedule(), duringQuietHours: exception.checked,
      ...(work && { task: work.value.trim(), onlyNews: news.checked }) });
  });
  fields.at(-1).after(box.querySelector("[role=alert]"));
}

const noWatches = () => el("p", "muted", t("Ask Tet to remind you, do something regularly or keep an eye on something.",
  "Poproś Teta o przypomnienie, o coś, co ma robić regularnie, albo żeby czegoś pilnował."));

function reminderRows(rows) {
  return rows.map(row => {
    const { id, title, task, onlyNews, repeat, status, risk } = row;
    const pause = status === "active";
    const schedule = repeat ? (repeat.days.length === 7 ? t("Every day", "Codziennie") : weekdays.filter((_, i) => repeat.days.includes(i + 1)).join(", ")) +
      " · " + repeat.time + " " + repeat.timeZone : date(row.at);
    async function change(action, reminder) {
      let updated;
      try { updated = await request("changeReminder", { id, action, reminder, revision: row.revision }); }
      catch (error) {
        if (error.status !== 409 && error.status !== 404) throw error;
        throw new Error(t("This reminder changed. Reopen Watches to see the latest version.",
          "Przypomnienie się zmieniło. Otwórz ponownie Obserwowane, żeby zobaczyć aktualną wersję."));
      }
      replaceRow(item, updated, row => reminderRows([row])[0]);
    }
    const cancel = task ? t("Delete task", "Usuń zadanie") : t("Cancel reminder", "Usuń przypomnienie");
    const started = el("small", "muted");
    started.setAttribute("role", "status");
    const item = el("section", "item", el("h3", "", title),
      el("small", "", !pause && t("Paused · ", "Wstrzymano · "), schedule, onlyNews && t(" · only news", " · tylko nowości")), risk && el("p", "warning", risk),
      task && el("details", "", el("summary", "", t("What Tet does", "Co robi Tet")), el("div", "passage", task)),
      el("div", "row wrap",
        task && button(t("Do it now", "Zrób teraz"), async () => {
          const updated = await request("changeReminder", { id, action: "run", revision: row.revision });
          item.append(started);
          started.textContent = updated?.waiting
            ? t("An earlier run is waiting for you in your conversation with Tet.", "Poprzednie wykonanie czeka na Ciebie w rozmowie z Tetem.")
            : t("Started. The result will arrive in your conversation with Tet.", "Rozpoczęte. Wynik przyjdzie w rozmowie z Tetem.");
        }),
        button(pause ? t("Pause", "Wstrzymaj") : t("Resume", "Wznów"), () => change(pause ? "pause" : "resume")),
        button(t("Edit", "Edytuj"), () => editReminder(row, change)),
        button(cancel, () => confirm(cancel + "?", [el("p", "", title)], cancel, () => change("cancel"), true), "danger")));
    return item;
  });
}

// The desktop app keeps Tet's settings on its Settings page.
const tetSection = openMemory => document.documentElement.hasAttribute("data-desktop") ?
  el("div", "tet-link", button(tetSettingsTitle, () => request("openTetSettings"), "accent", "open")) :
  el("section", "", el("h2", "", tetSettingsTitle), tetSettings({ call: request, openMemory }));

const watchStatus = {
  active: t("Active", "Aktywne"),
  paused: t("Paused", "Wstrzymane"),
  delivered: t("Delivered", "Dostarczone"),
  cancelled: t("Cancelled", "Anulowane"),
};

// Show the saved change in place. A cancelled row leaves with the dialog or the next refresh.
function replaceRow(item, row, build) {
  if (!item.isConnected || row.status === "cancelled") return;
  const focused = item.contains(document.activeElement);
  const next = build(row);
  item.replaceWith(next);
  if (focused) next.querySelector("button").focus();
}

function interval(minutes) {
  const [unit, size, one] = minutes % 1440 === 0 ? ["day", 1440, t("every day", "codziennie")] :
    minutes % 60 === 0 ? ["hour", 60, t("every hour", "co godzinę")] : ["minute", 1, t("every minute", "co minutę")];
  const count = minutes / size;
  return count === 1 ? one : t("every ", "co ") +
    new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(count);
}

const watchProblems = {
  source: t("This source is disconnected or was changed. Ask Tet to set up the watch again.",
    "To źródło zostało odłączone albo zmienione. Poproś Teta o ustawienie obserwowania od nowa."),
  background: t("Background work is off, so Tet is not checking this now. You can turn it on below.",
    "Praca w tle jest wyłączona, więc Tet teraz tego nie sprawdza. Możesz ją włączyć poniżej."),
  check: t("The last check failed. Tet will try again.", "Ostatnie sprawdzenie się nie udało. Tet spróbuje ponownie."),
};
const cancelWatch = t("Cancel watch", "Przestań obserwować");
const cancelWatchTitle = t("Cancel watch?", "Przestać obserwować?");
const endEntrusted = t("Stop watching", "Zakończ pilnowanie");

function entrustedRow(row) {
  const { id, title, scope } = row;
  async function end() {
    let updated;
    try { updated = await request("changeReminder", { id, action: "cancel", revision: row.revision, spaceId: row.spaceId }); }
    catch (error) {
      if (error.status !== 409 && error.status !== 404) throw error;
      throw new Error(t("This matter changed. Reopen Watches to see the latest version.",
        "Ta sprawa się zmieniła. Otwórz ponownie Obserwowane, żeby zobaczyć aktualną wersję."));
    }
    if (updated?.status === "cancelled") item.remove();
    else replaceRow(item, updated, entrustedRow);
  }
  const item = el("section", "item", el("h3", "", title),
    scope && el("p", "", scope),
    el("div", "row wrap", button(endEntrusted, end, "danger")));
  return item;
}

function monitorRow(row) {
  const { id, title, source, everyMinutes, until, status, problem } = row;
  const pause = status === "active";
  async function change(action) {
    let updated;
    try { updated = await request("changeReminder", { id, action, revision: row.revision }); }
    catch (error) {
      if (error.status !== 409 && error.status !== 404) throw error;
      throw new Error(t("This watch changed. Reopen Watches to see the latest version.",
        "To się zmieniło. Otwórz ponownie Obserwowane, żeby zobaczyć aktualną wersję."));
    }
    replaceRow(item, updated, monitorRow);
  }
  const item = el("section", "item", el("h3", "", title),
    el("small", "", [watchStatus[status], source, interval(everyMinutes),
      until ? t("until ", "do ") + date(until) : t("until you cancel it", "do odwołania")].filter(Boolean).join(" · ")),
    problem && el("p", "warning", watchProblems[problem]),
    el("div", "row wrap",
      // A paused watch cannot go on without the source it was agreed for.
      (pause || problem !== "source") && button(pause ? t("Pause", "Wstrzymaj") : t("Resume", "Wznów"), () => change(pause ? "pause" : "resume")),
      button(cancelWatch, () => confirm(cancelWatchTitle, [el("p", "", title)], cancelWatch, () => change("cancel"), true), "danger")));
  return item;
}

function releaseRow(watch, name) {
  const { id, status } = watch;
  const change = async action => replaceRow(item, await request(action, { id }), row => releaseRow(row, name));
  const pause = status === "active";
  const item = el("section", "item", el("h3", "", name || watch.feedId, " · ", watchStatus[status] ?? status),
    el("p", "", watch.agreement), el("small", "", watch.timing),
    watch.lastCheckedAt && el("small", "", t("Last checked ", "Ostatnio sprawdzono ") + date(watch.lastCheckedAt)),
    watch.risk && el("p", "warning", watch.risk),
    el("div", "row wrap", button(t("Original message", "Oryginalna wiadomość"), () => request("openRef", { ref: watch.ref }), "accent"),
      (pause || status === "paused") && button(pause ? t("Pause", "Wstrzymaj") : t("Resume", "Wznów"), () => change(pause ? "pause" : "resume")),
      (pause || status === "paused") && button(cancelWatch, () => confirm(cancelWatchTitle, [el("p", "", watch.agreement)],
        cancelWatch, () => change("cancel"), true), "danger")));
  return item;
}

export async function showReminders() {
  const [reminders, watches] = await Promise.all([request("reminders"),
    // A home that predates this request has only reminders to show.
    request("watches").catch(error => {
      if (error.status !== 400 && error.status !== 403) throw error;
      return { monitors: [], releases: [], entrusted: [] };
    })]);
  const entrusted = (watches.entrusted ?? []).map(entrustedRow);
  const rows = [...reminderRows(reminders), ...watches.monitors.map(monitorRow),
    ...watches.releases.map(row => releaseRow(row, row.source))];
  dialog(t("Watches", "Obserwowane"),
    ...(entrusted.length ? [el("h2", "", t("Entrusted matters", "Powierzone sprawy")), ...entrusted] : []),
    ...(rows.length ? rows : !entrusted.length ? [noWatches()] : []),
    tetSection(() => showMemory()));
}

function helperRow(state, helper) {
  const { name, version, grants, enabled, microagents, deletionRequested } = helper;
  const act = (action, grant) => request("helper", { action, name, version, grant });
  const unbound = !grants.length && helper.requestedOps.includes("document.append");
  const permission = () => el("small", "", ...grants.map(g => el("div", "",
    t("Append to ", "Dopisywanie do ") + (state.spaces.find(s => s.id === g.space)?.name ?? g.space) + " / " + g.name)),
    !grants.length && (unbound ? t("Choose a document to approve", "Wybierz dokument przy zatwierdzaniu") : t("No document access", "Bez dostępu do dokumentów")),
    microagents && el("div", "", t("Includes microagent access", "Obejmuje dostęp mikroagentów")));
  async function review() {
    const draft = await act("read");
    const project = el("select");
    project.ariaLabel = t("Project", "Projekt");
    const space = currentSpace(state);
    const projects = state.spaces.filter(s => s.kataProject && sees(space, s));
    for (const s of projects.sort((a, b) => (b.id === space.id) - (a.id === space.id) || !!a.archived - !!b.archived))
      project.append(new Option(spaceLabel(s, t), s.id));
    const file = field(t("Markdown file", "Plik Markdown"));
    confirm(name, [permission(), ...(unbound ? [project, file] : []),
      el("pre", "passage", draft.code), el("details", "", el("summary", "", t("Input and sample tests", "Dane wejściowe i testy")),
        el("pre", "passage", JSON.stringify({ inputSchema: draft.inputSchema, tests: draft.tests }, null, 2)))],
    t("Test and approve", "Przetestuj i zatwierdź"), () => act("approve", unbound ?
      { op: "document.append", space: project.value, name: file.value } : undefined));
  }
  const remove = t("Delete", "Usuń");
  return el("section", "item", el("h3", "", name, " · ", enabled ? t("Approved", "Zatwierdzone") : t("Draft", "Szkic")),
    el("p", "", helper.description), permission(),
    deletionRequested && el("p", "warning", t("Tet suggests deleting this helper.", "Tet proponuje usunięcie tego narzędzia.")),
    el("div", "row wrap", enabled ? button(t("Revoke", "Cofnij zgodę"), () => act("revoke")) :
      button(t("Review and approve", "Sprawdź i zatwierdź"), review, "accent"),
    button(remove, () => confirm(t("Delete ", "Usunąć ") + name + "?", [], remove, () => act("delete"), true), "danger")));
}

function watches(state, tetPanel) {
  const entrusted = (state.entrusted ?? []).map(entrustedRow);
  const rows = [...reminderRows(state.reminders ?? []), ...(state.monitors ?? []).map(monitorRow)];
  const list = el("section", "",
    ...(entrusted.length ? [el("h2", "", t("Entrusted matters", "Powierzone sprawy")), ...entrusted] : []),
    el("h2", "", t("Watches", "Obserwowane")), ...notifications(state),
    ...(rows.length || state.watches.length || entrusted.length ? rows : [noWatches()]));
  if (state.feeds.length && !state.watches.length) list.append(el("p", "muted", t("To watch a release, choose the bell below a message.", "Aby obserwować wydanie, wybierz dzwonek pod wiadomością.")));
  list.append(...state.watches.map(watch => releaseRow(watch, state.feeds.find(f => f.id === watch.feedId)?.name)));
  const custom = state.helpers?.filter(h => h.grants);
  if (custom?.length) list.append(el("h2", "", t("Helpers", "Narzędzia pomocnicze")), ...custom.map(h => helperRow(state, h)));
  const release = state.helpers?.find(h => h.name === "compare_releases");
  if (release) {
    const { enabled, version } = release;
    list.append(el("h3", "", t("Release checks", "Sprawdzanie wydań")),
      el("small", "", enabled && version
        ? t("Using saved comparison ", "Zapisane porównanie ") + version.slice(0, 8) + "." : t("Using the built-in comparison.", "Wbudowane porównanie.")),
      button(enabled ? t("Disable saved comparison", "Wyłącz zapisane porównanie") : t("Enable saved comparison", "Włącz zapisane porównanie"), () => request("helper", { enabled: !enabled }), "secondary"));
  }
  list.append(tetPanel);
  return list;
}

function history(initialQuery) {
  const title = el("h2", "", t("Search history", "Przeszukaj historię"));
  const query = field(t("Find a passage or file", "Znajdź fragment lub plik"), false, initialQuery);
  query.type = "search";
  const results = el("section", "");
  const search = el("button", "primary", t("Search", "Szukaj"));
  let latest = 0;
  search.onclick = async () => {
    const text = query.value.trim();
    if (!text) return query.focus();
    const id = ++latest;
    results.replaceChildren(el("p", "muted", t("Searching…", "Wyszukiwanie…")));
    try {
      const { hits, gaps } = await request("search", { query: text });
      if (id !== latest) return;
      results.replaceChildren(...gaps.map(gap => el("p", "warning", gap)),
        el("p", "muted", hits.length ? t("Results for “", "Wyniki dla „") + text + "”" : t("No matches found for “", "Brak wyników dla „") + text + "”."),
        ...hits.map(result));
    } catch (error) {
      if (id !== latest) return;
      results.replaceChildren();
      report(error);
    }
  };
  query.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) search.click();
  });
  if (query.value.trim()) search.click();
  return el("section", "", title, el("div", "row search", query, search), el("small"), results);
}

function visibleSpaces(state) {
  return JSON.stringify(state.spaces.filter(s => s.visibleToOthers).map(s => s.id).sort());
}

function searchScope(state) {
  const space = currentSpace(state);
  const more = names(sources(state, space));
  return t("Search ", "Przeszukaj ") + space.name + (more ? t(" and ", " i ") + more : "") +
    t(" on connected computers.", " na połączonych komputerach.");
}

function library(state, value) {
  const filter = field(t("Filter saved notes and files", "Filtruj zapisane notatki i pliki"), false, value);
  filter.type = "search";
  const list = el("div", "");
  // Agents here also reach items of other Spaces, so each one says where it is.
  const place = item => state.spaces.length > 1 && spacePath(state.spaces, item.spaceId);
  function inspect(item) {
    const body = [place(item) && el("small", "", place(item))];
    if (item.text) body.push(el("div", "passage", item.text));
    if (item.statement) body.push(el("blockquote", "", item.statement));
    for (const v of item.versions) {
      body.push(button(v.name + " · " + date(v.createdAt),
        () => request("openSaved", { id: item.id, versionId: v.id }), "choice", "open"));
    }
    body.push(el("div", "row wrap", button(t("Move to…", "Przenieś do…"), () => chooseSpace(state, item, load)),
      button(t("Undo save", "Cofnij zapis"), () => confirm(t("Undo save?", "Cofnąć zapis?"), [el("p", "", t(`Undo the latest save of “${item.title}”? The thread stays in place.`,
        `Cofnąć ostatni zapis „${item.title}”? Wątek pozostanie bez zmian.`))],
        t("Undo save", "Cofnij zapis"), async () => {
          try { await request("undoSave", { id: item.id, revisionId: item.revisionId, from: item.spaceId }); }
          catch (error) {
            const newer = error.status === 409 && error.message.startsWith("Revision changed");
            if (error.status !== 404 && !newer) throw error;
            notice(newer ? t("This item has a newer version, so nothing was undone. The list is up to date now.",
              "Ta rzecz ma nowszą wersję, więc nic nie cofnięto. Lista jest już aktualna.") : itemGone);
          }
          load();
        }, true), "danger")));
    dialog(item.title, ...body);
  }
  async function load() {
    list.replaceChildren(el("p", "muted", t("Loading files…", "Wczytywanie plików…")));
    try {
      const items = await request("library");
      const entries = items.map(item => ({ item,
        search: [item.title, place(item), item.text, item.statement, ...item.versions.map(v => v.name)].join(" ").toLocaleLowerCase() }));
      const show = () => {
        list.replaceChildren();
        const q = filter.value.toLocaleLowerCase();
        for (const { item, search } of entries) {
          if (!search.includes(q)) continue;
          const open = button(item.title, () => item.kind === "note" ? inspect(item) : request("openSaved", { id: item.id }),
            "file grow", item.kind === "note" ? "bookmark" : "file");
          list.append(el("section", "item", el("div", "row", open,
            button(item.kind === "note" ? t("Details", "Szczegóły") : t("Versions", "Wersje"), () => inspect(item))),
            item.text && el("p", "snippet", item.text), el("small", "", [place(item), date(item.createdAt)].filter(Boolean).join(" · "))));
        }
        if (!list.childElementCount) list.append(el("p", "muted", q ? t("No matching items.", "Brak pasujących elementów.") : t("No saved items in this Space yet.", "W tym Space nie ma jeszcze zapisanych elementów.")));
      };
      filter.oninput = show;
      show();
    } catch (error) {
      list.replaceChildren(button(t("Retry", "Ponów"), load, "secondary"));
      report(error);
    }
  }
  load();
  return el("section", "stack", el("div", "row", el("h2", "grow", t("Files", "Pliki")),
    button(t("New note", "Nowa notatka"), () => note(), "secondary", "add"), tool(t("Refresh files", "Odśwież pliki"), "refresh", load)), filter, list);
}

export function spacesView(main, initial) {
  const header = el("header", "row top");
  const nav = el("nav", "row");
  const content = el("div", "library");
  const storage = storageView(() => {
    show("storage");
    content.querySelector(".current-space select")?.focus();
  });
  main.replaceChildren(header, el("div", "scroll", el("div", "column", storage.bar, nav, content)));
  let section = initial.section || "history";
  let state, historyPanel, filesPanel, tetPanel, disclosures;
  let fileFilter;
  let initialQuery = section === "history" ? initial.query : undefined;
  function show(next) {
    const sections = {
      history: [t("History", "Historia"), () => historyPanel ??= history(initialQuery)],
      files: [t("Files", "Pliki"), () => filesPanel ??= library(state, fileFilter)],
      spaces: ["Spaces", () => settings(state, disclosures)],
    };
    sections.storage = [storageTitle, storage.showSettings];
    sections.watches = [t("Watches", "Obserwowane"), () => watches(state,
      // Memory belongs to the conversation with Tet, so the web app opens it there.
      tetPanel ??= tetSection(() => request("openTetMemory")))];
    section = Object.hasOwn(sections, next) ? next : "history";
    nav.replaceChildren();
    for (const [id, [label]] of Object.entries(sections)) {
      const b = button(label, () => show(id));
      b.ariaCurrent = id === section ? "page" : null;
      nav.append(b);
    }
    disclosures = section === "spaces" ? new Map() : undefined;
    const label = sections[section][0];
    place(["Spaces", ...(label === "Spaces" ? [] : [label])], label === "Spaces" ? label : label + " · Spaces");
    // Every change at Tet's home draws Watches again. The person may be in the middle of Tet's settings.
    const focused = tetPanel?.contains(document.activeElement) && document.activeElement;
    content.replaceChildren(sections[section][1](state));
    if (focused?.isConnected) focused.focus();
    if (section === "spaces") storage.showLocations(content);
    if (section === "history") {
      initialQuery = undefined;
      historyPanel.querySelector("small").textContent = searchScope(state);
      historyPanel.querySelector("input").focus();
    }
  }
  return { dispose: storage.dispose, update(next) {
    const previous = state;
    state = next;
    const space = currentSpace(state);
    const available = state.libraryAvailable && !state.offline && space;
    const sourceChange = previous && (previous.accessRevision !== state.accessRevision ||
      previous.spaceId !== state.spaceId || currentSpace(previous)?.seesOthers !== space?.seesOthers ||
      currentSpace(previous)?.archived !== space?.archived || visibleSpaces(previous) !== visibleSpaces(state));
    if (previous && (!available || sourceChange)) {
      reset(!!available && previous.spaceId === state.spaceId && previous.accessRevision === state.accessRevision);
      historyPanel = filesPanel = tetPanel = undefined;
      fileFilter = undefined;
      if (previous.spaceId !== state.spaceId) initialQuery = undefined;
    }
    if (previous && previous.query !== state.query) {
      initialQuery = state.query;
      historyPanel = undefined;
    }
    const spacesChanged = previous && JSON.stringify(previous.spaces) !== JSON.stringify(state.spaces);
    if (filesPanel && (previous.libraryRevision !== state.libraryRevision || spacesChanged)) {
      fileFilter = filesPanel.querySelector("input").value;
      filesPanel = undefined;
    }
    storage.update(state);
    header.replaceChildren(el("h1", "grow", "Spaces"));
    if (!available) {
      disclosures = undefined;
      nav.replaceChildren();
      content.replaceChildren(el("p", "warning", state.error || (state.homeOffline ?
        t("Tet is offline. Spaces will reconnect automatically.", "Tet jest offline. Spaces połączy się ponownie automatycznie.") :
        t(`Spaces is unavailable on ${state.host}.`, `Spaces jest niedostępne na ${state.host}.`))));
      return;
    }
    header.append(button(spaceLabel(space, t), () => chooseSpace({ ...state, section }), "secondary", "spaces"));
    const spaceId = state.spaceId;
    header.append(button("Tet", () => request("openTet", { spaceId })),
      button(t("New thread", "Nowy wątek"), () => request("newThread", { spaceId }), "accent", "add"));
    if (previous && state.section !== previous.section) section = state.section;
    if (section === "spaces" && disclosures) {
      if (!spacesChanged && JSON.stringify(previous.activeProjects) === JSON.stringify(state.activeProjects)) return;
      const before = disclosures;
      const active = document.activeElement;
      show(section);
      for (const [id, details] of disclosures) {
        const old = before.get(id);
        if (old?.open) details.open = true;
        if (old?.firstElementChild === active) details.firstElementChild.focus();
      }
      return;
    }
    if (section === "storage" && storage.panel.isConnected) return;
    if (section === "history" && historyPanel?.isConnected) {
      historyPanel.querySelector("small").textContent = searchScope(state);
      return;
    }
    if (section === "files" && filesPanel?.isConnected) return;
    const focused = content.querySelector("input[type=search]") === document.activeElement;
    show(section);
    if (focused && section === "files") filesPanel.querySelector("input").focus();
  } };
}

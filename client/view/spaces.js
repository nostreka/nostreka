// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, icon, locale, openSpaceButton, report, request, reset, t, tool } from "./ui.js";
import { storageTitle, storageView } from "./storage.js";
import { note, result } from "./content.js";
import { tetModel } from "./tet-model.js";
import { sees } from "./integration.js";

function names(spaces) {
  return spaces.map(s => s.name).join(", ");
}

// People choose from Spaces. A project shows inside the Space that holds it.
export const onlySpaces = spaces => spaces.filter(s => !s.parentId);

function searchable(state, space) {
  return onlySpaces(state.spaces).filter(s => s.id !== space.id && sees(space, s));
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
  for (const s of onlySpaces(state.spaces)) {
    if (s.id === parentId || (!s.archived && !s.kataProject)) space.append(new Option(s.name, s.id));
  }
  space.value = parentId ?? "";
  return space;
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
  t("Save changes", "Zapisz zmiany"), () => request("editSpace", { id, description: description.value.trim(),
    ...(space.value !== parentId && { parentId: space.value }) }));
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
  const shown = projects.filter(p => !p.archived && active.has(p.id));
  const quiet = projects.filter(p => !shown.includes(p)).sort((a, b) => a.archived - b.archived);
  const fold = quiet.length > 0 && el("details", "", el("summary", "", (!quiet.some(p => p.archived && !space.archived) ?
    t("Quiet projects", "Nieaktywne projekty") : t("Quiet and archived projects", "Projekty nieaktywne i w archiwum")) + ` (${quiet.length})`),
  ...quiet.map(line));
  if (fold) disclosures?.set("projects:" + space.id, fold);
  return projects.length > 0 && el("div", "space-projects", ...shown.map(line), fold);
}

function edit(state, space, afterCreate) {
  const name = field(t("Space name", "Nazwa Space"), false, space?.name);
  name.readOnly = !!space?.kataProject;
  const description = field(t("Description (optional)", "Opis (opcjonalnie)"), true, space?.description);
  description.maxLength = 500;
  const fields = [name, description];
  const holder = space?.kataProject && holderChoice(state, space);
  if (holder) fields.push(el("label", "stack", "Space", holder));
  function toggle(label, detail, checked) {
    const input = Object.assign(el("input"), { type: "checkbox", role: "switch", checked, ariaLabel: label });
    fields.push(el("label", "row", el("span", "grow", label, el("small", "", detail)), input));
    return input;
  }
  const seesOthers = toggle(t("Sees other Spaces", "Widzi inne Spaces"),
    t("Searches here include other visible Spaces.", "Tutaj przeszukasz też inne widoczne Spaces."),
    space?.seesOthers ?? true);
  const visibleToOthers = toggle(t("Visible to other Spaces", "Widoczny dla innych Spaces"),
    t("Other Spaces can find content saved here.", "Inne Spaces mogą znaleźć zapisane tu treści."),
    space?.visibleToOthers ?? true);
  if (holder) holder.onchange = () => { seesOthers.disabled = visibleToOthers.disabled = !!holder.value; };
  confirm(space ? t("Edit Space", "Edytuj Space") : t("Create a Space", "Utwórz Space"), fields, space ? t("Save changes", "Zapisz zmiany") : t("Create", "Utwórz"), async () => {
    const params = { name: name.value.trim(), description: description.value.trim(),
      seesOthers: seesOthers.checked, visibleToOthers: visibleToOthers.checked };
    if (!params.name) throw new Error(t("Enter a Space name.", "Podaj nazwę Space."));
    // A project in a Space follows its switches and refuses its own.
    if (holder?.value) await request("editSpace", { id: space.id, description: params.description, parentId: holder.value });
    else if (space) await request("editSpace", { id: space.id, ...params });
    else {
      const created = await request("createSpace", params);
      if (afterCreate) await afterCreate(created);
    }
  });
}

export function currentSpace(state) {
  const source = state.spaceMove ?? state;
  return source.spaces.find(s => s.id === source.spaceId);
}

export function chooseSpace(state, item, onMoved) {
  const source = item ? state : (state.spaceMove ?? state);
  const thread = state.mode === "thread" && state.threadId;
  const moving = !!(thread || item);
  const destination = async space => {
    if (!moving) {
      await request("switchSpace", { spaceId: space.id, section: state.section });
      box.close();
      return;
    }
    const chooser = document.querySelector("dialog[open]");
    const { readers, unavailable } = await request("previewMove", { spaceId: space.id, id: item?.id });
    if (!chooser?.isConnected || !chooser.open) return;
    const warnings = [el("p", "", item ? t(`Move “${item.title}” and all its versions?`, `Przenieść „${item.title}” i wszystkie wersje?`) :
      t("The whole thread moves with its attachments. Saved files stay in their Spaces.", "Przeniesiesz cały wątek z załącznikami. Zapisane pliki zostaną w swoich Spaces."))];
    if (readers.length) warnings.push(el("p", "warning", readers.join(", ") + (item ?
      t(" will be able to find all versions.", " — dostęp do wszystkich wersji.") : t(" will be able to find the full history, including quotes.", " — dostęp do pełnej historii wraz z cytatami."))));
    if (unavailable.length) warnings.push(el("p", "warning", t("No longer available here: ", "Tu nie będą już dostępne: ") + unavailable.join(", ")));
    confirm(t("Move to ", "Przenieść do ") + space.name + "?", warnings, t("Move", "Przenieś"), async () => {
      if (item) {
        await request("moveSaved", { id: item.id, spaceId: space.id });
        onMoved();
      } else await request("move", { spaceId: space.id });
      box.close();
    });
  };
  const choices = el("div", "choices");
  for (const space of onlySpaces(source.spaces)) {
    if (space.archived) continue;
    const choice = button(space.name, () => destination(space), "choice grow", "spaces");
    choice.disabled = space.id === source.spaceId;
    choices.append(el("div", "row", choice, openSpaceButton(space, async () => {
      await request("openSpace", { spaceId: space.id });
      box.close();
    })));
  }
  if (state.libraryAvailable) choices.append(button(t("Create a Space", "Utwórz Space"), () => edit(state, null, destination), "choice", "add"));
  const box = dialog(moving ? t("Move to…", "Przenieś do…") : t("Choose Space", "Wybierz Space"), choices);
}

function settings(state, disclosures) {
  const list = el("section", "", el("div", "row", el("h2", "grow", t("Manage Spaces", "Zarządzaj Spaces")),
    button(t("Create a Space", "Utwórz Space"), () => edit(state), "primary", "add")));
  const archived = el("details", "archived-spaces");
  const spaces = onlySpaces(state.spaces);
  for (const space of spaces) {
    const sources = searchable(state, space);
    const readers = spaces.filter(s => s.id !== space.id && sees(s, space));
    const actions = el("div", "row wrap",
      openSpaceButton(space, () => request("openSpace", { spaceId: space.id })),
      button(t("Edit", "Edytuj"), () => edit(state, space)));
    if (space.id !== "personal") {
      const id = space.id;
      if (space.archived) {
        actions.append(restore(space));
        if (!space.kataProject) actions.append(button(t("Delete", "Usuń"), () => confirm(t("Delete ", "Usunąć ") + space.name + "?",
            [el("p", "", t("Only empty Spaces can be deleted.", "Można usunąć tylko pusty Space."))], t("Delete", "Usuń"), () => request("deleteSpace", { id }), true), "danger"));
      } else {
        actions.append(button(t("Archive", "Archiwizuj"), () => archive(space)));
      }
    }
    const location = el("small");
    location.dataset.spaceLocation = space.id;
    const others = spaces.length - 1;
    const searches = !sources.length ? t("Searches only here", "Szuka tylko tutaj") :
      sources.length === others ? t("Searches all other Spaces", "Szuka we wszystkich") :
      t("Searches ", "Przeszukuje ") + sources.length + (sources.length === 1 ? " Space" : " Spaces");
    const visible = !readers.length ? t("Hidden", "Niewidoczny") :
      readers.length === others ? t("Visible to all", "Widoczny dla wszystkich") :
      t("Visible to ", "Widoczny dla ") + readers.length;
    const details = el("details", "", el("summary", "", searches + " · " + visible),
      el("p", "", sources.length ? t("Also searches ", "Przeszukuje też ") + names(sources) : t("Searches only this Space", "Przeszukuje tylko ten Space")),
      el("p", "", readers.length ? t("Also searchable from ", "Można też przeszukiwać z ") + names(readers) : t("Hidden from other Spaces", "Niewidoczny z innych Spaces")));
    disclosures.set(space.id, details);
    (space.archived ? archived : list).append(el("section", "item space-row",
      el("div", "row wrap", el("div", "grow",
        el("h3", "", space.name),
        space.description ? el("p", "truncate", space.description) : null, location), actions),
      details, projectList(state, space, true, disclosures)));
  }
  if (archived.childElementCount) {
    archived.prepend(el("summary", "", t("Archived Spaces", "Zarchiwizowane Spaces") + ` (${archived.childElementCount})`));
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

// Tet's quiet hours for every Space. Saved as soon as a time changes.
function quietHours({ start, end, timeZone }) {
  const time = (label, value) => {
    const input = field(label, false, value);
    input.type = "time";
    input.required = true;
    return input;
  };
  const off = start === end;
  const on = el("input");
  on.type = "checkbox";
  on.checked = !off;
  const from = time(t("Quiet from", "Cisza od"), off ? "22:00" : start);
  const to = time(t("Quiet until", "Cisza do"), off ? "08:00" : end);
  const elsewhere = timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
  const times = el("div", "row wrap", from, el("span", "", "–"), to, elsewhere && el("small", "", timeZone));
  const saved = el("small", "muted");
  saved.setAttribute("role", "status");
  times.hidden = off;
  async function save() {
    times.hidden = !on.checked;
    if (on.checked && (!from.value || !to.value || from.value === to.value)) return;
    saved.textContent = "";
    try {
      await request("quietHours", on.checked ? { start: from.value, end: to.value } : { start: "00:00", end: "00:00" });
      saved.textContent = t("Saved", "Zapisano");
    } catch (error) { report(error); }
  }
  for (const input of [on, from, to]) input.addEventListener("change", save);
  return el("section", "item", el("label", "row", on, el("strong", "", t("Quiet hours", "Godziny ciszy"))), times,
    el("p", "muted", t("Tet's suggestions and phone notifications wait until quiet hours end. Reminders you set for that time still arrive.",
      "Propozycje Teta i powiadomienia na telefon czekają do końca ciszy. Przypomnienia ustawione na ten czas przychodzą normalnie.")), saved);
}

// What Tet does with a model while nobody is waiting. Each switch saves at once.
function backgroundSettings(settings) {
  const saved = el("small", "muted");
  saved.setAttribute("role", "status");
  const inputs = new Map();
  function update() {
    for (const [name, input] of inputs) {
      input.checked = settings[name];
      input.disabled = name !== "work" && !settings.work;
    }
  }
  function toggle(name, title, detail) {
    const input = el("input");
    input.type = "checkbox";
    input.addEventListener("change", async () => {
      saved.textContent = "";
      for (const other of inputs.values()) other.disabled = true;
      try {
        settings = await request("backgroundSettings", { [name]: input.checked });
        saved.textContent = t("Saved", "Zapisano");
      } catch (error) { report(error); }
      update();
      input.focus();
    });
    inputs.set(name, input);
    return el("div", "", el("label", "row", input, el("strong", "", title)), el("p", "muted", detail));
  }
  const section = el("section", "item",
    toggle("work", t("Background work", "Praca w tle"),
      t("Memory, ideas and the checks you ask for run on Tet’s model, also when you’re away. This uses some of your model limit. Reminders and recurring tasks always work.",
        "Pamięć, pomysły i sprawdzanie tego, o co prosisz, działają na modelu Teta także wtedy, gdy nie rozmawiacie. Zużywa to trochę limitu modeli. Przypomnienia i zadania cykliczne działają zawsze.")),
    toggle("memory", t("Memory", "Pamięć"),
      t("Tet keeps short notes about you and uses them in conversation. What you write while this is off stays out of them.",
        "Tet prowadzi krótkie notatki o Tobie i korzysta z nich w rozmowie. To, co napiszesz przy wyłączonej pamięci, do nich nie trafi.")),
    typeof settings.ideas === "boolean" && toggle("ideas", t("Ideas", "Pomysły"),
      t("Tet suggests things on its own, based on your threads and connected sources.",
        "Tet sam podsuwa propozycje na podstawie wątków i podłączonych źródeł.")),
    saved);
  update();
  return section;
}

// A home that predates a setting simply shows no section for it.
async function settingsSections() {
  // The desktop app keeps the model on its Settings page.
  const web = !document.documentElement.hasAttribute("data-desktop");
  const [hours, background, model] = await Promise.all(["quietHours", "backgroundSettings", web && "tetModel"]
    .map(name => name && request(name).catch(() => null)));
  return [...(model?.providers ? [tetModel(model, params => request("tetModel", params))] : []), ...(hours?.start ? [quietHours(hours)] : []), ...(typeof background?.work === "boolean" ? [backgroundSettings(background)] : [])];
}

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
  const [reminders, watches, settings] = await Promise.all([request("reminders"),
    // A home that predates this request has only reminders to show.
    request("watches").catch(error => {
      if (error.status !== 400 && error.status !== 403) throw error;
      return { monitors: [], releases: [] };
    }), settingsSections()]);
  const rows = [...reminderRows(reminders), ...watches.monitors.map(monitorRow),
    ...watches.releases.map(row => releaseRow(row, row.source))];
  dialog(t("Watches", "Obserwowane"), ...(rows.length ? rows : [noWatches()]), ...settings);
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
    const projects = state.spaces.filter(s => s.kataProject && !s.archived && sees(space, s));
    for (const s of projects.sort((a, b) => (b.id === space.id) - (a.id === space.id)))
      project.append(new Option(s.name, s.id));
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

function watches(state) {
  const rows = [...reminderRows(state.reminders ?? []), ...(state.monitors ?? []).map(monitorRow)];
  const list = el("section", "", el("h2", "", t("Watches", "Obserwowane")), ...notifications(state),
    ...(rows.length || state.watches.length ? rows : [noWatches()]));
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
  const settings = el("div");
  void settingsSections().then(sections => settings.replaceWith(...sections));
  list.append(settings);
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
  const sources = names(searchable(state, space));
  return t("Search ", "Przeszukaj ") + space.name + (sources ? t(" and ", " i ") + sources : "") +
    t(" on connected computers.", " na połączonych komputerach.");
}

function library(state, value) {
  const filter = field(t("Filter saved notes and files", "Filtruj zapisane notatki i pliki"), false, value);
  filter.type = "search";
  const list = el("div", "");
  function inspect(item) {
    const body = [];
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
          await request("undoSave", { id: item.id, revisionId: item.revisionId });
          load();
        }, true), "danger")));
    dialog(item.title, ...body);
  }
  async function load() {
    list.replaceChildren(el("p", "muted", t("Loading files…", "Wczytywanie plików…")));
    try {
      const items = await request("library");
      const entries = items.map(item => ({ item,
        search: [item.title, item.text, item.statement, ...item.versions.map(v => v.name)].join(" ").toLocaleLowerCase() }));
      const show = () => {
        list.replaceChildren();
        const q = filter.value.toLocaleLowerCase();
        for (const { item, search } of entries) {
          if (!search.includes(q)) continue;
          const open = button(item.title, () => item.kind === "note" ? inspect(item) : request("openSaved", { id: item.id }),
            "file grow", item.kind === "note" ? "bookmark" : "file");
          list.append(el("section", "item", el("div", "row", open,
            button(item.kind === "note" ? t("Details", "Szczegóły") : t("Versions", "Wersje"), () => inspect(item))),
            item.text && el("p", "snippet", item.text), el("small", "", date(item.createdAt))));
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
  let state, historyPanel, filesPanel, disclosures;
  let fileFilter;
  let initialQuery = section === "history" ? initial.query : undefined;
  function show(next) {
    const sections = {
      history: [t("History", "Historia"), () => historyPanel ??= history(initialQuery)],
      files: [t("Files", "Pliki"), () => filesPanel ??= library(state, fileFilter)],
      spaces: ["Spaces", () => settings(state, disclosures)],
    };
    sections.storage = [storageTitle, storage.showSettings];
    sections.watches = [t("Watches", "Obserwowane"), watches];
    section = Object.hasOwn(sections, next) ? next : "history";
    nav.replaceChildren();
    for (const [id, [label]] of Object.entries(sections)) {
      const b = button(label, () => show(id));
      b.ariaCurrent = id === section ? "page" : null;
      nav.append(b);
    }
    disclosures = section === "spaces" ? new Map() : undefined;
    content.replaceChildren(sections[section][1](state));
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
      reset();
      historyPanel = filesPanel = undefined;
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
    header.append(button(space.name, () => chooseSpace({ ...state, section }), "secondary", "spaces"));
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

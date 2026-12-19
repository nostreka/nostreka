// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, icon, report, request, reset, t, tool } from "./ui.js";
import { storageTitle, storageView } from "./storage.js";
import { note, result } from "./content.js";

function names(spaces) {
  return spaces.map(s => s.name).join(", ");
}

function searchable(state, space) {
  return space.seesOthers ? names(state.spaces.filter(s => s.id !== space.id && s.visibleToOthers)) : "";
}

function edit(space, afterCreate) {
  const name = field("Space name", false, space?.name);
  name.readOnly = !!space?.kataProject;
  const fields = [name];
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
  confirm(space ? "Edit Space" : "Create a Space", fields, space ? "Save changes" : "Create", async () => {
    const params = { name: name.value.trim(), seesOthers: seesOthers.checked, visibleToOthers: visibleToOthers.checked };
    if (!params.name) throw new Error("Enter a Space name.");
    if (space) await request("editSpace", { id: space.id, ...params });
    else {
      const created = await request("createSpace", params);
      if (afterCreate) await afterCreate(created);
    }
  });
}

export function currentSpace(state) {
  return state.spaces.find(s => s.id === state.spaceId);
}

export function chooseSpace(state, item, onMoved) {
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
    const warnings = [el("p", "", item ? "Move “" + item.title + "” and all its versions?" :
      "The whole conversation moves with its attachments. Saved files stay in their Spaces.")];
    if (readers.length) warnings.push(el("p", "warning", readers.join(", ") + (item ?
      " will be able to find all versions." : " will be able to find the full history, including quotes.")));
    if (unavailable.length) warnings.push(el("p", "warning", "No longer available here: " + unavailable.join(", ")));
    confirm("Move to " + space.name + "?", warnings, "Move", async () => {
      if (item) {
        await request("moveSaved", { id: item.id, spaceId: space.id });
        onMoved();
      } else await request("move", { spaceId: space.id });
    });
  };
  const choices = el("div", "choices");
  for (const space of state.spaces) {
    if (space.archived || (space.id === state.spaceId && !space.kataProject)) continue;
    const choice = button(space.name, () => destination(space), "choice grow", "spaces");
    if (!space.kataProject) {
      choices.append(choice);
      continue;
    }
    choice.disabled = space.id === state.spaceId;
    const open = button(t("Tasks", "Zadania"), async () => {
      await request("openSpace", { spaceId: space.id });
      box.close();
    }, "accent", "open");
    open.ariaLabel = open.textContent + " · " + space.name;
    choices.append(el("div", "row", choice, open));
  }
  if (state.libraryAvailable) choices.append(button(t("Create a Space", "Utwórz Space"), () => edit(null, destination), "choice", "add"));
  const box = dialog(moving ? t("Move to…", "Przenieś do…") : t("Choose Space", "Wybierz Space"), choices);
}

function settings(state) {
  const list = el("section", "", el("div", "row", el("h2", "grow", "Manage Spaces"),
    button("Create a Space", () => edit(), "primary", "add")));
  for (const space of state.spaces) {
    const sources = searchable(state, space);
    const readers = space.visibleToOthers && names(state.spaces.filter(s => s.id !== space.id && s.seesOthers));
    const actions = el("div", "row wrap", button("Edit", () => edit(space)));
    if (space.id !== "personal") {
      const id = space.id;
      if (space.archived) {
        actions.append(button("Restore", () => request("editSpace", { id, archived: false })));
        if (!space.kataProject) actions.append(button("Delete", () => confirm("Delete " + space.name + "?",
            [el("p", "", "Only empty Spaces can be deleted.")], "Delete", () => request("deleteSpace", { id }), true), "danger"));
      } else {
        actions.append(button("Archive", () => confirm("Archive " + space.name + "?",
          [el("p", "", "This hides the Space from everyday choices. Its contents and access settings stay in place.")],
          "Archive", () => request("editSpace", { id, archived: true }))));
      }
    }
    list.append(el("section", "item",
      el("h3", "", space.name, space.archived ? " · Archived" : ""),
      el("p", "", sources ? "Also searches " + sources : "Searches only this Space"),
      readers && el("p", "", "Also searchable from " + readers), actions));
  }
  return list;
}

export function notifications(state) {
  return (state.notifications || []).filter(n => !n.readAt).map(n => el("section", "notification",
    el("div", "row", icon("watch"), el("strong", "grow", "Release " + n.release.version),
      tool("Mark as read", "close", () => request("readNotification", { id: n.id }))),
    el("p", "", n.agreement),
    el("div", "row wrap", button("Original message", () => request("openRef", { ref: n.ref }), "accent"),
      /^https?:\/\//i.test(n.release.url) && URL.canParse(n.release.url) &&
        button("Release notes", () => request("openLink", { url: n.release.url }), "", "open"))));
}

const weekdays = t(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], ["Pon", "Wt", "Śr", "Czw", "Pt", "Sob", "Niedz"]);

function editReminder({ title, repeat, at, duringQuietHours }, change) {
  const message = field(t("Reminder", "Przypomnienie"), true, title);
  const time = field(t("Time", "Godzina"));
  const fields = [message, time];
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
  fields.push(el("label", "row", exception, t("Allow this reminder during quiet hours", "Zezwól na to przypomnienie w godzinach ciszy")));
  const box = confirm(t("Edit reminder", "Edytuj przypomnienie"), fields, t("Save", "Zapisz"), async () => {
    if (!message.value.trim() || !time.value)
      throw new Error(t("Enter a message and schedule.", "Podaj treść i termin."));
    await change("edit", { title: message.value.trim(), ...schedule(), duringQuietHours: exception.checked });
  });
  fields.at(-1).after(box.querySelector("[role=alert]"));
}

function reminderRows(rows) {
  if (!rows.length) return [el("p", "muted", t("Ask Tet to set a reminder.", "Poproś Teta o przypomnienie."))];
  return rows.map(row => {
    const { id, title, repeat, status, risk } = row;
    const pause = status === "active";
    const schedule = repeat ? weekdays.filter((_, i) => repeat.days.includes(i + 1)).join(", ") +
      " · " + repeat.time + " " + repeat.timeZone : date(row.at);
    async function change(action, reminder) {
      let updated;
      try { updated = await request("changeReminder", { id, action, reminder, revision: row.revision }); }
      catch (error) {
        if (error.status !== 409 && error.status !== 404) throw error;
        throw new Error(t("This reminder changed. Reopen Watches to see the latest version.",
          "Przypomnienie się zmieniło. Otwórz ponownie Obserwowane, żeby zobaczyć aktualną wersję."));
      }
      if (!item.isConnected || updated.status === "cancelled") return;
      const focused = item.contains(document.activeElement);
      const [next] = reminderRows([updated]);
      item.replaceWith(next);
      if (focused) next.querySelector("button").focus();
    }
    const cancel = t("Cancel reminder", "Usuń przypomnienie");
    const item = el("section", "item", el("h3", "", title),
      el("small", "", !pause && t("Paused · ", "Wstrzymano · "), schedule), risk && el("p", "warning", risk),
      el("div", "row wrap",
        button(pause ? t("Pause", "Wstrzymaj") : t("Resume", "Wznów"), () => change(pause ? "pause" : "resume")),
        button(t("Edit", "Edytuj"), () => editReminder(row, change)),
        button(cancel, () => confirm(cancel + "?", [el("p", "", title)], cancel, () => change("cancel"), true), "danger")));
    return item;
  });
}

export async function showReminders() {
  dialog(t("Watches", "Obserwowane"), ...reminderRows(await request("reminders")));
}

function watches(state) {
  const list = el("section", "", el("h2", "", t("Watches", "Obserwowane")), ...notifications(state),
    ...reminderRows(state.reminders ?? []));
  if (state.feeds.length && !state.watches.length) list.append(el("p", "muted", "To watch a release, choose the bell below a message."));
  for (const watch of state.watches) {
    const id = watch.id;
    const actions = el("div", "row wrap", button("Original message", () => request("openRef", { ref: watch.ref }), "accent"));
    if (watch.status === "active" || watch.status === "paused") {
      const pause = watch.status === "active";
      actions.append(button(pause ? "Pause" : "Resume", () => request(pause ? "pause" : "resume", { id })),
        button("Cancel watch", () => confirm("Cancel watch?", [el("p", "", watch.agreement)],
          "Cancel watch", () => request("cancel", { id }), true), "danger"));
    }
    const feed = state.feeds.find(f => f.id === watch.feedId);
    list.append(el("section", "item", el("h3", "", feed?.name || watch.feedId, " · ", watch.status),
      el("p", "", watch.agreement), el("small", "", watch.timing),
      watch.lastCheckedAt && el("small", "", "Last checked " + date(watch.lastCheckedAt)),
      watch.risk && el("p", "warning", watch.risk), actions));
  }
  if (state.helpers?.length) {
    const enabled = state.helpers.some(h => h.enabled);
    list.append(el("h3", "", "Release checks"),
      el("small", "", state.helpers.map(h => h.enabled && h.version
        ? "Using saved comparison " + h.version.slice(0, 8) + "." : "Using the built-in comparison.").join(" ")),
      button(enabled ? "Disable helpers" : "Enable helpers", () => request("helper", { enabled: !enabled }), "secondary"));
  }
  return list;
}

function history(state) {
  const title = el("h2", "", "Search history");
  const query = field("Find a passage or file", false, state.query);
  query.type = "search";
  const results = el("section", "");
  const search = button("Search", async () => {
    const text = query.value.trim();
    if (!text) return query.focus();
    results.replaceChildren(el("p", "muted", "Searching…"));
    try {
      const { hits, gaps } = await request("search", { query: text });
      results.replaceChildren(...gaps.map(gap => el("p", "warning", gap)),
        el("p", "muted", hits.length ? "Results for “" + text + "”" : "No matches found for “" + text + "”."),
        ...hits.map(result));
    } catch (error) {
      results.replaceChildren();
      throw error;
    }
  }, "primary");
  query.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) search.click();
  });
  const space = currentSpace(state);
  const sources = searchable(state, space);
  const section = el("section", "", title, el("div", "row search", query, search),
    el("small", "", "Search " + space.name + (sources ? " and " + sources : "") + " on connected hosts."), results);
  queueMicrotask(() => query.focus());
  return section;
}

function library(state) {
  const filter = field("Filter saved notes and files");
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
    body.push(el("div", "row wrap", button("Move to…", () => chooseSpace(state, item, load)),
      button("Undo save", () => confirm("Undo save?", [el("p", "", "Undo the latest save of “" + item.title + "”? The conversation stays in place.")],
        "Undo save", async () => {
          await request("undoSave", { id: item.id, revisionId: item.revisionId });
          load();
        }, true), "danger")));
    dialog(item.title, ...body);
  }
  async function load() {
    list.replaceChildren(el("p", "muted", "Loading files…"));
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
            button(item.kind === "note" ? "Details" : "Versions", () => inspect(item))),
            item.text && el("p", "snippet", item.text), el("small", "", date(item.createdAt))));
        }
        if (!list.childElementCount) list.append(el("p", "muted", q ? "No matching items." : "No saved items in this Space yet."));
      };
      filter.oninput = show;
      show();
    } catch (error) {
      list.replaceChildren(button("Retry", load, "secondary"));
      report(error);
    }
  }
  load();
  return el("section", "stack", el("div", "row", el("h2", "grow", "Files"),
    button("New note", () => note(), "secondary", "add"), tool("Refresh files", "refresh", load)), filter, list);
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
  let state;
  function show(next) {
    const sections = { history: ["History", history], files: ["Files", library], spaces: ["Spaces", settings] };
    sections.storage = [storageTitle, storage.showSettings];
    sections.watches = [t("Watches", "Obserwowane"), watches];
    section = Object.hasOwn(sections, next) ? next : "history";
    nav.replaceChildren();
    for (const [id, [label]] of Object.entries(sections)) {
      const b = button(label, () => show(id));
      b.ariaCurrent = id === section ? "page" : null;
      nav.append(b);
    }
    content.replaceChildren(sections[section][1](state));
  }
  return { dispose: storage.dispose, update(next) {
    const previous = state;
    state = next;
    const space = currentSpace(state);
    const available = state.libraryAvailable && !state.offline && space;
    const sourceChange = previous && (previous.accessRevision !== state.accessRevision ||
      JSON.stringify(currentSpace(previous)) !== JSON.stringify(space) ||
      previous.spaces.some(old => old.visibleToOthers && !state.spaces.some(s => s.id === old.id && s.visibleToOthers)));
    if (previous && (!available || sourceChange)) reset();
    storage.update(state);
    header.replaceChildren(el("h1", "grow", "Spaces"));
    if (!available) {
      nav.replaceChildren();
      content.replaceChildren(el("p", "warning", state.error || (state.homeOffline ? "Tet is offline. Spaces will reconnect automatically." : "Spaces is unavailable on " + state.host + ".")));
      return;
    }
    if (state.spaces.filter(s => !s.archived).length > 1) {
      header.append(button(space.name, () => chooseSpace({ ...state, section }), "secondary", "spaces"));
    }
    const spaceId = state.spaceId;
    header.append(button("Tet", () => request("openTet", { spaceId })),
      button("New thread", () => request("newThread", { spaceId }), "accent", "add"));
    if (previous && state.section !== previous.section) section = state.section;
    if (section === "storage" && storage.panel.isConnected) return;
    const current = content.querySelector("input[type=search]");
    if (current && !sourceChange && previous?.section === state.section && !!previous?.feeds?.length === !!state.feeds?.length &&
        JSON.stringify(previous.spaces) === JSON.stringify(state.spaces)) {
      if (section === "history" && previous.query === state.query) return;
      if (section === "files" && previous.libraryRevision === state.libraryRevision) return;
    }
    const focused = document.activeElement === current;
    show(section);
    if (current && previous?.query === state.query && previous?.section === state.section) {
      const input = content.querySelector("input[type=search]");
      if (input) {
        input.value = current.value;
        input.dispatchEvent(new Event("input"));
        if (focused) input.focus();
      }
    }
  } };
}

// SPDX-License-Identifier: MPL-2.0
import { date, el, locale, t } from "./ui.js";

const units = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]];
const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
const weekdays = [1, 2, 3, 4, 5, 6, 0];
const dayName = index => weekday.format(new Date(Date.UTC(2023, 0, 1 + index)));
const outcomes = {
  accepted: t("Accepted", "Przyjęto"), dispatch_failed: t("Couldn’t start", "Nie udało się uruchomić"),
  duplicate: t("Duplicate", "Powtórzenie"), coalesced: t("Joined with another request", "Połączono z innym żądaniem"),
  rejected_signature: t("Wrong signature", "Błędny podpis"), disabled: t("Task was off", "Zadanie było wyłączone"),
  rate_limited: t("Too many requests", "Za dużo żądań"), expired: t("Too old", "Zbyt stare"),
  filtered: t("Filtered out", "Pominięto przez filtr"),
};
const row = (...children) => el("div", "integration-row", ...children);

function interval(everyMs) {
  const [unit, size] = units.find(([, size]) => everyMs % size === 0) ?? units.at(-1);
  return { unit, value: everyMs / size };
}

function when({ schedule }, timeZone) {
  if (schedule.type === "webhook") return t("When its webhook is called", "Po wywołaniu webhooka");
  if (schedule.type === "once") return t("Once, ", "Raz, ") + date(schedule.runAt);
  if (schedule.type === "interval") {
    const { unit, value } = interval(schedule.everyMs);
    return t("Every ", "Co ") + new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits: 1 }).format(value);
  }
  const days = weekdays.filter(index => !schedule.weekdays?.length || schedule.weekdays.includes(index));
  const names = days.length === 7 ? t("Every day", "Codziennie") :
    days.join() === "1,2,3,4,5" ? t("Weekdays", "W dni robocze") : days.map(dayName).join(", ");
  // The host reads the time in its own zone.
  const zone = timeZone && timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? " (" + timeZone + ")" : "";
  return names + ", " + schedule.timeOfDay + zone;
}

function lastRun({ status, lastRunAt }) {
  if (status === "running") return t("Working", "W toku");
  if (status === "queued") return t("Queued", "W kolejce");
  if (status === "never" || !lastRunAt) return t("Hasn’t run yet", "Jeszcze nie działało");
  return (status === "failed" ? t("Last run failed · ", "Ostatnie uruchomienie nieudane · ") :
    t("Last run succeeded · ", "Ostatnie uruchomienie udane · ")) + date(lastRunAt);
}

function input(type, value) {
  const field = el("input");
  field.type = type;
  field.autocomplete = "off";
  field.required = true;
  field.value = value;
  return field;
}

function timing(schedule) {
  if (schedule.type === "interval") {
    const { unit, value } = interval(schedule.everyMs);
    const amount = input("number", value), choice = el("select");
    amount.min = 0;
    amount.step = "any";
    for (const [id, label] of [["minute", t("minutes", "minuty")], ["hour", t("hours", "godziny")], ["day", t("days", "dni")]])
      choice.append(Object.assign(el("option", "", label), { value: id }));
    choice.value = unit;
    choice.ariaLabel = t("Unit", "Jednostka");
    return { fields: [el("label", "", t("Runs every", "Uruchamiaj co"), row(amount, choice))],
      read() {
        const everyMs = Math.round(amount.value * Object.fromEntries(units)[choice.value]);
        if (everyMs < 60_000) throw new Error(t("Choose at least one minute.", "Wybierz przynajmniej minutę."));
        return { type: "interval", everyMs };
      } };
  }
  if (schedule.type === "fixed_time") {
    const time = input("time", schedule.timeOfDay.padStart(5, "0"));
    const checks = weekdays.map(index => {
      const check = el("input");
      check.type = "checkbox";
      check.checked = !schedule.weekdays?.length || schedule.weekdays.includes(index);
      return { index, check, label: el("label", "integration-row", check, dayName(index)) };
    });
    return { fields: [el("label", "", t("Time", "Godzina"), time),
      el("fieldset", "", el("legend", "", t("Days", "Dni")), row(...checks.map(item => item.label)))],
    read() {
      const days = checks.filter(item => item.check.checked).map(item => item.index);
      if (!days.length) throw new Error(t("Choose at least one day.", "Wybierz przynajmniej jeden dzień."));
      return { type: "fixed_time", timeOfDay: time.value, ...(days.length < 7 && { weekdays: days }) };
    } };
  }
  if (schedule.type === "once") {
    const at = new Date(schedule.runAt);
    const time = input("datetime-local", new Date(at - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16));
    return { fields: [el("label", "", t("Runs at", "Uruchom"), time)],
      read: () => ({ type: "once", runAt: new Date(time.value).toISOString() }) };
  }
  return { fields: [], read: () => undefined };
}

// `computers()` lists the connected hosts and `call(environmentId, params)` reaches one of them.
export function scheduledTasks(root, { computers, call, threadTitle, openThread, signal }) {
  const status = el("p", "warning"), offline = el("div"), content = el("div");
  status.role = "status";
  root.className = "integrations scheduled-tasks";
  root.replaceChildren(status, offline, content);
  content.append(el("p", "muted", t("Loading…", "Wczytywanie…")));
  const open = new Set(), hosts = new Map();
  let editing, drawn, busy = false, timer, pass = 0;

  async function run(action) {
    if (busy) return;
    busy = true;
    content.ariaBusy = "true";
    status.textContent = "";
    try {
      await action();
    } catch (error) {
      if (!signal.aborted && error.name !== "AbortError") status.textContent = error.message;
    } finally {
      busy = false;
      content.ariaBusy = "false";
    }
  }

  function button(task, label, action, style = "secondary") {
    const node = el("button", style, label);
    node.type = "button";
    node.dataset.key = task.key + label;
    node.onclick = () => run(action);
    return node;
  }

  async function change(task, op, params) {
    await call(task.host.environmentId, { op, id: task.id, ...params });
    await load();
  }

  function editor(task) {
    const title = input("text", task.title);
    const time = timing(task.schedule);
    const background = el("input");
    background.type = "checkbox";
    background.checked = !!task.background;
    const save = el("button", "primary", t("Save", "Zapisz"));
    const form = el("form", "integration-stack", el("label", "", t("Name", "Nazwa"), title), ...time.fields,
      task.background !== undefined && el("label", "integration-row", background, t("In the background", "W tle")),
      row(save, button(task, t("Cancel", "Anuluj"), () => { editing = null; draw(true); })));
    form.onsubmit = event => {
      event.preventDefault();
      run(async () => {
        const params = { title: title.value.trim(), schedule: time.read(),
          ...(task.background !== undefined && task.background !== background.checked && { background: background.checked }) };
        await call(task.host.environmentId, { op: "edit", id: task.id, ...params });
        editing = null;
        await load();
      });
    };
    return form;
  }

  function deliveries(task) {
    const list = el("div", "scheduled-deliveries", el("strong", "", t("Last deliveries", "Ostatnie wywołania")));
    call(task.host.environmentId, { op: "deliveries", id: task.id }).then(rows => {
      if (!rows.length) list.append(el("small", "muted", t("None yet", "Jeszcze żadnych")));
      for (const { receivedAt, outcome, error } of rows)
        list.append(el("small", outcome === "accepted" ? "" : "muted",
          [date(receivedAt), outcomes[outcome] ?? outcome, error].filter(Boolean).join(" · ")));
    }, () => list.append(el("small", "muted", t("Couldn’t load deliveries.", "Nie udało się wczytać wywołań."))));
    return list;
  }

  function details(task) {
    const { threadId, host, schedule } = task;
    const target = threadId || task.lastRunThreadId;
    const thread = threadId && (threadTitle(host.environmentId, threadId) || t("Untitled", "Bez tytułu"));
    return [
      el("div", "scheduled-prompt", task.prompt),
      task.lastRunError && el("p", "warning", task.lastRunError),
      el("small", "muted", thread ? t("Reports to: ", "Odpowiada w wątku: ") + thread :
        t("Starts a new thread for each run.", "Każde uruchomienie zaczyna nowy wątek.")),
      schedule.type === "webhook" && deliveries(task),
      row(
        target && button(task, threadId ? t("Open thread", "Otwórz wątek") : t("Open last thread", "Otwórz ostatni wątek"), () => openThread(host.environmentId, target)),
        schedule.type !== "webhook" && button(task, t("Run now", "Uruchom teraz"), () => change(task, "run")),
        button(task, t("Edit", "Edytuj"), () => { editing = task.key; draw(true); }),
        button(task, t("Delete", "Usuń"), async () => {
          if (window.confirm(t("Delete “" + task.title + "”? It won’t run again. Its threads stay.",
            "Usunąć „" + task.title + "”? Nie uruchomi się więcej. Jego wątki zostaną."))) await change(task, "delete");
        }, "danger")),
    ];
  }

  function item(task, several) {
    const { key, host, enabled, status: state } = task;
    const next = !enabled ? t("Off", "Wyłączone") :
      task.nextRunAt && task.schedule.type !== "once" && t("next ", "następne ") + date(task.nextRunAt);
    const body = el("div", "integration-stack");
    const summary = el("summary", "", el("span", "", el("strong", "", task.title),
      el("small", "scheduled-line muted", task.prompt),
      el("small", "", [several && host.name, when(task, host.timeZone), task.background && t("In the background", "W tle"), next].filter(Boolean).join(" · ")),
      el("small", state === "failed" ? "warning" : "muted", lastRun(task)),
      task.blockedByPolicy && el("small", "warning", task.blockedByPolicy)));
    summary.dataset.key = key;
    const box = el("details", "", summary, body);
    const fill = () => { if (!body.hasChildNodes()) body.append(...(editing === key ? [editor(task)] : details(task)).filter(Boolean)); };
    box.open = open.has(key);
    if (box.open) fill();
    box.ontoggle = () => {
      if (box.open) { open.add(key); fill(); } else if (box.isConnected) open.delete(key);
    };
    const toggle = el("input");
    toggle.type = "checkbox";
    toggle.role = "switch";
    toggle.checked = enabled;
    toggle.ariaLabel = t("On: ", "Włączone: ") + task.title;
    toggle.dataset.key = key + "switch";
    toggle.onchange = () => busy ? toggle.checked = enabled : run(async () => {
      try { await change(task, "enable", { enabled: toggle.checked }); }
      catch (error) { toggle.checked = enabled; throw error; }
    });
    return el("div", "scheduled-task", box, toggle);
  }

  function draw(force) {
    const listed = [...hosts.values()];
    const tasks = listed.flatMap(host => (host.tasks ?? []).map(task =>
      ({ ...task, host, key: JSON.stringify([host.environmentId, task.id]) })));
    // A form keeps what was typed. The next pass shows the changes.
    if (editing && !tasks.some(task => task.key === editing)) editing = null;
    else if (editing && !force) return;
    const failing = task => Number(task.status === "failed");
    const due = task => task.enabled ? Date.parse(task.nextRunAt) || Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
    tasks.sort((a, b) => failing(b) - failing(a) || due(a) - due(b) || a.title.localeCompare(b.title));
    const next = JSON.stringify([tasks, listed.map(({ name, error, loading }) => [name, error, loading])]);
    if (next === drawn && !force) return;
    drawn = next;
    offline.replaceChildren(...listed.filter(host => host.error).map(host => el("p", "muted", host.error)));
    const focused = document.activeElement?.dataset?.key;
    content.replaceChildren(...tasks.map(task => item(task, listed.length > 1)));
    if (!tasks.length) content.append(el("p", "muted", listed.some(host => host.loading) ? t("Loading…", "Wczytywanie…") :
      listed.every(host => host.error) ? t("Connect a computer to see its scheduled tasks.", "Połącz komputer, żeby zobaczyć jego zaplanowane zadania.") :
        t("No scheduled tasks. To add one, ask an agent, for example: “Check the build every weekday at 9:00”.",
          "Brak zaplanowanych zadań. Żeby dodać zadanie, poproś agenta, na przykład: „Sprawdzaj build w dni robocze o 9:00”.")));
    if (editing && force) content.querySelector("form input")?.focus();
    else if (focused) [...content.querySelectorAll("[data-key]")].find(node => node.dataset.key === focused)?.focus();
  }

  async function read(host, current) {
    const { environmentId, name, ready } = host;
    let next;
    try {
      if (!ready) throw Object.assign(new Error(), { status: 503 });
      next = { ...host, ...await call(environmentId, { op: "list" }) };
    } catch (error) {
      next = { ...host, error: error.status === 426 ?
        t("Update Nostreka AI on " + name + " to see its scheduled tasks.", "Zaktualizuj Nostreka AI na komputerze " + name + ", żeby zobaczyć jego zaplanowane zadania.") :
        error.status === 503 ? name + t(" is offline.", " jest offline.") :
          name + ": " + t("couldn’t load tasks.", "nie udało się wczytać zadań.") };
    }
    if (signal.aborted || current !== pass) return;
    hosts.set(environmentId, next);
    draw();
  }

  async function load() {
    clearTimeout(timer);
    const current = ++pass;
    const list = computers();
    for (const id of hosts.keys()) if (!list.some(host => host.environmentId === id)) hosts.delete(id);
    for (const host of list) if (!hosts.has(host.environmentId)) hosts.set(host.environmentId, { ...host, loading: true });
    draw();
    await Promise.all(list.map(host => read(host, current)));
    if (!signal.aborted && current === pass) timer = setTimeout(poll, 15_000);
  }

  // Runs end on their own. Refresh while someone is looking.
  function poll() {
    clearTimeout(timer);
    if (signal.aborted) return;
    if (document.hidden || busy) timer = setTimeout(poll, 15_000);
    else load();
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  load();
  return { refresh: poll };
}

// SPDX-License-Identifier: MPL-2.0
// Tet's own settings. The desktop has them in Settings. The web app has no Settings page and shows them under Watches.
import { button, el, field, t } from "./ui.js";
import { tetModel } from "./tet-model.js";

export const tetSettingsTitle = t("Tet’s settings", "Ustawienia Teta");
const saving = t("Saving…", "Zapisuję…"), saved = t("Saved", "Zapisano");
const notSaved = t("Couldn’t save. Check the connection and try again.",
  "Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.");
const unconfirmed = t("Tet’s home didn’t confirm this. Check the connection and reopen this section.",
  "Dom Teta tego nie potwierdził. Sprawdź połączenie i otwórz tę sekcję ponownie.");

// The client waits minutes for an answer. A person looking at a setting should hear sooner that none is coming.
function answer(promise) {
  const late = Promise.withResolvers();
  const timer = setTimeout(late.reject, 20_000);
  return Promise.race([promise, late.promise]).finally(() => clearTimeout(timer));
}

// The desktop's errors come from another global, so the outcome is noted here and never read from an error's type.
// The home answers an unknown request with 400, and a grant that doesn't know it with 403.
const read = (call, method) => answer(call(method, {})).then(value => ({ value }),
  error => error?.status === 400 || error?.status === 403 ? { refused: true } : { lost: true });

// A lost answer says nothing about what the home has, so ask before saying that a change failed.
async function save(call, method, change, settings) {
  try { return { settings: { ...settings, ...await answer(call(method, change)) } }; } catch {
    const { value } = await read(call, method);
    if (!value) return { settings, problem: unconfirmed };
    return { settings: { ...settings, ...value }, problem: Object.keys(change).some(key => value[key] !== change[key]) && notSaved };
  }
}

const again = retry => button(t("Try again", "Spróbuj ponownie"), retry, "secondary");
export function tetProblem(title, detail, ...actions) {
  const note = el("div", "tet-problem", el("strong", "", title), el("p", "", detail),
    actions.length > 0 && el("div", "row wrap actions", ...actions));
  note.setAttribute("role", "status");
  return note;
}

/** Says that Tet's home can't be reached and what helps. Nothing on the page can be read or saved then. */
export const tetUnreachable = retry => tetProblem(t("Can’t reach Tet’s home", "Brak połączenia z domem Teta"),
  t("Nothing can be shown or changed here until it’s back. Check that the computer where Tet runs is on and that Nostreka AI works there.",
    "Dopóki nie wróci, nie można tu nic zobaczyć ani zmienić. Sprawdź, czy komputer, na którym działa Tet, jest włączony i czy działa na nim Nostreka AI."), again(retry));

function group(title, ...children) {
  const status = el("small", "muted");
  status.setAttribute("role", "status");
  const box = el("section", "tet-group", el("h2", "", title), el("div", "rows tet-rows", ...children), status);
  return { box, say(text, failed = false) {
    status.className = failed ? "warning" : "muted";
    status.textContent = text;
  } };
}

function choice(id, title, detail) {
  const input = el("input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  const name = el("span", "", title), hint = el("small", "", detail);
  name.id = "tet-" + id;
  hint.id = name.id + "-hint";
  input.setAttribute("aria-labelledby", name.id);
  input.setAttribute("aria-describedby", hint.id);
  return { input, row: el("label", "choice role-switch", el("span", "", name, hint), input) };
}

// What Tet does with a model while nobody is waiting. Each switch saves at once.
function initiative(settings, call, openMemory) {
  const rows = {
    work: choice("work", t("Background work", "Praca w tle"),
      t("Memory, ideas and the checks you ask for run on Tet’s model, also when you’re away. This uses some of your model limit. Reminders and recurring tasks always work.",
        "Pamięć, pomysły i sprawdzanie tego, o co prosisz, działają na modelu Teta także wtedy, gdy nie rozmawiacie. Zużywa to trochę limitu modeli. Przypomnienia i zadania cykliczne działają zawsze.")),
    memory: choice("memory", t("Memory", "Pamięć"),
      t("Tet keeps short notes about you and uses them in conversation. What you write while this is off stays out of them.",
        "Tet prowadzi krótkie notatki o Tobie i korzysta z nich w rozmowie. To, co napiszesz przy wyłączonej pamięci, do nich nie trafi.")),
    ...(typeof settings.ideas === "boolean" && { ideas: choice("ideas", t("Ideas", "Pomysły"),
      t("Tet suggests things on its own, based on your threads and connected sources.",
        "Tet sam podsuwa propozycje na podstawie wątków i podłączonych źródeł.")) }),
  };
  const pages = openMemory && el("div", "row", el("span", "grow", t("What Tet remembers", "Co Tet pamięta"),
    el("small", "", t("You can correct or remove every entry.", "Możesz poprawić albo usunąć każdy wpis."))),
  button(t("Open", "Otwórz"), openMemory, "secondary"));
  if (pages) pages.lastChild.ariaLabel = t("Open what Tet remembers", "Otwórz to, co Tet pamięta");
  const { box, say } = group(t("Memory and initiative", "Pamięć i inicjatywa"),
    rows.work.row, rows.memory.row, pages, rows.ideas?.row);
  function show() {
    for (const [name, { input }] of Object.entries(rows)) {
      input.checked = settings[name];
      input.disabled = name !== "work" && !settings.work;
    }
  }
  for (const [name, { input }] of Object.entries(rows)) {
    input.addEventListener("change", async () => {
      say(saving);
      for (const other of Object.values(rows)) other.input.disabled = true;
      let problem;
      ({ settings, problem } = await save(call, "backgroundSettings", { [name]: input.checked }, settings));
      show();
      // Disabling the switch took the focus away. Give it back unless the person moved on.
      if (document.activeElement === document.body) input.focus();
      say(problem || (settings.work ? saved :
        saved + ". " + t("Memory and ideas need background work.", "Pamięć i pomysły potrzebują pracy w tle.")), !!problem);
    });
  }
  show();
  if (!settings.work) say(t("Memory and ideas need background work.", "Pamięć i pomysły potrzebują pracy w tle."));
  return box;
}

// Tet's quiet hours for every Space. Saved as soon as a time changes.
function quietHours(settings, call) {
  const time = label => {
    const input = field(label);
    input.type = "time";
    input.required = true;
    return input;
  };
  const { input: on, row } = choice("quiet", t("Keep quiet between these times", "Nie odzywaj się w tych godzinach"),
    t("Tet's suggestions and phone notifications wait until quiet hours end. Reminders you set for that time still arrive.",
      "Propozycje Teta i powiadomienia na telefon czekają do końca ciszy. Przypomnienia ustawione na ten czas przychodzą normalnie."));
  const from = time(t("Quiet from", "Cisza od")), to = time(t("Quiet until", "Cisza do"));
  const elsewhere = settings.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
  const times = el("div", "row wrap tet-times", from, el("span", "", "–"), to, elsewhere && el("small", "", settings.timeZone));
  const { box, say } = group(t("Quiet hours", "Godziny ciszy"), row, times);
  function show() {
    const off = settings.start === settings.end;
    on.checked = !off;
    times.hidden = off;
    from.value = off ? "22:00" : settings.start;
    to.value = off ? "08:00" : settings.end;
  }
  let latest = 0;
  async function change() {
    times.hidden = !on.checked;
    const next = on.checked ? { start: from.value, end: to.value } : { start: "00:00", end: "00:00" };
    if (on.checked && (!next.start || !next.end || next.start === next.end))
      return say(t("Not saved yet. Enter two different times.", "Jeszcze nie zapisano. Podaj dwie różne godziny."), true);
    say(saving);
    const id = ++latest;
    const result = await save(call, "quietHours", next, settings);
    if (id !== latest) return;
    settings = result.settings;
    if (result.problem) show();
    say(result.problem || saved, !!result.problem);
  }
  for (const input of [on, from, to]) input.addEventListener("change", change);
  show();
  return box;
}

/**
 * Tet's model and usage, memory, ideas, background work and quiet hours. `call(method, params)` reaches Tet's home and
 * `openMemory` shows what Tet remembers. A home that can't be reached or is too old says so instead of showing less.
 */
export function tetSettings({ call, openMemory, usage = false }) {
  const root = el("div", "tet-settings");
  async function load() {
    const loading = el("p", "muted", t("Loading…", "Wczytuję…"));
    loading.setAttribute("role", "status");
    root.replaceChildren(loading);
    const answers = await Promise.all(["tetModel", "backgroundSettings", "quietHours"].map(method => read(call, method)));
    if (answers.every(({ lost }) => lost)) return root.replaceChildren(tetUnreachable(load));
    // Refusing everything can also mean that access ended.
    if (answers.every(({ refused }) => refused)) return root.replaceChildren(tetProblem(
      t("Tet’s home didn’t share its settings", "Dom Teta nie udostępnił ustawień"),
      t("Lock Fleet and unlock it again. If that doesn’t help, update Nostreka AI on the computer where Tet runs.",
        "Zablokuj Flotę i odblokuj ją ponownie. Jeśli to nie pomoże, zaktualizuj Nostreka AI na komputerze, na którym działa Tet."), again(load)));
    const [model, background, hours] = answers;
    const sections = [], missing = [], silent = [];
    const absent = ({ lost }, name) => (lost ? silent : missing).push(name);
    if (model.value?.providers) {
      const section = tetModel(model.value, params => call("tetModel", params));
      if (usage) section.querySelector("details").open = true;
      sections.push(group(t("Conversation", "Rozmowa"), section).box);
    } else absent(model, t("Tet’s model and token usage", "model Teta i zużycie tokenów"));
    if (typeof background.value?.work === "boolean") {
      sections.push(initiative(background.value, call, openMemory));
      if (typeof background.value.ideas !== "boolean") missing.push(t("ideas", "pomysły"));
    } else absent(background, t("memory, ideas and background work", "pamięć, pomysły i praca w tle"));
    if (hours.value?.start) sections.push(quietHours(hours.value, call));
    else absent(hours, t("quiet hours", "godziny ciszy"));
    if (silent.length) sections.push(tetProblem(t("Tet’s home didn’t answer everything", "Dom Teta nie odpowiedział na wszystko"),
      t("These couldn’t be loaded: ", "Nie udało się wczytać: ") + silent.join(", ") + ".", again(load)));
    if (missing.length) sections.push(tetProblem(t("Tet’s home runs an older version", "Dom Teta ma starszą wersję"),
      t("Update Nostreka AI on the computer where Tet runs. Until then these aren’t available here: ",
        "Zaktualizuj Nostreka AI na komputerze, na którym działa Tet. Do tego czasu nie są tu dostępne: ") + missing.join(", ") + "."));
    root.replaceChildren(...sections);
  }
  void load();
  return root;
}

// SPDX-License-Identifier: MPL-2.0
import { call } from "./bridge.js";

// The desktop app names its language on the page. The web follows the reader's browser.
const { locale: app } = document.documentElement.dataset;
const pl = app ? /^pl\b/i.test(app) : /^pl\b|-PL$/i.test(navigator.language);
if (pl) document.documentElement.lang = "pl";
export const locale = app || (pl ? "pl" : /^en\b/i.test(navigator.language) ? navigator.language : "en");
export const t = (english, polish) => pl ? polish : english;

export function el(tag, className = "", ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(c => c != null && c !== false));
  return node;
}

const paths = {
  terminal: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2zM7 8l3 3-3 3m5 1h5",
  account: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0M6 18q6-7 12 0",
  moon: "M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  background: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.2 2",
  failed: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M15 9l-6 6m0-6 6 6",
  limit: "M5 19a10 10 0 1 1 14 0M12 13l4-5",
  waiting: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 3v.1",
  filter: "M3 6h18M6 12h12M10 18h4",
  add: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6 6 18",
  send: "M12 19V5m-6 6 6-6 6 6",
  back: "M15 18l-6-6 6-6",
  done: "M5 13l4 4L19 7",
  down: "M12 5v14m-6-6 6 6 6-6",
  refresh: "M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 15 3M4 13a8 8 0 0 0 15 3",
  stop: "M6 6h12v12H6z",
  pause: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M10 9v6m4-6v6",
  panel: "M3 4h18v16H3zM14 4v16",
  split: "M3 4h18v16H3zM12 4v16",
  preview: "M2 12q5-7 10-7t10 7q-5 7-10 7T2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  threads: "M11 5h8a2 2 0 0 1 2 2v13l-4-4H9a2 2 0 0 1-2-2v-2M3 3h12v8H7l-4 4z",
  attach: "M20 11 11 20a6 6 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 6-6 14 0 20 6-6 6-14 0-20Z",
  tab: "M3 5h18v14H3zM3 9h18M6 7h3",
  inProgress: "M21 12a9 9 0 1 1-9-9M16 4l1 .5M20 7l.5 1",
  ready: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  closed: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M8 12l3 3 5-6",
  spaces: "M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5",
  folder: "M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
  file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4",
  open: "M6 18 18 6M8 6h10v10",
  smile: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 10v.5m6-.5v.5M8.5 14q3.5 4 7 0",
  more: "M5 12h.2M12 12h.2M19 12h.2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  watch: "M5 10a7 7 0 1 1 14 0c0 3 1 5 2 7H3c1-2 2-4 2-7M10 20q2 2 4 0",
  bookmark: "M5 3h14v18l-7-5-7 5z",
  fleet: "M4 6h16v10H4zM2 19h20M8 10h2m4 0h2",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
};

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  if (name === "more") path.setAttribute("stroke-width", "3.5");
  svg.append(path);
  return svg;
}

export function openSpaceButton(space, action) {
  const label = t("Open", "Otwórz");
  const open = button(label, action, "accent", "open");
  open.ariaLabel = label + " · " + space.name;
  return open;
}

export function button(label, action, className = "", symbol) {
  const b = el("button", className, symbol && icon(symbol), label);
  b.type = "button";
  b.addEventListener("click", () => run(b, action));
  return b;
}

export function tool(label, symbol, action) {
  const b = button("", action, "tool", symbol);
  b.title = b.ariaLabel = label;
  return b;
}

export function field(placeholder, multiline = false, value = "") {
  const input = el(multiline ? "textarea" : "input");
  input.autocomplete = "off";
  input.ariaLabel = input.placeholder = placeholder;
  input.value = value;
  return input;
}

const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
export function date(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return dateTime.format(d);
}

export function size(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return bytes.toLocaleString(locale, { maximumFractionDigits: 1 }) + " " + units[unit];
}

let noticeTimer;
export function notice(message, ...actions) {
  clearTimeout(noticeTimer);
  noticeTimer = undefined;
  const bar = document.querySelector("#notice");
  bar.replaceChildren();
  if (message) bar.append(el("span", "", message), ...actions, tool(t("Dismiss", "Zamknij"), "close", () => notice()));
}

// Take back what no longer applies, unless something else is shown by now.
export function withdraw(...messages) {
  if (messages.includes(document.querySelector("#notice")?.firstChild?.textContent)) notice();
}

export function flash(message) {
  if (message) {
    notice(message);
    noticeTimer = setTimeout(notice, 3500);
  } else if (noticeTimer) notice();
}

export const sendLater = t("You can send when the connection returns. Your draft stays here.",
  "Wyślesz, gdy wróci połączenie. Szkic zostaje tutaj.");

export const noConfirmation = tet => tet ?
  t("No confirmation received. Check the conversation before sending again.", "Brak potwierdzenia. Sprawdź rozmowę przed ponownym wysłaniem.") :
  t("No confirmation received. Check the thread before sending again.", "Brak potwierdzenia. Sprawdź wątek przed ponownym wysłaniem.");
export const noBrowserAccess = t("This device has no access to remote tabs. Turn it on in Fleet in Nostreka on a computer, or sign in here again.",
  "To urządzenie nie ma dostępu do zdalnych kart. Włącz go we Flocie w Nostrece na komputerze albo zaloguj się tu ponownie.");
export const notSent = t("The message wasn’t sent. Send it again.", "Wiadomość nie została wysłana. Wyślij ją ponownie.");

// Hosts and the browser report a lost connection in English. Hosts of other versions still send the older wording.
const incomplete = "Nie udało się wczytać całego wątku.";
const unconfirmed = "Brak potwierdzenia. Sprawdź wątek przed ponowną próbą.";
const threadChanged = "Wątek się zmienił. Spróbuj ponownie.";
const hostErrors = {
  "Couldn’t load the whole thread.": incomplete,
  "Couldn’t load the whole conversation.": incomplete,
  "Access changed.": "Dostęp się zmienił. Spróbuj ponownie.",
  "Access to this computer is unavailable.": "Brak dostępu do tego komputera.",
  "Unavailable through the Tet home.": "Dom Teta tego nie udostępnia.",
  "Update Nostreka AI on this computer.": "Zaktualizuj Nostreka AI na tym komputerze.",
  "Reconnect to the computer.": "Połącz się ponownie z tym komputerem.",
  "Reconnect to the selected computer.": "Połącz się ponownie z wybranym komputerem.",
  "Thread unavailable.": "Wątek jest niedostępny.",
  "Thread access ended.": "Dostęp do wątku wygasł.",
  "Thread changed.": threadChanged,
  "This thread changed.": threadChanged,
  "The thread changed.": threadChanged,
  "This conversation changed.": threadChanged,
  "This view changed.": "Widok się zmienił. Spróbuj ponownie.",
  "This request changed.": "Ta prośba się zmieniła. Spróbuj ponownie.",
  "This question changed.": "To pytanie się zmieniło. Spróbuj ponownie.",
  "The thread changed. Review your message.": "Wątek się zmienił. Sprawdź swoją wiadomość.",
  "History changed. Reopen this thread.": "Historia się zmieniła. Otwórz wątek ponownie.",
  "This thread is read-only.": "Ten wątek jest tylko do odczytu.",
  "Wait for the thread to load.": "Poczekaj, aż wątek się wczyta.",
  "Write a message first.": "Najpierw wpisz wiadomość.",
  "Message unavailable.": "Ta wiadomość jest niedostępna.",
  "This reply is unavailable.": "Ta odpowiedź jest niedostępna.",
  "This message can’t be sent again.": "Tej wiadomości nie można wysłać ponownie.",
  "Wait for context compaction to finish before steering the thread.": "Poczekaj, aż skończy się skracanie kontekstu.",
  "This message cannot be sent now.": "Nie można teraz wysłać tej wiadomości.",
  "This message is no longer queued.": "Tej wiadomości nie ma już w kolejce.",
  "This message is being sent.": "Ta wiadomość jest właśnie wysyłana.",
  "Choose an available model before sending.": "Przed wysłaniem wybierz dostępny model.",
  "These files are too large to wait for a connection. Your draft is still here.": "Te pliki są za duże, żeby czekać na połączenie. Szkic zostaje tutaj.",
  "This message changed. Review the queue.": "Ta wiadomość się zmieniła. Sprawdź kolejkę.",
  "This view cannot send now.": "Teraz nie można stąd wysłać wiadomości.",
  "This turn cannot be retried now.": "Teraz nie można powtórzyć tej odpowiedzi.",
  "This run ended. Your draft is still here.": "Ten przebieg się zakończył. Szkic zostaje tutaj.",
  "This run ended.": "Ten przebieg się zakończył.",
  "This command is unavailable now.": "To polecenie jest teraz niedostępne.",
  "This mode is unavailable.": "Ten tryb jest niedostępny.",
  "This model or option is unavailable.": "Ten model lub opcja są niedostępne.",
  "This model or its options are no longer available. Review your choice.": "Ten model lub jego opcje nie są już dostępne. Sprawdź wybór.",
  "This model has reached its limit. Your draft is still here.": "Ten model osiągnął limit. Szkic zostaje tutaj.",
  "No model is ready on this computer.": "Na tym komputerze żaden model nie jest gotowy.",
  "The permissions available here changed. Review them before sending.": "Dostępne uprawnienia się zmieniły. Sprawdź je przed wysłaniem.",
  "This attachment is unavailable.": "Ten załącznik jest niedostępny.",
  "This attachment changed. Choose it again.": "Ten załącznik się zmienił. Wybierz go ponownie.",
  "File not found.": "Nie znaleziono pliku.",
  "File changed.": "Plik się zmienił. Spróbuj ponownie.",
  "File access unavailable.": "Brak dostępu do plików.",
  "Storage access ended.": "Dostęp do plików wygasł.",
  "Space storage is unavailable.": "Pliki tego Space są niedostępne.",
  "Space unavailable.": "Ten Space jest niedostępny.",
  "Space not found.": "Nie znaleziono tego Space.",
  "Restore this Space to make changes.": "Ten Space jest w archiwum. Przywróć go, żeby wprowadzać zmiany.",
  "This Space already has a file with this name. Rename one of them and try again.":
    "W tym Space jest już plik o tej nazwie. Zmień nazwę jednego z nich i spróbuj ponownie.",
  "Space files live on a remote storage host.": "Pliki tego Space są na innym komputerze. Stąd nie można tego zrobić.",
  "No previous version available to undo.": "Nie ma wcześniejszej wersji, do której można wrócić.",
  "A Tet conversation cannot be moved between Spaces.": "Rozmowy z Tetem nie można przenieść do innego Space.",
  "The task has open subtasks.": "To zadanie ma otwarte podzadania. Najpierw zamknij je.",
  "The task has changed. Open it again.": "Zadanie zmieniło się w międzyczasie. Otwórz je ponownie.",
  "The task is already closed.": "To zadanie jest już zamknięte.",
  "Task unavailable.": "To zadanie jest niedostępne.",
  "Tasks project unavailable.": "Projekt jest niedostępny.",
  "Tasks ledger is unavailable.": "Zadania są chwilowo niedostępne.",
  "Read-only Space.": "Ten Space jest tylko do odczytu.",
  "Project unavailable.": "Projekt jest niedostępny.",
  "Cannot change the folder in this thread.": "W tym wątku nie można teraz zmienić folderu.",
  "Dictation is unavailable.": "Dyktowanie jest niedostępne.",
  "Browser access ended.": "Dostęp do przeglądarki wygasł.",
  "This remote tab has expired.": "Ta zdalna karta wygasła.",
  "This remote tab is no longer available.": "Ta zdalna karta nie jest już dostępna.",
  "No confirmation received. Check the conversation before sending again.": noConfirmation(true),
  "No confirmation received. Check the thread before sending again.": noConfirmation(false),
  "The message wasn’t sent. Send it again.": notSent,
  "The request could not be completed. Check your connection and try again.": "Nie udało się. Sprawdź połączenie i spróbuj ponownie.",
  "No confirmation received. Check the thread before repeating this action.": unconfirmed,
  "No confirmation received. Check the conversation before repeating this action.": unconfirmed,
  "The action is unavailable. Try again.": "Nie udało się. Spróbuj ponownie.",
  "Move this project's threads to another Space first.": "Najpierw przenieś wątki tego projektu do innego Space.",
  "Tet must be online to keep this thread in its Space.": "Tet musi być online, żeby wątek pozostał w swoim Space.",
};
export function hostError(message) {
  if (!pl) return message;
  const [, name, draft] = /^(.+) is offline\.?( Your draft is still here\.| Try again when it reconnects\.)?$/.exec(message) ?? [];
  if (!name) return hostErrors[message] ?? message;
  return (/^(This|That|The|The selected|A required) (computer|host)$/.test(name) ? "Ten komputer" :
    /^(The computer with these files|Storage host)$/.test(name) ? "Komputer z tymi plikami" : name) + " jest offline." +
    (draft?.startsWith(" Your") ? " Szkic zostaje tutaj." : "");
}

export function report(error) {
  if (error.name === "AbortError") return;
  const target = document.querySelector("dialog[open] [role=alert], #library:not([hidden]) .guidance [role=alert]");
  if (target) target.textContent = hostError(error.message);
  else notice(hostError(error.message));
}

// In-flight lookups must not repopulate the UI after access or context changes.
let generation = 0;
// Moving the thread on screen changes its Space, which draws the view again. The move, its notice and its chooser outlive
// that, and end with the thread itself.
let subject = 0;
function removeDialog() {
  // Leave dialogs that belong to the page. They have an id.
  const box = document.querySelector("body > dialog:not([id])");
  box?.close();
  box?.remove();
}

export function reset(sameSubject = false) {
  generation++;
  if (!sameSubject || !document.querySelector("dialog.move[open]")) removeDialog();
  if (sameSubject) return;
  subject++;
  notice();
}

async function during(current, method, params) {
  const started = current();
  try {
    return await call(method, params);
  } finally {
    if (current() !== started) throw new DOMException("View changed", "AbortError");
  }
}
export const request = (method, params = {}) => during(() => generation, method, params);
export const requestMove = (method, params = {}) => during(() => subject, method, params);

export async function run(control, action) {
  if (control.ariaBusy === "true") return;
  control.ariaBusy = "true";
  try {
    await action();
  } catch (error) {
    report(error);
  } finally {
    control.ariaBusy = "false";
  }
}

export function dialog(title, ...children) {
  removeDialog();
  const header = el("header", "row", el("h2", "grow", title), tool(t("Close", "Zamknij"), "close", () => box.close()));
  const error = el("p", "warning");
  error.role = "alert";
  const box = el("dialog", "", header, ...children, error);
  box.setAttribute("aria-label", title);
  box.addEventListener("close", () => box.remove());
  document.body.append(box);
  box.showModal();
  return box;
}

export function confirm(title, children, label, action, destructive = false) {
  const accept = button(label, async () => {
    await action();
    box.close();
  }, destructive ? "danger" : "primary");
  const cancel = button(t("Cancel", "Anuluj"), () => box.close());
  const box = dialog(title, ...children, el("div", "row end", cancel, accept));
  (box.querySelector("input:not([type=checkbox]),textarea,select") || cancel).focus();
  return box;
}

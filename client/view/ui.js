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
  picture: "M3 5h18v14H3zM3 16l5-5 5 5 3-3 5 4M16 9h.1",
  open: "M6 18 18 6M8 6h10v10",
  smile: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 10v.5m6-.5v.5M8.5 14q3.5 4 7 0",
  more: "M5 12h.2M12 12h.2M19 12h.2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  watch: "M5 10a7 7 0 1 1 14 0c0 3 1 5 2 7H3c1-2 2-4 2-7M10 20q2 2 4 0",
  bookmark: "M5 3h14v18l-7-5-7 5z",
  fleet: "M4 6h16v10H4zM2 19h20M8 10h2m4 0h2",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5",
  lines: "M3 5h18M3 10h18M3 15h18M3 20h18",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
  sliders: "M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6",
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
const dayMonth = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" });
const shortTime = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
export function date(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return dateTime.format(d);
}
export function untilDate(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return dayMonth.format(d);
}
export function relTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const midnight = new Date().setHours(0, 0, 0, 0);
  if (ts >= midnight) return t("today at ", "dzisiaj o ") + shortTime.format(d);
  if (ts >= new Date(midnight - 1).setHours(0, 0, 0, 0)) return t("yesterday at ", "wczoraj o ") + shortTime.format(d);
  return dateTime.format(d);
}
export function formatMoveCode(code) {
  return typeof code === "string" && code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : "";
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
  "Enter a port from 1 to 65535.": "Wpisz port od 1 do 65535.",
  "Public links are unavailable on this computer.": "Ten komputer nie może teraz utworzyć linku publicznego.",
  "Public links are not available right now. Try again in a moment.": "Linki publiczne chwilowo nie działają. Spróbuj ponownie za chwilę.",
  "This account may not publish links.": "To konto nie może tworzyć linków publicznych.",
  "The preview tunnel is turned off on this Seszat server.": "Tunel podglądu jest wyłączony na tym komputerze.",
  "This is the Seszat server's own port, which cannot be shared.": "To port samej Nostreki. Nie można go udostępnić.",
  "Nothing is listening on this port. Start the development server first.": "Na tym porcie nic nie działa. Najpierw uruchom serwer.",
  "There are already 16 public links. Revoke one first.": "Jest już 16 linków publicznych. Najpierw wyłącz któryś z nich.",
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
  "Links need a computer connected to an up-to-date Nostreka Connect.":
    "Komputer z tymi plikami musi być połączony z aktualnym Nostreka Connect.",
  "Too many links. Withdraw one first.": "Linków jest już za dużo. Cofnij któryś z nich.",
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
  const box = dialog(title, ...children, el("div", "row wrap end", cancel, accept));
  (box.querySelector("input:not([type=checkbox]),textarea,select") || cancel).focus();
  return box;
}

// Fields for the Fleet passphrase. Suggested words get six numbered fields, a person's own passphrase gets one.
const allWords = [0, 1, 2, 3, 4, 5];
const wordsIn = text => text.normalize("NFKC").split(/[^\p{L}]+/u).filter(Boolean);

export const phraseUnchecked = t("Couldn’t check the passphrase. Check your connection and try again.",
  "Nie udało się sprawdzić frazy. Sprawdź połączenie i spróbuj ponownie.");

// `submit` runs after Enter in the last field. `manager` lets password managers fill and save the passphrase.
export function passphraseField({ submit, manager = false, title = t("Fleet passphrase", "Fraza Floty") }) {
  const node = el("div", "passphrase");
  let kind, asked = allWords, inputs = [], whole;

  function changed() {
    // A manager saves one password, not six words.
    if (whole) whole.value = inputs.every(input => input.value) ? field.value : "";
  }
  // A pasted or filled passphrase goes to all fields, with or without its numbers.
  function spread(text, from = 0) {
    const words = wordsIn(text);
    if (!words.length) return;
    if (words.length >= allWords.length) inputs.forEach((input, i) => { input.value = words[asked[i]]; });
    else inputs.slice(from).forEach((input, i) => { if (words[i]) input.value = words[i]; });
    changed();
    field.focus();
  }

  function wordInput(position, index) {
    const input = Object.assign(el("input"), { type: "text", autocomplete: "off", autocapitalize: "none", spellcheck: false,
      ariaLabel: t("Word", "Słowo") + " " + (position + 1) });
    input.setAttribute("autocorrect", "off");
    input.translate = false;
    input.addEventListener("input", event => {
      if (event.isComposing) return;
      if (wordsIn(input.value).length > 1) return spread(input.value, index);
      // A space, hyphen or comma ends the word.
      if (/\p{L}[^\p{L}]+$/u.test(input.value)) {
        [input.value] = wordsIn(input.value);
        inputs[index + 1]?.focus();
      }
      changed();
    });
    input.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (index + 1 < inputs.length) inputs[index + 1].focus();
        else if (!event.repeat) submit();
      } else if (event.key === "Backspace" && !input.value && index) {
        event.preventDefault();
        inputs[index - 1].focus();
      }
    });
    return input;
  }

  function secret() {
    const input = Object.assign(el("input"), { type: "password", spellcheck: false,
      autocomplete: manager ? "current-password" : "off" });
    if (manager) input.name = "fleet-passphrase";
    return input;
  }

  const field = {
    node,
    get kind() { return kind; },
    // Words are joined the way every client derives the key from them.
    get value() {
      return kind === "words" ? inputs.map(input => wordsIn(input.value).join(" ").toLowerCase()).join(" ") : inputs[0].value;
    },
    // What is missing, before anything is checked.
    get problem() {
      if (inputs.every(input => input.value.trim())) return "";
      if (kind !== "words") return t("Enter the passphrase.", "Wpisz frazę.");
      return asked.length === 2 ? t("Fill in both words.", "Uzupełnij oba słowa.")
        : t("Fill in all six words.", "Uzupełnij wszystkie sześć słów.");
    },
    get wrong() {
      if (kind !== "words") return t("Passphrase doesn’t match. Try again.", "Fraza nie pasuje. Spróbuj ponownie.");
      return asked.length === 2 ? t("The words don’t match. Check your copy.", "Słowa się nie zgadzają. Sprawdź zapis.")
        : t("Passphrase doesn’t match. Check the spelling and word order.", "Fraza nie pasuje. Sprawdź pisownię i kolejność słów.");
    },
    get empty() { return inputs.every(input => !input.value); },
    set disabled(value) { for (const input of inputs) input.disabled = value; },
    clear() {
      for (const input of inputs) input.value = "";
      if (whole) whole.value = "";
    },
    focus() {
      const input = inputs.find(input => !input.value) ?? inputs[0];
      input.focus();
      if (kind !== "words") input.select();
    },
    show(next = "own", positions = allWords) {
      kind = next;
      asked = positions;
      whole = undefined;
      // A manager would otherwise offer the password of the sign-in account.
      const account = manager && Object.assign(el("input"), { type: "text", name: "username", autocomplete: "username",
        value: "Nostreka Fleet", readOnly: true, hidden: true });
      if (kind !== "words") {
        const input = secret();
        inputs = [input];
        input.addEventListener("keydown", event => {
          if (event.key !== "Enter" || event.isComposing || event.repeat) return;
          event.preventDefault();
          event.stopPropagation();
          submit();
        });
        const toggle = Object.assign(el("button", "plain", t("Show", "Pokaż")), { type: "button" });
        toggle.addEventListener("click", () => {
          const hidden = input.type === "password";
          input.type = hidden ? "text" : "password";
          toggle.textContent = hidden ? t("Hide", "Ukryj") : t("Show", "Pokaż");
        });
        input.ariaLabel = title;
        node.replaceChildren(...[account, el("span", "passphrase-label", title), el("div", "passphrase-own", input, toggle)].filter(Boolean));
        return;
      }
      inputs = asked.map(wordInput);
      const whole6 = asked.length === allWords.length;
      if (manager && whole6) {
        whole = secret();
        whole.className = "passphrase-whole";
        whole.tabIndex = -1;
        whole.ariaHidden = "true";
        whole.addEventListener("input", () => spread(whole.value));
      }
      const paste = whole6 && Object.assign(el("button", "plain", t("Paste all", "Wklej całą")), { type: "button" });
      if (paste) paste.addEventListener("click", async () => {
        const text = await navigator.clipboard.readText().catch(() => "");
        if (text) spread(text);
        else field.focus();
      });
      const heading = whole6 ? title : t(`Word ${asked[0] + 1} and word ${asked[1] + 1}`, `Słowo ${asked[0] + 1} i słowo ${asked[1] + 1}`);
      const cells = el("div", "passphrase-words", ...inputs.map((input, i) =>
        el("label", "", el("span", "", String(asked[i] + 1)), input)));
      cells.role = "group";
      cells.ariaLabel = heading;
      node.replaceChildren(...[account, whole, el("div", "passphrase-head", el("span", "passphrase-label", heading), paste), cells].filter(Boolean));
    },
  };
  field.show();
  return field;
}

export function phoneBiometryLabel(biometry) {
  return biometry === "face-id" ? "Face ID" : t("fingerprint or face", "odcisk palca lub twarz");
}

// Minimal ISO/IEC 18004 QR Code (Byte mode, EC level L, versions 1-14) rendered as an inline SVG.
const QR_EC_L = [
  null,
  [19, 7, 1, 0], [34, 10, 1, 0], [55, 15, 1, 0], [80, 20, 1, 0],
  [108, 26, 1, 0], [136, 18, 2, 0], [156, 20, 2, 0], [194, 24, 2, 0],
  [232, 30, 2, 0], [274, 18, 2, 2], [324, 20, 4, 0], [370, 24, 2, 2],
  [428, 26, 4, 0], [461, 30, 3, 1],
];
const QR_ALIGN = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66],
];
const QR_EXP = new Uint8Array(512);
const QR_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  QR_EXP[i] = QR_EXP[i + 255] = x;
  QR_LOG[x] = i;
  x = (x << 1) ^ (x & 128 ? 0x11d : 0);
}
function qrRs(data, ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gen[j] ? QR_EXP[QR_LOG[gen[j]] + i] : 0;
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= QR_EXP[QR_LOG[gen[i + 1]] + QR_LOG[factor]];
    }
  }
  return rem;
}
function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  for (; ver < QR_EC_L.length; ver++) {
    const hdr = ver < 10 ? 2 : 3;
    if (bytes.length + hdr <= QR_EC_L[ver][0]) break;
  }
  if (ver >= QR_EC_L.length) throw new Error("QR payload too long.");
  const [totalData, ecPerBlock, g1, g2] = QR_EC_L[ver];
  const bits = [];
  const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const cap = totalData * 8;
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  for (let pad = 0; bits.length < cap; pad ^= 1) push(pad ? 0x11 : 0xec, 8);
  const code = new Uint8Array(totalData);
  for (let i = 0; i < totalData; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    code[i] = b;
  }
  const blocks = g1 + g2;
  const shortLen = Math.floor(totalData / blocks);
  const dBlocks = [], eBlocks = [];
  let pos = 0;
  for (let i = 0; i < blocks; i++) {
    const len = shortLen + (i >= g1 ? 1 : 0);
    const slice = code.subarray(pos, pos + len);
    pos += len;
    dBlocks.push(slice);
    eBlocks.push(qrRs(slice, ecPerBlock));
  }
  const stream = [];
  for (let i = 0; i < shortLen + 1; i++) for (const b of dBlocks) if (i < b.length) stream.push(b[i]);
  for (let i = 0; i < ecPerBlock; i++) for (const b of eBlocks) stream.push(b[i]);
  const size = ver * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size));
  const fixed = Array.from({ length: size }, () => new Uint8Array(size));
  const set = (r, c, v) => { grid[r][c] = v ? 1 : 0; fixed[r][c] = 1; };
  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      if (r0 + r < 0 || r0 + r >= size || c0 + c < 0 || c0 + c >= size) continue;
      const on = r >= 0 && r <= 6 && c >= 0 && c <= 6 &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      set(r0 + r, c0 + c, on);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  const ap = QR_ALIGN[ver];
  for (const r0 of ap) for (const c0 of ap) {
    if (fixed[r0][c0]) continue;
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) {
      set(r0 + r, c0 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    }
  }
  for (let i = 8; i < size - 8; i++) {
    if (!fixed[6][i]) set(6, i, i % 2 === 0);
    if (!fixed[i][6]) set(i, 6, i % 2 === 0);
  }
  set(size - 8, 8, 1);
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { fixed[8][i] = 1; fixed[i][8] = 1; }
    if (i < 8) { fixed[8][size - 1 - i] = 1; fixed[size - 1 - i][8] = 1; }
  }
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      set(Math.floor(i / 3), size - 11 + (i % 3), bit);
      set(size - 11 + (i % 3), Math.floor(i / 3), bit);
    }
  }
  // Place data bits with mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let d = 0; d < 2; d++) {
        const c = right - d;
        if (fixed[r][c]) continue;
        const bit = bitIdx < stream.length * 8 ? (stream[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
        bitIdx++;
        grid[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0);
      }
    }
  }
  // Format info: EC level L (01), mask 0 (000) -> 0b01000 = 8 -> BCH + XOR 0x5412 = 0x77c4
  const fmt = 0x77c4;
  for (let i = 0; i <= 5; i++) set(8, i, (fmt >>> (14 - i)) & 1);
  set(8, 7, (fmt >>> 8) & 1);
  set(8, 8, (fmt >>> 7) & 1);
  set(7, 8, (fmt >>> 6) & 1);
  for (let i = 9; i < 15; i++) set(14 - i, 8, (fmt >>> (14 - i)) & 1);
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, (fmt >>> i) & 1);
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, (fmt >>> i) & 1);
  return { size, grid };
}

export function qrSvg(text, label = t("QR code", "Kod QR")) {
  const { size, grid } = qrMatrix(text);
  const pad = 4;
  const total = size + pad * 2;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  // Whole pixels for each module. A camera cannot read uneven ones.
  svg.style.width = total * 5 + "px";
  svg.style.height = "auto";
  svg.style.maxWidth = "100%";
  svg.style.borderRadius = "12px";
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  // Pages outline every icon, which would fill the gaps of the code.
  svg.style.stroke = "none";
  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  svg.append(bg);
  let d = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) d += `M${c + pad},${r + pad}h1v1h-1z`;
    }
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#000000");
  svg.append(path);
  return svg;
}

// Words a new Fleet passphrase is made of (EFF short list without "yo-yo", CC BY 4.0).
// Clients never look typed words up here, so changing the list does not affect existing passphrases.
const fleetWords = `
acid acorn acre acts afar affix aged agent agile aging agony ahead aide aids aim ajar alarm alias alibi alien
alike alive aloe aloft aloha alone amend amino ample amuse angel anger angle ankle apple april apron aqua area
arena argue arise armed armor army aroma array arson art ashen ashes atlas atom attic audio avert avoid awake
award awoke axis bacon badge bagel baggy baked baker balmy banjo barge barn bash basil bask batch bath baton
bats blade blank blast blaze bleak blend bless blimp blink bloat blob blog blot blunt blurt blush boast boat
body boil bok bolt boned boney bonus bony book booth boots boss botch both boxer breed bribe brick bride brim
bring brink brisk broad broil broke brook broom brush buck bud buggy bulge bulk bully bunch bunny bunt bush
bust busy buzz cable cache cadet cage cake calm cameo canal candy cane canon cape card cargo carol carry carve
case cash cause cedar chain chair chant chaos charm chase cheek cheer chef chess chest chew chief chili chill
chip chomp chop chow chuck chump chunk churn chute cider cinch city civic civil clad claim clamp clap clash
clasp class claw clay clean clear cleat cleft clerk click cling clink clip cloak clock clone cloth cloud clump
coach coast coat cod coil coke cola cold colt coma come comic comma cone cope copy coral cork cost cot couch
cough cover cozy craft cramp crane crank crate crave crawl crazy creme crepe crept crib cried crisp crook crop
cross crowd crown crumb crush crust cub cult cupid cure curl curry curse curve curvy cushy cut cycle dab dad
daily dairy daisy dance dandy darn dart dash data date dawn deaf deal dean debit debt debug decaf decal decay
deck decor decoy deed delay denim dense dent depth derby desk dial diary dice dig dill dime dimly diner dingy
disco dish disk ditch ditzy dizzy dock dodge doing doll dome donor donut dose dot dove down dowry doze drab
drama drank draw dress dried drift drill drive drone droop drove drown drum dry duck duct dude dug duke duo
dusk dust duty dwarf dwell eagle early earth easel east eaten eats ebay ebony ebook echo edge eel eject elbow
elder elf elk elm elope elude elves email emit empty emu enter entry envoy equal erase error erupt essay etch
evade even evict evil evoke exact exit fable faced fact fade fall false fancy fang fax feast feed femur fence
fend ferry fetal fetch fever fiber fifth fifty film filth final finch fit five flag flaky flame flap flask
fled flick fling flint flip flirt float flock flop floss flyer foam foe fog foil folic folk food fool found
fox foyer frail frame fray fresh fried frill frisk from front frost froth frown froze fruit gag gains gala
game gap gas gave gear gecko geek gem genre gift gig gills given giver glad glass glide gloss glove glow glue
goal going golf gong good gooey goofy gore gown grab grain grant grape graph grasp grass grave gravy gray
green greet grew grid grief grill grip grit groom grope growl grub grunt guide gulf gulp gummy guru gush gut
guy habit half halo halt happy harm hash hasty hatch hate haven hazel hazy heap heat heave hedge hefty help
herbs hers hub hug hula hull human humid hump hung hunk hunt hurry hurt hush hut ice icing icon icy igloo
image ion iron islam issue item ivory ivy jab jam jaws jazz jeep jelly jet jiffy job jog jolly jolt jot joy
judge juice juicy july jumbo jump junky juror jury keep keg kept kick kilt king kite kitty kiwi knee knelt
koala kung ladle lady lair lake lance land lapel large lash lasso last latch late lazy left legal lemon lend
lens lent level lever lid life lift lilac lily limb limes line lint lion lip list lived liver lunar lunch lung
lurch lure lurk lying lyric mace maker malt mama mango manor many map march mardi marry mash match mate math
moan mocha moist mold mom moody mop morse most motor motto mount mouse mousy mouth move movie mower mud mug
mulch mule mull mumbo mummy mural muse music musky mute nacho nag nail name nanny nap navy near neat neon nerd
nest net next niece ninth nutty oak oasis oat ocean oil old olive omen onion only ooze opal open opera opt
otter ouch ounce outer oval oven owl ozone pace pagan pager palm panda panic pants panty paper park party
pasta patch path patio payer pecan penny pep perch perky perm pest petal petri petty photo plank plant plaza
plead plot plow pluck plug plus poach pod poem poet pogo point poise poker polar polio polka polo pond pony
poppy pork poser pouch pound pout power prank press print prior prism prize probe prong proof props prude
prune pry pug pull pulp pulse puma punch punk pupil puppy purr purse push putt quack quake query quiet quill
quilt quit quota quote rabid race rack radar radio raft rage raid rail rake rally ramp ranch range rank rant
rash raven reach react ream rebel recap relax relay relic remix repay repel reply rerun reset rhyme rice rich
ride rigid rigor rinse riot ripen rise risk ritzy rival river roast robe robin rock rogue roman romp rope
rover royal ruby rug ruin rule runny rush rust rut sadly sage said saint salad salon salsa salt same sandy
santa satin sauna saved savor sax say scale scam scan scare scarf scary scoff scold scoop scoot scope score
scorn scout scowl scrap scrub scuba scuff sect sedan self send sepia serve set seven shack shade shady shaft
shaky sham shape share sharp shed sheep sheet shelf shell shine shiny ship shirt shock shop shore shout shove
shown showy shred shrug shun shush shut shy sift silk silly silo sip siren sixth size skate skew skid skier
skies skip skirt skit sky slab slack slain slam slang slash slate slaw sled sleek sleep sleet slept slice
slick slimy sling slip slit slob slot slug slum slurp slush small smash smell smile smirk smog snack snap
snare snarl sneak sneer sniff snore snort snout snowy snub snuff speak speed spend spent spew spied spill
spiny spoil spoke spoof spool spoon sport spot spout spray spree spur squad squat squid stack staff stage
stain stall stamp stand stank stark start stash state stays steam steep stem step stew stick sting stir stock
stole stomp stony stood stool stoop stop storm stout stove straw stray strut stuck stud stuff stump stung
stunt suds sugar sulk surf sushi swab swan swarm sway swear sweat sweep swell swept swim swing swipe swirl
swoop swore syrup tacky taco tag take tall talon tamer tank taper taps tarot tart task taste tasty taunt thank
thaw theft theme thigh thing think thong thorn those throb thud thumb thump thus tiara tidal tidy tiger tile
tilt tint tiny trace track trade train trait trap trash tray treat tree trek trend trial tribe trick trio
trout truce truck trump trunk try tug tulip tummy turf tusk tutor tutu tux tweak tweet twice twine twins twirl
twist uncle uncut undo unify union unit untie upon upper urban used user usher utter value vapor vegan venue
verse vest veto vice video view viral virus visa visor vixen vocal voice void volt voter vowel wad wafer wager
wages wagon wake walk wand wasp watch water wavy wheat whiff whole whoop wick widen widow width wife wifi wilt
wimp wind wing wink wipe wired wiry wise wish wispy wok wolf womb wool woozy word work worry wound woven wrath
wreck wrist xerox yahoo yam yard year yeast yelp yield yodel yoga yoyo yummy zebra zero zesty zippy zone zoom
`.trim().split(/\s+/);

export function suggestPhrase() {
  const chosen = new Set();
  while (chosen.size < 6) {
    const [value] = crypto.getRandomValues(new Uint32Array(1));
    chosen.add(fleetWords[value % fleetWords.length]);
  }
  return [...chosen].join(" ");
}

export function askedWords() {
  const [a, b] = crypto.getRandomValues(new Uint32Array(2));
  const first = a % 6, second = (first + 1 + b % 5) % 6;
  return [first, second].sort();
}

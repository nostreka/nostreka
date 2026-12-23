// SPDX-License-Identifier: MPL-2.0
import { el, size, t } from "./ui.js";

// Names and key pages of the services the engine can use.
const services = {
  openai: ["OpenAI", "https://platform.openai.com/api-keys"],
  xai: ["xAI", "https://console.x.ai"],
  openrouter: ["OpenRouter", "https://openrouter.ai/keys"],
  elevenlabs: ["ElevenLabs", "https://elevenlabs.io/app/settings/api-keys"],
};
export const serviceName = engine => services[engine]?.[0];
const prefer = navigator.language.toLowerCase().split("-")[0];

function button(label, action, className = "") {
  const control = el("button", className, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

/** The choice of what a computer transcribes with. The first press in a conversation and Settings both show it.
 *  `call` reaches the computer's `dictation.*` management methods. `changed` gets every state read from it. */
export function dictationSetup(root, { call, signal, changed, openLink }) {
  const status = el("p");
  status.setAttribute("role", "status");
  const name = "dictation-" + crypto.randomUUID();
  let state, picked, provider, editing = false, timer, working = false;
  signal.addEventListener("abort", () => clearTimeout(timer));

  const say = (text = "", error = false) => { status.className = error ? "error" : ""; status.textContent = text; };
  const active = ({ model }) => model.state === "downloading" || model.state === "verifying";

  async function load() {
    clearTimeout(timer);
    const next = await call("dictation.state", { prefer });
    if (signal.aborted) return;
    state = next;
    picked ??= state.engine && (state.engine === "local" ? "local" : "online");
    provider ??= services[state.engine] ? state.engine : Object.keys(services).find(id => state.keys[id]) ?? "openai";
    // A typed key survives the progress of a download, also when the person looks elsewhere.
    const key = root.querySelector("input[type=password]");
    if (!key || (!key.value && key !== document.activeElement)) render();
    changed?.(state);
    if (active(state)) timer = setTimeout(() => load().catch(() => {}), 1000);
  }

  async function act(action) {
    if (working) return;
    working = true;
    root.inert = true;
    say();
    try {
      await action();
      await load();
    } catch {
      if (!signal.aborted) say(t("Couldn’t save. Check the connection and try again.",
        "Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie."), true);
    } finally {
      working = false;
      root.inert = false;
    }
  }

  function option(id, title, hint, body) {
    const input = el("input");
    input.type = "radio";
    input.name = name;
    input.checked = picked === id;
    input.addEventListener("change", () => { picked = id; render(); root.querySelector("input:checked")?.focus(); });
    return el("section", "dictation-option", el("label", "", input, el("span", "", el("strong", "", title), el("small", "", hint))),
      picked === id && el("div", "dictation-body", ...body()));
  }

  function local() {
    const { engine, model } = state;
    const chosen = engine === "local";
    if (active(state)) {
      const bar = el("progress");
      bar.max = model.size;
      bar.value = model.downloaded ?? 0;
      bar.ariaLabel = t("Download progress", "Postęp pobierania");
      return [bar, el("p", "", model.state === "verifying" ? t("Checking the download…", "Sprawdzam pobrany plik…") :
        t("Downloading: ", "Pobieram: ") + size(model.downloaded ?? 0) + t(" of ", " z ") + size(model.size) +
        t(". You can leave this open or close it.", ". Możesz to zostawić otwarte albo zamknąć.")),
      button(t("Cancel download", "Anuluj pobieranie"), () => act(() => call("dictation.cancel", { prefer })))];
    }
    if (model.state === "installed") return [
      chosen ? el("p", "", t("Ready. Model: ", "Gotowe. Model: ") + model.name + " · " + size(model.size)) :
        button(t("Use the local model", "Używaj lokalnego modelu"), () => act(() => call("dictation.choose", { engine: "local", prefer })), "primary"),
      button(t("Remove from this computer", "Usuń z komputera"), () => act(() => call("dictation.remove", { prefer }))),
    ];
    return [model.failed && el("p", "error", t("The download didn’t finish. Try again and it continues where it stopped.",
      "Pobieranie nie zostało dokończone. Spróbuj ponownie, a ruszy od miejsca, w którym stanęło.")),
    button(t("Download ", "Pobierz ") + size(model.size), () => act(async () => {
      await call("dictation.choose", { engine: "local", prefer });
      await call("dictation.download", { prefer });
    }), "primary"), el("small", "", model.name)];
  }

  function online() {
    const chosen = state.engine === provider, saved = state.keys[provider];
    const select = el("select");
    select.ariaLabel = t("Service", "Usługa");
    for (const [id, [label]] of Object.entries(services)) select.append(Object.assign(el("option", "", label), { value: id }));
    select.value = provider;
    select.addEventListener("change", () => { provider = select.value; editing = false; render(); });
    if (saved && !editing) return [select,
      chosen ? el("p", "", t("Ready. Recordings go to ", "Gotowe. Nagrania trafiają do ") + serviceName(provider) + ".") :
        button(t("Use ", "Używaj ") + serviceName(provider), () => act(() => call("dictation.choose", { engine: provider, prefer })), "primary"),
      button(t("Replace key", "Zmień klucz"), () => { editing = true; render(); }),
      button(t("Remove key", "Usuń klucz"), () => act(() => call("dictation.setKey", { provider, key: null })))];
    const key = el("input");
    key.type = "password";
    key.autocomplete = "off";
    key.spellcheck = false;
    key.placeholder = key.ariaLabel = t("API key", "Klucz API") + " · " + serviceName(provider);
    const link = el("a", "", t("Get a key", "Skąd wziąć klucz"));
    link.href = services[provider][1];
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    // The browser's own pages cannot open a web page by themselves.
    if (openLink) link.addEventListener("click", event => { event.preventDefault(); openLink(link.href); });
    const save = button(t("Use ", "Używaj ") + serviceName(provider), () => {
      const value = key.value.trim();
      if (!value) return key.focus();
      return act(async () => {
        key.blur();
        await call("dictation.setKey", { provider, key: value });
        key.value = "";
        editing = false;
        await call("dictation.choose", { engine: provider, prefer });
      });
    }, "primary");
    key.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); save.click(); } });
    return [select, key, save, link, el("small", "", t("The key stays on this computer and is never shown again.",
      "Klucz zostaje na tym komputerze i nikt go już nie zobaczy."))];
  }

  function render() {
    root.replaceChildren(
      option("local", t("Local model", "Lokalny model"),
        t("One download, no account. The recording stays on your computers.",
          "Jedno pobranie, bez konta. Nagranie zostaje na Twoich komputerach."), local),
      option("online", t("Online service", "Usługa online"),
        t("Uses your own key. The recording goes to the company you pick.",
          "Działa z Twoim kluczem. Nagranie trafia do wybranej firmy."), online),
      status);
  }
  root.classList.add("dictation-setup");
  return { load };
}

/** Settings add the language and, on the desktop, the microphone. On the web the browser's own prompt picks it. */
export function dictationSettings(root, { call, signal, microphone, openLink }) {
  const setup = el("div"), language = el("select"), device = el("select");
  const status = el("p");
  status.setAttribute("role", "status");
  const names = new Intl.DisplayNames(t("en", "pl"), { type: "language" });
  const codes = "ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl no pl pt ro ru sk sv th tr uk ur vi zh".split(" ");
  language.append(Object.assign(el("option", "", t("Detect automatically", "Wykrywaj automatycznie")), { value: "auto" }),
    ...codes.map(code => Object.assign(el("option", "", names.of(code)), { value: code }))
      .sort((a, b) => a.textContent.localeCompare(b.textContent, t("en", "pl"))));
  let saved;
  const view = dictationSetup(setup, { call, signal, openLink, changed(state) { saved = state; language.value = state.language; } });
  language.addEventListener("change", async () => {
    status.textContent = "";
    try {
      await call("dictation.choose", { language: language.value, prefer: navigator.language.toLowerCase().split("-")[0] });
      await view.load();
    } catch {
      if (signal.aborted) return;
      language.value = saved.language;
      status.textContent = t("Couldn’t save the language. Try again.", "Nie udało się zapisać języka. Spróbuj ponownie.");
    }
  });
  async function devices() {
    const list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audioinput" && d.label);
    if (signal.aborted) return;
    const wanted = microphone.get(), labels = [...new Set(list.map(d => d.label))];
    // An unplugged microphone keeps its place, so the choice returns with it.
    if (wanted && !labels.includes(wanted)) labels.push(wanted);
    device.replaceChildren(Object.assign(el("option", "", t("System default", "Domyślny systemowy")), { value: "" }),
      ...labels.map(label => Object.assign(el("option", "", label), { value: label })));
    device.value = wanted;
    // The browser names microphones only after one was opened. A visit to this page is no reason to open it.
    choose.hidden = list.length > 0;
    device.hidden = !choose.hidden;
    current.textContent = choose.hidden ? "" : wanted || t("System default", "Domyślny systemowy");
  }
  const current = el("span"), choose = button(t("Choose a microphone", "Wybierz mikrofon"), async () => {
    micStatus.textContent = "";
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(track => track.stop());
      await devices();
      device.focus();
    } catch { micStatus.textContent = t("No microphone found.", "Nie znaleziono mikrofonu."); }
  });
  const micStatus = el("p");
  micStatus.setAttribute("role", "status");
  device.addEventListener("change", () => microphone.set(device.value));
  if (microphone) navigator.mediaDevices.addEventListener("devicechange", () => devices().catch(() => {}), { signal });
  root.classList.add("dictation-settings");
  root.append(setup,
    el("section", "", el("label", "", t("Language", "Język"), language),
      el("small", "", t("A set language helps with short recordings. The local model may need another download for it.",
        "Ustawiony język pomaga przy krótkich nagraniach. Lokalny model może wymagać do niego kolejnego pobrania.")), status),
    microphone ? el("section", "", el("label", "", t("Microphone in this browser", "Mikrofon w tej przeglądarce"), device),
      el("div", "row", current, choose), micStatus) : "",
    el("p", "", flowHint()));
  return { load: () => Promise.all([view.load(), microphone && devices()]) };
}

export const flowHint = () => t("Using Wispr Flow or a similar app? It types into the message box by itself, so you don’t need to set anything up here.",
  "Używasz Wispr Flow albo podobnej aplikacji? Sama wpisuje tekst w pole wiadomości, więc nie musisz tu nic ustawiać.");

// SPDX-License-Identifier: MPL-2.0
import { button, confirm, dialog, el, field, notice, request, t } from "./ui.js";
import { moveTitle, moveBlock, openHandoff } from "./request-cards.jsx";
import { memoryTitle, showMemory } from "./memory.js";
import { guidanceAction } from "./guidance.js";
import { chooseSpace, chooseThreadProject, currentSpace, onlySpaces, showReminders } from "./spaces.js";

export const connectProvider = t("Connect a provider", "Połącz dostawcę");

export function providers(state, focus) {
  if (state.platform !== "web" || state.computerSettings) return request("openProviderSettings");
  const status = el("p", "muted");
  status.role = "status";
  const host = el("bdi", "", state.host);
  const box = dialog(connectProvider,
    state.currentModel ?
      el("p", "", t("The owner can check the selected provider and its connection on ",
        "Właściciel może sprawdzić wybranego dostawcę i połączenie na komputerze "), host, ".") :
      el("p", "", t("On ", "Na komputerze "), host, t(", the owner installs an agent CLI and signs in to it: Codex with ",
        " właściciel instaluje CLI agenta i loguje się w nim: do Codexa poleceniem "), el("code", "", "codex login"),
        t(", Claude Code with ", ", do Claude Code poleceniem "), el("code", "", "claude"), "."),
    el("p", "", t("In Pro, select the model from the provider you want to use.",
      "W widoku Pro wybierz model u właściwego dostawcy.")), status,
    button(t("Check again", "Sprawdź ponownie"), async () => {
      const available = await request("checkProviders");
      if (!box.open || !box.isConnected) return;
      if (available) {
        box.close();
        focus();
      } else {
        status.textContent = t("No model selected or available here. Check the list in Pro.",
          "Nie wybrano modelu lub jest niedostępny. Sprawdź listę w Pro.");
      }
    }, "primary"));
}

function task(title, label, method, ref, hosts = []) {
  const input = field(method === "askMemory" ? t("What should I look up?", "Co mam znaleźć?") : t("Instructions", "Polecenie"), true);
  input.rows = 4;
  const fields = [input];
  let target;
  if (hosts.length) {
    target = el("select");
    for (const [index, host] of hosts.entries()) {
      const option = el("option", "", host.name, !host.ready && " · Offline");
      option.value = host.environmentId;
      option.disabled = !host.ready;
      target.append(option);
    }
    target.selectedIndex = 0;
    fields.push(el("label", "", t("Run on", "Uruchom na"), target));
  }
  confirm(title, fields, label, async () => {
    const text = input.value.trim();
    if (!text) throw new Error(t("Write a message first.", "Najpierw wpisz wiadomość."));
    if (target && !hosts[target.selectedIndex]?.ready) throw new Error(t("Choose an available computer.", "Wybierz dostępny komputer."));
    const params = method === "askMemory" ? { question: text } : { ref, text };
    if (target) params.targetEnvironmentId = target.value;
    await request(method, params);
  });
}

export function work(job, offline) {
  const row = el("section", "job row wrap",
    button(job.title, () => request("openRef", { ref: job.ref }), "file grow", "open"),
    el("small", "", job.status));
  if (job.running && !offline) {
    row.append(button(t("Redirect", "Zmień polecenie"), () => task(job.title, t("Send", "Wyślij"), "steerWork", job.ref)),
      button(t("Stop", "Zatrzymaj"), () => request("stopWork", { ref: job.ref }), "secondary", "stop"));
  }
  return row;
}

const searchTitle = t("History search", "Wyszukiwanie w historii");

async function searchSettings() {
  const { provider, managed, homeKey, ready, failed } = await request("searchSettings");
  const key = field(t("OpenAI API key", "Klucz API OpenAI"));
  key.type = "password";
  const local = el("input"), openai = el("input");
  function option(input, value, title, detail) {
    input.type = "radio";
    input.name = "embeddings";
    input.checked = value === provider;
    input.disabled = managed;
    return el("label", "row", input, el("span", "", el("strong", "", title), el("small", "", detail)));
  }
  const options = el("fieldset", "stack",
    option(local, "local", t("On Tet’s computer", "Na komputerze Teta"),
      t("Tet downloads the model once (135 MB). Your history stays on that computer.",
        "Tet pobiera model raz (135 MB). Historia zostaje na tym komputerze.")),
    option(openai, "openai", "OpenAI",
      t("Tet sends past and new messages, notes, library text and search questions to OpenAI. API charges apply.",
        "Tet wysyła do OpenAI stare i nowe wiadomości, notatki, teksty z biblioteki i pytania. Korzystanie z API jest płatne.")));
  const status = el("small", failed ? "warning" : "");
  const message = failed ?
    t("Indexing failed. Tet will retry automatically.", "Nie udało się utworzyć indeksu. Tet spróbuje ponownie.") : ready ?
    t("Tet searches by meaning and words.", "Tet wyszukuje po znaczeniu i słowach.") :
    t("While indexing, Tet matches words only.", "Trwa indeksowanie. Na razie Tet szuka tylko po słowach.");
  status.textContent = message;
  if (managed) {
    dialog(searchTitle, options, status, el("small", "", t("Managed in the home configuration.", "Ustawienie określa konfiguracja domu Teta.")));
    return;
  }
  if (provider === "openai") key.placeholder = t("Replace API key", "Zmień klucz API");
  const save = button(t("Save", "Zapisz"), async () => {
    try {
      await request("searchSettings", { provider: local.checked ? "local" : "openai",
        apiKey: openai.checked && !homeKey ? key.value.trim() : undefined });
    } catch (error) {
      if (openai.checked && error.status === 400) {
        throw new Error(t("Check your OpenAI API key. The settings are unchanged.",
          "Sprawdź klucz API OpenAI. Ustawienia pozostały bez zmian."));
      }
      throw error;
    }
    box.close();
  }, "primary");
  const box = dialog(searchTitle, options, key, status, el("div", "row end",
    button(t("Cancel", "Anuluj"), () => box.close()), save));
  function update() {
    key.hidden = local.checked || homeKey;
    if (key.hidden) key.value = "";
    const changed = local.checked !== (provider === "local");
    save.disabled = key.hidden ? !changed : !key.value.trim();
    status.textContent = changed ? t("Tet will rebuild the index and match words until it’s ready.",
      "Tet utworzy indeks od nowa. Do tego czasu będzie szukać tylko po słowach.") : message;
  }
  options.onchange = key.oninput = update;
  update();
}

// The agent of this conversation then reads Space decisions and documents only when the person names one.
async function setLookup(off) {
  await request("conversationLookup", { off });
  notice(off ? t("The agent no longer checks decisions on its own here.", "Agent nie sprawdza tu już sam ustaleń.") :
    t("The agent checks decisions here again.", "Agent znów sprawdza tu ustalenia."),
  button(t("Undo", "Cofnij"), () => setLookup(!off), "accent"));
}

export const addToChatsLabel = t("Add to Threads", "Dodaj do Wątków");

export function menu(state, focus, more = []) {
  const actions = el("div", "choices");
  const { spaceId } = state;
  const tet = state.mode === "tet";
  const active = state.running || state.requests.length;
  const add = (name, symbol, fn, blocked) => {
    const b = button(name, () => {
      box.close();
      return fn();
    }, "choice", symbol);
    b.disabled = !!blocked;
    if (blocked) b.title = blocked;
    actions.append(b);
  };
  const threadItems = state.threadActions?.(state, {
    move: () => chooseSpace(state),
    handoff: state.moveAction && !state.helper && (() => openHandoff(state)),
    blocked: moveBlock(state),
  });
  const threadMenu = !!threadItems?.length;
  if (threadMenu) for (const item of threadItems) add(...item);
  add(t("New thread", "Nowy wątek"), "add", () => request("newThread"));
  for (const { label, symbol, action, blocked } of more) add(label, symbol, action, blocked);
  if (state.helper?.matterId && !state.helper.added && !state.helper.adopted && !state.offline && !state.readOnly) {
    add(addToChatsLabel, "add", () => request("respond", { addToChats: true, matterId: state.helper.matterId,
      threadId: state.threadId, commandId: crypto.randomUUID() }));
  }
  if (!threadMenu && state.moveAction && !state.helper && !state.recordKind && !state.offline) {
    const reason = moveBlock(state);
    add(reason ? `${moveTitle} · ${reason}` : moveTitle + "…", "panel", () => openHandoff(state), reason);
  }
  if (state.multipleHosts) {
    add(t("New thread on…", "Nowy wątek na…"), "panel", () => request("newOnComputer"));
  }
  if (tet && !state.readOnly && !state.offline && state.memoryRevision !== undefined) {
    add(memoryTitle, "bookmark", showMemory);
    add(searchTitle, "search", searchSettings);
  }
  // An older home knows no such choice.
  if (state.lookupOff !== undefined && !state.offline) {
    add(state.lookupOff ? t("Check decisions here again", "Znów sprawdzaj tu ustalenia") :
      t("Stop checking decisions here", "Nie sprawdzaj tu ustaleń"), "bookmark", () => setLookup(!state.lookupOff));
  }
  const editor = guidanceAction(state);
  if (editor) add(editor.label, "file", editor.open);
  if (tet && !state.libraryAvailable && !state.offline) add(t("Watches", "Obserwowane"), "watch", showReminders);
  if (state.libraryAvailable) {
    add(t("History and files", "Historia i pliki"), "search", () => request("openSpaces", { spaceId }));
    if (!tet) add(t("Open Tet", "Otwórz Teta"), "panel", () => request("openTet", { spaceId }));
    add(t("Watches", "Obserwowane"), "watch", () => request("openSpaces", { spaceId, section: "watches" }));
    if (!state.offline && !state.readOnly) {
      if (!active && state.threadId) add(t("Ask memory", "Zapytaj pamięć"), "search", () => task(t("Ask memory", "Zapytaj pamięć"), t("Search", "Szukaj"), "askMemory"));
      if (tet && state.workHosts?.length) add(t("Start a task in a thread", "Zacznij zadanie w wątku"), "add", () => task(t("New task", "Nowe zadanie"), t("Start task", "Zacznij"), "startWork", null, state.workHosts));
      if (!threadMenu && !tet && !(state.threadId && state.parentThreadId)) {
        add(!state.threadId ? t("Choose or create a Space", "Wybierz lub utwórz Space") : t("Move to…", "Przenieś do…"), "spaces", () => chooseSpace(state));
      }
    }
  } else if (!threadMenu && state.spaceMove && !tet && !state.offline && !state.readOnly && !state.parentThreadId &&
      (!state.threadId || onlySpaces(state.spaceMove.spaces).length > 1)) {
    add(!state.threadId ? t("Choose or create a Space", "Wybierz lub utwórz Space") : t("Move to…", "Przenieś do…"), "spaces", () => chooseSpace(state));
  }
  const placement = state.spaceMove ?? state;
  if (!tet && (state.libraryAvailable || state.spaceMove) && placement.projectsVersion === 1 && currentSpace(state) &&
      !state.offline && !state.readOnly && !state.parentThreadId) {
    add(placement.spaceProjectId ? t("Change project…", "Zmień projekt…") : state.threadId ? t("Continue as a project…", "Kontynuuj jako projekt…") :
      t("Choose project…", "Wybierz projekt…"), "folder", () => chooseThreadProject(state));
  }
  if (!tet && !state.parentThreadId && !state.readOnly && !state.recordKind && !state.offline && !active) {
    if (state.modelRequired) add(connectProvider, "panel", () => providers(state, focus));
    add(state.projectId ? t("Change folder…", "Zmień folder…") : t("Choose folder…", "Wybierz folder…"), "folder", () => request("chooseProject"));
  }
  const box = dialog(tet ? "Tet" : t("Thread", "Wątek"), actions);
}

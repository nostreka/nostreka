// SPDX-License-Identifier: MPL-2.0
import { button, confirm, dialog, el, field, request, t } from "./ui.js";
import { guidanceAction, memory, memoryTitle } from "./guidance.js";
import { chooseSpace, showReminders } from "./spaces.js";

export const connectProvider = t("Connect a provider", "Połącz dostawcę");

export function providers(state, focus) {
  if (state.localProviders) return request("localProviders");
  const status = el("p", "muted");
  status.role = "status";
  const host = el("bdi", "", state.host);
  const box = dialog(connectProvider,
    state.currentModel ?
      el("p", "", t("The owner can check the selected provider and its connection on ",
        "Właściciel może sprawdzić wybranego dostawcę i połączenie na komputerze "), host, ".") :
      el("p", "", t("On ", "Na komputerze "), host, t(", the owner can sign in to Codex with ",
        " właściciel może zalogować się do Codexa poleceniem "), el("code", "", "codex login"),
        t(" or set up CLIProxyAPI using model_provider in Codex config.toml. Keep credentials on that computer.",
          " albo skonfigurować CLIProxyAPI przez model_provider w pliku config.toml Codexa. Klucze zostaw na tym komputerze.")),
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
  const input = field(method === "askMemory" ? "What should I look up?" : "Instructions", true);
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
    fields.push(el("label", "", "Run on", target));
  }
  confirm(title, fields, label, async () => {
    const text = input.value.trim();
    if (!text) throw new Error("Write a message first.");
    if (target && !hosts[target.selectedIndex]?.ready) throw new Error("Choose an available computer.");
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
    row.append(button("Redirect", () => task(job.title, "Send", "steerWork", job.ref)),
      button("Stop", () => request("stopWork", { ref: job.ref }), "secondary", "stop"));
  }
  return row;
}

export function menu(state, focus) {
  const actions = el("div", "choices");
  const { spaceId } = state;
  const tet = state.mode === "tet";
  const active = state.running || state.requests.length;
  const add = (name, symbol, fn) => actions.append(button(name, () => {
    box.close();
    return fn();
  }, "choice", symbol));
  add(t("New thread", "Nowy wątek"), "add", () => request("newThread", { spaceId }));
  if (state.multipleHosts) {
    add(t("New thread on…", "Nowy wątek na…"), "panel", () => request("newOnComputer"));
  }
  if (state.memoryRevision !== undefined && !state.offline && !state.readOnly) add(memoryTitle, "bookmark", () => memory(state.threadId));
  const editor = guidanceAction(state);
  if (editor) add(editor.label, "file", editor.open);
  if (tet && !state.libraryAvailable && !state.offline) add(t("Watches", "Obserwowane"), "watch", showReminders);
  if (state.libraryAvailable) {
    add("History and files", "search", () => request("openSpaces", { spaceId }));
    if (!tet) add(t("Open Tet", "Otwórz Teta"), "panel", () => request("openTet", { spaceId }));
    add(t("Watches", "Obserwowane"), "watch", () => request("openSpaces", { spaceId, section: "watches" }));
    if (!state.offline && !state.readOnly) {
      if (!active && state.threadId) add("Ask memory", "search", () => task("Ask memory", "Search", "askMemory"));
      if (tet && state.workHosts?.length) add("Start a task in a thread", "add", () => task("New task", "Start task", "startWork", null, state.workHosts));
      if (tet || !state.threadId || (!active && !state.parentThreadId)) {
        add(tet || !state.threadId ? "Choose or create a Space" : "Move to…", "spaces", () => chooseSpace(state));
      }
    }
  }
  if (!tet && !state.parentThreadId && !state.readOnly && !state.recordKind && !state.offline && !active) {
    if (state.modelRequired) add(connectProvider, "panel", () => providers(state, focus));
    add(state.projectId ? t("Change project…", "Zmień projekt…") : t("Choose project…", "Wybierz projekt…"), "folder", () => request("chooseProject"));
  }
  const box = dialog(tet ? "Tet" : t("Thread", "Wątek"), actions);
}

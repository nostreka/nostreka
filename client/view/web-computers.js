// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, request, t } from "./ui.js";
import { computerSettings } from "./computer-settings.js";
import { limits } from "./usage.js";
import { webPanel } from "./web-panel.js";

function unlockFleet(computers, parent, signal) {
  signal.throwIfAborted();
  const result = Promise.withResolvers();
  const input = Object.assign(el("input"), { type: "password", required: true, autocomplete: "off" });
  const error = el("p", "warning");
  error.role = "alert";
  const submit = el("button", "primary", t("Unlock", "Odblokuj"));
  const form = el("form", "stack",
    el("h2", "", t("Unlock Fleet", "Odblokuj Fleet")),
    el("p", "", t("Refresh access to your computers and allow provider sign-ins for 30 minutes.",
      "Odśwież dostęp do komputerów i zezwól na logowanie do dostawców przez 30 minut.")),
    el("label", "", t("Fleet passphrase", "Hasło Fleet"), input), error,
    el("div", "row end", button(t("Cancel", "Anuluj"), () => box.close()), submit));
  const box = el("dialog", "", form);
  const attempt = new AbortController();
  const stop = AbortSignal.any([signal, attempt.signal]);
  function close() {
    input.value = "";
    attempt.abort();
    box.close();
    box.remove();
    result.reject(stop.reason);
  }
  signal.addEventListener("abort", close, { once: true });
  box.addEventListener("close", close, { once: true });
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = "";
    try {
      const confirming = computers.confirm(input.value, stop);
      input.value = "";
      await confirming;
      result.resolve();
      box.close();
    } catch (e) {
      error.textContent = e.status === 403 ? t("Check the passphrase and try again.", "Sprawdź hasło i spróbuj ponownie.")
        : t("Couldn’t refresh access. Try again.", "Nie udało się odświeżyć dostępu. Spróbuj ponownie.");
      submit.disabled = false;
      input.focus();
    }
  };
  parent.append(box);
  box.showModal();
  input.focus();
  return result.promise.finally(() => signal.removeEventListener("abort", close));
}

function openSignIn(address) {
  const url = URL.parse(address);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
  window.open(url.href, "_blank", "noopener,noreferrer");
}

export function webComputers({ computers, operator, section, openIntegrations }) {
  const controller = new AbortController();
  const { signal } = controller;
  const nodes = new Map();
  function node(id, tag = "div", ...children) {
    const item = el(tag, "", ...children);
    item.id = id;
    nodes.set(id, item);
    return item;
  }
  const get = id => nodes.get(id);
  function message(id, text, error = false) {
    get(id).classList.toggle("error", error);
    get(id).textContent = text;
  }
  const headings = {
    providers: t("Providers", "Dostawcy"),
    usage: t("Limits & usage", "Limity i zużycie"),
    mcp: t("MCP & Tools", "MCP i narzędzia"),
    dictation: t("Dictation", "Dyktowanie"),
    storage: t("Threads & storage", "Wątki i dysk"),
  };
  const tabs = el("nav", "actions");
  const body = el("div", "computer-pages");
  for (const [id, label] of Object.entries(headings)) {
    tabs.append(button(label, () => show(id)));
    body.append(node("panel-" + id, "section"));
  }
  const box = dialog(t("Computer settings", "Ustawienia komputerów"), tabs, body);
  box.className = "computer-settings";
  const unlock = stop => unlockFleet(computers, box, stop);
  const header = node("managementHeader", "div", node("managementHosts"), node("managementHint", "p"), node("managementAccess"));
  const tools = node("providerTools", "div",
    el("label", "row", el("span", "grow", t("Update CLIs automatically", "Aktualizuj CLI automatycznie"),
      el("small", "", t("Only while agents on this computer are idle.", "Tylko gdy komputer nie wykonuje zadań agentów."))),
    Object.assign(node("autoUpdateProviders", "input"), { type: "checkbox", role: "switch" })),
    el("div", "actions", node("addProviderAccount", "button", t("Add account", "Dodaj konto")),
      node("addRegistryAgent", "button", t("Add another agent", "Dodaj innego agenta"))));
  const footer = node("managementFooter", "div", el("div", "actions", node("refreshManagement", "button"),
    Object.assign(node("managementStatus", "p"), { role: "status" }),
    button(t("Refresh Fleet access", "Odśwież dostęp do Fleet"), () => unlock(signal), "plain")));
  get("managementHosts").className = "actions";
  get("panel-providers").append(header, node("providerDetails", "div", tools, node("providerDialog", "dialog"),
    node("providerList", "ul"), node("providerModel", "p")), footer);
  get("panel-usage").append(node("usageLimits"), el("h3", "", t("By computer", "Na komputerze")), node("usageDetails"));
  get("panel-mcp").append(node("mcpDetails"));
  get("panel-dictation").append(node("dictationDetails"));
  get("panel-storage").append(node("storageDetails"));
  for (const id of ["providerTools", "providerDetails", "usageDetails", "mcpDetails", "dictationDetails", "storageDetails"]) get(id).hidden = true;

  let selectedComputer = operator, refreshLimits;
  function selection(section) {
    const hosts = computers.list();
    const selected = hosts.find(h => h.id === selectedComputer) ?? hosts[0];
    selectedComputer = selected?.id;
    const route = selected?.route;
    const key = JSON.stringify([section, selectedComputer, route, computers.supported, section === "usage" && hosts]);
    return { hosts, selectedComputer, key, route, allow(access, page) {
      footer.hidden = !route;
      if (!computers.supported) {
        message("managementHint", t("Update Connect to manage computers here.", "Zaktualizuj Connect, żeby zarządzać komputerami."));
        return;
      }
      if (!route) {
        message("managementHint", t("Unlock Fleet to refresh this browser’s access to your computers.",
          "Odblokuj Fleet, żeby odświeżyć dostęp tej przeglądarki do komputerów."));
        access.append(button(t("Unlock Fleet", "Odblokuj Fleet"), () => unlock(signal), "primary"));
        return;
      }
      message("managementHint", page.hint ?? "");
      if (route.offline) {
        message("managementStatus", t("Computer offline. Start Nostreka AI on this computer.",
          "Komputer jest offline. Uruchom na nim Nostreka AI."));
        return;
      }
      return true;
    } };
  }

  const { renderManagement, closeManagement } = computerSettings({
    get, message, button, t, show, selection, select(id) { selectedComputer = id; },
    element: (tag, text) => el(tag, "", text), option: (label, value) => new Option(label, value),
    openPanel: (...args) => webPanel(computers, unlock, ...args),
    otherComputers(signal) {
      return computers.list().filter(h => h.id !== selectedComputer && h.route).map(({ name, route }) => ({
        name, async read(input) {
          signal.throwIfAborted();
          const panel = webPanel(computers, unlock, route.id, () => {}, () => {});
          signal.addEventListener("abort", panel.close, { once: true });
          try { return await panel.request("server.getUsageSummary", input); }
          finally { signal.removeEventListener("abort", panel.close); panel.close(); }
        },
      }));
    },
    openSignIn, openIntegrations, copy: text => navigator.clipboard.writeText(text),
    refreshLimits: () => refreshLimits?.(),
  });
  function show(next) {
    for (const [index, id] of Object.keys(headings).entries()) {
      get("panel-" + id).hidden = id !== next;
      tabs.children[index].setAttribute("aria-pressed", String(id === next));
    }
    if (next === "usage") refreshLimits ??= limits(get("usageLimits"), () => request("usageLimits"), signal,
      openIntegrations && (() => request("openTetUsage")));
    body.scrollTop = 0;
    renderManagement();
  }
  computers.subscribe(renderManagement, signal);
  computers.signal.addEventListener("abort", () => box.close(), { signal });
  box.addEventListener("close", () => { controller.abort(); closeManagement(); }, { once: true });
  show(section);
}

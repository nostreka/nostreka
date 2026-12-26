// SPDX-License-Identifier: MPL-2.0
import { el, locale, t } from "./ui.js";

const key = choice => choice ? JSON.stringify([choice.instanceId, choice.model]) : "";
const option = (label, value) => Object.assign(el("option", "", label), { value });

const purposes = {
  conversation: t("Conversation", "Rozmowa"), events: t("Matters and checks", "Sprawy i sprawdzenia"),
  memory: t("Memory", "Pamięć"), ideas: t("Ideas", "Pomysły"),
  history: t("Answers from history", "Odpowiedzi z historii"), authorization: t("Checking your permission", "Sprawdzanie zgody"),
  people: t("Answers to other people’s Tets", "Odpowiedzi Tetom innych osób"), skill: t("Microagents", "Mikroagenci"),
  helper: t("Release helpers", "Pomocnicy wydań"),
};
const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
const count = n => compact.format(n);

// Tokens by what Tet used them for. The home adds them up when the person opens this.
function tokenUsage(load) {
  const period = el("select", "", option(t("Last 7 days", "Ostatnie 7 dni"), 7), option(t("Last 30 days", "Ostatnie 30 dni"), 30));
  period.ariaLabel = t("Period", "Okres");
  const list = el("div", "usage");
  list.setAttribute("role", "status");
  async function show() {
    const days = Number(period.value);
    list.replaceChildren(el("small", "muted", t("Loading…", "Wczytuję…")));
    const usage = await load(days).catch(() => null);
    if (days !== Number(period.value)) return;
    if (!usage) return list.replaceChildren(el("small", "", t("Couldn’t load the usage. Try again.", "Nie udało się wczytać zużycia. Spróbuj ponownie.")));
    list.replaceChildren(...usage.rows.length ? usage.rows.map(row => el("p", "", el("strong", "", purposes[row.purpose] ?? row.purpose),
      el("small", "muted", [row.model, t("Runs: ", "Uruchomienia: ") + count(row.runs),
        t("Input: ", "Wejście: ") + count(row.input) + (row.cached ? t(" (cached: ", " (z cache: ") + count(row.cached) + ")" : ""),
        t("Output: ", "Wyjście: ") + count(row.output), row.uncounted && t("Not counted: ", "Bez pomiaru: ") + count(row.uncounted)].filter(Boolean).join(" · ")))) :
      [el("small", "muted", t("Nothing yet.", "Jeszcze nic."))]);
  }
  period.addEventListener("change", show);
  const details = el("details", "", el("summary", "", t("Token usage", "Zużycie tokenów")), period, list);
  details.addEventListener("toggle", () => { if (details.open) void show(); });
  return details;
}

// The one model Tet uses, in desktop Settings and in the web view. A choice saves at once.
export function tetModel(settings, call) {
  const select = el("select"), status = el("small", "muted");
  status.setAttribute("role", "status");
  function draw() {
    const { choice, available, automatic, providers } = settings;
    select.replaceChildren(
      option(t("Automatic", "Automatycznie") + (automatic ? " · " + automatic.name : ""), ""),
      ...providers.map(({ instanceId, name, models }) => {
        const group = el("optgroup", "", ...models.map(m => option(m.name, key({ instanceId, model: m.model }))));
        group.label = name;
        return group;
      }),
      ...(available ? [] : [option(choice.model + " · " + t("Unavailable", "Niedostępny"), key(choice))]));
    select.value = key(choice);
    status.textContent = !providers.length ?
      t("Sign in to Codex, Claude Code or Antigravity on Tet’s computer.", "Zaloguj się do Codexa, Claude Code lub Antigravity na komputerze Teta.") :
      !available ? t("Tet can’t answer on this model now. Choose another one or sign in to its provider.",
        "Tet nie może teraz odpowiadać na tym modelu. Wybierz inny albo zaloguj się do jego dostawcy.") : "";
  }
  select.addEventListener("change", async () => {
    const [instanceId, model] = select.value ? JSON.parse(select.value) : [];
    select.disabled = true;
    try {
      settings = await call({ choice: model ? { instanceId, model } : null });
      draw();
      status.textContent = t("Saved", "Zapisano");
    } catch {
      draw();
      status.textContent = t("Couldn’t save the model. Try again.", "Nie udało się zapisać modelu. Spróbuj ponownie.");
    }
    select.disabled = false;
    select.focus();
  });
  draw();
  return el("section", "item", el("label", "", el("strong", "", t("Tet’s model", "Model Teta")), select),
    el("p", "muted", t("Tet uses it for everything: conversation, memory, ideas and background work. A change applies from your next message.",
      "Tet używa go do wszystkiego: rozmowy, pamięci, pomysłów i pracy w tle. Zmiana działa od następnej wiadomości.")), status,
    tokenUsage(async usageDays => (await call({ usageDays })).usage));
}

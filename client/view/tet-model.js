// SPDX-License-Identifier: MPL-2.0
import { el, t } from "./ui.js";

const key = choice => choice ? JSON.stringify([choice.instanceId, choice.model]) : "";
const option = (label, value) => Object.assign(el("option", "", label), { value });

// The one model Tet uses, in desktop Settings and in the web view. A choice saves at once.
export function tetModel(settings, save) {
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
      t("Sign in to Codex or Claude Code on Tet’s host.", "Zaloguj się do Codexa lub Claude Code na komputerze Teta.") :
      !available ? t("Tet can’t answer on this model now. Choose another one or sign in to its provider.",
        "Tet nie może teraz odpowiadać na tym modelu. Wybierz inny albo zaloguj się do jego dostawcy.") : "";
  }
  select.addEventListener("change", async () => {
    const [instanceId, model] = select.value ? JSON.parse(select.value) : [];
    select.disabled = true;
    try {
      settings = await save(model ? { instanceId, model } : null);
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
      "Tet używa go do wszystkiego: rozmowy, pamięci, pomysłów i pracy w tle. Zmiana działa od następnej wiadomości.")), status);
}

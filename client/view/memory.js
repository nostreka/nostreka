// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, field, report, request, t } from "./ui.js";

export const memoryTitle = t("Memory", "Pamięć");
export let refreshMemory;

function claimRow(claim, added, box, canCorrect) {
  const { id, text, tentative, sources } = claim;
  const row = el("li");
  const labels = [];
  if (added) labels.push(el("strong", "accent", t("New", "Nowe")));
  if (tentative) labels.push(t("Unconfirmed", "Niepotwierdzone"));
  if (labels.length) row.append(el("small", "row wrap", ...labels));
  const links = sources.map(({ ref, origin, createdAt }, i) => {
    const label = origin ? t("Original request", "Pierwotna prośba") : t("Source", "Źródło");
    const link = button(label + (sources.length > 1 ? ` ${i + 1}` : ""), async () => {
      await request("openRef", { ref: origin?.ref ?? ref });
      box.close();
    }, "accent", "open");
    if (createdAt) link.title = date(createdAt);
    return link;
  });
  const correct = button(t("Correct", "Popraw"), () => edit(false));
  const remove = button(t("Remove", "Usuń"), () => edit(true));
  const controls = el("div", "row wrap", ...links, el("span", "grow"), canCorrect && correct, canCorrect && remove);
  row.append(el("p", "", text), controls);

  function edit(removing) {
    const input = removing ? null : field(t("Corrected information", "Poprawiona informacja"), true, text);
    const commandId = crypto.randomUUID();
    const send = button(removing ? t("Remove from memory", "Usuń z pamięci") : t("Send correction", "Wyślij poprawkę"), async () => {
      const message = removing ?
        t(`Correction: I retract this information. Remove it from memory: “${text}”`,
          `Poprawka: wycofuję tę informację. Usuń ją z pamięci: „${text}”`) :
        t(`Correction to “${text}”: ${input.value.trim()}`, `Poprawka do „${text}”: ${input.value.trim()}`);
      cancel.disabled = true;
      if (input) input.readOnly = true;
      try {
        await request("memoryPages", { id, text: message, commandId });
      } finally {
        cancel.disabled = false;
        if (input) input.readOnly = false;
      }
      editor.replaceWith(el("small", "", t("Sent to Tet. Waiting for the memory update.",
        "Wysłano do Teta. Czekam na aktualizację pamięci.")));
    }, removing ? "danger" : "primary");
    const cancel = button(t("Cancel", "Anuluj"), () => {
      editor.replaceWith(controls);
      (removing ? remove : correct).focus();
    });
    const editor = el("div", "stack", input, el("small", "", removing ?
      t("Tet will receive your request in chat. The source will remain in history.",
        "Tet dostanie prośbę w rozmowie. Źródło zostanie w historii.") :
      t("Tet will receive the correction in chat.", "Tet dostanie poprawkę w rozmowie.")),
      el("div", "row wrap end", cancel, send));
    controls.replaceWith(editor);
    if (input) {
      send.disabled = true;
      input.oninput = () => { send.disabled = !input.value.trim() || input.value.trim() === text; };
    }
    (input ?? cancel).focus();
  }
  return row;
}

export function showMemory() {
  const content = el("div", "stack", el("small", "", t("Loading…", "Wczytywanie…")));
  const box = dialog(memoryTitle, content);
  box.className = "memory-pages";
  const rows = new Map();
  let baseline, revision;
  async function load() {
    const result = await request("memoryPages");
    if (!box.open || revision >= result.revision) return;
    box.querySelector("[role=alert]").textContent = "";
    revision = result.revision;
    baseline ??= result.previous;
    const { claims } = result;
    function section(page, title) {
      const items = claims.filter(c => c.page === page);
      const removed = baseline.filter(c => c.page === page && !items.some(item => item.id === c.id)).length;
      const list = el("ul", "record-list");
      for (const claim of items) {
        const added = !baseline.some(c => c.id === claim.id);
        if (!rows.has(claim.id)) rows.set(claim.id, claimRow(claim, added, box, result.canCorrect));
        list.append(rows.get(claim.id));
      }
      return el("section", "", el("h3", "", title),
        removed > 0 && el("small", "accent", t(`Removed since your last visit: ${removed}`, `Usunięto od ostatniej wizyty: ${removed}`)),
        items.length ? list : el("small", "", t("No entries yet.", "Brak wpisów.")));
    }
    content.replaceChildren(section("about", t("About you", "O tobie")),
      section("current", t("What’s going on", "Co u ciebie")));
    if (!result.canCorrect) content.append(el("small", "",
      t("Memory updates are off here.", "Aktualizacje pamięci są tu wyłączone.")));
  }
  refreshMemory = () => load().catch(error => {
    if (!box.open) return;
    content.replaceChildren(button(t("Try again", "Spróbuj ponownie"), refreshMemory));
    revision = undefined;
    report(error);
  });
  box.addEventListener("close", () => { refreshMemory = undefined; });
  refreshMemory();
}

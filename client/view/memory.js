// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, field, report, request, t } from "./ui.js";

export const memoryTitle = t("Memory", "Pamięć");
export let refreshMemory;

function sourceLink({ ref, origin, createdAt }, suffix, box) {
  const label = origin ? t("Original request", "Pierwotna prośba") : t("Source", "Źródło");
  const link = button(label + suffix, async () => {
    await request("openRef", { ref: origin?.ref ?? ref });
    box.close();
  }, "accent", "open");
  if (createdAt) link.title = date(createdAt);
  return link;
}

export function showMemory() {
  const content = el("div", "stack", el("small", "", t("Loading…", "Wczytywanie…")));
  const box = dialog(memoryTitle, content);
  box.className = "memory-pages";
  const edits = new Map();
  const submitted = new Set();
  let baseline, requestId = 0;

  function claimRow({ id, text, tentative, sources, unavailable, pending }, canCorrect) {
    const row = el("li");
    const labels = [];
    if (!baseline.some(c => c.id === id)) labels.push(el("strong", "accent", t("New", "Nowe")));
    if (tentative) labels.push(t("Unconfirmed", "Niepotwierdzone"));
    if (labels.length) row.append(el("small", "row wrap", ...labels));
    row.append(el("p", "", text));
    const links = sources.map((source, i) => sourceLink(source, sources.length > 1 ? ` ${i + 1}` : "", box));
    if (unavailable) row.append(el("small", "", t("Source temporarily unavailable.", "Źródło jest chwilowo niedostępne.")));
    const controls = el("div", "row wrap", ...links, el("span", "grow"));
    if (links.length || canCorrect && !pending) row.append(controls);
    if (pending) {
      submitted.add(id);
      row.append(el("small", "", t("Sent to Tet. Waiting for the memory update.",
        "Wysłano do Teta. Czekam na aktualizację pamięci.")));
      return row;
    }
    if (submitted.has(id)) row.append(el("small", "", t("Tet left this entry unchanged.", "Tet zostawił ten wpis bez zmian.")));
    if (!canCorrect) return row;

    const correct = button(t("Correct", "Popraw"), () => edit({ value: text }));
    const remove = button(t("Remove", "Usuń"), () => edit({ value: null }));
    controls.append(correct, remove);
    function edit(draft) {
      edits.set(id, draft);
      const removing = draft.value === null;
      const input = removing ? null : field(t("Corrected information", "Poprawiona informacja"), true, draft.value);
      const send = button(removing ? t("Remove from memory", "Usuń z pamięci") : t("Send correction", "Wyślij poprawkę"), async () => {
        draft.sending = true;
        draft.commandId ??= crypto.randomUUID();
        update();
        try {
          await request("memoryPages", { id, replacement: draft.value, language: t("en", "pl"), commandId: draft.commandId });
          edits.delete(id);
          submitted.add(id);
          if (box.open) refreshMemory();
        } catch (error) {
          draft.sending = false;
          update();
          throw error;
        }
      }, removing ? "danger" : "primary");
      const cancel = button(t("Cancel", "Anuluj"), () => {
        edits.delete(id);
        editor.replaceWith(controls);
        (removing ? remove : correct).focus();
      });
      const editor = el("div", "stack", input, el("small", "", removing ?
        t("Tet will receive your request in chat. The source will remain in history.",
          "Tet dostanie prośbę w rozmowie. Źródło zostanie w historii.") :
        t("Tet will receive the correction in chat.", "Tet dostanie poprawkę w rozmowie.")),
        el("div", "row wrap end", cancel, send));
      function update() {
        cancel.disabled = !!draft.sending;
        if (input) input.readOnly = !!draft.sending;
        send.disabled = !!draft.sending || !!input && (!draft.value.trim() || draft.value.trim() === text);
      }
      if (input) input.oninput = () => {
        draft.value = input.value;
        draft.commandId = undefined;
        update();
      };
      update();
      controls.replaceWith(editor);
      (input ?? cancel).focus();
    }
    if (edits.has(id)) edit(edits.get(id));
    return row;
  }

  function render(result) {
    box.querySelector("[role=alert]").textContent = "";
    const { claims } = result;
    function section(page, title) {
      const items = claims.filter(c => c.page === page);
      const removed = baseline.filter(c => c.page === page && !items.some(item => item.id === c.id)).length;
      const list = el("ul", "record-list", ...items.map(claim => claimRow(claim, result.canCorrect)));
      return el("section", "", el("h3", "", title),
        removed > 0 && el("small", "accent", t(`Removed since your last visit: ${removed}`, `Usunięto od ostatniej wizyty: ${removed}`)),
        items.length ? list : el("small", "", t("No entries yet.", "Brak wpisów.")));
    }
    content.replaceChildren(section("about", t("About you", "O tobie")),
      section("current", t("What’s going on", "Co u ciebie")));
    if (!result.canCorrect) content.append(el("small", "",
      t("Memory updates are off here.", "Aktualizacje pamięci są tu wyłączone.")));
  }
  refreshMemory = async () => {
    const current = ++requestId;
    try {
      const result = await request("memoryPages");
      baseline ??= result.previous;
      if (box.open && current === requestId) render(result);
    } catch (error) {
      if (!box.open || current !== requestId) return;
      content.replaceChildren(button(t("Try again", "Spróbuj ponownie"), refreshMemory));
      report(error);
    }
  };
  box.addEventListener("close", () => { refreshMemory = undefined; });
  refreshMemory();
}

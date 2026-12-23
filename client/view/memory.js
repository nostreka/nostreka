// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, field, report, request, t } from "./ui.js";

export const memoryTitle = t("Memory", "Pamięć");
export let refreshMemory;

function sourceLink({ ref, origin, createdAt }, suffix, box, open) {
  const label = origin ? t("Original request", "Pierwotna prośba") : t("Source", "Źródło");
  const link = button(label + suffix, async () => {
    await open(origin?.ref ?? ref);
    box.close();
  }, "accent", "open");
  if (createdAt) link.title = date(createdAt);
  return link;
}

/** Settings has no conversation of its own, so it brings its own way to Tet's home and to a source. */
export function showMemory({ call = request, open = ref => request("openRef", { ref }) } = {}) {
  const content = el("div", "stack", el("small", "", t("Loading…", "Wczytywanie…")));
  const box = dialog(memoryTitle, content);
  box.className = "memory-pages";
  const edits = new Map();
  const submitted = new Set();
  // Entries removed during this visit stay in place with an undo.
  const removed = new Map();
  let baseline, last, requestId = 0;

  // Answers can arrive out of order. Render the newest pages after every confirmed change.
  function show(result) {
    if (last && result.revision < last.revision) result = last;
    if (box.open) render(result);
  }

  async function change(params, confirm) {
    const result = await call("memoryPages", params);
    confirm?.(result);
    show(result);
  }

  function removedRow(claim) {
    return el("li", "", el("p", "", el("del", "", claim.text)),
      el("div", "row wrap", el("span", "grow"), button(t("Undo", "Cofnij"),
        () => change({ restore: claim.id }, () => removed.delete(claim.id)))),
      el("small", "", t("Removed from Tet’s memory. The original conversation stays in history.",
        "Usunięto z pamięci Teta. Pierwotna rozmowa zostaje w historii.")));
  }

  function claimRow(claim, canCorrect) {
    const { id, text, tentative, sources, unavailable, pending } = claim;
    if (removed.has(id)) return removedRow(claim);
    const row = el("li");
    const labels = [];
    if (!baseline.some(c => c.id === id)) labels.push(el("strong", "accent", t("New", "Nowe")));
    if (tentative) labels.push(t("Unconfirmed", "Niepotwierdzone"));
    if (labels.length) row.append(el("small", "row wrap", ...labels));
    row.append(el("p", "", text));
    const links = sources.map((source, i) => sourceLink(source, sources.length > 1 ? ` ${i + 1}` : "", box, open));
    if (unavailable) row.append(el("small", "", t("Source temporarily unavailable.", "Źródło jest chwilowo niedostępne.")));
    // Removal needs no model, so it works even where memory updates are off.
    const remove = button(t("Remove", "Usuń"), async () => {
      const position = last.claims.filter(c => c.page === claim.page).findIndex(c => c.id === id);
      // An older home answers with the entry still in place.
      await change({ remove: id }, result => {
        if (result.claims.some(c => c.id === id)) throw Error(t("Update Tet’s home to remove entries here.",
          "Zaktualizuj dom Teta, aby usuwać tu wpisy."));
        removed.set(id, { claim, position });
      });
    });
    const controls = el("div", "row wrap", ...links, el("span", "grow"));
    row.append(controls);
    if (pending) {
      submitted.add(id);
      controls.append(remove);
      row.append(el("small", "", t("Sent to Tet. Waiting for the memory update.",
        "Wysłano do Teta. Czekam na aktualizację pamięci.")));
      return row;
    }
    if (submitted.has(id)) row.append(el("small", "", t("Tet left this entry unchanged.", "Tet zostawił ten wpis bez zmian.")));
    if (!canCorrect) {
      controls.append(remove);
      return row;
    }

    const correct = button(t("Correct", "Popraw"), () => edit({ value: text }));
    controls.append(correct, remove);
    function edit(draft) {
      edits.set(id, draft);
      const input = field(t("Corrected information", "Poprawiona informacja"), true, draft.value);
      const send = button(t("Send correction", "Wyślij poprawkę"), async () => {
        draft.sending = true;
        draft.commandId ??= crypto.randomUUID();
        update();
        try {
          await call("memoryPages", { id, replacement: draft.value, language: t("en", "pl"), commandId: draft.commandId });
          edits.delete(id);
          submitted.add(id);
          if (box.open) refreshMemory();
        } catch (error) {
          draft.sending = false;
          update();
          throw error;
        }
      }, "primary");
      const cancel = button(t("Cancel", "Anuluj"), () => {
        edits.delete(id);
        editor.replaceWith(controls);
        correct.focus();
      });
      const editor = el("div", "stack", input,
        el("small", "", t("Tet will receive the correction in your conversation.", "Tet dostanie poprawkę w rozmowie.")),
        el("div", "row wrap end", cancel, send));
      function update() {
        cancel.disabled = !!draft.sending;
        input.readOnly = !!draft.sending;
        send.disabled = !!draft.sending || !draft.value.trim() || draft.value.trim() === text;
      }
      input.oninput = () => {
        draft.value = input.value;
        draft.commandId = undefined;
        update();
      };
      update();
      controls.replaceWith(editor);
      input.focus();
    }
    if (edits.has(id)) edit(edits.get(id));
    return row;
  }

  function render(result) {
    last = result;
    box.querySelector("[role=alert]").textContent = "";
    const { claims } = result;
    function section(page, title) {
      const items = claims.filter(c => c.page === page && !removed.has(c.id));
      for (const { claim, position } of [...removed.values()].sort((a, b) => a.position - b.position)) {
        if (claim.page === page && !items.some(item => item.id === claim.id)) items.splice(position, 0, claim);
      }
      const gone = baseline.filter(c => c.page === page && !items.some(item => item.id === c.id)).length;
      const list = el("ul", "record-list", ...items.map(claim => claimRow(claim, result.canCorrect)));
      return el("section", "", el("h3", "", title),
        gone > 0 && el("small", "accent", t(`Removed since your last visit: ${gone}`, `Usunięto od ostatniej wizyty: ${gone}`)),
        items.length ? list : el("small", "", t("No entries yet.", "Brak wpisów.")));
    }
    content.replaceChildren(section("about", t("About you", "O tobie")),
      section("current", t("What’s going on", "Co u ciebie")));
    if (!result.canCorrect) content.append(el("small", "", result.enabled === false
      ? t("Memory is off, so Tet doesn’t use these entries. You can turn it on in Tet’s settings.",
        "Pamięć jest wyłączona, więc Tet nie korzysta z tych wpisów. Włączysz ją w ustawieniach Teta.")
      : t("Memory updates are off here.", "Aktualizacje pamięci są tu wyłączone.")));
  }
  refreshMemory = async () => {
    const current = ++requestId;
    try {
      const result = await call("memoryPages");
      baseline ??= result.previous;
      show(result);
    } catch (error) {
      if (!box.open || current !== requestId) return;
      content.replaceChildren(button(t("Try again", "Spróbuj ponownie"), refreshMemory));
      report(error);
    }
  };
  box.addEventListener("close", () => { refreshMemory = undefined; });
  refreshMemory();
}

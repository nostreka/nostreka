// SPDX-License-Identifier: MPL-2.0
import { el, confirm, t } from "./ui.js";
import { filesCount, plural } from "./file-count.js";

// `read` names the files that only this thread uses. `remove` gets the reviewed ones, or none to keep them all.
export async function deleteThread({ title, read, remove }) {
  let review, unknown = false;
  try { review = await read(); } catch (error) {
    if (error.name === "AbortError") throw error;
    // A side chat has no files of its own to ask about.
    unknown = error.status !== 404;
  }
  const { files = [], pending = [], kept = 0 } = review ?? {};
  const own = files.length + pending.length, all = own + kept;
  const also = Object.assign(el("input"), { type: "checkbox" });
  const stay = el("p", "muted"), names = el("div", "upload-paths thread-files", ...[...files, ...pending].map(({ name }) => el("small", "", name)));
  names.tabIndex = 0;
  names.role = "group";
  names.ariaLabel = t("Files used only here", "Pliki używane tylko tutaj");
  const box = confirm(t("Delete thread?", "Usunąć wątek?"), [
    el("p", "", t(`The history of “${title}” will be deleted for good.`, `Historia wątku „${title}” zniknie na zawsze.`)),
    unknown && el("p", "warning", t("Couldn’t check the files of this thread. They all stay.",
      "Nie udało się sprawdzić plików tego wątku. Wszystkie zostaną.")),
    own > 0 && el("label", "row", also, el("span", "", t("Also delete ", "Usuń też ") + plural(own, ["file used only here", "files used only here"],
      ["plik używany tylko tutaj", "pliki używane tylko tutaj", "plików używanych tylko tutaj"]))),
    own > 0 && names,
    all > 0 && stay,
  ], "", () => remove(also.checked ? { files, pending } : { files: [], pending: [] }), true);
  const accept = box.querySelector("button.danger");
  const show = () => {
    accept.textContent = also.checked ? t("Delete thread and ", "Usuń wątek i ") + filesCount(own) : !all ? t("Delete thread", "Usuń wątek") :
      t("Delete thread and keep ", "Usuń wątek i zachowaj ") + filesCount(all);
    stay.textContent = !also.checked ? t("Its files stay in Files: ", "Pliki z tego wątku zostaną w Plikach: ") + all + "." :
      t("They go to the trash. You can restore them there, but not in the messages of other threads.",
        "Trafią do kosza. Możesz je stamtąd przywrócić, ale nie wrócą do wiadomości w innych wątkach.") +
      (kept ? t(" Files used elsewhere stay: ", " Zostaną pliki używane gdzie indziej: ") + kept + "." : "");
  };
  also.onchange = show;
  show();
}

// Something to say only when the files did not go the way the person chose.
export function deletedNote({ deleted, kept, failed }) {
  if (failed) return t("Thread deleted. Couldn’t confirm that its files were deleted too. Check Files and Trash.",
    "Usunięto wątek. Nie udało się potwierdzić usunięcia jego plików. Sprawdź Pliki i Kosz.");
  if (kept) return t(`Thread deleted. Files in the trash: ${deleted}. Files that stay, because they changed or are used elsewhere: ${kept}.`,
    `Usunięto wątek. Pliki w koszu: ${deleted}. Pliki, które zostały, bo zmieniły się albo są używane gdzie indziej: ${kept}.`);
  return deleted ? t("Thread deleted. Files in the trash: ", "Usunięto wątek. Pliki w koszu: ") + deleted + "." : t("Thread deleted", "Usunięto wątek");
}

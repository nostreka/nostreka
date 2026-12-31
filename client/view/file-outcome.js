// SPDX-License-Identifier: MPL-2.0
// What did not work out with many files, one line for each, and what can be done about it.
import { againHelps } from "../file-batch.mjs";
import { button, dialog, el, hostError, t } from "./ui.js";

const reasons = {
  taken: t("The folder already has a file with this name", "W folderze jest już plik o tej nazwie"),
  changed: t("Changed in the meantime", "Zmienił się w międzyczasie"),
  gone: t("No longer here", "Już go tu nie ma"),
  other: t("No longer here. The folder has a file with this name, but it may be another one", "Już go tu nie ma. W folderze jest plik o tej nazwie, ale może być inny"),
  newer: t("Perhaps replaced or changed after the move, so it stays where it is", "Po przeniesieniu mógł zostać zastąpiony lub zmieniony, więc zostaje tam, gdzie jest"),
  refused: t("Not allowed", "Brak zgody"),
  failed: t("Didn’t work", "Nie udało się"),
  unsure: t("The connection broke, so it’s unclear", "Połączenie się urwało i nie wiadomo, co z nim"),
  waiting: t("Not started", "Nierozpoczęte"),
};
function reason({ state, error }) {
  // The words of the computer say more than ours, when there are any.
  const said = ["refused", "failed"].includes(state) && error?.message && hostError(error.message);
  return reasons[state] + (said ? " · " + said : "");
}

// `again(rows)` tries the ones it can help. `both(rows)` keeps a file beside the one that has its name.
export function showOutcome(title, left, { again, both, undo } = {}) {
  const groups = Map.groupBy(left, reason);
  const act = (label, action, look) => button(label, () => { box.close(); return action(); }, look);
  const retry = left.filter(({ state }) => againHelps(state)), taken = both ? left.filter(({ state }) => state === "taken") : [];
  const box = dialog(title, el("div", "stack upload-paths file-outcome", ...[...groups].map(([why, rows]) => el("section", "",
      el("strong", "", why + " (" + rows.length + ")"), el("ul", "", ...rows.map(({ name }) => el("li", "", name)))))),
    el("div", "row wrap end", undo && act(t("Undo the moved ones", "Cofnij przeniesione"), undo, "accent"),
      !!taken.length && act(t("Keep both", "Zachowaj oba") + " (" + taken.length + ")", () => both(taken), "secondary"),
      !!retry.length && act(t("Try again", "Spróbuj ponownie") + " (" + retry.length + ")", () => again(retry), "primary")));
  return box;
}

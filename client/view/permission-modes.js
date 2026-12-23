// SPDX-License-Identifier: MPL-2.0
import { t } from "./ui.js";

// The name of each permission mode and the one sentence that explains it, wherever a person sees or chooses it.
export const permissionModes = {
  "approval-required": [t("Supervised", "Z nadzorem"),
    t("Agents ask before sensitive actions.", "Agenci pytają przed wrażliwymi działaniami.")],
  "auto-accept-edits": [t("Auto-accept edits", "Akceptuj zmiany"),
    t("Agents edit files without asking.", "Agenci edytują pliki bez pytania.")],
  auto: ["Auto",
    t("The computer approves safe actions and asks about the rest.", "Komputer zatwierdza bezpieczne działania, a o resztę pyta.")],
  "full-access": [t("Full access", "Pełny dostęp"),
    t("Agents can run any command and change any file your account can, without asking.",
      "Agenci mogą bez pytania wykonać każde polecenie i zmienić każdy plik, do którego ma dostęp Twoje konto.")],
};

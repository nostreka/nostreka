// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, field, request, t } from "./ui.js";

export const guidanceTitle = t("Instructions and skills", "Instrukcje i skille");
const skill = "Skill";
const instruction = t("Instruction", "Instrukcja");
const remove = t("Remove", "Usuń");
const cancel = t("Cancel", "Anuluj");

function applies(tet) {
  return el("p", "muted", tet ?
    t("Changes apply from your next message to Tet in this Space. They won’t affect work already in progress.",
      "Zmiany obowiązują od następnej wiadomości do Teta w tej przestrzeni. Bieżąca praca się nie zmieni.") :
    t("When these instructions or skills change, Codex starts the next turn with fresh context. History stays here. You may need to repeat older details or attach photos again.",
      "Po zmianie instrukcji lub skilli Codex zacznie następną turę z nowym kontekstem. Historia zostanie tutaj. Starsze szczegóły i zdjęcia mogą wymagać ponownego dołączenia."));
}

function preview(tet, text) {
  const panel = el("details", "guidance-preview", el("summary", "", t("What applies here?", "Co tu obowiązuje?")),
    applies(tet), el("p", "muted", t("Skill steps are read on demand.", "Kroki skilla są pobierane na żądanie.")));
  if (tet) {
    const { instructions, skills } = JSON.parse(text);
    for (const row of [...instructions, ...skills]) {
      panel.append(el("section", "", el("strong", "", row.name), el("p", "passage", row.instructions ?? row.purpose)));
    }
  } else panel.append(text ? el("pre", "", text) : el("p", "", t("No local entries.", "Brak lokalnych wpisów.")));
  return panel;
}

export function guidance(state) {
  const { mode, environmentId, spaceId, guidanceTargets, host } = state;
  const tet = mode === "tet";
  const content = el("div", "stack");
  const box = dialog(guidanceTitle, content);
  box.className = "guidance";
  const warning = box.querySelector("[role=alert]");
  function show(...children) {
    warning.textContent = "";
    content.replaceChildren(...children.filter(Boolean));
    box.scrollTop = 0;
    content.querySelector("input:not([readonly]), textarea, button, summary")?.focus({ preventScroll: true });
  }
  function choose() {
    show(el("p", "muted", t("Choose a local Codex on ", "Wybierz lokalnego Codexa na "), host,
      t(". Changes apply to your conversations with this instance.", ". Zmiany dotyczą Twoich rozmów z tą instancją.")),
      el("fieldset", "stack", ...guidanceTargets.map(target =>
        button(label(target), () => open(target), "secondary", "terminal"))));
  }
  function label({ name, instanceId }) {
    if (tet) return "Tet · " + name;
    return name.toLowerCase() === instanceId.toLowerCase() ? name : name + " · " + instanceId;
  }
  async function open(target) {
    const recipient = { environmentId, spaceId, instanceId: target.instanceId };
    const title = () => el("div", "row guidance-recipient", el("strong", "grow", label(target)),
      !tet && el("small", "", host));
    const targets = content.querySelector("fieldset");
    if (targets) targets.disabled = true;
    let data;
    try {
      data = await request("getGuidance", recipient);
    } finally { if (targets) targets.disabled = false; }
    function list(status) {
      if (!box.open) return;
      const entries = el("div", "choices");
      for (const row of data.entries) {
        const name = el("span", "grow", el("strong", "", row.name), row.purpose && el("small", "", row.purpose));
        const edit = button("", () => editor(row.kind, row), "choice");
        edit.append(name, el("small", "", row.kind === "skill" ? skill : instruction));
        entries.append(edit);
      }
      const message = el("small", "accent", status);
      message.role = "status";
      show(el("div", "row", el("div", "grow", title()), !tet && guidanceTargets.length > 1 &&
          button(t("Change", "Zmień"), choose, "secondary")), status && message,
        preview(tet, data.preview),
        data.entries.length ? entries : el("p", "muted", t("No personal entries yet.", "Nie masz jeszcze własnych wpisów.")),
        el("div", "row wrap", button(instruction, () => editor("instruction"), "secondary", "add"),
          button(skill, () => editor("skill"), "secondary", "add")));
    }
    function editor(kind, original) {
      const isSkill = kind === "skill";
      const fields = el("fieldset", "stack");
      function input(key, caption, limit, multiline = false) {
        const value = field(caption, multiline, original?.[key] ?? "");
        value.required = true;
        value.placeholder = "";
        value.oninput = () => value.setCustomValidity(value.value.length > limit ?
          t("Character limit", "Limit znaków") + " · " + limit : "");
        if (multiline) value.rows = 6;
        fields.append(el("label", "stack", caption, value));
        return value;
      }
      const name = input("name", t("Name", "Nazwa"), 160);
      name.readOnly = !!original;
      const purpose = isSkill && input("purpose", t("When to use this skill", "Kiedy używać skilla"), 320);
      const instructions = input("instructions", isSkill ? t("Steps · Markdown", "Kroki · Markdown") : instruction, 4000, true);
      async function change(action) {
        const save = action === "save";
        const edit = { ...recipient, action, kind, name: name.value.trim() };
        if (save) {
          for (const input of [name, purpose, instructions]) {
            if (input && input.validity.customError) return input.reportValidity();
            if (input && !input.value.trim()) {
              input.focus();
              throw new Error(t("Fill in the missing field.", "Uzupełnij puste pole."));
            }
          }
          if (!original && data.entries.some(row => row.kind === kind && row.name === edit.name))
            throw new Error(t("This name already exists. Edit the existing entry.", "Ta nazwa już istnieje. Edytuj istniejący wpis."));
          if (isSkill) edit.purpose = purpose.value.trim();
          edit.instructions = instructions.value;
        }
        fields.disabled = true;
        try {
          data = await request("editGuidance", edit);
          list(save ? t("Saved", "Zapisano") : t("Removed", "Usunięto"));
        } finally { fields.disabled = false; }
      }
      const controls = el("div", "row wrap end");
      function actions() {
        controls.replaceChildren();
        if (original) controls.append(button(remove, () => {
          controls.replaceChildren(el("strong", "grow", t("Remove this entry?", "Usunąć ten wpis?")),
            button(cancel, actions, "secondary"), button(remove, () => change("remove"), "danger"));
          controls.querySelector("button").focus();
        }, "danger"), el("span", "grow"));
        controls.append(button(cancel, () => list()), button(t("Save", "Zapisz"), () => change("save"), "primary"));
      }
      actions();
      fields.append(applies(tet), controls);
      show(title(), fields);
    }
    list();
  }
  if (!tet) return choose();
  content.append(el("p", "muted", t("Loading…", "Wczytywanie…")));
  return open(guidanceTargets[0]);
}

// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, field, icon, request, t, tool } from "./ui.js";
import tetIcon from "../../overlay/src/zen/images/tet.svg";

const guidanceTitle = t("Instructions and skills", "Instrukcje i skille");
const skill = "Skill";
const instruction = t("Instruction", "Instrukcja");
const remove = t("Remove", "Usuń");
const cancel = t("Cancel", "Anuluj");

function choice(name, detail, symbol, action) {
  const row = button("", action, "choice guidance-entry", symbol);
  row.append(el("span", "grow", el("strong", "", name), el("small", "", detail)), icon("down"));
  return row;
}

function applies(tet) {
  return el("p", "muted", tet ?
    t("Changes apply from your next message to Tet in this Space. They won’t affect work already in progress.",
      "Zmiany obowiązują od następnej wiadomości do Teta w tej przestrzeni. Bieżąca praca się nie zmieni.") :
    t("This agent starts its next turn with the updated instructions and fresh context. History stays here. You may need to repeat older details or attach photos again.",
      "Agent zacznie następną turę z nowymi instrukcjami i świeżym kontekstem. Historia zostanie tutaj. Może być potrzebne przypomnienie szczegółów lub ponowne dołączenie zdjęć."));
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

export const memoryTitle = t("Memory", "Pamięć");

export async function memory(targetThreadId) {
  const content = el("div", "stack", t("Loading…", "Wczytywanie…"));
  const box = dialog(memoryTitle, content);
  box.className = "guidance";
  let latest = 0, shown;
  box.memoryChanged = revision => {
    latest = Math.max(latest, revision ?? 0);
    if (shown === undefined || shown >= latest) return;
    shown = undefined;
    const refresh = button(t("Refresh", "Odśwież"), () => show(), "secondary");
    const focus = content.contains(document.activeElement);
    content.replaceChildren(Object.assign(el("p", "", t("Memory changed.", "Pamięć się zmieniła.")), { role: "status" }), refresh);
    if (focus) refresh.focus();
  };
  async function show(undoRevision) {
    let data;
    try { data = await request("contactMemory", { targetThreadId, undoRevision }); }
    catch (error) {
      if (undoRevision === undefined || error.status === 409) content.replaceChildren();
      if (error.status === 409) throw new Error(t("Memory changed. Reopen Memory to review it.",
        "Pamięć się zmieniła. Otwórz ją ponownie, żeby sprawdzić aktualną wersję."));
      throw error;
    }
    if (!box.open) return;
    const { change, revision } = data;
    shown = revision;
    if (shown < latest) return box.memoryChanged(latest);
    const focus = content.contains(document.activeElement);
    const current = preview(true, data.preview);
    current.open = true;
    content.replaceChildren();
    if (change) {
      const entry = row => el("p", "passage", row.purpose && row.purpose + "\n", row.instructions);
      const { name, before, after } = change;
      content.append(el("h3", "", t("Last change", "Ostatnia zmiana"), " · ", name));
      if (before) content.append(el("small", "", t("Before", "Przed zmianą")), entry(before));
      if (after) content.append(el("small", "", t("Saved", "Zapisano")), entry(after));
      else content.append(el("small", "", t("Removed", "Usunięto")));
      content.append(button(t("Undo change", "Cofnij zmianę"), () => show(revision), "secondary"));
    }
    if (undoRevision !== undefined)
      content.append(Object.assign(el("p", "accent", t("Change undone.", "Cofnięto zmianę.")), { role: "status" }));
    content.append(current);
    if (focus || undoRevision !== undefined) current.querySelector("summary").focus();
  }
  await show();
}

export function guidanceAction(state) {
  const { mode, guidanceAccess: access, guidanceTargets, offline, readOnly, contactOnly, spaceId } = state;
  if (offline || readOnly) return;
  if (mode === "tet" && contactOnly && !access?.grant) {
    if (access) return { label: t("Enable instruction editing…", "Włącz edycję instrukcji…"),
      open: () => request("allowGuidance", { spaceId }) };
    return;
  }
  if (guidanceTargets?.some(target => !target.unavailable))
    return { label: guidanceTitle, open: () => guidance(state) };
}

function guidance(state) {
  const { mode, environmentId, spaceId, guidanceTargets, host, guidanceAccess: access } = state;
  const tet = mode === "tet";
  const web = state.platform === "web";
  const content = el("div", "stack");
  const box = dialog(guidanceTitle, content);
  box.className = "guidance";
  const warning = box.querySelector("[role=alert]");
  function show(...children) {
    warning.textContent = "";
    content.replaceChildren(...children.filter(Boolean));
    box.scrollTop = 0;
    content.querySelector("input:not([readonly]), textarea, select, button:enabled, summary")?.focus({ preventScroll: true });
  }
  function choose(current) {
    const choices = el("fieldset", "choices");
    for (const target of guidanceTargets) {
      const row = choice(label(target), target.unavailable ? t("Editor unavailable", "Edytor niedostępny") :
        t("This computer · Personal", "Ten komputer · Osobiste"), "terminal", () => open(target));
      row.disabled = !!target.unavailable;
      if (target === current) row.setAttribute("aria-current", "true");
      choices.append(row);
    }
    show(el("h3", "", t("Instance on this computer", "Instancja na tym komputerze")),
      el("p", "muted", host, t(" · Changes apply to conversations with the selected instance.",
        " · Zmiany dotyczą rozmów z wybraną instancją.")), choices);
  }
  function label({ name, instanceId }) {
    if (tet) return "Tet · " + name;
    return name.toLowerCase() === instanceId.toLowerCase() ? name : name + " · " + instanceId;
  }
  async function open(target) {
    const recipient = { environmentId, spaceId, instanceId: target.instanceId };
    function scope(change = false) {
      const detail = !tet ? t("This computer · Conversations with this instance", "Ten komputer · Rozmowy z tą instancją") :
        !access?.grant ? t("Editing in this Space", "Edycja w tej przestrzeni") :
        web ? t("Editing in this tab", "Edycja w tej karcie") : t("Editing in this browser", "Edycja w tej przeglądarce");
      return el("div", "row guidance-recipient",
        tet ? Object.assign(el("img"), { src: tetIcon, alt: "" }) : icon("terminal"),
        el("div", "grow", el("strong", "", label(target)), el("small", "", tet && (access?.host || host) + " · ", detail)),
        change && !tet && guidanceTargets.length > 1 && button(t("Change", "Zmień"), () => choose(target), "accent"));
    }
    async function send(method, input) {
      try { return await request(method, input); }
      catch (error) {
        if ([401, 403].includes(error.status)) box.close();
        if (error.status === 503) throw new Error(t("Can’t reach the host. Try again when it’s online.",
          "Brak połączenia z hostem. Spróbuj ponownie, gdy będzie dostępny."));
        throw error;
      }
    }
    const targets = content.querySelector("fieldset");
    if (targets) targets.disabled = true;
    let data;
    try {
      data = await send("getGuidance", recipient);
    } catch (error) {
      if (box.open && !targets) show(scope(), button(t("Retry", "Ponów"), () => open(target), "secondary"));
      throw error;
    } finally { if (targets) targets.disabled = false; }
    const sharingTitle = t("Share with an agent", "Udostępnij agentowi");
    async function sharing() {
      const { revision, entries } = data;
      const back = button(t("Back", "Wróć"), () => list(), "guidance-back", "down");
      const loading = el("p", "muted", t("Loading…", "Wczytywanie…"));
      show(back, el("h3", "", sharingTitle), scope(), loading);
      const { grants, recipients } = await send("guidanceOptions", { spaceId, revision }).finally(() => loading.remove());
      if (!back.isConnected || !box.open) return;
      const settings = el("div", "stack");
      if (grants.length) settings.append(el("h3", "", t("Shared", "Udostępnione")));
      for (const grant of grants) {
        const names = grant.entryIds.map(id => entries.find(r => r.id === id)?.name ?? t("Removed entry", "Usunięty wpis"));
        settings.append(el("section", "row wrap guidance-grant",
          el("div", "", el("strong", "", grant.label), el("small", "", names.join(" · "))),
          button(t("Stop sharing…", "Przestań udostępniać…"), async () => {
            if (await send("unshareGuidance", { spaceId, revision, id: grant.id }) && back.isConnected)
              list(t("Revocation requested. The host will apply it on reconnect.",
                "Wysłano cofnięcie dostępu. Host zastosuje je po połączeniu."));
          }, "accent")));
      }
      if (grants.length) settings.append(el("p", "muted", t("To change a selection, stop sharing with that agent first.",
        "Aby zmienić wybór, najpierw zakończ udostępnianie temu agentowi.")));
      const available = recipients.filter(r => !grants.some(g => g.device === r.device && g.environmentId === r.environmentId &&
        g.driver === r.driver && g.instanceId === r.instanceId));
      if (available.length && entries.length) {
        const select = el("select");
        select.append(el("option", "", t("Choose an agent", "Wybierz agenta")), ...available.map(r => el("option", "", r.label)));
        const checks = entries.map(row => {
          const check = Object.assign(el("input"), { type: "checkbox" });
          return { check, id: row.id, label: el("label", "row guidance-check", check,
            el("span", "", el("strong", "", row.name), el("small", "", row.kind === "skill" ? skill : instruction))) };
        });
        const share = button(t("Review and share…", "Sprawdź i udostępnij…"), async () => {
          const target = available[select.selectedIndex - 1];
          const entryIds = checks.filter(c => c.check.checked).map(c => c.id);
          if (!target || !entryIds.length) return;
          if (await send("shareGuidance", { spaceId, revision, target, entryIds }) && back.isConnected)
            list(t("Shared for future tasks from Tet.", "Udostępniono do kolejnych zadań od Teta."));
        }, "primary");
        share.disabled = true;
        const fields = el("fieldset", "stack", el("label", "stack", t("Recipient", "Odbiorca"), select),
          ...checks.map(c => c.label), share);
        fields.onchange = () => { share.disabled = !select.selectedIndex || !checks.some(c => c.check.checked); };
        settings.append(fields);
      } else if (!entries.length) {
        settings.append(el("p", "muted", t("Add an entry to Tet’s instructions or skills first.",
          "Najpierw dodaj wpis w instrukcjach lub skillach Teta.")));
      } else if (!grants.length) settings.append(el("p", "muted", t("Connect an online work host with Codex or Claude Code to Tet in Fleet.",
        "W Fleet połącz z Tetem dostępny host pracy z Codexem lub Claude Code.")));
      content.append(el("p", "muted", t("Tet includes the latest version of the selected entries in each new task sent to this agent from this Space.",
        "Gdy Tet z tej przestrzeni zleci agentowi zadanie, dołączy aktualną wersję wybranych wpisów.")), settings);
    }
    function section(kind, heading, addLabel) {
      const rows = data.entries.filter(row => row.kind === kind);
      const add = () => editor(kind);
      return el("section", "guidance-section",
        el("div", "row", el("h3", "grow", heading), rows.length ? tool(addLabel, "add", add) : button(addLabel, add, "accent", "add")),
        ...rows.map(row => choice(row.name, kind === "skill" ? row.purpose : row.instructions,
          kind === "skill" ? "spaces" : "file", () => editor(kind, row))));
    }
    function list(status) {
      if (!box.open) return;
      const message = el("small", "accent", status);
      message.role = "status";
      const share = tet && access?.sharing && choice(sharingTitle + "…",
        t("For tasks from Tet · ", "Do zadań od Teta · ") + target.name, "panel", sharing);
      if (share) share.classList.add("guidance-share");
      show(scope(true), status && message, preview(tet, data.preview),
        section("instruction", t("Instructions", "Instrukcje"), t("Add instruction", "Dodaj instrukcję")),
        section("skill", t("Skills", "Skille"), t("Add skill", "Dodaj skill")),
        share, tet && access?.grant && button(web ? t("End editing in this tab…", "Cofnij edycję w tej karcie…") :
          t("End editing in this browser…", "Cofnij edycję w tej przeglądarce…"), async () => {
          if (await send("revokeGuidance", { spaceId, grant: access.grant })) box.close();
        }, "guidance-revoke"));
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
      const instructions = input("instructions", isSkill ? t("Steps · Markdown", "Kroki · Markdown") : t("Content", "Treść"), 4000, true);
      const conflict = el("div", "stack");
      conflict.hidden = true;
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
          if (tet) edit.baseRevision = data.revision;
          data = await send("editGuidance", edit);
          list(save ? t("Saved", "Zapisano") : t("Removed", "Usunięto"));
        } catch (error) {
          if (!tet || error.status !== 409) throw error;
          const latest = await send("getGuidance", recipient);
          const row = latest.entries.find(r => r.kind === kind && r.name === edit.name);
          if (latest.revision <= edit.baseRevision || (row && row.revision <= edit.baseRevision)) throw error;
          data = latest;
          original = row;
          name.readOnly = true;
          conflict.hidden = false;
          conflict.replaceChildren(el("strong", "", row ?
            t("This entry changed. Current version", "Wpis się zmienił. Obecna wersja") :
            t("This entry was removed.", "Ten wpis został usunięty.")));
          if (row) conflict.append(el("p", "passage", row.purpose), el("p", "passage", row.instructions));
          controls.replaceChildren(button(t("Discard draft", "Porzuć szkic"), () => list(), "secondary"),
            button(row ? t("Replace with draft", "Zastąp szkicem") : t("Create again", "Utwórz ponownie"),
              () => change("save"), "primary"));
          if (!save && row) controls.append(button(t("Remove current version", "Usuń obecną wersję"),
            () => change("remove"), "danger"));
          conflict.scrollIntoView({ block: "nearest" });
        } finally { fields.disabled = false; }
      }
      const controls = el("div", "row wrap end");
      const saveButton = button(t("Save", "Zapisz"), () => change("save"), "primary");
      fields.oninput = () => {
        saveButton.disabled = !name.value.trim() || !instructions.value.trim() || (isSkill && !purpose.value.trim());
      };
      fields.oninput();
      function actions() {
        controls.replaceChildren();
        if (original) controls.append(button(remove, () => {
          controls.replaceChildren(el("strong", "grow", t("Remove this entry?", "Usunąć ten wpis?")),
            button(cancel, actions, "secondary"), button(remove, () => change("remove"), "danger"));
          controls.querySelector("button").focus();
        }, "danger"), el("span", "grow"));
        controls.append(button(cancel, () => list()), saveButton);
      }
      actions();
      fields.append(applies(tet), conflict, controls);
      show(el("h3", "", isSkill ? skill : instruction), scope(), fields);
    }
    list();
  }
  if (!tet && guidanceTargets.length > 1) return choose();
  content.append(el("p", "muted", t("Loading…", "Wczytywanie…")));
  return open(guidanceTargets[0]);
}

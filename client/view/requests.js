// SPDX-License-Identifier: MPL-2.0
import { button, el, field, request, t } from "./ui.js";

function question(item, group) {
  const optional = item.required === false || (item.multiSelect && item.required !== true);
  const box = el("fieldset", "stack", el("legend", "", item.question, optional && t(" (optional)", " (opcjonalnie)")));
  const answer = field(t("Your answer", "Twoja odpowiedź"), true, item.initialAnswer);
  for (const option of item.options || []) {
    const choice = el("input");
    choice.type = item.multiSelect ? "checkbox" : "radio";
    choice.name = group;
    choice.value = option.value ?? option.label;
    if (!item.multiSelect) choice.addEventListener("change", () => { answer.value = ""; });
    box.append(el("label", "option", choice, el("span", "", option.label,
      option.description && option.description !== option.label && el("small", "", option.description),
      option.preview && el("pre", "", option.preview))));
  }
  if (item.allowCustomAnswer !== false) {
    if (!item.multiSelect) answer.addEventListener("input", () => {
      for (const choice of box.querySelectorAll("input")) choice.checked = false;
    });
    box.append(answer);
  }
  function read() {
    const values = Array.from(box.querySelectorAll("input:checked"), input => input.value);
    if (answer.isConnected && answer.value.trim()) values.push(answer.value.trim());
    if (!values.length && !optional) throw new Error(t("Please answer each required question.", "Odpowiedz na wszystkie wymagane pytania."));
    if (values.length && values.length < item.minSelections) throw new Error("Choose at least " + item.minSelections + " options.");
    return item.multiSelect ? values : values[0] ?? "";
  }
  return { box, read };
}

export function pendingRequest(item) {
  const panel = el("section", "request", el("h3", "", item.prompt));
  if (item.detail) panel.append(el("pre", "", item.detail));
  const controls = el("fieldset", "stack");
  const send = async params => {
    controls.disabled = true;
    try {
      await request("respond", { requestId: item.id, ...params });
    } catch (error) {
      controls.disabled = false;
      throw error;
    }
  };
  if (item.kind === "approval") {
    const feedback = field(t("Feedback if you decline (optional)", "Powód odmowy (opcjonalnie)"), true);
    if (item.supportsFeedback !== false && item.options?.some(o => o.decision === "decline")) controls.append(feedback);
    const choices = el("div", "row wrap");
    for (const option of item.options || []) {
      const choose = button(option.label, () => send({
        decision: option.decision, feedback: option.decision === "decline" ? feedback.value.trim() || undefined : undefined,
      }), "secondary");
      if (option.warning) choices.append(el("div", "stack", choose, el("small", "warning", option.warning)));
      else choices.append(choose);
    }
    controls.append(choices);
  } else if (item.questions?.length) {
    const fields = item.questions.map((q, i) => question(q, item.id + "-" + i));
    controls.append(...fields.map(q => q.box), button(t("Send answer", "Wyślij odpowiedź"), () => {
      const answers = Object.fromEntries(item.questions.map((q, i) => [q.id, fields[i].read()]));
      return send({ answers });
    }, "primary"));
  } else {
    const reply = field(t("Your answer", "Twoja odpowiedź"), true);
    controls.append(reply, button(t("Send answer", "Wyślij odpowiedź"), () => {
      if (!reply.value.trim()) throw new Error("Enter your answer.");
      return send({ feedback: reply.value.trim() });
    }, "primary"));
  }
  panel.append(controls);
  return panel;
}

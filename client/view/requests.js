// SPDX-License-Identifier: MPL-2.0
import { button, el, field, request } from "./ui.js";

function question(item, group) {
  const optional = item.required === false || (item.multiSelect && item.required !== true);
  const box = el("fieldset", "stack", el("legend", "", item.question, optional && " (optional)"));
  const answer = field("Your answer", true, item.initialAnswer);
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
    if (!values.length && !optional) throw new Error("Please answer each required question.");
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
    const feedback = field("Feedback if you decline (optional)", true);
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
    controls.append(...fields.map(q => q.box), button("Send answer", () => {
      const answers = Object.fromEntries(item.questions.map((q, i) => [q.id, fields[i].read()]));
      return send({ answers });
    }, "primary"));
  } else {
    const reply = field("Your answer", true);
    controls.append(reply, button("Send answer", () => {
      if (!reply.value.trim()) throw new Error("Enter your answer.");
      return send({ feedback: reply.value.trim() });
    }, "primary"));
  }
  panel.append(controls);
  return panel;
}

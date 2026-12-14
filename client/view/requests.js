// SPDX-License-Identifier: MPL-2.0
import { button, el, field, request, t } from "./ui.js";

function question(item, group) {
  const optional = item.required === false || (item.multiSelect && item.required !== true);
  const box = el("fieldset", "stack", el("legend", "", item.question, optional && t(" (optional)", " (opcjonalnie)")));
  const answer = field(t("Your answer", "Twoja odpowiedź"), true, item.initialAnswer);
  answer.ariaLabel = item.question;
  const problem = el("small", "warning");
  problem.role = "alert";
  box.append(problem);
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
  box.addEventListener("input", () => { problem.textContent = ""; });
  function read() {
    problem.textContent = "";
    const values = Array.from(box.querySelectorAll("input:checked"), input => input.value);
    if (answer.isConnected && answer.value.trim()) values.push(answer.value.trim());
    if (!values.length && !optional) problem.textContent = t("Answer this question.", "Odpowiedz na to pytanie.");
    else if (values.length && values.length < item.minSelections) {
      problem.textContent = t("Minimum selections", "Minimalna liczba odpowiedzi") + " · " + item.minSelections;
    }
    if (problem.textContent) {
      box.scrollIntoView({ block: "start" });
      box.querySelector("input, textarea")?.focus();
      return;
    }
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
      const answers = [];
      for (const [i, field] of fields.entries()) {
        const value = field.read();
        if (value === undefined) return;
        answers.push([item.questions[i].id, value]);
      }
      return send({ answers: Object.fromEntries(answers) });
    }, "primary"));
  } else {
    const reply = field(t("Your answer", "Twoja odpowiedź"), true);
    controls.append(reply, button(t("Send answer", "Wyślij odpowiedź"), () => {
      if (!reply.value.trim()) {
        reply.focus();
        throw new Error(t("Enter your answer.", "Wpisz odpowiedź."));
      }
      return send({ feedback: reply.value.trim() });
    }, "primary"));
  }
  panel.append(controls);
  return panel;
}

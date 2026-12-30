// SPDX-License-Identifier: MPL-2.0
// Answers a question in one click where the agent offered answers. Own words stay one line away, and with an offered
// answer they go along as a note. A task takes text, a thread the answers of its request.
import { buildPendingUserInputAnswers } from "../t3/pendingUserInput";
import { getPicks, getReplyDraft, setReplyDraft } from "./task-drafts.js";
import { button, el, request, t } from "./ui.js";

// The desktop keeps one answer per view in case its tab closes. The queue and task dialogs share it.
// Start the request synchronously so the web can wait for it before closing that view.
export function pendingReplies() {
  let pending;
  function flush() {
    if (!pending) return;
    const { timer, send } = pending;
    pending = undefined;
    clearTimeout(timer);
    return send();
  }
  function hold(answer, send) {
    void flush();
    const held = pending = { timer: setTimeout(flush, 8000), send };
    void request("holdAnswer", { answer }).catch(() => {});
    return () => {
      if (pending !== held) return;
      clearTimeout(held.timer);
      pending = undefined;
      void request("holdAnswer", { answer: null }).catch(() => {});
    };
  }
  return { hold, flush };
}

export const trustLabel = t("You handle it", "Ogarnij to sam");
const trustReply = t("You handle it. I trust you to decide and see this through.",
  "Ogarnij to sam. Ufam Ci, zdecyduj i doprowadź sprawę do końca.");

export function taskAnswer({ project, ref, asked }, action, text) {
  return { method: "answerTask", params: { project, ref, asked, action: action === "trust" ? "answer" : action,
    text: action === "accept" ? undefined : text, ...(action === "trust" && { involve: "trust" }) } };
}

const agree = { label: t("I agree with the recommendation", "Zgadzam się z rekomendacją"),
  value: t("I agree with your recommendation.", "Zgadzam się z Twoją rekomendacją.") };
// The question tool names its own recommendation in the label.
const marked = /\s*\((?:recommended|polecane)\)$/i;
// The next question comes up under the pointer. The second click of a double click is no answer to it.
const SETTLE = 350;

function offered(item) {
  if (item.stage === "accept") return [];
  if (item.questions) return item.questions.length > 1 || item.questions[0].multiSelect ? [] :
    item.questions[0].options.map(({ label, description, value }) => ({ label: label.replace(marked, ""), hint: description, value: value ?? label, first: marked.test(label) }));
  // Every question of an agent comes with a recommendation, also one that brings no answers to choose from.
  if (!item.options) return [agree];
  return item.options.map(({ label, hint }, i, all) => ({ label, hint, value: label, first: !i && all.length > 1 }));
}
const words = ({ label, hint, first }) => el("span", "grow", el("strong", "", label, first && el("em", "", t("Recommended", "Polecane"))), hint && el("small", "", hint));

function field(placeholder, value, change) {
  const input = Object.assign(el("textarea"), { rows: 1, maxLength: 10000, placeholder, ariaLabel: placeholder, value });
  input.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
  input.oninput = () => change(input.value);
  return input;
}

// `answer` gets the action, what to send and how to call it. `later` stands in the last row.
export function quickReply(item, { answer, later, onDraft = () => {} }) {
  const take = item.stage === "accept", questions = item.questions, choices = offered(item);
  const form = !!questions && (questions.length > 1 || !!questions[0].multiSelect);
  const shown = performance.now();
  let busy = false;
  async function go(action, value, text) {
    if (busy || value == null || performance.now() - shown < SETTLE) return;
    busy = true;
    update();
    try { await answer(action, value, text); }
    finally { busy = false; update(); }
  }
  // A thread takes the exact value of an answer, or free text in its place.
  const reply = (question, selected, note) => note && question.allowCustomAnswer !== false ?
    { customAnswer: [selected.map(value => value.replace(marked, "")).join(", "), note].filter(Boolean).join("\n") } : { selectedOptionValues: selected };
  const pack = drafts => buildPendingUserInputAnswers(questions, drafts);

  const body = el("div", "reply-choices" + (choices.length === 1 || take ? " single" : ""));
  let input, ready, send;
  if (form) {
    const picks = getPicks(item);
    body.append(...questions.map(question => {
      const picked = picks[question.id] ??= { selected: [], note: question.initialAnswer ?? "" };
      const name = "reply-" + Math.random().toString(36).slice(2);
      const rows = question.options.map(({ label, description, value = label }) => {
        const box = Object.assign(el("input"), { type: question.multiSelect ? "checkbox" : "radio", name, checked: picked.selected.includes(value) });
        box.onchange = () => {
          picked.selected = question.multiSelect ? picked.selected.filter(row => row !== value) : [];
          if (box.checked) picked.selected.push(value);
          update();
          onDraft();
        };
        return el("label", "reply-choice", box, words({ label: label.replace(marked, ""), hint: description, first: marked.test(label) }));
      });
      const own = question.allowCustomAnswer !== false && el("div", "reply-field", field(t("In your own words…", "Własnymi słowami…"), picked.note, value => { picked.note = value; update(); onDraft(); }));
      const group = el("fieldset", "reply-choices", questions.length > 1 && el("legend", "", question.question), ...rows, own);
      group.setAttribute("aria-label", question.question);
      return group;
    }));
    // Nothing chosen would tell the agent "none of these", which nobody means by leaving a question alone.
    const open = q => q.required !== false && !picks[q.id].selected.length && !picks[q.id].note.trim();
    ready = () => questions.some(open) ? null : pack(Object.fromEntries(questions.map(q => [q.id, reply(q, picks[q.id].selected, picks[q.id].note.trim())])));
    send = () => go("answer", ready(), questions.map(q => [...picks[q.id].selected, picks[q.id].note.trim()].filter(Boolean).join(", ")).join("\n"));
  } else {
    const only = questions?.[0], own = only?.allowCustomAnswer !== false;
    const note = () => own ? input.value.trim() : "";
    const pick = choice => {
      const text = [choice.label, note()].filter(Boolean).join("\n");
      return go("answer", only ? pack({ [only.id]: reply(only, [choice.value], note()) }) : [choice.value, note()].filter(Boolean).join("\n"), text);
    };
    if (take) body.append(button(t("Accept", "Akceptuję"), () => go("accept", "", t("Accepted", "Zaakceptowano")), "primary", "done"));
    else if (choices.length === 1) body.append(button(choices[0].label, () => pick(choices[0]), "primary", "done"));
    else body.append(...choices.map((choice, i) => {
      const row = button(words(choice), () => pick(choice), "reply-choice");
      row.prepend(el("kbd", "", String(i + 1)));
      return row;
    }));
    if (own) {
      input = field(take ? t("Something to fix? Describe it…", "Coś do poprawy? Opisz to…") : choices.length ?
        t("Add a note or answer in your own words…", "Dodaj uwagę albo odpowiedz po swojemu…") : t("Write a reply…", "Napisz odpowiedź…"),
      getReplyDraft(item) || (only?.initialAnswer ?? ""), value => { setReplyDraft(item, value); update(); onDraft(); });
      body.append(el("div", "reply-field reply-own", input, el("small", "task-shortcut", /Mac/.test(globalThis.navigator?.platform) ? "⌘ + Enter" : "Ctrl + Enter")));
    }
    ready = () => note() || null;
    send = () => go("answer", only ? pack({ [only.id]: reply(only, [], note()) }) : ready(), note());
  }
  // Only an agent question that accepts words can be handed over. Never choose an option on the person's behalf.
  if (!take && (!questions || questions.every(q => q.allowCustomAnswer !== false &&
      !(q.multiSelect && q.required && q.minSelections !== undefined)))) {
    const handOver = () => {
      const withNote = note => [trustReply, note.trim()].filter(Boolean).join("\n");
      if (!questions) return go("trust", withNote(input.value), trustLabel);
      const answers = pack(Object.fromEntries(questions.map(q => [q.id,
        { customAnswer: withNote(form ? getPicks(item)[q.id].note : input.value) }])));
      return go("answer", answers, Object.values(answers).join("\n"));
    };
    const trust = button(trustLabel, handOver, "secondary reply-trust");
    body.insertBefore(trust, input?.parentNode ?? null);
  }
  body.onkeydown = event => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.isComposing || event.repeat) return;
    event.preventDefault();
    if (ready() !== null) void send();
  };
  const submit = button(take ? t("Send back", "Oddaj do poprawy") : t("Send", "Wyślij"), send, "primary", "send");
  function update() {
    const full = ready() !== null;
    submit.hidden = !full;
    submit.disabled = busy;
    if (take) {
      const accept = body.querySelector("button");
      accept.disabled = busy || full;
      accept.title = full ? t("Clear what you wrote to accept.", "Usuń uwagi, żeby zaakceptować.") : "";
    }
  }
  update();
  const node = el("div", "stack task-reply", body, el("div", "row reply-actions", later, el("span", "grow"), submit));
  // The number in front of an answer chooses it.
  node.choose = n => {
    const rows = body.querySelectorAll(".reply-choice");
    (rows[n - 1] ?? (choices.length === 1 && n === 1 && !take && body.querySelector("button")))?.click?.();
  };
  return node;
}

// SPDX-License-Identifier: MPL-2.0
import { PromptParent } from "resource:///actors/PromptParent.sys.mjs";

// A page that an agent operates waits for the agent's answer. Firefox's own dialog takes the
// keyboard from the person, even when it belongs to a tab in the background.
const { openPromptWithTabDialogBox: showDialog } = PromptParent.prototype;
const waiting = new Map();
const listeners = new Set();
let serial = 0;

export function holdPrompts(operated) {
  PromptParent.prototype.openPromptWithTabDialogBox = function (args) {
    const browser = this.browsingContext.top.embedderElement;
    const type = args.inPermitUnload ? "beforeunload" : args.promptType?.replace(/Check$/, "");
    // Somebody who closes the tab or the window gets Firefox's own question.
    const closing = browser?._inPermitUnload?.has(browser.browsingContext.currentWindowGlobal);
    if (!browser || closing || waiting.has(browser) || args.modalType !== Services.prompt.MODAL_TYPE_CONTENT ||
        !["alert", "confirm", "prompt", "beforeunload"].includes(type) || !operated(browser))
      return showDialog.call(this, args);
    const { promise, resolve } = Promise.withResolvers();
    const id = ++serial;
    const settle = value => {
      waiting.delete(browser);
      this.unregisterPrompt(id);
      resolve(value);
      for (const listener of listeners) listener(browser);
    };
    const reply = (ok, value) =>
      ({ ...args, promptPrincipal: null, ok, buttonNumClicked: ok ? 0 : 1, ...(value != null && { value }) });
    const principal = args.promptPrincipal || this.manager.documentPrincipal;
    waiting.set(browser, {
      question: { id, type, origin: principal.isContentPrincipal ? principal.originNoSuffix : null,
        message: type === "beforeunload" ? "" : (args.text || "").slice(0, 4000),
        ...(type === "prompt" && { value: (args.value || "").slice(0, 4000) }) },
      answer: (ok, value) => settle(reply(ok, value)),
      show: () => settle(showDialog.call(this, args)),
    });
    // A page that navigates away or crashes takes its question along.
    this.registerDialog({ abort: () => settle({ ...reply(false), promptAborted: true }) }, id);
    for (const listener of listeners) listener(browser);
    return promise;
  };
}

export const pageQuestion = browser => waiting.get(browser)?.question;

export function answerPrompt(browser, { id, accept, text }) {
  const entry = waiting.get(browser);
  if (entry?.question.id !== id) return false;
  entry.answer(!!accept, text);
  return true;
}

// The person answers in Firefox's own dialog after taking the tab back. A tab that closes has nobody to ask.
export function showPrompt(browser, closing = false) {
  const entry = waiting.get(browser);
  if (closing) entry?.answer(entry.question.type === "beforeunload");
  else entry?.show();
}

// A page that asks something never finishes the action that made it ask.
export async function untilQuestion(browser, work) {
  const { promise, resolve } = Promise.withResolvers();
  const listener = other => other === browser && waiting.has(browser) && resolve({ refused: "dialog" });
  listeners.add(listener);
  work.catch(() => {});
  try {
    return await Promise.race([work, promise]);
  } finally {
    listeners.delete(listener);
  }
}

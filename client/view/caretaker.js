// SPDX-License-Identifier: MPL-2.0
// Who sees to the tasks of a Space when the person is away: nobody, or the caretaker, which can also choose what comes next.
import { deliveryGrants } from "./delivery-grants.js";
import { button, el, locale, report, request, t } from "./ui.js";

const modes = {
  off: [t("Off", "Wyłączony"), t("Nothing starts by itself. Ongoing conversations can still record observations. You hand tasks to agents.", "Nic nie rusza samo. W trwających rozmowach nadal można zapisywać obserwacje. Zadania przekazujesz agentom ręcznie.")],
  care: [t("Looks after", "Pilnuje"), t("Finishes what was started, checks what looks done, assesses reports, tidies up old tasks and releases changes. Of new tasks it starts only the ones first in line.",
    "Kończy zaczęte prace, sprawdza to, co wygląda na gotowe, ocenia zgłoszenia, porządkuje stare zadania i wydaje zmiany. Z nowych zadań zaczyna tylko te z pierwszeństwem.")],
  act: [t("Gets on with it", "Działa"), t("Does the same and picks the next tasks from the list by itself, until you switch it back. It also repairs small confirmed problems from reports.",
    "Robi to samo, a do tego sam bierze kolejne zadania z listy, dopóki go nie przełączysz. Naprawia też potwierdzone drobiazgi ze zgłoszeń.")],
};
const plural = new Intl.PluralRules(locale);
const countOf = n => t(n + (n === 1 ? " task" : " tasks"), n + " " + ({ one: "zadanie", few: "zadania" }[plural.select(n)] ?? "zadań"));
const hour = new Intl.DateTimeFormat(locale, { timeStyle: "short" });

// `ask` reads the caretaker of one Space and changes it, and `askDelivery` where it acts on pull requests. In a line of `compact` size its mode opens the settings.
export function caretaker(ask = change => request("caretaker", change), compact = false, askDelivery, onChange) {
  let state, useful = false, saving = false;
  // An answer from before a choice or from another Space is out of date.
  let version = 0;
  const choices = Object.entries(modes).map(([key, [label]]) => {
    const choice = button(label, () => choose({ mode: key }));
    return [key, choice];
  });
  const heading = el("h2", "grow", t("Caretaker", "Opiekun"));
  const mode = el("small", "");
  if (!compact) heading.append(mode);
  const expanded = button(compact ? el("span", "", t("Caretaker: ", "Opiekun: "), mode) : t("Settings", "Ustawienia"), () => {
    settings.hidden = !settings.hidden;
    if (!settings.hidden) void grants.load();
    expanded.setAttribute("aria-expanded", String(!settings.hidden));
  }, "accent");
  expanded.setAttribute("aria-expanded", "false");
  const group = el("div", "space-tabs", ...choices.map(([, choice]) => choice));
  group.role = "group";
  group.ariaLabel = heading.textContent;
  const hint = el("p", "muted");
  hint.role = "status";
  const most = el("select");
  most.onchange = () => choose({ threads: Number(most.value) }).catch(report);
  const limit = el("label", "space-most", t("Threads at once", "Wątki naraz"), most);
  const reviews = el("input");
  reviews.type = "checkbox";
  reviews.role = "switch";
  reviews.onchange = () => choose({ reviews: reviews.checked }).catch(report);
  const review = el("label", "role-switch", el("span", "", el("strong", "", t("Review agents’ pull requests", "Przeglądaj PR-y agentów")),
    el("small", "", t("A fresh agent looks at every pull request that agents hand over. This uses your model limits.",
      "Świeży agent przegląda każdy PR, który agenci oddadzą. Zużywa to Twoje limity modeli."))), reviews);
  const grants = deliveryGrants(askDelivery);
  const settings = el("div", "care-settings", group, hint, review, limit, grants.node);
  settings.hidden = true;
  const head = compact ? expanded : el("div", "row", heading, expanded);
  const node = compact ? head : el("section", "space-caretaker", head, settings);
  node.hidden = true;

  function draw() {
    node.hidden = !state || !useful;
    onChange?.(state);
    if (!state) return;
    for (const [key, choice] of choices) {
      choice.ariaPressed = String(key === state.mode);
      choice.ariaDisabled = String(saving);
    }
    // A home from before this setting does not tell the number.
    limit.hidden = !state.threads || (state.mode === "off" && !state.reviews);
    review.hidden = state.reviews === undefined;
    reviews.checked = !!state.reviews;
    if (!limit.hidden) {
      const top = Math.max(10, state.threads);
      if (most.options.length !== top) most.replaceChildren(...Array.from({ length: top }, (_, i) => new Option(i + 1)));
      most.value = state.threads;
    }
    const tasks = state.work.flatMap(row => row.tasks);
    const on = state.mode !== "off" || !!state.reviews;
    mode.textContent = on && state.host === false ? t("Waiting for a computer", "Czeka na komputer") :
      on && state.rest ? t("On hold", "Przerwa") :
      state.mode === "off" && state.reviews ? t("Reviews only", "Tylko przeglądy") : modes[state.mode][0];
    node.classList.toggle("needs-attention", !!on && (state.host === false || !!state.rest));
    hint.textContent = [state.mode === "off" && state.reviews ? t("Only the reviews below run by themselves. You hand tasks to agents.", "Same ruszają tylko przeglądy poniżej. Zadania przekazujesz agentom ręcznie.") : modes[state.mode][1],
      tasks.length > 0 && (on ? tasks.length === 1 ? t("Working on: ", "Teraz zajmuje się: ") + tasks[0].title + "." : t(`Working on ${countOf(tasks.length)} now.`, `W toku: ${countOf(tasks.length)}.`) :
        t(`Threads that already started will finish ${countOf(tasks.length)}.`, `Rozpoczęte wątki dokończą jeszcze ${countOf(tasks.length)}.`)),
      on && state.host === false && t("It can’t start new work right now: no computer is ready or the models are at their limits. It keeps trying.",
        "Teraz nie może zacząć nowej pracy: komputer jest niedostępny albo skończyły się limity modeli. Próbuje dalej."),
      on && state.rest && t(`After a failed try it starts nothing new until ${hour.format(new Date(state.rest))}.`, `Po nieudanej próbie nie zaczyna nic nowego do ${hour.format(new Date(state.rest))}.`)].filter(Boolean).join(" ");
  }

  async function choose(change) {
    // One choice at a time, so the last one the person made is the one that stays.
    if (saving) return draw();
    if (Object.entries(change).every(([key, value]) => state[key] === value)) return;
    const before = state;
    const mine = ++version;
    saving = true;
    state = { ...state, ...change };
    draw();
    try {
      const next = await ask(change);
      if (mine === version) state = next;
    } catch (error) {
      if (mine === version) state = before;
      throw error;
    } finally {
      if (mine === version) saving = false;
      draw();
    }
  }

  return { node, head, settings, get on() { return !!state && state.mode !== "off"; }, get mode() { return state?.mode; },
    async load() {
      if (saving) return;
      const mine = ++version;
      let next;
      // A home from before the caretaker does not know the request, and the page does without it.
      try { next = await ask(); } catch (error) { if (error.status !== 403 && error.status !== 404) return; }
      if (mine !== version) return;
      state = next;
      draw();
    },
    // Shown for active Spaces.
    show(next) {
      if (useful === next) return;
      useful = next;
      draw();
    },
    place: () => state,
    reset(place) {
      settings.hidden = true;
      grants.reset();
      expanded.setAttribute("aria-expanded", "false");
      version++;
      saving = false;
      state = place;
      draw();
    } };
}

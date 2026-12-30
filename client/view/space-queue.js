// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, icon, locale, notice, report, request, t, tool } from "./ui.js";
import { holdTime, quickReply, taskAnswer } from "./quick-reply.js";
import { forgetPicks, getReplyDraft, onReplyDrafts, setReplyDraft } from "./task-drafts.js";
import { taskKey } from "./task-list.js";

const kinds = { decide: t("Decisions", "Do decyzji"), accept: t("To accept", "Do odbioru") };
const stamp = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const keyOf = item => JSON.stringify([item.uid, taskKey(item), item.stage, item.asked ?? item.updatedAt]);

// What waits for the person: tasks, questions of threads and whatever else is answered where it is, which has `open`.
// `placeOf` names the Space of an item where the page shows several.
export function spaceQueue({ openTask, changed, refresh, automatic, placeOf = () => undefined }) {
  const node = el("section", "space-queue");
  const heading = el("div", "queue-heading row");
  const nav = el("div", "queue-nav");
  const list = el("div", "queue-list");
  const pane = el("div", "queue-question");
  const split = el("div", "queue-split", list, pane);
  node.append(heading, nav, split);
  pane.tabIndex = -1;
  // What went out last, with Undo. It stands beside the next question, so nothing moves when an answer goes out.
  const sent = el("div", "queue-sent");
  sent.role = "status";
  const picked = {}, later = new Set(), history = new Map(), gone = new Set();
  let kind = "decide", rows = [], names = new Map(), folded = false, menu = false, current, previous, log, held, reply;
  let revision = 0, signature;
  const items = stage => rows.filter(item => item.stage === stage && !gone.has(keyOf(item)));
  const label = item => item.thread ? t("Thread", "Wątek") : item.ref && names.has(item.project) ? names.get(item.project) + "#" + item.ref : "";
  const active = () => items(kind).find(item => keyOf(item) === picked[kind]);
  const other = () => kind === "decide" ? "accept" : "decide";
  const open = item => item.open ? item.open() : openTask(item);
  function tag(item, short) {
    const place = placeOf(item);
    if (!place) return false;
    const mark = el("span", "space-tag" + (short ? " short" : ""), short ? "" : place.name);
    mark.style.setProperty("--hue", place.hue ?? 215);
    mark.title = place.name;
    return mark;
  }

  function choose(stage, key) {
    kind = stage;
    picked[kind] = key;
    folded = menu = false;
    draw();
  }
  function move(step) {
    const group = items(kind);
    if (!group.length) return;
    const i = group.indexOf(active());
    choose(kind, keyOf(group[(i + step + group.length) % group.length]));
  }
  function advance(item) {
    if (kind !== item.stage || picked[kind] !== keyOf(item)) return;
    const group = rows.filter(row => row.stage === kind), index = group.findIndex(row => keyOf(row) === keyOf(item));
    const next = [...group.slice(index + 1), ...group.slice(0, index)].find(row =>
      keyOf(row) !== keyOf(item) && !later.has(keyOf(row)) && !gone.has(keyOf(row)));
    picked[kind] = next && keyOf(next);
    menu = false;
  }
  function postpone(item) {
    const key = keyOf(item);
    later.add(key);
    advance(item);
    draw();
    notice(t("Set aside in this view", "Odłożono w tym widoku") + " · " + item.title,
      button(t("Undo", "Cofnij"), () => {
        if (!rows.some(row => keyOf(row) === key)) return;
        later.delete(key);
        choose(item.stage, key);
        notice();
      }, "accent"));
  }
  function showHistory() {
    const entries = [...history.values()].reverse();
    log = dialog(t("Your replies", "Twoje odpowiedzi"), ...entries.map(({ item, text }) =>
      el("section", "queue-answer", button(item.title, () => { log.close(); return open(item); }, "space-link"),
        el("small", "", label(item)), el("p", "passage", text))));
  }

  // Shows the item again, as if nothing had been answered.
  function bring(item, draft) {
    const key = keyOf(item);
    gone.delete(key);
    history.delete(key);
    if (draft) setReplyDraft(item, draft);
    if (rows.some(row => keyOf(row) === key)) choose(item.stage, key);
    else draw();
    pane.focus({ preventScroll: true });
  }
  function hold(item, action, value, text) {
    const key = keyOf(item), writing = document.activeElement?.localName === "textarea" && pane.contains(document.activeElement);
    void flush();
    const answer = item.message ? item.message(value) : taskAnswer(item, action, value);
    held = { item, action, answer, draft: getReplyDraft(item), timer: setTimeout(flush, holdTime) };
    // The shell sends it should this page be closed meanwhile.
    void request("holdAnswer", { answer }).catch(() => {});
    gone.add(key);
    history.set(key, { item, text: action === "accept" || item.thread ? text : value });
    const line = el("span", "truncate", text.split("\n")[0]);
    line.title = text + " · " + item.title;
    sent.replaceChildren(icon("done"), line, button(t("Undo", "Cofnij"), () => {
      clearTimeout(held?.timer);
      held = undefined;
      void request("holdAnswer", { answer: null }).catch(() => {});
      sent.replaceChildren();
      bring(item);
    }, "accent"));
    advance(item);
    draw();
    // Whoever types goes on typing. Otherwise the numbers keep working.
    (writing ? pane.querySelector("textarea") ?? pane : pane).focus({ preventScroll: true });
  }
  // Sends the answer that still waits. The next one, another page and a hidden one don't wait for it.
  async function flush() {
    if (!held) return;
    const { item, action, answer, draft, timer } = held, mine = revision;
    clearTimeout(timer);
    held = undefined;
    sent.replaceChildren();
    try {
      const result = await request(answer.method, answer.params);
      if (getReplyDraft(item) === draft) setReplyDraft(item, "");
      forgetPicks(item);
      if (mine !== revision || item.message) return;
      changed(result);
      // Without a caretaker nobody takes the answer up by itself.
      if (result.stage === "answered" && (!automatic?.(item) || result.together !== undefined))
        notice(t("Reply saved", "Zapisano odpowiedź") + " · " + item.title, button(t("Open task", "Otwórz zadanie"), () => { notice(); return openTask(result); }, "accent"));
    } catch (error) {
      if (mine !== revision || error.name === "AbortError") return;
      item.refused?.();
      if (error.status === 409) await refresh();
      bring(item, draft);
      if (error.status !== 409) return report(error);
      notice(item.children?.open && action === "accept" ? t("There are open subtasks.", "Zadanie ma otwarte podzadania.") :
        t("The question changed. Check it before you answer.", "Pytanie się zmieniło. Sprawdź je przed odpowiedzią."));
    }
  }

  function marker(item, i) {
    return el("span", "queue-index", getReplyDraft(item).trim() ? icon("file") : later.has(keyOf(item)) ? icon("background") : String(i + 1));
  }
  function drawList() {
    list.replaceChildren(...items(kind).map((item, i) => {
      const row = button(el("span", "truncate grow", item.title), () => choose(kind, keyOf(item)), "queue-select");
      row.prepend(marker(item, i));
      const place = tag(item, true);
      if (place) row.append(place);
      row.title = item.title;
      row.ariaLabel = [getReplyDraft(item).trim() ? t("Draft", "Szkic") : later.has(keyOf(item)) && t("Later", "Później"), item.title, placeOf(item)?.name].filter(Boolean).join(" · ");
      row.ariaPressed = String(picked[kind] === keyOf(item));
      return row;
    }));
  }
  function draw() {
    if (!items(kind).length && items(other()).length) kind = other();
    const fold = button(el("h2", "", t("Your turn", "Twoja kolej")), () => { folded = !folded; draw(); }, "queue-fold");
    fold.append(icon("back"));
    fold.setAttribute("aria-expanded", String(!folded));
    const tabs = el("div", "space-tabs", ...Object.entries(kinds).map(([stage, name]) => {
      const choice = button(el("span", "", name, el("small", "", String(items(stage).length))),
        () => choose(stage, picked[stage]));
      choice.ariaPressed = String(kind === stage);
      choice.disabled = !items(stage).length;
      return choice;
    }));
    const saved = button(t("Replies", "Odpowiedzi") + (history.size ? " · " + history.size : ""), showHistory, "queue-history", "history");
    saved.disabled = !history.size;
    heading.replaceChildren(fold, tabs, saved);
    nav.hidden = split.hidden = folded;
    split.classList.toggle("show-list", menu);
    const group = items(kind);
    if (!active()) {
      const first = group.find(item => !later.has(keyOf(item)));
      picked[kind] = first && keyOf(first);
    }
    const item = active();
    const toggle = button(menu ? t("Back to task", "Wróć do zadania") : t("Task list", "Lista zadań"),
      () => { menu = !menu; draw(); }, "accent", "list");
    const forward = tool(t("Next task", "Następne zadanie"), "back", () => move(1));
    forward.classList.add("queue-forward");
    nav.replaceChildren(toggle, el("span", "grow"));
    if (!menu && item && group.length > 1) nav.append(el("small", "", (group.indexOf(item) + 1) + t(" of ", " z ") + group.length),
      tool(t("Previous task", "Poprzednie zadanie"), "back", () => move(-1)), forward);
    if (!group.length) nav.hidden = true;
    drawList();
    const key = item && keyOf(item);
    if (current && !gone.has(keyOf(current)) && !rows.some(row => keyOf(row) === keyOf(current)) && getReplyDraft(current)) previous = current;
    current = item;
    node.hidden = !rows.length && !history.size && !previous;
    drawItem(item, key, group);
    placeSent();
  }
  // An answer can be taken back whatever is on screen by then: the next question with a draft, the list or a folded queue.
  function placeSent() {
    const row = !folded && !menu && pane.querySelector(".reply-actions");
    if (!row) return sent.parentNode === node || node.append(sent);
    if (row.children[2] !== sent) row.insertBefore(sent, row.children[2] ?? null);
  }
  function drawItem(item, key, group) {
    // Keep an active editor and the caret through refreshes, also when the list changed.
    const { title, text, said, next, need, questions, options } = item ?? {};
    const caption = item && JSON.stringify([title, label(item), text, said, next, need, questions, options, later.has(key), previous && keyOf(previous)]);
    const typed = pane.querySelector(".reply-own textarea");
    if (item && pane.dataset.question === key && pane.dataset.caption === caption &&
        (!typed || typed.value === (getReplyDraft(item) || (questions?.[0].initialAnswer ?? "")))) return;
    pane.dataset.question = key ?? "";
    pane.replaceChildren();
    reply = undefined;
    if (previous) {
      const stale = previous;
      pane.append(el("details", "previous-reply", el("summary", "", t("Previous draft", "Poprzedni szkic") + " · " + stale.title),
        el("p", "passage", getReplyDraft(stale)), button(t("Discard draft", "Usuń szkic"), () => {
          setReplyDraft(stale, ""); previous = undefined; pane.dataset.question = ""; draw();
        })));
    }
    if (!item) {
      pane.append(el("p", "muted", group.length ? t("The rest is set aside.", "Reszta na później.") : t("Nothing else is waiting.", "Nic więcej nie czeka.")));
      if (group.length) pane.append(button(t("Return to these tasks", "Wróć do odłożonych"), () => choose(kind, keyOf(group[0])), "secondary"));
      return;
    }
    pane.dataset.caption = caption;
    const head = button(el("span", "grow", title), () => open(item), "queue-title");
    head.append(icon("back"));
    const at = Date.parse(item.at ?? item.updatedAt);
    const facts = [label(item), Number.isFinite(at) && at > 0 && stamp.format(at), later.has(key) && t("Later", "Odłożone")].filter(Boolean).join(" · ");
    pane.append(head, el("small", "queue-where", tag(item), facts));
    if (text) pane.append(el("p", "passage queue-context", text));
    if (said) pane.append(el("details", "queue-said", el("summary", "", t("Whole message", "Cała wiadomość")), el("p", "passage queue-context", said)));
    const laterButton = button(t("Later", "Później"), () => postpone(item), "reply-later", "background");
    if (need !== undefined) {
      // Answered where it waits: a page to take over, an approval, a sign-in.
      if (need) pane.append(el("p", "passage queue-text", need));
      pane.append(el("div", "stack task-reply", el("div", "reply-choices single", button(item.thread ? t("Open thread", "Otwórz wątek") : t("Open", "Otwórz"), () => open(item), "primary", "open")),
        el("div", "row reply-actions", laterButton, el("span", "grow"))));
      return;
    }
    const asks = questions?.length === 1 ? questions[0].question : next;
    if (asks) {
      if (kind === "accept") pane.append(el("h3", "", t("What to check", "Co sprawdzić")));
      pane.append(el("p", "passage queue-text", asks));
    }
    if (!text && !asks && !questions) pane.append(button(t("Read task description", "Przeczytaj opis zadania"), () => openTask(item), "accent"));
    reply = quickReply(item, { answer: (action, value, words) => hold(item, action, value, words), later: laterButton, onDraft: drawList });
    pane.append(reply);
  }
  node.addEventListener("keydown", event => {
    if (event.target.matches?.("textarea, input[type=text]") || event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return;
    reply?.choose(Number(event.key));
  });
  onReplyDrafts(() => { if (node.isConnected && document.activeElement?.localName !== "textarea") draw(); });
  return { node, flush,
    update(tasks, projects, asked = []) {
      names = new Map(projects.map(p => [p.id, p.name]));
      const lost = item => item && item.project !== undefined && !names.has(item.project);
      if (lost(previous)) previous = undefined;
      if (lost(current)) current = undefined;
      for (const [k, { item }] of history) if (lost(item)) { history.delete(k); log?.close(); }
      for (const task of tasks) if (task.stage === "answered" && task.text && ![...history.values()].some(entry =>
        taskKey(entry.item) === taskKey(task) && entry.text.trim().slice(0, 2000) === task.text))
        history.set(keyOf(task), { item: task, text: task.text });
      // An agent stands still while a thread waits, so threads come first. New arrivals join the end, as on the phone.
      const next = [...asked, ...tasks.filter(task => Object.hasOwn(kinds, task.stage)).sort((a, b) =>
        Date.parse(a.at ?? a.updatedAt) - Date.parse(b.at ?? b.updatedAt) || taskKey(a).localeCompare(taskKey(b)))];
      const serial = JSON.stringify([next, projects, history.size, next.map(getReplyDraft)]);
      if (serial === signature) return;
      signature = serial;
      rows = next;
      draw();
    },
    reset() {
      void flush();
      revision++;
      log?.close();
      rows = [];
      later.clear();
      history.clear();
      gone.clear();
      sent.replaceChildren();
      previous = current = signature = reply = picked.decide = picked.accept = undefined;
      folded = menu = false;
      kind = "decide";
      pane.replaceChildren();
      pane.dataset.question = "";
      list.replaceChildren();
      node.hidden = true;
    } };
}

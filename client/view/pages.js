// SPDX-License-Identifier: MPL-2.0
// Remote pages that agents need a person on. shared/remote-pages.mjs decides everything. Here it hears what Seszat, Tet's
// home and Browser say, and its decisions are carried out.
import {
  askedInThread, askedOnCard, instructionOf, isOver, NO_PAGES, placeOf, requestOf, returnedPage, step, tabKey, viewOf,
} from "../../shared/remote-pages.mjs";
import { request, flash, notice, t, withdraw } from "./ui.js";
import { useSyncExternalStore } from "react";

const notSent = t("The page wasn’t handed back because your last input may not have arrived. Check it and try again.",
  "Strona nie została oddana, bo ostatnio wpisane dane mogły nie dotrzeć. Sprawdź ją i spróbuj ponownie.");
const notBack = t("The page wasn’t handed back. Try again.", "Strona nie została oddana. Spróbuj ponownie.");
const backUnknown = t("The connection broke while the page was going back. Open the page to see whether it did.",
  "Połączenie zerwało się przy oddawaniu strony. Otwórz stronę, żeby sprawdzić, czy została oddana.");
const problems = { unsent: notSent, kept: notBack, "not-released": notBack, unknown: backUnknown };

let state = NO_PAGES;
const listeners = new Set(), viewers = new Map(), pressed = new Map();
// The tabs on screen, with or without a connection to Browser.
const shown = new Set();

export const keyOf = tab => tabKey(tab?.remoteBrowser);
const refOf = remote => ({ environmentId: "", remote });

function run(effect) {
  const { type, tab, operation } = effect, viewer = viewers.get(tab);
  if (type === "settle") {
    pressed.set(operation, Date.now());
    void Promise.resolve(viewer?.settle() ?? false).catch(() => false).then(ok => dispatch({ type: "settled", tab, operation, ok }));
  } else if (type === "change") {
    const began = pressed.get(operation);
    pressed.delete(operation);
    // A sign-in from this computer can have been refused since the person handed the page back.
    const change = { ...effect.change, ...(began && { waited: Date.now() - began }) };
    void Promise.try(() => viewer.change(change, effect.fence)).catch(() => null)
      .then(result => dispatch({ type: "replied", tab, operation, result }));
  } else if (type === "reveal") viewer?.reveal(effect.field);
  // The window or the web page has already asked the host to look at Browser.
  else if (type === "check") {
    if (returnedPage(state, viewOf(state, tab).answered) === "confirm")
      notice(t("The page is back. Now tell the agent in the conversation.", "Strona oddana. Teraz napisz o tym agentowi w rozmowie."));
    else flash(t("The page is back and the agent goes on.", "Strona oddana. Agent pracuje dalej."));
  } else if (type === "problem" && !(effect.problem === "unknown" && shown.has(tab))) notice(problems[effect.problem]);
}

let told = state, hearing = false;
function tell() {
  if (hearing || told === state) return;
  told = state;
  for (const listener of listeners) listener();
}
export function dispatch(event) {
  if (event.type === "release") withdraw(...Object.values(problems));
  const next = step(state, event);
  state = next.state;
  tell();
  for (const effect of next.effects) run(effect);
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
// A tab's view stays the same object until something about that tab changes, so nothing else renders again.
const views = new Map();
const equal = (a, b) => Object.entries(a).every(([name, value]) =>
  value === b[name] || name === "shown" && value.request === b.shown.request && value.epoch === b.shown.epoch);
export function look(key) {
  const last = views.get(key);
  if (last?.at === state) return last.view;
  const next = viewOf(state, key), view = last && equal(next, last.view) ? last.view : next;
  if (state.tabs.has(key)) views.set(key, { at: state, view });
  else views.delete(key);
  return view;
}
export const usePage = key => useSyncExternalStore(subscribe, () => look(key));

// Where a request waits now. Its page can have been opened again since the question or the card was made.
const placeFor = ({ id, page }) => placeOf(state, requestOf(state, id)?.page.remoteBrowser ?? page.remoteBrowser);

// What a question about a page can still say. "over" is one that was answered or replaced. "older" is a Browser that notes
// no request. There the person confirms it, but not while somebody still has the page.
export const useReturned = asked => useSyncExternalStore(subscribe, () => {
  if (!asked) return null;
  const returned = returnedPage(state, asked.id);
  if (returned || isOver(state, asked)) return returned ?? "over";
  const { holder } = look(tabKey(placeFor(asked)));
  return holder?.controller === "agent" && holder.returned === undefined ? "older" : null;
});

// Lends a mounted view to its tab. Closing it changes nothing about the tab itself.
export function openViewer(tab, viewer) {
  const key = keyOf(tab);
  viewers.set(key, viewer);
  dispatch({ type: "viewed", tab: refOf(tab.remoteBrowser) });
  return () => {
    if (viewers.get(key) !== viewer) return;
    viewers.delete(key);
    dispatch({ type: "holder", tab: key, holder: null });
  };
}

const absence = 10_000;
// The person is here for one visit. It ends when they go to another tab, or stay away for longer than a glance.
export function visitPage(tab) {
  const key = keyOf(tab);
  if (key === null) return;
  const { visit } = look(key), place = () => tabKey(placeOf(state, tab.remoteBrowser));
  // A page opened again takes the person along to its new tab, and they can leave before that one shows.
  const leave = () => dispatch({ type: "leave", tab: place(), visit: place() === key ? visit : look(place()).visit });
  let away = document.hidden ? Date.now() : null;
  const seen = () => {
    if (document.hidden) return void (away ??= Date.now());
    if (away !== null && Date.now() - away > absence) leave();
    away = null;
  };
  shown.add(key);
  document.addEventListener("visibilitychange", seen);
  return () => {
    shown.delete(key);
    document.removeEventListener("visibilitychange", seen);
    if (place() === key) leave();
    else queueMicrotask(() => shown.has(place()) || leave());
  };
}

// The strip above the page takes the focus once for each time the person chose to come here.
const focused = new Map();
export const firstFocus = tab => {
  const key = keyOf(tab), { request, visit } = look(key);
  return !!request && visit > 0 && focused.get(key) !== visit;
};
export function takeFocus(key) {
  const { visit } = look(key);
  if (!visit || focused.get(key) === visit) return false;
  return !!focused.set(key, visit);
}

const askedBy = ({ id, createdAt, page, questions }) => askedInThread(id, createdAt, page, instructionOf(questions));
export const askedCard = card => askedOnCard(card, card.page, (card.questions.find(q => q.header === "Takeover") ?? card.questions[0]).question);
export const askedRequest = askedBy;

// The tab of a request, among those the conversation lists. Another tab of the thread never stands in for it.
export function pageTab(asked, tabs) {
  const key = tabKey(placeFor(asked));
  return key === null ? undefined : tabs?.find(tab => tab.kind === "preview" && keyOf(tab) === key);
}

// The person chose to go to a request's page. Its tab can show in this document or, on desktop, in one of its own,
// which hears of the choice through `help`.
export function followPage(asked, { tabs, open }) {
  const tab = pageTab(asked, tabs);
  if (!tab) throw new Error(t("This page is no longer available.", "Ta strona nie jest już dostępna."));
  dispatch({ type: "follow", environmentId: "", asked });
  return open(tab, { beside: true, help: { asked } });
}
export const arrive = ({ asked, taken, private: hidden }) =>
  dispatch({ type: "follow", environmentId: "", asked, taken, private: hidden });

// An older host's question does not say which page it means, or whether a code or a password waits there. The person
// reads the instruction above the page and decides whether and how to take control.
export const showPage = (tab, instruction, open) => open(tab, { beside: true, help: { note: { tabId: tab.tabId, instruction } } });

// The Browser gives the fields of an expired tab to the new one, under the same IDs.
export async function openAgain(threadId, tab) {
  const key = keyOf(tab), place = placeOf(state, tab.remoteBrowser);
  if (tabKey(place) !== key) return { ...tab, tabId: place.tab, remoteBrowser: place };
  dispatch({ type: "reopen", tab: refOf(tab.remoteBrowser), shown: look(key).shown });
  const { operation } = state.tabs.get(key);
  if (operation?.kind !== "reopen") return;
  const reopened = remote => dispatch({ type: "reopened", tab: key, operation: operation.id, remote });
  try {
    const { tab: opened } = await request("threadSessionReopen", { threadId, tab });
    reopened(opened?.remoteBrowser ?? null);
    return opened;
  } catch (error) {
    reopened(null);
    throw error;
  }
}
// What a new document has to know about the request that came along, or nothing if the person has left meanwhile.
export function helpFor(tab) {
  const { request, private: hidden } = look(keyOf(tab));
  if (!request || request.left) return;
  const { left, taken, own, ...asked } = request;
  return { asked, taken, private: hidden };
}

// What a thread asked is over only once that thread says so: its own conversation stops naming it, or a reading that began
// later comes back without it. A host's summary of it can be behind. A subagent can ask about a page of its parent, so
// this keeps who asked, and `own` once its own conversation has named it.
const askers = new Map();
const end = ids => ids.length && dispatch({ type: "ended", requests: ids });
// `marks` has the threads whose requests this conversation knows, each with a mark that changes when it is worth asking.
function settle(threadId, marks, ids) {
  const ask = new Map(), over = [];
  for (const [id, asker] of askers) {
    const { thread, own } = asker, mark = thread === threadId ? "own" : marks[thread];
    if (state.over.has(id)) askers.delete(id);
    else if (ids.has(id)) asker.mark = undefined;
    else if (own && thread === threadId) over.push(id);
    else if (mark !== undefined && (asker.mark !== mark || asker.again <= Date.now())) {
      Object.assign(asker, { mark, again: undefined });
      ask.set(thread, [...ask.get(thread) ?? [], id]);
    }
  }
  end(over);
  for (const [askerId, asked] of ask) request("waitingRequests", { threadId, askerId }).then(
    waiting => end(asked.filter(id => !waiting.includes(id))),
    // It ends nothing. The next news of this conversation asks again.
    () => { for (const id of asked) if (askers.has(id)) askers.get(id).again = Date.now() + 2000; });
}

// Every state of a conversation or a page says what its thread and its subagents ask, and Tet's what its helpers ask.
// `requestsOver` are those that a reading ended, and `pageRecords` is what the desktop hears from Browser.
export function hear({ mode, threadId, offline, loading, requests = [], matters, childMarks, requestsOver = [], pageRecords = [] }) {
  if (offline || loading) return;
  // The views hear of it all at once.
  hearing = true;
  try {
    const paged = requests.filter(card => card.page);
    if (mode === "tet") {
      dispatch({ type: "listed", source: "contact",
        asked: paged.map(card => askedOnCard({ ...card, requestId: card.id, requestedAt: card.createdAt }, card.page, instructionOf(card.questions))).filter(Boolean) });
      if (matters) dispatch({ type: "listed", source: "helpers", asked: matters.flatMap(({ request: card }) => card?.page && askedCard(card) || []) });
    } else {
      if (paged.length) dispatch({ type: "thread", asked: paged.map(askedBy) });
      for (const { id, childId } of paged) askers.set(id, { thread: childId ?? threadId, own: !childId || askers.get(id)?.own });
      end(requestsOver.filter(id => !state.over.has(id)));
      // An older host does not say what it knows.
      if (childMarks) settle(threadId, childMarks, new Set(paged.map(card => card.id)));
    }
    for (const { remote, holder } of pageRecords) dispatch({ type: "record", tab: refOf(remote), holder });
  } finally {
    hearing = false;
  }
  tell();
}

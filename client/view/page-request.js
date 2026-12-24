// SPDX-License-Identifier: MPL-2.0
// An agent needs a person on a page. The view that shows the tab takes control
// once, in the mode asked for, finds the field and hands the page back.
import { handBacks } from "./integration.js";
import { t } from "./ui.js";

const identity = ["browser", "worker", "peer", "thread", "tab"];

// Another tab of the same thread never stands in for the one in the request.
export function pageTab(page, tabs) {
  return tabs?.find(tab => tab.kind === "preview" && tab.tabId === page.tabId &&
    identity.every(key => tab.remoteBrowser?.[key] === page.remoteBrowser?.[key]));
}

// The requests that wait on this tab, the newest last. One that was answered by a hand-back can still be listed.
export function waitingRequests(tab, { requests = [], matters = [] }) {
  // Tet's card has an ID of its own. Browser and the helper's Seszat know the question by theirs.
  // An older home sends only the first, so no hand-back can name the question then.
  return [...requests.map(card => [card, card.id]), ...matters.map(({ request }) => [request, request?.requestId])]
    .filter(([card, id]) => card?.page && pageTab(card.page, [tab]) && !returned.has(id ?? card.id))
    .map(([{ id, page, questions }, request]) => ({ request, key: request ?? id, page,
      instruction: (questions.find(q => q.header === "Takeover") ?? questions[0]).question }));
}

// A request ends when its page goes back, and nothing follows it again. Browser says so for every window.
const returned = new Set();
// What Browser confirmed to this document. On desktop the question is in another one, and the window's process knows.
export const confirmed = handBacks();
export function markReturned(id) {
  if (!id || returned.has(id)) return false;
  return !!returned.add(id);
}
export const isOver = help => did(help, "over") || returned.has(help.key);

// `request` names the question for Browser. `key` tells it from others here, also when nothing can name it.
const helpFor = (page, instruction, request, key = request) => ({ id: crypto.randomUUID(), page, instruction, request, key });

// An older host's question does not say which page it means, or whether a code or a password waits there.
// The person sees the instruction above the page and decides whether and how to take control.
export const showPage = (tab, instruction, open) => open(tab, { beside: true,
  help: { ...helpFor({ tabId: tab.tabId, remoteBrowser: tab.remoteBrowser }, instruction), passive: true } });

// `page` is what the question carries. `open` is the opener of the current
// view, which knows the difference between the desktop and the web app.
// `request` is the ID of that question. Handing the page back answers it.
export function followPage(page, instruction, { tabs, open, request, key }) {
  const tab = pageTab(page, tabs);
  if (!tab) throw new Error(t("This page is no longer available.", "Ta strona nie jest już dostępna."));
  return open(tab, { beside: true, help: helpFor(page, instruction, request, key) });
}

// The person came another way, took the page over and so follows its request. Or it took the place of another one, and
// then nothing happens to the page by itself (`quiet`).
export function helpHere({ page, instruction, request, key }, quiet) {
  const help = helpFor(page, instruction, request, key);
  once(help, "control");
  if (quiet) once(help, "focus");
  return help;
}

// The Browser gives the fields of an expired tab to the new one, under the same IDs.
export const reopenedHelp = ({ page, instruction, passive, request, key }, { tabId, remoteBrowser }) =>
  ({ ...helpFor({ ...page, tabId, remoteBrowser }, instruction, request, key), ...(passive && { passive }) });

// A view unmounts whenever its tab is hidden. What a request did must outlive that,
// or coming back would take control from an agent that has it again.
const states = new WeakMap();
function stateOf(help) {
  if (!states.has(help)) states.set(help, { steps: new Set() });
  return states.get(help);
}
export const did = (help, step) => stateOf(help).steps.has(step);
export const repeat = (help, step) => stateOf(help).steps.delete(step);
export function once(help, step) {
  if (did(help, step)) return false;
  stateOf(help).steps.add(step);
  return true;
}
// The request takes the first focus on its page. After that a panel opened again treats it like any other tab.
export const firstFocus = (help, tab) => !!help && !isOver(help) && help.page.tabId === tab?.tabId && !did(help, "focus");

// Whether the person works on the page in private. The request says so until they choose otherwise here.
// Another window of the same device can share it meanwhile, and that is no choice made here.
export const privately = help => stateOf(help).private ?? help.page.private === true;
export const choose = (help, isPrivate) => { stateOf(help).private = isPrivate; };
// Private is the stricter mode, so it does for any request.
export const exposed = (help, control) => control.controller === "you" && control.private === false && privately(help);

// Whether to take the page now. Following a request asks for that once. Whatever happens to the page later is the
// person's own choice, as is taking it from another device or for a question that names no page.
export function takesControl(help, control, ready) {
  const theirs = control.controller === "another-viewer", mine = control.controller === "you" && !exposed(help, control);
  if (!theirs && !mine && !ready) return false;
  return once(help, "control") && !theirs && !mine && !help.passive && (!privately(help) || typeof control.private === "boolean");
}

// A request takes control only while the person is on their way to its page. Closing the view ends that and
// so does a longer absence, but not a glance at another window.
const absence = 10_000;
export function leave(help) {
  stateOf(help).left = true;
  return once(help, "control");
}
// The page changed hands before the request could take it. That is a reason to ask again only while it is followed.
// It never tries again in the same control period, also not in a view that opened since.
export function rearm(help, epoch) {
  if (stateOf(help).left) return false;
  stateOf(help).missed = epoch;
  return repeat(help, "control");
}
export const missed = help => stateOf(help).missed;
export const comeBack = (help, away) => away > absence && leave(help);

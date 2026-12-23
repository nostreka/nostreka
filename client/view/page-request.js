// SPDX-License-Identifier: MPL-2.0
// An agent needs a person on a page. The view that shows the tab takes control
// once, in the mode asked for, finds the field and hands the page back.
import { t } from "./ui.js";

const identity = ["browser", "worker", "peer", "thread", "tab"];

// Another tab of the same thread never stands in for the one in the request.
export function pageTab(page, tabs) {
  return tabs?.find(tab => tab.kind === "preview" && tab.tabId === page.tabId &&
    identity.every(key => tab.remoteBrowser?.[key] === page.remoteBrowser?.[key]));
}

const helpFor = (page, instruction) => ({ id: crypto.randomUUID(), page, instruction });

// An older host's question does not say which page it means, or whether a code or a password waits there.
// The person sees the instruction above the page and decides whether and how to take control.
export const showPage = (tab, instruction, open) => open(tab, { beside: true,
  help: { ...helpFor({ tabId: tab.tabId, remoteBrowser: tab.remoteBrowser }, instruction), passive: true } });

// `page` is what the question carries. `open` is the opener of the current
// view, which knows the difference between the desktop and the web app.
export function followPage(page, instruction, { tabs, open }) {
  const tab = pageTab(page, tabs);
  if (!tab) throw new Error(t("This page is no longer available.", "Ta strona nie jest już dostępna."));
  return open(tab, { beside: true, help: helpFor(page, instruction) });
}

// The Browser gives the fields of an expired tab to the new one, under the same IDs.
export const reopenedHelp = ({ page, instruction }, { tabId, remoteBrowser }) =>
  helpFor({ ...page, tabId, remoteBrowser }, instruction);

// A view unmounts whenever its tab is hidden. What a request did must outlive that,
// or coming back would take control from an agent that has it again.
const steps = new Set(), modes = new Map();
const key = (help, step) => help.id + " " + step;
export const did = (help, step) => steps.has(key(help, step));
export const repeat = (help, step) => steps.delete(key(help, step));
export function once(help, step) {
  if (did(help, step)) return false;
  steps.add(key(help, step));
  return true;
}

// Whether the person works on the page in private. The request says so until they choose otherwise here.
// Another window of the same device can hold the page in another mode, and that is no choice made here.
export const privately = help => modes.get(help.id) ?? help.page.private === true;
export const choose = (help, isPrivate) => modes.set(help.id, isPrivate);
export const otherMode = (help, control) => control.controller === "you" &&
  typeof control.private === "boolean" && control.private !== privately(help);

// Whether Browser has confirmed the hand-back that began with the grant `epoch`. Its catalog can show who
// has the page now before or after that. A lost connection or another device taking over confirms nothing.
// Other hosts have no such receipt, so there the agent having the page has to do.
export const returned = ({ epoch }, control) => control.remoteBrowser ? control.released >= epoch :
  !["you", "another-viewer"].includes(control.controller);

// A request takes control only while the person is on their way to its page. Closing the view ends that and
// so does a longer absence, but not a glance at another window.
const absence = 10_000;
export const leave = help => once(help, "control");
export const comeBack = (help, away) => away > absence && leave(help);

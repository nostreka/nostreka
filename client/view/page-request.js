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
const steps = new Set();
const key = (help, step) => help.id + " " + step;
export const did = (help, step) => steps.has(key(help, step));
export const repeat = (help, step) => steps.delete(key(help, step));
export function once(help, step) {
  if (did(help, step)) return false;
  steps.add(key(help, step));
  return true;
}

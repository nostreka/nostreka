// SPDX-License-Identifier: MPL-2.0
import { button, confirm, dialog, el, field, request } from "./ui.js";
import { chooseSpace } from "./spaces.js";

function task(title, label, method, ref) {
  const input = field(method === "askMemory" ? "What should I look up?" : "Instructions", true);
  input.rows = 4;
  confirm(title, [input], label, async () => {
    const text = input.value.trim();
    if (!text) throw new Error("Write a message first.");
    await request(method, method === "askMemory" ? { question: text } : { ref, text });
  });
}

export function work(job, offline) {
  const row = el("section", "job row wrap",
    button(job.title, () => request("openRef", { ref: job.ref }), "file grow", "open"),
    el("small", "", job.status));
  if (job.running && !offline) {
    row.append(button("Redirect", () => task(job.title, "Send", "steerWork", job.ref)),
      button("Stop", () => request("stopWork", { ref: job.ref }), "secondary", "stop"));
  }
  return row;
}

export function menu(state) {
  const actions = el("div", "choices");
  const { spaceId } = state;
  const tet = state.mode === "tet";
  const active = state.running || state.requests.length;
  const add = (name, symbol, fn) => actions.append(button(name, () => {
    box.close();
    return fn();
  }, "choice", symbol));
  add("New thread", "add", () => request("newThread", { spaceId }));
  if (state.libraryAvailable) {
    add("History and files", "search", () => request("openSpaces", { spaceId }));
    if (!tet) add("Open Tet", "panel", () => request("openTet", { spaceId }));
    if (state.feeds?.length) add("Watches", "watch", () => request("openSpaces", { spaceId, section: "watches" }));
    if (!state.offline && !state.readOnly) {
      if (!active && state.threadId) add("Ask memory", "search", () => task("Ask memory", "Search", "askMemory"));
      if (tet) add("Start a task in a thread", "add", () => task("New task", "Start task", "startWork"));
      if (tet || !state.threadId || !active) {
        add(tet || !state.threadId ? "Choose or create a Space" : "Move to…", "spaces", () => chooseSpace(state));
      }
    }
  }
  if (!tet && !state.readOnly && !state.recordKind && !state.offline && !active) {
    add(state.projectId ? "Change project…" : "Choose project…", "folder", () => request("chooseProject"));
  }
  const box = dialog(tet ? "Tet" : "Conversation", actions);
}

// SPDX-License-Identifier: MPL-2.0
import { el } from "./ui.js";

export function withWorkLog(messages, groups) {
  if (!groups?.length) return messages;
  const rows = [];
  let index = 0;
  for (const message of messages) {
    const ref = groups[index]?.before;
    if (ref && message.ref?.source === "seszat" && message.ref.threadId === ref.threadId &&
        message.id === ref.messageId) rows.push(groups[index++]);
    rows.push(message);
  }
  if (groups[index] && !groups[index].before) rows.push(groups[index]);
  return rows;
}

function counts({ additions, deletions }) {
  if (additions == null && deletions == null) return;
  return el("span", "counts", additions != null && "+" + additions, deletions != null && " −" + deletions);
}

export function workLog({ id, entries }, collapsed) {
  const summary = el("summary", "", "Work log · " + entries.length);
  const list = el("ol");
  for (const step of entries) {
    const { label, status, exitCode, files, total } = step;
    const state = exitCode != null ? status + " · exit " + exitCode : status;
    const tone = status === "failed" || exitCode ? "danger" : status === "running" ? "accent" : "";
    const row = el("li", "", el("div", "row", el("span", "grow", label), counts(step), el("span", tone, state)));
    for (const file of files ?? []) {
      const path = file.oldPath ? file.oldPath + " → " + file.path : file.path;
      row.append(el("div", "row change", file.kind, el("bdi", "grow", path), counts(file)));
    }
    if (total > files?.length) row.append(el("small", "", "Showing " + files.length + " of " + total + " files"));
    list.append(row);
  }
  const log = el("details", "work-log", summary, list);
  log.open = !collapsed.has(id);
  log.addEventListener("toggle", () => {
    if (log.open) collapsed.delete(id);
    else collapsed.add(id);
  });
  return log;
}

// Keep the same passage in view when work above it appears or disappears.
// A round trip can also land inside a long log with no visible messages.
export function switchView(scroll, previous, toggle) {
  const { scrollTop, scrollHeight, clientHeight } = scroll;
  const start = scroll.getBoundingClientRect().top;
  const anchor = [...scroll.querySelectorAll("article, .request, .job, .notification")]
    .find(node => node.getBoundingClientRect().bottom > start);
  const top = anchor?.getBoundingClientRect().top;
  toggle();
  if (previous?.to === scrollTop && previous.height === scroll.scrollHeight) scroll.scrollTop = previous.from;
  else if (scrollHeight - clientHeight - scrollTop < 2) scroll.scrollTop = scroll.scrollHeight;
  else if (scrollTop && anchor) scroll.scrollTop += anchor.getBoundingClientRect().top - top;
  return { from: scrollTop, height: scrollHeight, to: scroll.scrollTop };
}

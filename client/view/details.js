// SPDX-License-Identifier: MPL-2.0

export function withWorkLog(messages, groups) {
  if (!groups?.length) return messages;
  const rows = [];
  let index = 0;
  for (const message of messages) {
    while (groups[index]?.before && message.ref?.source === "seszat" &&
        message.ref.threadId === groups[index].before.threadId &&
        message.id === groups[index].before.messageId) rows.push(groups[index++]);
    rows.push(message);
  }
  while (groups[index] && !groups[index].before) rows.push(groups[index++]);
  return rows;
}

export function foldWork(rows, open) {
  const shown = new Map();
  // Finishing a turn may introduce a new outer fold around an inspected tool.
  const inspecting = new Set(rows.filter(row => row.fold && row.entries?.some(entry =>
    open.has(entry.id) || open.has(entry.id + ":stage"))).map(row => row.fold.id));
  const result = [];
  for (const row of rows) {
    const fold = row.fold;
    if (fold) {
      if (!shown.has(fold.id)) {
        const divider = { ...fold, steps: 0, inspecting: !open.has(fold.id) && !open.has(fold.id + ":closed") && inspecting.has(fold.id) };
        shown.set(fold.id, divider);
        result.push({ divider, id: fold.id });
      }
      if (row.entries) shown.get(fold.id).steps += row.entries.length;
      if (!open.has(fold.id) && !shown.get(fold.id).inspecting) continue;
    }
    result.push(row);
  }
  return result;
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

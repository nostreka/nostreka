// SPDX-License-Identifier: MPL-2.0

// Only integration decisions have a fixed place in the conversation. The home supplies
// matters in creation order. A result or a takeover must never move a thread.
export function needsReply(matter) {
  return !matter.stopping && ["question", "approval", "takeover"].includes(matter.state);
}

export function conversationContent(messages, { matters = [], integrationActions = [] }) {
  const rows = integrationActions.length ? [...messages] : messages;
  for (const action of integrationActions.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    const at = Date.parse(action.createdAt);
    const after = rows.findLastIndex(row => row.action || Date.parse(row.createdAt) <= at);
    rows.splice(after + 1, 0, { id: "integration/" + action.id, action, at });
  }
  return { rows, helpers: matters.toReversed(), waiting: matters.filter(needsReply).length };
}

export function helperAuthors(messages, { helper, environmentId, threadId }) {
  if (!helper) return messages;
  const sent = new Set(helper.tetMessages);
  return messages.map(message => message.role === "user" && message.ref?.source === "seszat" &&
    message.ref.environmentId === environmentId && message.ref.threadId === threadId && sent.has(message.answerMessageId ?? message.id)
    ? { ...message, agent: true, author: "Tet", fromTet: true, adopted: helper.adopted } : message);
}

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

export function foldWork(rows, open, includeAttempts = false) {
  const shown = new Map();
  const result = [];
  function collapsed(fold, entries) {
    if (!fold) return false;
    if (!shown.has(fold.id)) {
      const divider = { ...fold, steps: 0 };
      shown.set(fold.id, divider);
      result.push({ divider, id: fold.id });
    }
    shown.get(fold.id).steps += entries?.length ?? 0;
    return !open.has(fold.id);
  }
  for (const row of rows) {
    if (collapsed(row.fold, row.entries) || (includeAttempts && collapsed(row.attempt, row.entries))) continue;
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

// SPDX-License-Identifier: MPL-2.0

// Mutable job state belongs in Helpers. Only a delivered reply joins the conversation.
export function needsReply(matter) {
  return !matter.stopping && ["question", "approval", "takeover"].includes(matter.state);
}

export function conversationContent(messages, { matters = [], integrationActions = [], hasOlder }) {
  const events = integrationActions.map(action => ({ id: "integration/" + action.id, action, at: Date.parse(action.createdAt) }));
  const start = hasOlder ? Date.parse(messages[0]?.createdAt) : -Infinity;
  for (const matter of matters) {
    const { id, title, thread, replies, driver, state, stopping } = matter;
    if (!thread) continue;
    for (const reply of replies ?? []) {
      if (reply.at < start) continue;
      // Only offer to reply to a current result. A new question must be read in its own context.
      const current = reply.id === "matter/" + id + "/" + matter.runId;
      const action = stopping || state === "cancelled" || driver === "person" ? "thread" :
        !current || needsReply(matter) || state !== "done" ? "activity" : "reply";
      events.push({ id: reply.id, at: reply.at, reply, helper: { id, title, thread, action } });
    }
  }
  const rows = events.length ? [] : messages;
  if (events.length) {
    events.sort((a, b) => a.at - b.at);
    let next = 0;
    for (const message of messages) {
      const at = Date.parse(message.createdAt);
      while (next < events.length && events[next].at < at) rows.push(events[next++]);
      rows.push(message);
    }
    rows.push(...events.slice(next));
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

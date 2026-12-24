// SPDX-License-Identifier: MPL-2.0
import { pageBackText } from "./integration.js";

export function needsReply(matter) {
  return !matter.stopping && !matter.replyPending && ["question", "approval", "takeover"].includes(matter.state);
}

export function conversationContent(messages, { matters = [], integrationActions = [], hasOlder, threadId }) {
  const events = integrationActions.map(action => ({ id: "integration/" + action.id, action, at: Date.parse(action.createdAt) }));
  const start = hasOlder ? Date.parse(messages[0]?.createdAt) : -Infinity;
  const consultations = new Map();
  const background = [];
  const fromPerson = m => m.role === "user" && !m.agent && !m.failed && !m.queuedRunId &&
    (!threadId || m.ref?.threadId === threadId);
  const latest = matters.length ? messages.findLast(fromPerson) : null;
  for (const matter of matters) {
    const { id, title, thread, replies = [], state, stopping, added, adopted, runId, startedAt, originMessageId } = matter;
    if (!thread) continue;
    if (matter.consultation && !added) {
      // Only the original question gets a disclosure. Tet's answer comes through the normal message stream.
      const { brief, replyPending, missingReport, canStop } = matter;
      const completed = state === "done" || (state === "question" && !matter.request);
      const check = { id, title, thread, state, stopping, startedAt, brief, replyPending, missingReport, canStop,
        summary: completed ? matter.report?.summary : undefined,
        files: completed && matter.result ? matter.files : undefined };
      if (originMessageId) {
        const group = consultations.get(originMessageId) ?? [];
        group.push(check);
        consultations.set(originMessageId, group);
      }
      if (latest && originMessageId !== latest.id && (originMessageId || startedAt < Date.parse(latest.createdAt)) &&
          (replyPending || state === "working" || needsReply(matter))) background.push(check);
      continue;
    }
    // Older matters have no stable start time. Preserve their original first-delivery anchor.
    const first = replies.findIndex(r => !r.own);
    const reply = replies[first];
    const anchored = !adopted && Number.isFinite(startedAt);
    const at = anchored ? startedAt : reply?.at;
    if (at == null || at < start) continue;
    const key = anchored ? "matter/" + id : reply.id;
    const last = replies.findLast(r => !r.own);
    const current = last?.id === "matter/" + id + "/" + runId;
    const action = added || stopping || state === "cancelled" ? "thread" :
      !current || needsReply(matter) || state !== "done" ? "activity" : "reply";
    events.push({ id: key, at, reply: !added && reply ? reply : { id: key, at },
      followups: added || !reply ? [] : replies.slice(first + 1), latestAt: added ? at : last?.at,
      helper: { id, title, thread, action, added, adopted, runId, requestId: matter.request?.id,
        ...(anchored && !added && { state, stopping, missingReport: matter.missingReport }) } });
  }
  const rows = events.length || consultations.size ? [] : messages;
  if (events.length || consultations.size) {
    events.sort((a, b) => a.at - b.at);
    let next = 0;
    for (const message of messages) {
      const at = Date.parse(message.createdAt);
      while (next < events.length && events[next].at < at) rows.push(events[next++]);
      const checks = consultations.get(message.id);
      rows.push(checks && fromPerson(message) ? { ...message, consultations: checks } : message);
    }
    rows.push(...events.slice(next));
  }
  return { rows, background, helpers: matters.toReversed(), waiting: matters.filter(needsReply).length };
}

export function helperAuthors(messages, { helper, environmentId, threadId }) {
  if (!helper) return messages;
  const sent = new Set(helper.tetMessages);
  const replies = new Set(helper.replyIds);
  return messages.map(message => {
    if (message.role !== "user" || message.ref?.source !== "seszat" ||
        message.ref.environmentId !== environmentId || message.ref.threadId !== threadId) return message;
    if (replies.has(message.id)) return { ...message, text: message.text?.replace(/^Revision \d+\.\r?\n/, "") };
    if (!sent.has(message.answerMessageId ?? message.id)) return message;
    const text = message.text?.replace(/^(?:Revision \d+ from Tet\. Keep the existing limits\.|Tet delegated this matter\. This brief is revision 1 and the full scope\.(?: Write your reports for the person in (?:Polish|English)\.)?)\r?\n/, "");
    return { ...message, text, agent: true, author: "Tet", fromTet: true };
  });
}

// Handing a page back is the person's own act, so it reads in their language.
export function withHandBacks(messages, t) {
  const back = m => m.handedBack || m.answers?.some(a => a.handedBack);
  return !messages.some(back) ? messages : messages.map(m => !back(m) ? m : { ...m, ...(m.handedBack && { text: pageBackText(t) }),
    ...(m.answers && { answers: m.answers.map(a => a.handedBack ? { ...a, answer: pageBackText(t) } : a) }) });
}

// The tab to show in the panel after its list changed. `next` names a tab that the page opened,
// or the one behind a finished window. The list can change before or after the view hears of it.
export function followTab(tab, tabs) {
  const row = id => id && tabs?.find(t => t.kind === "preview" && t.tabId === id);
  const next = row(tab.next);
  if (next) return { ...next, opener: tab.tabId };
  return !row(tab.tabId) && row(tab.opener) || tab;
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

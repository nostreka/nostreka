// SPDX-License-Identifier: MPL-2.0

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

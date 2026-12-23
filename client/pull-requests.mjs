// SPDX-License-Identifier: MPL-2.0
const time = value => Date.parse(value) || 0;

export function pullRequest(link, snapshot) {
  const { host, repository, number, url } = link;
  const { state, checksState, mergeability, rebaseRequired, isDraft, title, syncedAt, observedAt } = snapshot ?? {};
  const conflict = mergeability === "conflicting" || rebaseRequired;
  const attention = state === "open" && (conflict || checksState === "failing");
  return { host, repository, number, url, title, state, checksState, isDraft, conflict, attention,
    readAt: observedAt ?? time(syncedAt) };
}

export function linkedRequests(thread, previous) {
  const links = thread.pullRequests?.filter(link => link.source !== "stack-dismissed" &&
    /^https?:\/\//i.test(link.url));
  if (!links?.length) return;
  return links.map(link => {
    const row = pullRequest(link, link.snapshot);
    const old = previous?.find(item => item.url === row.url);
    return old?.readAt > row.readAt ? old : row;
  });
}

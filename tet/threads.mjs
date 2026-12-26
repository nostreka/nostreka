// SPDX-License-Identifier: MPL-2.0
import { pendingRequests } from "../client/transcript.mjs";
import { fail, liveRef } from "../shared/seszat.mjs";
import { sees } from "../shared/spaces.mjs";
import { listThreads, listed, loadThreads, ownsThread } from "./lineage.mjs";
import { personMessage } from "./jobs.mjs";

const unavailable = () => fail(403, "Agent thread unavailable in this Space.");
const statusOf = thread => thread.pendingRuntimeRequest || thread.status === "waiting" ? "waiting" :
  thread.activeRunId || ["running", "preparing", "starting", "queued"].includes(thread.status) ? "running" : "idle";

// Both SDK and Connect readers expose the same bounded conversation windows. Keep the
// page cursor until all messages from that window have been read, newest page first.
function messages(threadId, page, cursor, offset) {
  const byId = new Map(page.messages?.filter(row => row.threadId === threadId).map(row => [row.id, row]));
  const rows = [];
  for (const { sourceThreadId, item } of page.items) {
    if (sourceThreadId !== threadId || !["user_message", "assistant_message"].includes(item.type)) continue;
    const message = byId.get(item.messageId);
    if (message && !["user", "assistant"].includes(message.role)) continue;
    if (item.type === "user_message" && !personMessage(message ?? {
      role: "user", createdBy: item.createdBy, senderThreadId: item.senderThreadId, scheduledTaskId: item.scheduledTaskId,
    })) continue;
    const text = message?.text ?? item.text ?? "";
    rows.push({ messageId: item.messageId, role: item.type === "user_message" ? "user" : "assistant",
      text: text.slice(0, 3000), ...(text.length > 3000 && { truncated: true }),
      ...(item.streaming && { streaming: true }) });
  }
  const end = Math.max(0, rows.length - offset);
  const older = end > 16 ? { cursor, offset: offset + 16 } : page.hasMoreHistory ? { cursor: page.nextCursor } : undefined;
  return { messages: rows.slice(Math.max(0, end - 16), end), older };
}

export function agentThreads({ readers, work, lib, conversation, matters }) {
  function visible(s, host, ref) {
    return readers.get(ref.environmentId) === host && listed(host, ref.threadId) &&
      !conversation.isContact(ref) && lib.canRead(s, ref);
  }
  async function discover(s, target, signal) {
    const { environmentId, name } = target;
    const host = readers.get(environmentId);
    if (target.ready && !target.adopt) fail(503, "Update the work host to list or adopt agent threads.");
    if (!target.ready || !host?.ready) fail(503, "Reconnect to the work host.");
    const rows = await listThreads(host);
    await loadThreads(readers, rows.flatMap(row => row.delegatedFrom ?? [])).catch(() => {});
    signal.throwIfAborted();
    return rows.filter(row => !row.applicationAgent && visible(s, host, liveRef(environmentId, row.id)))
      .map(row => ({ ref: liveRef(environmentId, row.id), host, name, row, status: statusOf(row) }));
  }
  async function find(s, { environmentId, threadId }, signal) {
    const target = work.list().find(row => row.environmentId === environmentId);
    if (!target) unavailable();
    return (await discover(s, target, signal)).find(entry => entry.row.id === threadId) ?? unavailable();
  }
  async function snapshot({ host, ref }) {
    const result = await host.client.threads.getSnapshot(ref.threadId, { bounded: true });
    const { thread } = result.projection;
    if (thread.id !== ref.threadId || thread.deletedAt || thread.applicationAgent || !ownsThread(host, thread)) unavailable();
    return result;
  }
  async function read(s, args, signal) {
    const { cursor, offset = 0 } = args;
    const entry = await find(s, args, signal);
    const { host, ref } = entry;
    let page;
    if (cursor) page = await host.client.threads.getHistoryPage(ref.threadId, { cursor, view: "conversation" });
    else {
      const { projection, historyCursor, hasMoreHistory } = await snapshot(entry);
      page = { items: projection.visibleTurnItems, messages: projection.messages, nextCursor: historyCursor, hasMoreHistory };
    }
    signal.throwIfAborted();
    if (page.detached || !visible(s, host, ref)) unavailable();
    return { ...ref, ...messages(ref.threadId, page, cursor, offset) };
  }
  function offerable(s, ref, matter, bySpace) {
    if (!matter) return true;
    const reader = bySpace.get(s), source = bySpace.get(matter.spaceId);
    return matter.added && !!reader && !!source && lib.canRead(matter.spaceId, ref) && sees(reader, source);
  }
  async function list(s, { environmentId, status, offset = 0 }, signal) {
    const targets = work.list().filter(row => !environmentId || row.environmentId === environmentId);
    if (environmentId && !targets.length) unavailable();
    const gaps = [];
    const groups = await Promise.all(targets.map(target => discover(s, target, signal).catch(error => {
      if (environmentId) throw error;
      gaps.push({ host: target.name, reason: target.ready && !target.adopt ? "Update required" : "Unavailable" });
      return [];
    })));
    const rows = [];
    const bySpace = new Map(lib.spaces().map(space => [space.id, space]));
    for (const group of groups) {
      if (!group.length) continue;
      const known = matters.threadMatters(group[0].ref.environmentId);
      for (const entry of group) {
        const { host, ref } = entry;
        if (host.lineage.parents.get(ref.threadId) !== false || (status && entry.status !== status)) continue;
        const matter = known.get(ref.threadId);
        if (!offerable(s, ref, matter, bySpace)) continue;
        rows.push({ ...entry, matterId: matter?.id });
      }
    }
    const priority = { waiting: 0, running: 1, idle: 2 };
    rows.sort((a, b) => priority[a.status] - priority[b.status] ||
      Date.parse(b.row.updatedAt?.toJSON?.() ?? b.row.updatedAt) - Date.parse(a.row.updatedAt?.toJSON?.() ?? a.row.updatedAt));
    const page = rows.slice(offset, offset + 30);
    await Promise.all(page.filter(entry => entry.status === "waiting").map(async entry => {
      try {
        const { projection } = await snapshot(entry);
        entry.requests = projection.requests ?? pendingRequests(projection);
      } catch { gaps.push({ host: entry.name, reason: "Waiting request unavailable" }); }
    }));
    signal.throwIfAborted();
    const spaces = new Map(lib.spaces().map(space => [space.id, space]));
    const latest = new Map();
    const matterOf = ref => {
      let known = latest.get(ref.environmentId);
      if (!known) latest.set(ref.environmentId, known = matters.threadMatters(ref.environmentId));
      return known.get(ref.threadId);
    };
    const threads = page.filter(({ host, ref }) => visible(s, host, ref) && offerable(s, ref, matterOf(ref), spaces))
      .map(({ ref, row, name, status, requests }) => ({
        environmentId: ref.environmentId, host: name, threadId: ref.threadId, title: row.title, space: spaces.get(lib.spaceOf(ref))?.name,
        status, requests, matterId: matterOf(ref)?.id, lastActivity: row.updatedAt, ...(row.archivedAt && { archived: true }),
      }));
    return { threads, gaps, ...(rows.length > offset + page.length && { nextOffset: offset + page.length }) };
  }
  return { list, read, find };
}

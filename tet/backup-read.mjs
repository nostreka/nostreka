// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { mergeOlderHistoryIntoProjection } from "@seszat/sdk";
import { viewer } from "../client/hosts.mjs";
import { expandTranscript, readAttachment, transcript } from "../client/transcript.mjs";
import { fail, liveRef } from "../shared/seszat.mjs";
import { verifyAccess } from "./jobs.mjs";
import { listed, listThreads, ownsThread } from "./lineage.mjs";

// Read compact pages instead of fetching every tool result in a single snapshot.
// Merge once so replies and publications can refer across page boundaries.
async function fullHistory(client, { projection, historyCursor, hasMoreHistory }, signal) {
  if (!historyCursor && !hasMoreHistory) return projection;
  const seen = new Set();
  const older = [];
  const messages = new Map(projection.messages.map(message => [message.id, message]));
  for (;;) {
    signal?.throwIfAborted();
    if (!historyCursor || seen.has(historyCursor)) fail(502, "Incomplete thread history.");
    seen.add(historyCursor);
    const page = await client.threads.getHistoryPage(projection.thread.id, { cursor: historyCursor });
    if (page.detached) fail(502, "Incomplete thread history.");
    older.push(...page.items);
    for (const message of page.messages ?? []) if (!messages.has(message.id)) messages.set(message.id, message);
    if (!page.hasMoreHistory) break;
    historyCursor = page.nextCursor;
  }
  return { ...mergeOlderHistoryIntoProjection(projection, older), messages: [...messages.values()] };
}

// Run these checks on the machine holding the thread, including for Connect callers.
export async function readBackup(host, action, params, signal, conversation) {
  try {
    return await read(host, action, params, signal, conversation);
  } catch (error) {
    // Connect forwards only the status, never the SDK's URL or diagnostics.
    if (error?._tag === "SeszatHttpError" && error.reason === "timeout") fail(504, "Backup read timed out.");
    throw error;
  }
}

async function read(host, action, { threadId, messageId, fileId }, signal, conversation) {
  const generation = await verifyAccess(host, undefined, signal);
  if (generation == null) fail(503, "Reconnect to the work host.");
  const { client, environmentId } = host;
  let result;
  if (action === "backupThreads") {
    const rows = await listThreads(host);
    result = rows.map(({ id, title, createdAt, updatedAt, archivedAt, itemCount }) => ({
      id, title, createdAt, updatedAt, archived: archivedAt != null, itemCount, parent: host.lineage.parents.get(id),
    }));
  } else {
    const snapshot = await client.threads.getSnapshot(threadId, { bounded: true });
    const { thread } = snapshot.projection;
    if (thread.id !== threadId || thread.deletedAt || !ownsThread(host, thread)) fail(403, "Conversation unavailable.");
    if (action === "backupFile") {
      result = await readAttachment(host, { ...liveRef(environmentId, threadId), messageId, fileId }, { signal, allowMissing: true });
    } else {
      let projection = await fullHistory(client, snapshot, signal);
      if (projection.visibleTurnItems.some(row => row.sourceThreadId !== threadId)) {
        await listThreads(host);
        projection = { ...projection, visibleTurnItems: projection.visibleTurnItems.filter(row => listed(host, row.sourceThreadId)) };
      }
      const expanded = await expandTranscript(client, projection);
      const { messages } = transcript(expanded, environmentId, viewer(host));
      result = messages.filter(m => !m.guidance && ["user", "assistant"].includes(m.role)).map(m => {
        const { id, role, author, text, createdAt, quote, reply } = m;
        const files = m.files.map(({ id, name, mime, ref }) => ({ id, name, mime, threadId: ref.threadId }));
        if (m.eventId && conversation) files.push(...conversation.jobFiles(threadId, [m.eventId]));
        // A shared Tet thread has one Space per post. Only the home can attest
        // to the original words, before any attached context or generated brief.
        const post = role === "user" && conversation?.personPost({ environmentId, threadId, messageId: id });
        const verified = post && hash("sha256", JSON.stringify(text.slice(0, post.length))) === post.digest;
        return { id, role, author, text, createdAt, quote, reply, files, ...(verified && { post }) };
      });
    }
  }
  if (await verifyAccess(host, generation, signal) == null) fail(503, "Work access changed.");
  return result;
}

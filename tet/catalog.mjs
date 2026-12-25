// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { busy, fail, online } from "../shared/seszat.mjs";
import { readAttachment } from "../client/transcript.mjs";
import { listed, listThreads, loadThreads, ownsThread } from "./lineage.mjs";

export function available(value) {
  if (!value) fail(404, "This source is unavailable here.");
  return value;
}

// Seszat excludes async answers from search and readMessageContext. A choice
// can still be the source of a job or reminder long after it left the recent window.
export async function messageContext(host, { threadId, messageId }, after = 0) {
  const includeQuestionAnswers = host.config?.environment?.capabilities?.questionAnswerSearch === true;
  if (includeQuestionAnswers || !messageId.startsWith("async-answer:")) {
    return host.client.threads.readMessageContext({
      threadId, messageId, before: 0, after,
      ...(includeQuestionAnswers && { includeQuestionAnswers: true }),
    });
  }
  for (const bounded of [true, false]) {
    const { projection, historyCursor } = await host.client.threads.getSnapshot(threadId, { bounded });
    const message = projection.messages.find(row => row.threadId === threadId && row.id === messageId);
    if (message) {
      const start = projection.messages.indexOf(message) + 1;
      return { thread: projection.thread, target: { ...message, messageId }, after: projection.messages.slice(start, start + after) };
    }
    if (!historyCursor) break;
  }
  fail(404, "This answer is unavailable.");
}

function saved(row) {
  const { id, revisionId, name, kind, createdAt, text, statement, spaceId } = row;
  return { id, revisionId, title: name, createdAt, spaceId, text, statement: statement?.text,
    kind: kind === "note" ? "note" : "file" };
}

// `readers` also has the person's computers reached through Connect.
export function createCatalog(lib, hosts, readers = hosts) {
  function requireAccess(spaceId, ref) {
    available(lib.canRead(spaceId, ref));
    return ref.source === "seszat" ? online(hosts, ref.environmentId) : null;
  }

  async function checkSource(spaceId, ref) {
    if (ref.source === "seszat") {
      const host = online(hosts, ref.environmentId);
      await loadThreads(hosts, [ref]);
      available(listed(host, ref.threadId));
    }
    return requireAccess(spaceId, ref);
  }

  async function message(spaceId, ref) {
    if (!ref?.messageId) fail(400, "Choose a message.");
    const host = await checkSource(spaceId, ref);
    if (!host) return available(lib.open(spaceId, ref, { before: 0, after: 0 })?.messages[0]);
    const { threadId, messageId } = ref;
    const { target, thread } = await messageContext(host, ref);
    requireAccess(spaceId, ref);
    available(thread.id === threadId && ownsThread(host, thread) && target.messageId === messageId);
    return { id: messageId, text: target.text, role: target.role,
      author: target.author || (target.role === "user" ? "You" : "Assistant"),
      createdAt: target.createdAt.toJSON?.() ?? target.createdAt };
  }

  function document(spaceId, id, revisionId) {
    const row = available(lib.item(spaceId, id, revisionId));
    if (row.kind === "note") return { ...saved(row), name: row.name + ".txt",
      mime: "text/plain", base64: Buffer.from(row.text).toString("base64") };
    return { ...saved(row), name: row.name, mime: row.mime, base64: row.base64 };
  }

  async function file(spaceId, ref) {
    if (ref.source === "library") return document(spaceId, ref.threadId, ref.messageId);
    const host = await checkSource(spaceId, ref);
    const row = host ? await readAttachment(host, ref) : lib.file(spaceId, ref);
    requireAccess(spaceId, ref);
    if (!row || row.missing || typeof row.base64 !== "string") fail(404, "The original file is missing.");
    return row;
  }

  function library(spaceId) {
    const history = lib.versionHistory(spaceId);
    return lib.items(spaceId).map(row => ({
      ...saved(row), versions: history.get(row.id).map(({ revisionId, name, createdAt }) =>
        ({ id: revisionId, name, createdAt })),
    }));
  }

  async function saveFile(spaceId, { ref, statement, id, baseRevisionId }) {
    const source = await file(spaceId, ref);
    const words = statement ? await message(spaceId, statement) : null;
    requireAccess(spaceId, ref);
    return saved(lib.save(spaceId, { fileRef: ref, statementRef: statement, id, baseRevisionId },
      { file: source, statement: words }));
  }

  async function saveNote(spaceId, { ref, title, text, id, baseRevisionId }) {
    if (ref) await message(spaceId, ref);
    if (typeof text !== "string" || !text.trim()) fail(400, "Write a note first.");
    return saved(lib.note(spaceId, { name: title?.trim() || text.slice(0, 60), text,
      refs: ref ? [ref] : [], id, baseRevisionId }));
  }

  async function move(spaceId, { ref, to, preview }, commit) {
    const live = ref.source === "seszat" ? ref : lib.continuation(ref);
    if (live && !hosts.has(live.environmentId)) {
      // Only the home knows a thread's Space, so it moves one even while that computer is away.
      const host = readers.get(live.environmentId);
      if (host?.ready) {
        const thread = available((await listThreads(host)).find(row => row.id === live.threadId));
        if (thread.busy ?? busy(thread)) fail(409, "Wait for the conversation to finish before moving it.");
      }
      return reviewMove(spaceId, ref, to, preview, commit);
    }
    await checkSource(spaceId, ref);
    available(lib.spaceOf(ref) === spaceId);
    if (live) {
      const host = requireAccess(spaceId, live);
      const { projection } = await host.client.threads.getSnapshot(live.threadId, { bounded: true });
      requireAccess(spaceId, live);
      if (busy(projection.thread) || projection.runs.some(run =>
        ["running", "queued", "starting", "waiting"].includes(run.status))) {
        fail(409, "Wait for the conversation to finish before moving it.");
      }
    }
    return reviewMove(spaceId, ref, to, preview, commit);
  }

  function reviewMove(spaceId, target, to, preview, commit) {
    const plan = lib.move(target, to);
    available(plan.from === spaceId);
    const digest = createHash("sha256").update(JSON.stringify([target, plan])).digest("hex");
    if (commit) {
      if (digest !== preview) fail(409, "Access changed. Review the move again.");
      lib.move(target, to, { commit: true });
    }
    return { readers: plan.gained.map(x => x.name), unavailable: plan.unavailable.map(x => x.name), preview: digest };
  }

  function moveSaved(spaceId, { id, to, preview }, commit) {
    available(lib.versions(spaceId, id)[0]?.spaceId === spaceId);
    return reviewMove(spaceId, id, to, preview, commit);
  }

  return { checkSource, requireAccess, message, file, document, library, saveFile, saveNote, move, moveSaved };
}

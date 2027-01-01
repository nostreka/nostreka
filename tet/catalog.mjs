// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { busy, fail, online } from "../shared/seszat.mjs";
import { readAttachment } from "../client/transcript.mjs";
import { messageFile, catalogRef } from "../shared/file-ref.mjs";
import { sees } from "../shared/spaces.mjs";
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

function saved(row, identity = catalogRef(row)) {
  const { id, revisionId, name, kind, createdAt, text, statement, spaceId } = row;
  return { ...identity, id, revisionId, title: name, createdAt, spaceId, text, statement: statement?.text,
    kind: kind === "note" ? "note" : "file" };
}

// `readers` also has the person's computers reached through Connect. `matterSpace` names the Space of Tet's matter in a thread.
export function createCatalog(lib, hosts, readers = hosts, matterSpace = () => null, readStored = null) {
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

  async function document(spaceId, id, revisionId) {
    const row = available(lib.item(spaceId, id, revisionId));
    if (row.kind === "note") return { ...saved(row, lib.reference(row)), name: row.name + ".txt",
      mime: "text/plain", base64: Buffer.from(row.text).toString("base64") };
    let { base64 } = row;
    if (row.stored) {
      base64 = (await available(readStored)(row)).toString("base64");
      // Access or the version itself can end while the bytes are on their way.
      available(lib.item(spaceId, id, row.revisionId));
    }
    // A restore can lack the content of a saved version.
    if (typeof base64 !== "string") fail(404, "The original file is missing.");
    return { ...saved(row, lib.reference(row)), name: row.name, mime: row.mime, base64 };
  }

  async function file(spaceId, ref) {
    if (ref.source === "library") return document(spaceId, ref.threadId, ref.messageId);
    const host = await checkSource(spaceId, ref);
    const row = host ? await readAttachment(host, ref) : lib.file(spaceId, ref);
    requireAccess(spaceId, ref);
    if (!row || row.missing || typeof row.base64 !== "string") fail(404, "The original file is missing.");
    return messageFile(lib.spaceOf(ref), row);
  }

  function library(spaceId) {
    const history = lib.versionHistory(spaceId), projects = readStored ? lib.deliveredProjects() : new Map();
    return lib.items(spaceId).map(row => ({
      ...saved(row), ...(projects.has(row.id) && { projectIds: projects.get(row.id) }), versions: history.get(row.id).map(({ revisionId, name, createdAt, version }) =>
        ({ id: revisionId, name, createdAt, ...(version && { version }) })),
    })).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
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

  // Work in progress holds back the move itself, never the preview. `own` marks a move that a turn of this very thread asks
  // for, which that turn cannot outlast. `visible` tells by ID which Spaces the answer may name.
  async function move(spaceId, { ref, to, preview }, commit, { own = false, visible } = {}) {
    const live = ref.source === "seszat" ? ref : lib.continuation(ref);
    const matter = matterSpace(live ?? ref);
    let working = false;
    const review = () => {
      if (commit && working && !own) fail(409, "Wait for the conversation to finish before moving it.");
      return { ...reviewMove(spaceId, ref, to, preview, commit, matter, visible), ...(!commit && { busy: working && !own }) };
    };
    if (live && !hosts.has(live.environmentId)) {
      // Only the home knows a thread's Space, so it moves one even while that computer is away.
      const host = readers.get(live.environmentId);
      if (host?.ready) {
        const thread = available((await listThreads(host)).find(row => row.id === live.threadId));
        working = thread.busy ?? busy(thread);
      }
      return review();
    }
    await checkSource(spaceId, ref);
    available(lib.spaceOf(ref) === spaceId);
    if (live) {
      const host = requireAccess(spaceId, live);
      const { projection } = await host.client.threads.getSnapshot(live.threadId, { bounded: true });
      requireAccess(spaceId, live);
      working = busy(projection.thread) || projection.runs.some(run => !run.queueHeld &&
        ["running", "queued", "starting", "waiting"].includes(run.status));
    }
    return review();
  }

  // Tet's matter stays where it was agreed, and goes on only while that Space can see the thread.
  function planMove(target, to, matter) {
    const plan = lib.move(target, to);
    const agreed = matter !== plan.to && lib.spaces().find(row => row.id === matter);
    const stays = agreed ? { space: agreed.name, continues: sees(agreed, lib.space(plan.to)) } : undefined;
    return { plan, agreed, matter: stays, digest: createHash("sha256").update(JSON.stringify([target, plan, stays])).digest("hex") };
  }

  function reviewMove(spaceId, target, to, preview, commit, agreedIn, visible = () => true) {
    const { plan, agreed, matter, digest } = planMove(target, to, agreedIn);
    // A hidden Space can share its name with a visible one, so only its ID tells them apart.
    const named = plan.gained.filter(({ id }) => visible(id)), hiddenReaders = plan.gained.length - named.length;
    available(plan.from === spaceId);
    if (commit) {
      if (digest !== preview) fail(409, "Access changed. Review the move again.");
      lib.move(target, to, { commit: true });
    }
    // `undo` is the preview of the way back as things stand now, so an undo is refused once access has changed.
    return { readers: named.map(x => x.name), ...(hiddenReaders && { hiddenReaders }), unavailable: plan.unavailable.map(x => x.name),
      ...(plan.clearsProject && { clearsProject: plan.clearsProject }),
      matter: matter && !visible(agreed.id) ? { continues: matter.continues } : matter, preview: digest,
      ...(commit && { undo: planMove(target, plan.from, agreedIn).digest }) };
  }

  function moveSaved(spaceId, { id, to, preview }, commit, { visible } = {}) {
    available(lib.versions(spaceId, id)[0]?.spaceId === spaceId);
    return { ...reviewMove(spaceId, id, to, preview, commit, null, visible), ...(!commit && { busy: false }) };
  }

  function previewProjectMove(id, to, visible = () => true) {
    const plan = lib.previewProjectMove(id, to);
    const named = plan.gained.filter(({ id: spaceId }) => visible(spaceId));
    const hiddenReaders = plan.gained.length - named.length;
    const digest = createHash("sha256").update(JSON.stringify([id, plan.from, plan.to, plan.gained, plan.movingThreads, plan.detachedThreads, plan.detachedFiles])).digest("hex");
    return {
      from: plan.from,
      to: plan.to,
      readers: named.map(x => x.name),
      ...(hiddenReaders && { hiddenReaders }),
      movingThreads: plan.movingThreads,
      detachedThreads: plan.detachedThreads,
      detachedFiles: plan.detachedFiles,
      preview: digest,
    };
  }

  return { checkSource, requireAccess, message, file, document, library, saveFile, saveNote, move, moveSaved, previewProjectMove };
}

// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { applyThreadHistoryPage } from "@seszat/sdk";
import { viewer } from "../client/hosts.mjs";
import { excerpt, searchQuery, searchTerms, searchThreads } from "../client/search.mjs";
import { eventPrefix, expandTranscript, outgoing, ownQueuedMessage, readAttachment, transcript } from "../client/transcript.mjs";
import { jobRef, retryable, supportsRetry } from "../shared/file-ref.mjs";
import { answerError } from "../shared/answer.mjs";
import { fail, granted } from "../shared/seszat.mjs";
import { ownsThread } from "./lineage.mjs";
import { available } from "./catalog.mjs";
import { contactPresence } from "./presence.mjs";

// Resolve Tet's own thread on the home for every request, including attachment reads.
// Never relay an SDK projection or token.
// `rest` is how long the subscription stays after its last reader.
export function createContactReader({ home, lib, conversation, assistant, rest = 60_000 }) {
  const { client, environmentId } = home;
  const answering = new Set();
  let seenContact = null;
  const emptyContact = () => ({ ref: null, version: "empty", title: "Tet", messages: [], workLog: [], requests: [],
    running: false, readOnly: false, hasOlder: false });

  // A first send or notice reserves the contact ID before the engine creates the thread.
  // Until the thread appears on the engine, treat the conversation as empty instead of failing.
  async function contactExists(ref, generation) {
    if (conversation.hasPost?.(ref.threadId) ||
        (seenContact?.threadId === ref.threadId && seenContact.generation === generation)) {
      return true;
    }
    if (!client.threads.list) return true;
    const list = await client.threads.list({ includeArchived: true, includeOlderSettled: true });
    const exists = list.some(row => row.id === ref.threadId && !row.deletedAt);
    if (exists) seenContact = { threadId: ref.threadId, generation };
    return exists;
  }

  // Each open client asks for the next change again and again, for up to 20 seconds each time. One subscription
  // serves them all and stays between their requests, because each new one starts with a whole snapshot.
  let live;
  function follow(threadId, generation) {
    if (live && !live.ended && live.threadId === threadId && live.generation === generation) return live;
    live?.stop.abort();
    const current = live = { threadId, generation, stop: new AbortController(), readers: 0, change: Promise.withResolvers() };
    const wake = () => {
      const { resolve } = current.change;
      current.change = Promise.withResolvers();
      resolve();
    };
    void (async () => {
      for await (const { state } of client.threads.subscribe(threadId, { signal: current.stop.signal, acceptBoundedSnapshot: true })) {
        if (!state.projection) continue;
        current.state = state;
        wake();
      }
    })().catch(error => { current.error = error; }).finally(() => {
      current.ended = true;
      wake();
    });
    return current;
  }
  // Yields the latest state, then every newer one until the signal or the subscription ends.
  async function* states(threadId, generation, signal) {
    const current = follow(threadId, generation);
    current.readers++;
    clearTimeout(current.idle);
    const aborted = Promise.withResolvers(), abort = () => aborted.resolve();
    signal.addEventListener("abort", abort, { once: true });
    try {
      for (let seen; !signal.aborted;) {
        const { change, state, ended } = current;
        if (state !== seen) yield seen = state;
        else if (ended) {
          if (current.error) throw current.error;
          return;
        } else await Promise.race([change.promise, aborted.promise]);
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", abort);
      if (!--current.readers) current.idle = setTimeout(() => {
        current.ended = true;
        current.stop.abort();
      }, rest).unref();
    }
  }

  // Only a question asked in this contact can be answered with its grant.
  // An approval in the same projection is never a contact operation.
  function questions(projection) {
    const result = [];
    for (const request of projection.runtimeRequests) {
      const mode = request.responseCapability?.type;
      if (request.kind !== "user_input" || request.status !== "pending" ||
          (mode !== "message" && mode !== "live")) continue;
      const item = projection.turnItems.find(item => item.threadId === projection.thread.id &&
        item.type === "user_input_request" && item.requestId === request.id);
      if (item?.questions?.length && !item.questionAnswer) {
        result.push({ id: request.id, runId: item.runId, kind: "question", prompt: item.title || "Question",
          questions: item.questions, dismissible: mode === "message" });
      }
    }
    return result;
  }

  async function checkMessage({ threadId, messageId, fileId }, check, s, retry = false) {
    let { projection, historyCursor } = await client.threads.getSnapshot(threadId, { bounded: true });
    check();
    available(projection.thread.id === threadId && !projection.thread.deletedAt && ownsThread(home, projection.thread));
    const visited = new Set();
    for (;;) {
      const hasMessage = projection.messages.some(row => row.threadId === threadId && row.id === messageId);
      const isTargetItem = row => row.sourceThreadId === threadId && (row.item.messageId ?? row.sourceItemId) === messageId;
      if (hasMessage || projection.visibleTurnItems.some(isTargetItem)) {
        // Only expand omitted detail for this entry, then apply full transcript visibility rules.
        const entry = await expandTranscript(client, projection, isTargetItem);
        check();
        const { messages, readOnly } = transcript(entry, environmentId, viewer(home));
        const message = available(messages.find(row => row.id === messageId && row.ref.threadId === threadId));
        if (retry) {
          available(!readOnly && !message.eventId);
          return available(message.files.find(file => file.id === fileId));
        }
        if (fileId && message.eventId) return conversation.jobFile(threadId, message.eventId, fileId, s);
        if (fileId) available(message.files.some(file => file.id === fileId));
        return;
      }
      available(historyCursor && !visited.has(historyCursor));
      visited.add(historyCursor);
      const page = await client.threads.getHistoryPage(threadId, { cursor: historyCursor, throughEntryId: messageId });
      check();
      if (page.detached) fail(409, "Reopen the conversation to refresh its history.");
      projection = { ...projection, messages: page.messages ?? [], visibleTurnItems: page.items,
        turnItems: page.items.map(row => row.item) };
      historyCursor = page.hasMoreHistory ? page.nextCursor : null;
    }
  }

  async function view(ref, state, { through, older }, check, spaceId) {
    const { threadId } = ref;
    const visited = new Set();
    let loadMore = older;
    while (state.historyCursor) {
      const { projection, historyCursor: cursor } = state;
      const found = !through || projection.messages.some(m => m.id === through) ||
        projection.visibleTurnItems.some(row => (row.item.messageId ?? row.sourceItemId) === through);
      if (found && !loadMore) break;
      if (found) loadMore = false;
      if (visited.has(cursor)) fail(409, "Conversation history changed.");
      visited.add(cursor);
      const page = await client.threads.getHistoryPage(threadId, { cursor, throughEntryId: found ? undefined : through });
      check();
      if (page.detached) fail(409, "Reopen the conversation to refresh its history.");
      state = applyThreadHistoryPage(state, cursor, page);
      // Application events have no turn items. Keep their messages too.
      const messages = new Map([...(page.messages ?? []), ...projection.messages].map(m => [m.id, m]));
      state = { ...state, projection: { ...state.projection, messages: [...messages.values()] } };
    }
    const projection = await expandTranscript(client, { ...state.projection,
      visibleTurnItems: state.projection.visibleTurnItems.filter(row => row.sourceThreadId === threadId) });
    check();
    // An event run itself has no visible activity. Its say and choice question remain in the projection.
    const { messages, workLog, running, activity, steerRunId, readOnly, archived, title } = transcript(
      { ...projection, runs: projection.runs.filter(run => !run.applicationEvent) }, environmentId, viewer(home));
    for (const message of messages) {
      message.canReact = false;
      if (!readOnly && supportsRetry(home)) for (const file of message.files ?? []) {
        if (!retryable(file) || file.ref.threadId !== threadId) continue;
        file.canRetryDelivery = true;
        file.ref.spaceId = spaceId;
      }
    }
    for (const group of workLog) for (const step of group.entries) step.expandable = false;
    return { ref, title, messages, workLog, requests: questions(projection), lastMessageAt: messages.at(-1)?.createdAt,
      running, activity, steerRunId, readOnly, archived, hasOlder: !!state.historyCursor, presence: contactPresence(projection) };
  }

  return async function read(method, space, params, signal, ownerRequest) {
    const s = space.id;
    const ref = conversation.contact();
    const generation = home.generation;
    function check() {
      signal.throwIfAborted();
      if (!granted(home) || !home.ready || home.generation !== generation) fail(503, "Reconnect to Tet.");
      available(ref && conversation.contact()?.threadId === ref.threadId);
    }
    // Every published reply keeps its own files while the matter remains readable.
    const result = messageId => messageId?.startsWith("matter/") && assistant.background.contactWork(() => true).matters
      .find(matter => (matter.result === messageId || matter.replies?.some(reply => reply.result === messageId)) &&
        lib.canRead(s, matter.thread));
    // Resolve links to Tet without opening ordinary conversations on a dual-role host.
    if (method === "contactReference") {
      const { source, environmentId: env, threadId: id, messageId, fileId } = params.ref ?? {};
      const valid = value => typeof value === "string" && value.trim() && !value.includes("\0");
      available((source === "seszat" || source === "tet") && valid(env) && valid(id) &&
        (messageId === undefined || valid(messageId)) && (fileId === undefined || (messageId && valid(fileId))));
      if (source === "seszat" && env === environmentId && id === ref?.threadId) {
        check();
        const target = { ...ref, messageId, fileId };
        if (messageId && !result(messageId)) await checkMessage(target, check, s);
        check();
        return { ref: target, spaceId: s, contact: true };
      }
      const archived = { source: "tet", environmentId: env, threadId: id, messageId, fileId };
      const entry = available(lib.page("personal", archived, { limit: 1 }));
      const live = lib.continuation(archived);
      available(!entry.isDocument && entry.spaceId === "personal" &&
        (ref ? live?.environmentId === environmentId && live.threadId === ref.threadId : !live));
      if (fileId) available(entry.messages[0]?.files.some(f => f.id === fileId && !f.missing));
      return { ref: archived, spaceId: s, contact: true };
    }
    if (method === "retryFileDelivery") {
      check();
      const { messageId, fileId } = params.ref;
      const file = await checkMessage({ ...ref, messageId, fileId }, check, s, true);
      check();
      available(supportsRetry(home) && retryable(file) && file.delivery.operationId === params.operationId);
      const result = await client.rpc("attachments.retryDelivery", { threadId: ref.threadId, operationId: params.operationId }, signal);
      check();
      if (result?.ok !== true) fail(502, "Tet did not confirm the retry.");
      return { ok: true };
    }
    if (params.ref !== undefined || params.threadId !== undefined || params.environmentId !== undefined) {
      fail(400, "Invalid Tet request.");
    }
    if (method === "contactSearch") {
      const query = searchQuery(params.query);
      let hits = [], partial = false;
      if (ref) {
        check();
        // A matter check from the home is never shown, so it is never found either.
        try { hits = (await searchThreads(home, [ref.threadId], query)).filter(hit => !hit.ref.messageId.startsWith(eventPrefix)); }
        catch { partial = true; }
        check();
      }
      // Only include the same archived prefixes as the contact's history.
      for (const entry of lib.threads("personal")) {
        if (entry.spaceId !== "personal" || entry.ref.source !== "tet" || entry.isDocument) continue;
        const live = entry.live;
        if (ref ? live?.environmentId !== environmentId || live.threadId !== ref.threadId : live) continue;
        for (const { message } of lib.search("personal", searchTerms(query).join(" "), { thread: entry.ref, before: 0, after: 0 })) {
          const text = excerpt(message.text, query);
          if (text) hits.push({ ref: message.ref, text });
        }
      }
      const truncated = hits.length > 50;
      return { hits: hits.slice(0, 50), partial: partial || truncated, ...(truncated && !partial && { truncated: true }) };
    }
    if (method === "contact" && !ref) return emptyContact();
    check();
    const { threadId } = ref;
    if (method === "respondTet") {
      const { targetThreadId, requestId, dismiss = false, answers = {}, files = [], questionIds = [] } = params;
      const stale = () => fail(409, "This question changed. Reopen Tet.");
      if (targetThreadId !== threadId || typeof requestId !== "string" || !requestId || answering.has(requestId)) stale();
      if (typeof dismiss !== "boolean" || !Array.isArray(files) || !Array.isArray(questionIds) ||
          files.length !== questionIds.length || !answers || typeof answers !== "object" || Array.isArray(answers) ||
          params.decision !== undefined || params.feedback !== undefined ||
          (dismiss && (files.length || Object.keys(answers).length))) fail(400, "Invalid response.");
      const pending = async () => {
        const { projection } = await client.threads.getSnapshot(threadId, { bounded: true });
        check();
        const { thread } = projection;
        if (thread.id !== threadId || thread.deletedAt || thread.archivedAt ||
            !lib.spaces().some(row => row.id === s)) stale();
        const found = questions(projection).find(question => question.id === requestId);
        if (!found || (dismiss && !found.dismissible)) stale();
        return found;
      };
      answering.add(requestId);
      try {
        const question = await pending();
        if (dismiss) {
          await client.threads.dismissUserInput(threadId, requestId);
        } else {
          const ids = new Set(question.questions.map(q => q.id));
          const valid = value => typeof value === "string" ||
            (Array.isArray(value) && value.every(item => typeof item === "string"));
          if (!questionIds.every(id => ids.has(id)) || !Object.keys(answers).every(id => ids.has(id)) ||
              !Object.values(answers).every(valid) || (!files.length && !Object.keys(answers).length)) {
            fail(400, "Answer only the questions in this request.");
          }
          const response = { requestId, answers };
          if (files.length) {
            const uploads = await outgoing(files, home, signal);
            if (JSON.stringify(await pending()) !== JSON.stringify(question)) stale();
            response.attachmentsByQuestionId = Object.groupBy(uploads, (_, index) => questionIds[index]);
          }
          check();
          if (question.dismissible) await conversation.answer(ref, question, response, signal, assistant, ownerRequest);
          else await client.threads.respondToRequest(threadId, response);
        }
        return { answered: true };
      } catch (error) {
        answerError(error);
      } finally {
        answering.delete(requestId);
      }
    }
    if (method === "contactFile") {
      const { messageId, fileId } = params;
      const target = { ...ref, messageId, fileId };
      const matter = result(messageId);
      const file = matter ? conversation.jobFile(ref.threadId, messageId, fileId) : fileId?.startsWith("job-")
        ? await checkMessage(target, check, s) : await readAttachment(home, target).catch(() => null);
      check();
      return matter ? { ...file, ...jobRef(matter.spaceId, messageId, file) } : available(file);
    }
    if (method === "stopTet") {
      const { targetRunId } = params;
      const { projection } = await client.threads.getSnapshot(threadId, { bounded: true });
      check();
      if (!targetRunId || projection.thread.id !== threadId || projection.thread.deletedAt ||
          !projection.runs.some(run => run.threadId === threadId && run.id === targetRunId &&
            ["preparing", "queued", "starting", "running", "waiting"].includes(run.status))) {
        fail(409, "This reply is no longer running.");
      }
      await client.threads.interruptRun(threadId, targetRunId);
      return { stopped: true };
    }
    if (method === "cancelQueuedTet") {
      const { targetRunId, messageId } = params;
      if (typeof targetRunId !== "string" || !targetRunId.trim() || targetRunId.includes("\0") ||
          typeof messageId !== "string" || !messageId.trim() || messageId.includes("\0")) {
        fail(400, "Select a queued message to cancel.");
      }
      const { projection } = await client.threads.getSnapshot(threadId, { bounded: true });
      check();
      const run = projection.runs.find(r => r.threadId === threadId && r.id === targetRunId);
      const message = projection.messages.find(m => m.id === messageId);
      if (projection.thread.id !== threadId || projection.thread.deletedAt || projection.thread.archivedAt ||
          projection.thread.handoff?.state === "departing" || projection.thread.handoff?.state === "departed" ||
          run?.status !== "queued" || run.completedAt || !ownQueuedMessage(run, message, viewer(home))) {
        fail(409, "This message is no longer queued.");
      }
      await client.threads.cancelQueuedRun(threadId, targetRunId);
      conversation.withdraw(messageId);
      return { cancelled: true };
    }

    const { after, through, older } = params;
    if ((through !== undefined && (typeof through !== "string" || !through || through.length > 512)) ||
        (older && !through)) fail(400, "Invalid conversation position.");
    if (!await contactExists(ref, generation)) {
      check();
      return emptyContact();
    }
    check();
    const deadline = AbortSignal.timeout(20000);
    const sub = AbortSignal.any([signal, deadline]);
    try {
      for await (const state of states(threadId, generation, sub)) {
        check();
        const { thread } = state.projection;
        available(thread.id === threadId && !thread.deletedAt);
        const data = await view(ref, state, params, check, s);
        const version = createHash("sha256").update(JSON.stringify(data)).digest("base64url");
        if (version !== after || older) return { ...data, version };
      }
    } catch (error) {
      if (!deadline.aborted) {
        if (!signal.aborted && home.ready && granted(home) && home.generation === generation) {
          seenContact = null;
          if (!await contactExists(ref, generation)) {
            check();
            return emptyContact();
          }
        }
        throw error;
      }
    }
    check();
    if (deadline.aborted && after) return { version: after };
    fail(503, "Reconnect to Tet.");
  };
}

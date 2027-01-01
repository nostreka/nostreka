// SPDX-License-Identifier: MPL-2.0
// Tells the person's paired phones when Tet sends a message, a matter card
// waits for an answer or approval or delivers a result, an integration action
// waits for approval, or a reminder comes due. Sends through Tet's Connect
// control socket; Connect relays only the encrypted box. The browser and the
// web app read the same events from the catalog.
import { setTimeout as delay } from "node:timers/promises";
import { pageNotice } from "../client/notices.mjs";
import { eventPrefix } from "../client/transcript.mjs";
import { pageLost } from "../client/view/integration.js";
import {
  notificationConversation, notificationEventId, notificationPlaintext, notificationStore, notificationText, notificationWindow,
  notifyMessage,
} from "../shared/notify.mjs";
import { granted } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;
// Someone who wrote to Tet within the last hour is still up.
const awake = 60 * 60_000;
const silentEvents = ["integration/", "integration-setup/", "entrusted/", "collection/", "sent-ask:", "sent-answer:"];
export const silentEvent = id => id.startsWith(eventPrefix) || silentEvents.some(prefix => id.startsWith(prefix));
const interimPhase = phase => phase === "commentary" || phase === "partial_answer";

// Events from Tet's contact thread projection: the final assistant reply of each
// settled person turn, explicit `say` messages from event turns, due reminders,
// other Tet notices and pending questions. Interim text, active runs, wake
// messages (`tet-event:`) and private event turns stay silent.
export function contactEvents(projection, { isEventRun, environmentId } = {}) {
  const thread = projection?.thread;
  if (!thread?.id || thread.deletedAt || thread.archivedAt) return [];
  const threadId = thread.id;
  const runs = new Map((projection.runs ?? []).filter(run => run.threadId === threadId).map(run => [run.id, run]));
  const internalRun = run => Boolean(run.applicationEvent || run.userMessageId?.startsWith(eventPrefix) || isEventRun?.(run.id));
  const messages = new Map((projection.messages ?? []).filter(m => m.threadId === threadId).map(m => [m.id, m]));
  const itemized = new Set((projection.turnItems ?? [])
    .filter(item => item.type === "user_message" || item.type === "assistant_message")
    .map(item => item.messageId));
  const events = [];

  // Person-triggered turns: wait until the run settles and announce only its final
  // non-commentary, non-partial_answer assistant message. A message marked final_answer
  // wins, since a bounded snapshot can drop the item that marks another message as
  // interim; otherwise the newest by `createdAt`, then ordinal, never loop order.
  const turnCandidates = new Map();
  const streamingRuns = new Set();
  const seenTurnIds = new Set();
  const recordTurnReply = (runId, id, message, item, ordinal) => {
    if (!runId || !id || seenTurnIds.has(id)) return;
    seenTurnIds.add(id);
    if (message?.streaming || item?.streaming) {
      streamingRuns.add(runId);
      return;
    }
    if (id.startsWith(eventPrefix) || message?.notification || message?.delegatedCompletion) return;
    if (message?.applicationEvent?.agentId === "tet") return;
    if (item?.status && item.status !== "completed") return;
    if (interimPhase(item?.phase) || interimPhase(message?.phase)) return;
    const text = (message?.text ?? item?.text ?? "").trim();
    if (!text) return;
    const run = runs.get(runId);
    if (!run || run.status !== "completed" || internalRun(run)) return;
    const createdAt = time(message?.createdAt) || time(item?.startedAt) || time(item?.updatedAt) || time(item?.completedAt);
    const at = time(item?.completedAt) || time(run.completedAt) || time(item?.updatedAt) ||
      time(message?.createdAt) || time(item?.startedAt);
    const entry = {
      finalPhase: item?.phase === "final_answer",
      createdAt,
      ordinal,
      event: { kind: "tet-message", subject: "reply:" + runId, key: "reply:" + runId, at, title: "Tet", body: text },
    };
    const list = turnCandidates.get(runId);
    if (list) list.push(entry);
    else turnCandidates.set(runId, [entry]);
  };

  for (const [ordinal, row] of (projection.visibleTurnItems ?? []).entries()) {
    const { item, sourceThreadId } = row;
    if (sourceThreadId !== threadId || item?.type !== "assistant_message") continue;
    const message = messages.get(item.messageId);
    recordTurnReply(message?.runId ?? item.runId, item.messageId, message, item, ordinal);
  }
  let messageOrdinal = 0;
  for (const message of messages.values()) {
    const ordinal = messageOrdinal++;
    if (message.role !== "assistant" || itemized.has(message.id)) continue;
    recordTurnReply(message.runId, message.id, message, null, ordinal);
  }
  for (const [runId, candidates] of turnCandidates) {
    if (streamingRuns.has(runId)) continue;
    const finals = candidates.filter(entry => entry.finalPhase);
    const pool = finals.length ? finals : candidates;
    let best = pool[0];
    for (const entry of pool.slice(1)) {
      if (entry.createdAt > best.createdAt || (entry.createdAt === best.createdAt && entry.ordinal > best.ordinal)) {
        best = entry;
      }
    }
    events.push(best.event);
  }

  // Explicit `say` messages from event turns and Tet system notices keep their own path.
  for (const message of messages.values()) {
    const { id } = message;
    if (!id || id.startsWith(eventPrefix) || message.notification || message.delegatedCompletion || message.streaming) continue;
    const appEvent = message.applicationEvent?.agentId === "tet" ? message.applicationEvent.eventId : null;
    if (!appEvent) continue;
    if (message.role === "system" && message.createdBy === "system" && message.creationSource === "sdk") {
      if (silentEvent(appEvent)) continue;
      const text = (message.text ?? "").trim();
      if (!text) continue;
      const at = time(message.createdAt);
      if (appEvent.startsWith("reminder/")) {
        const key = "reminder:" + appEvent;
        events.push({ kind: "tet-reminder", subject: key, key, at, title: "Reminder", body: text });
      } else {
        const key = "event:" + appEvent;
        events.push({ kind: "tet-message", subject: key, key, at, title: "Tet", body: text });
      }
      continue;
    }
    if (message.role !== "assistant" || appEvent.startsWith(eventPrefix)) continue;
    const text = (message.text ?? "").trim();
    if (!text) continue;
    const at = time(message.updatedAt) || time(message.createdAt);
    const key = "event:" + appEvent;
    events.push({ kind: "tet-message", subject: key, key, at, title: "Tet", body: text });
  }

  for (const request of projection.runtimeRequests ?? []) {
    const mode = request.responseCapability?.type;
    if (request.kind !== "user_input" || request.status !== "pending" || (mode !== "message" && mode !== "live")) continue;
    const item = (projection.turnItems ?? []).find(row => row.threadId === threadId &&
      row.type === "user_input_request" && row.requestId === request.id);
    if (!item?.questions?.length || item.questionAnswer) continue;
    const body = pageLost({ id: request.id, ...item }) ? "Waiting for your answer." : item.questions.map(q => q.question).filter(Boolean).join("\n") || item.title || "Waiting for your answer.";
    const at = time(request.createdAt) || time(item.startedAt) || time(item.updatedAt);
    const key = "question:" + request.id;
    events.push({ kind: "tet-message", subject: key, key, at, title: "Tet", body, requestId: request.id,
      ...(item.page && pageNotice(item.page, environmentId)) });
  }

  return events;
}

// The event a matter card's current state announces: waiting for an approval or
// answer, or delivering a completed result.
export function matterCardEvent(card, canSee = true) {
  if (!card || card.stopping) return null;
  const at = card.cardAt || 0;
  // Without its page nobody knows what the words of a page request, or of the matter it belongs to, reveal.
  const lost = !!card.request && pageLost(card.request), named = canSee && !lost;
  const title = named && card.title ? card.title : "Tet";
  const withTitle = detail => named && card.title && detail && !detail.startsWith(card.title)
    ? `${card.title}\n${detail}` : detail;
  if (["approval", "question", "takeover"].includes(card.state) && card.request?.id) {
    const detail = !named
      ? (card.state === "approval" ? "Approval needed." : "Waiting for your answer.")
      : card.request.kind === "approval"
        ? ([card.request.prompt, card.request.detail].filter(Boolean).join("\n") || "Approval needed.")
        : (card.request.questions?.map(q => q.question).filter(Boolean).join("\n") || card.request.prompt || "Waiting for your answer.");
    return {
      kind: "tet-card",
      subject: "card:" + card.id,
      key: `${card.id}:request:${card.request.id}`,
      at,
      title,
      body: withTitle(detail),
      ...(canSee && { requestId: card.request.id }),
      ...(canSee && card.request.page && pageNotice(card.request.page, card.thread.environmentId)),
    };
  }
  if (card.state === "question" && !card.request && card.run?.delivered && card.run.report?.question) {
    const detail = canSee ? card.run.report.question : "Waiting for your answer.";
    return {
      kind: "tet-card",
      subject: "card:" + card.id,
      key: `${card.id}:result:${card.run.runId}`,
      at,
      title,
      body: withTitle(detail),
    };
  }
  if ((card.state === "done" && card.run?.delivered && (card.run.report || card.run.publishedAt != null || card.run.files?.length || !card.run.reportRequired)) ||
      (card.state === "failed" && card.run?.delivered)) {
    const fallback = card.state === "failed" ? "The helper run failed." : "Result ready.";
    const detail = canSee ? (card.run.report?.summary || fallback) : fallback;
    return {
      kind: "tet-card",
      subject: "card:" + card.id,
      key: `${card.id}:result:${card.run.runId}`,
      at,
      title,
      body: withTitle(detail),
    };
  }
  return null;
}

// An integration action waiting for the person, such as a mail to send. Nothing once it is resolved or expired.
export function integrationActionEvent(action, canSee = true) {
  if (action.status !== "pending") return null;
  const [name, ...rest] = action.summary.split(" · ");
  // The home appends the arguments to the summary as JSON. A mail is named by its subject instead.
  const label = rest.join(" · ").split(" {")[0];
  const detail = action.input?.message ?? action.args.subject;
  const key = "action:" + action.id;
  return {
    kind: "tet-card",
    subject: key,
    key,
    at: time(action.createdAt),
    expiresAt: time(action.expiresAt),
    title: canSee ? name : "Tet",
    body: canSee ? [label, typeof detail === "string" && detail].filter(Boolean).join("\n") : "Approval needed.",
    ...(canSee && { requestId: action.id }),
  };
}

const sameEvent = (a, b) => !!a && !!b && a.kind === b.kind && a.key === b.key && a.at === b.at &&
  a.title === b.title && a.body === b.body && a.requestId === b.requestId && a.tag === b.tag;

// `file` keeps the registered phone keys and reserved events. `send(message)`
// resolves true once the Connect control socket took the message. `log`
// receives fixed, content-free lines. `changed` runs when `notices()` has something new outside `sync`.
export function tetNotifier({ file, home, contact, cards, actions, visible, isEventRun, send, quiet = () => false, changed = () => {},
  log = console.error, retryEvery = 30_000, now = Date.now }) {
  const store = notificationStore(file);
  let started = false;
  let closed = false;
  let session = null;
  let retryTimer = null;
  // The event per subject whose reservation failed: only a change of its subject tries it again.
  const stuck = new Map();
  let seenContact = new Map();
  let seenCards = new Map();
  // What came up in quiet hours, by subject. Its latest state goes out when quiet hours end.
  const held = new Map();
  let lastInput = 0;
  let night = false;
  let logged = new Set();

  const report = line => {
    if (logged.has(line)) return;
    logged.add(line);
    log(line);
  };

  // At night only what the person arranged or is waiting for right now comes through: a reminder,
  // an answer to their message, a task they agreed to at night, and anything within an hour of their last message to Tet.
  const waitsForMorning = event => event.kind !== "tet-reminder" && !event.agreed && !event.subject.startsWith("reply:") &&
    now() - lastInput > awake && quiet();

  // Retries go only through a released reservation, so they stay within its tries.
  // `retry` is that event's ID: a subject that has moved on to another event is left alone.
  async function consider(threadId, event, retry) {
    const since = store.since;
    if (!event || since === null || event.at < since || event.at < now() - notificationWindow) return;
    if (event.expiresAt <= now()) return;
    if (waitsForMorning(event)) {
      held.set(event.subject, event);
      return;
    }
    const eventId = notificationEventId(store.secret, home.environmentId, threadId, event.kind, event.key);
    if (retry && eventId !== retry) return;
    // Reserved before the first await: another session, or this one after a restart, skips it.
    let reserved;
    try {
      reserved = store.reserve(eventId, event.at, event.subject, now());
    } catch {
      stuck.set(event.subject, eventId);
      return report("Could not record a phone notification. It was not sent.");
    }
    if (stuck.get(event.subject) === eventId) stuck.delete(event.subject);
    if (!reserved) return;
    const plaintext = notificationPlaintext({
      kind: event.kind,
      title: event.title,
      body: event.body,
      sender: "tet",
      environmentId: home.environmentId,
      threadId,
      ...(event.requestId && { requestId: event.requestId }),
      sentAt: new Date(now()).toISOString(),
    });
    if (!plaintext) return report("Skipped a phone notification that does not fit Connect's limit.");
    // Read the keys right before sealing: a phone may have rotated its key or lost its route.
    const message = notifyMessage({
      // The phone replaces a notification with the same event ID, and one tab waits for only one request.
      eventId: event.tag ? notificationEventId(store.secret, event.tag) : eventId,
      kind: event.kind,
      conversation: notificationConversation(store.secret, home.environmentId, threadId),
      plaintext,
      keys: store.keys(),
    });
    if (!message) return;
    let ok = false;
    try { ok = !!(await send(message)); } catch {}
    if (!ok && !closed) {
      try { store.release(eventId); } catch {}
    }
  }

  const check = (threadId, event, retry) => consider(threadId, event, retry).catch(() => {
    if (retry) stuck.set(event.subject, retry);
    report("Could not prepare a phone notification. It was not sent.");
  });

  function scanCards() {
    if (!started || closed) return;
    const ref = contact?.();
    if (!ref?.threadId) return;
    try {
      const cutoff = now() - notificationWindow;
      const next = new Map();
      const add = event => {
        if (!event || event.at < cutoff) return;
        next.set(event.subject, event);
        if (!sameEvent(seenCards.get(event.subject), event)) void check(ref.threadId, event);
      };
      for (const card of cards?.(cutoff) ?? []) {
        const event = matterCardEvent(card, visible ? visible(card.spaceId) : true);
        if (event) event.agreed = card.agreed;
        add(event);
      }
      for (const action of actions?.() ?? []) add(integrationActionEvent(action, visible ? visible(action.spaceId) : true));
      seenCards = next;
    } catch {
      report("Could not read matter cards for phone notifications.");
    }
  }

  function retryReleased() {
    if (!started || closed) return;
    const ref = contact?.();
    if (!ref?.threadId) return;
    const morning = night && !quiet();
    night = quiet();
    if (morning) changed();
    if (!store.keys().length) return held.clear();
    if (held.size && !quiet()) {
      // A question or a card that is gone was settled meanwhile. A message only left the recent window.
      const waiting = [...held].map(([subject, event]) => seenContact.get(subject) ?? seenCards.get(subject) ??
        (subject.startsWith("event:") ? event : null));
      held.clear();
      for (const event of waiting) if (event) void check(ref.threadId, event);
    }
    try {
      for (const { eventId, subject } of store.released()) {
        if (stuck.get(subject) === eventId) continue;
        const event = seenContact.get(subject) ?? seenCards.get(subject);
        if (event) void check(ref.threadId, event, eventId);
      }
    } catch {
      report("Could not read the phone notification record.");
    }
  }

  async function watch(threadId, generation, signal) {
    logged = new Set();
    while (!signal.aborted) {
      try {
        for await (const { state } of home.client.threads.subscribe(threadId, { signal, acceptBoundedSnapshot: true })) {
          if (signal.aborted || !home.ready || !granted(home) || home.generation !== generation) return;
          if (!state?.projection) continue;
          const current = new Map();
          for (const message of state.projection.messages ?? []) {
            if (message.role === "user" && message.createdBy === "user" && !message.applicationEvent) lastInput = Math.max(lastInput, time(message.createdAt));
          }
          let news = false;
          for (const event of contactEvents(state.projection, { isEventRun, environmentId: home.environmentId })) {
            current.set(event.subject, event);
            if (sameEvent(seenContact.get(event.subject), event)) continue;
            news = true;
            void check(threadId, event);
          }
          news ||= current.size !== seenContact.size;
          seenContact = current;
          if (news) changed();
        }
      } catch {
        if (signal.aborted) return;
      }
      await delay(5000, undefined, { signal }).catch(() => {});
    }
  }

  function stopSession() {
    session?.controller.abort();
    session = null;
    seenContact = new Map();
  }

  function sync() {
    if (!started || closed) return;
    if (!retryTimer) {
      retryTimer = setInterval(retryReleased, retryEvery);
      retryTimer.unref?.();
    }
    scanCards();
    const ref = contact?.();
    const ready = home.ready && granted(home) && !!ref?.threadId && !!home.client?.threads?.subscribe;
    if (!ready) {
      stopSession();
      return;
    }
    if (session && (session.generation !== home.generation || session.threadId !== ref.threadId)) {
      stopSession();
    }
    if (!session) {
      const controller = new AbortController();
      session = { controller, generation: home.generation, threadId: ref.threadId };
      void watch(ref.threadId, home.generation, controller.signal);
    }
  }

  return {
    register(device, key) {
      if (closed) return;
      store.register(device, key, now());
      sync();
    },
    retain(devices) {
      if (closed) return;
      store.retain(devices);
      sync();
    },
    start() {
      if (closed || started) return;
      started = true;
      sync();
    },
    sync,
    // What the phone gets, for clients that show it themselves. `later` waits for the end of quiet hours.
    notices() {
      return [...seenContact.values(), ...seenCards.values()].filter(event => event.at >= now() - notificationWindow && !(event.expiresAt <= now()))
        .map(event => ({ id: event.kind + ":" + event.key, kind: event.kind, at: event.at, title: event.title,
          body: notificationText(event.body, 300), requestId: event.requestId, page: event.page, tag: event.tag, later: waitsForMorning(event) || undefined }));
    },
    close() {
      if (closed) return;
      closed = true;
      stopSession();
      clearInterval(retryTimer);
      retryTimer = null;
      store.close();
    },
  };
}

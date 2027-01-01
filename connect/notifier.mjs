// SPDX-License-Identifier: MPL-2.0
// Tells the person's paired phones when one of their threads on this host asks
// a question, waits for an approval, fails or finishes. A subagent's approval
// is announced for the thread that started it, which shows it. It runs in the
// listener's worker on the local host session and sends through the
// listener's control socket. Connect relays only the encrypted box.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createSeszatClient } from "@seszat/sdk";
import { describeThread, eventBehind, pageNotice, subagent, threadEvent } from "../client/notices.mjs";
import {
  notificationConversation, notificationEventId, notificationPlaintext, notificationStore, notificationWindow, notifyMessage,
} from "../shared/notify.mjs";
import { requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { ownsThread } from "../tet/lineage.mjs";

const sdkClient = (host, environmentId) => createSeszatClient({ url: host.url, auth: host.auth,
  expectedEnvironmentId: environmentId, reconnect: { enabled: false } });

// `file` keeps the keys and sent events. `work` is the tools grants' job record:
// Tet delegated those threads, and their questions reach the phone through its card.
// `send(message)` resolves true once the control socket took the message. `log`
// receives fixed, content-free lines for the operator.
export function hostNotifier({ file, work, environmentId, person, send, log = console.error, createClient = sdkClient,
  retryEvery = 30_000 }) {
  const store = notificationStore(file);
  let session = null;
  // The event per thread whose reservation failed: only a change of its thread tries it again.
  const stuck = new Map();

  function delegated(threadId) {
    if (!existsSync(work)) return false;
    const db = new DatabaseSync(work, { readOnly: true, timeout: 1000 });
    try { return !!db.prepare("SELECT 1 FROM jobs WHERE threadId=?").get(threadId); } finally { db.close(); }
  }

  // Retries go only through a released reservation, so they stay within its tries.
  // `retry` is that event's ID: a thread that has moved on to another event is left alone.
  // Any other failure is logged and waits for the thread to change.
  async function consider(host, client, thread, parent, signal, report, retry) {
    // The phone opens a subagent's approval in the parent.
    const shown = subagent(thread) ? parent : thread;
    let event = shown && ownsThread(host, thread) && ownsThread(host, shown) ? threadEvent(thread, parent) : null;
    if (event?.behind && !delegated(shown.id)) {
      event = await eventBehind(client, thread.id);
      if (signal.aborted) return;
    }
    const since = store.since;
    if (!event || since === null || event.at < since || event.at < Date.now() - notificationWindow ||
        delegated(shown.id)) return;
    const eventId = notificationEventId(store.secret, environmentId, thread.id, event.kind, event.key ?? event.at);
    if (retry && eventId !== retry) return;
    // Reserved before the first await: another session, or this one after a restart, skips it.
    let reserved;
    try {
      reserved = store.reserve(eventId, event.at, thread.id);
    } catch {
      stuck.set(thread.id, eventId);
      return report("Could not record a phone notification. It was not sent.");
    }
    if (stuck.get(thread.id) === eventId) stuck.delete(thread.id);
    if (!reserved) return;
    let body;
    try {
      body = store.keys().some(row => row.kinds.includes(event.kind)) ? await describeThread(client, thread, event) : { text: "" };
    } catch {
      report("Could not read a thread for a phone notification. It will be tried again.");
    }
    // The session may have ended while the text loaded. The current session tries again.
    if (body === undefined || signal.aborted) return store.release(eventId);
    if (body === null) return;
    // Phones open a request only in the thread that made it, so a subagent's request ID stays out.
    const own = shown === thread;
    const page = body.page && pageNotice(body.page, environmentId);
    const plaintext = notificationPlaintext({ kind: event.kind, title: page ? page.title : body.bare ? "Nostreka" : shown.title,
      body: page ? page.body : own || body.bare ? body.text : `${thread.title}\n${body.text}`,
      environmentId, threadId: shown.id, ...(own && event.requestId && { requestId: event.requestId }), sentAt: new Date().toISOString() });
    if (!plaintext) return report("Skipped a phone notification that does not fit Connect's limit.");
    // Read the keys again: a phone may have rotated its key, dropped the kind or lost its route meanwhile.
    // The phone replaces a notification with the same event ID, and one tab waits for only one request.
    const message = notifyMessage({ eventId: page ? notificationEventId(store.secret, page.tag) : eventId, kind: event.kind, conversation: notificationConversation(store.secret,
      environmentId, shown.id), plaintext, keys: store.keys() });
    if (message && !await send(message)) store.release(eventId);
  }

  // One subscription per session. A released event is retried while it is still current.
  async function watch(host, signal) {
    const client = createClient(host, environmentId);
    try {
      await client.connect();
      if (person || host.person) {
        host = { ...host, environmentOwnerSubject: await requirePerson({ client, ...host }, globalThis.fetch,
          AbortSignal.any([signal, AbortSignal.timeout(12_000)])) };
      } else await requirePersonal(client);
      // Each line once per session, so a lasting fault cannot flood the log.
      const logged = new Set();
      const report = line => {
        if (logged.has(line)) return;
        logged.add(line);
        log(line);
      };
      let seen = new Map();
      const check = (thread, retry) => consider(host, client, thread, seen.get(thread.lineage?.parentThreadId), signal, report, retry).catch(() => {
        if (retry) stuck.set(thread.id, retry);
        report("Could not prepare a phone notification. It was not sent.");
      });
      // Released events, including those an earlier session released, are tried again here.
      // One whose reservation failed waits for its thread to change.
      const timer = setInterval(() => {
        if (signal.aborted) return;
        try {
          for (const { eventId, subject } of store.released()) {
            if (seen.has(subject) && stuck.get(subject) !== eventId) void check(seen.get(subject), eventId);
          }
        } catch {
          report("Could not read the phone notification record.");
        }
      }, retryEvery);
      try {
        for await (const { state } of client.shell.subscribe({ signal, omitOlderSettled: true })) {
          const threads = state.snapshot?.threads ?? [];
          if (!store.keys().length) continue;
          // The SDK replaces only the shells that changed. Threads that left the snapshot are forgotten.
          const previous = seen;
          seen = new Map(threads.map(thread => [thread.id, thread]));
          for (const thread of threads) {
            const parent = thread.lineage?.parentThreadId;
            if (previous.get(thread.id) !== thread || (parent && previous.get(parent)?.background && !seen.get(parent)?.background))
              void check(thread);
          }
        }
      } finally {
        clearInterval(timer);
      }
    } finally {
      await client.close().catch(() => {});
    }
  }

  return {
    register(device, key) {
      store.register(device, key);
    },
    // The devices that still have a host route here, from each confirmed directory snapshot.
    retain(devices) {
      store.retain(devices);
    },
    // The listener's local host session, or null once it ends.
    setHost(host) {
      session?.abort();
      session = null;
      if (!host || (person && host.person?.subject !== person.subject)) return;
      const current = session = new AbortController();
      void (async () => {
        while (!current.signal.aborted) {
          await watch(host, current.signal).catch(() => {});
          await delay(5000, undefined, { signal: current.signal }).catch(() => {});
        }
      })();
    },
    close() {
      session?.abort();
      store.close();
    },
  };
}

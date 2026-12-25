// SPDX-License-Identifier: MPL-2.0
// What the person's threads on one computer do now, for add-ons. Waiting, failed and finished come from the same
// notices as every notification. Runs beside the engine: at the home, or on a work host for the home (connect/work.mjs).
import { setTimeout as delay } from "node:timers/promises";
import { summary, threadStates } from "../client/hosts.mjs";
import { hidden, subagent, threadNotices } from "../client/notices.mjs";
import { ownsThread } from "../shared/seszat.mjs";

const iso = value => value == null ? undefined : new Date(value.toJSON?.() ?? value).toISOString();
const asks = ({ kind }) => kind === "question" || kind === "approval";

export function followThreads({ client, environmentId, person, environmentOwnerSubject }, signal, publish, settle = 250) {
  const host = { client, environmentId, person, environmentOwnerSubject, controller: { signal }, threads: new Map() };
  const notices = threadNotices(host, changed, { complete: true });
  let shells = new Map(), states = new Map(), timer;

  function list() {
    const rows = [];
    for (const thread of shells.values()) {
      if (hidden(thread) || subagent(thread)) continue;
      const events = host.threads.get(thread.id).notices ?? [];
      const wait = events.filter(asks).sort((a, b) => b.at - a.at)[0];
      const event = wait ?? events[0];
      const status = wait ? "waiting" : event?.kind ?? (states.get(thread.id) && "working");
      if (!status) continue;
      const startedAt = iso(thread.activityRunStartedAt ?? thread.latestRunStartedAt);
      // The notice about a page is named by its site, not by the thread.
      rows.push({ id: thread.id, title: event?.title ?? thread.title, status, ...(wait && { question: wait.body }),
        since: event ? iso(event.at) : startedAt ?? iso(thread.latestRunRequestedAt), startedAt });
    }
    return rows;
  }
  // A burst of changes, and a question whose text is still being read, go out once.
  function changed() {
    timer ??= setTimeout(() => {
      timer = undefined;
      if (!signal.aborted) publish(list());
    }, settle);
  }
  void (async () => {
    while (!signal.aborted) {
      try {
        for await (const { state } of client.shell.subscribe({ signal, omitOlderSettled: true })) {
          if (!state.snapshot) continue;
          const threads = state.snapshot.threads.filter(thread => ownsThread(host, thread));
          const next = threadStates(threads), previous = shells;
          shells = new Map(threads.map(thread => [thread.id, thread]));
          for (const id of previous.keys()) if (!shells.has(id)) host.threads.delete(id);
          for (const thread of threads) {
            // The SDK replaces only the shells that changed.
            if (previous.get(thread.id) === thread && states.get(thread.id) === next.get(thread.id)) continue;
            host.threads.set(thread.id, summary(thread, host, next.get(thread.id)));
          }
          states = next;
          notices.refresh(threads, []);
          changed();
        }
      } catch { /* The engine restarted. Subscribe again. */ }
      await delay(5000, undefined, { signal }).catch(() => {});
    }
    clearTimeout(timer);
  })();
}

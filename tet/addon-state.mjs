// SPDX-License-Identifier: MPL-2.0
// The one state every add-on reads: the threads of all computers this home reads, Tet's face and quiet hours.
// The home follows the computers only while an add-on asks, and once for all of them.
import { setTimeout as delay } from "node:timers/promises";
import { followed } from "../shared/followed.mjs";
import { notificationWindow } from "../shared/notify.mjs";
import { granted, liveRef } from "../shared/seszat.mjs";
import { loadThreads } from "./lineage.mjs";
import { followThreads } from "./thread-states.mjs";

// The order of `follow` in NostrekaTetAvatar.sys.mjs. What depends on one screen, such as looking at Tet or a
// moment of joy, stays with whoever draws the face.
export function tetFace({ offline, waiting, running, topic, job, failed, unread }) {
  if (offline) return { face: "offline" };
  const shown = running ? topic : job;
  const face = waiting ? "asking" : running || job ? shown ? "working" : "thinking" : failed ? "trouble" : unread ? "message" : "idle";
  return { face, ...(shown && { topic: shown }) };
}

// `label` marks the threads that speak through Tet's own cards, and `tet` says what is true about Tet now.
export function addonState({ home, readers, lib, label, tet, quiet, settle = 250, patience = 3000 }) {
  let wake = () => {};
  const { read, stop } = followed((signal, publish) => {
    const followers = new Map();
    const begun = Date.now();
    let timer, running = false, again = false;

    async function poll(host, stop, update) {
      let after;
      while (!stop.aborted) {
        try {
          const { version, value } = await host.threadStates(after, stop);
          if (value) update(value);
          after = version;
        } catch {
          after = undefined;
          update(null);
          await delay(5000, undefined, { signal: stop }).catch(() => {});
        }
      }
    }
    // A dedicated home has only Tet's conversation, never the person's threads.
    const computers = () => [...readers.values()].filter(host => !host.denied && !(host === home && home.tetOnly));
    function sync() {
      const live = new Set(computers().filter(host => host.ready));
      for (const [host, { config, reports, controller }] of followers) {
        // A computer can be updated while its channel rests, which keeps its config.
        if (live.has(host) && host.config === config && !!host.threadStates === reports) continue;
        controller.abort();
        followers.delete(host);
      }
      for (const host of live) {
        if (followers.has(host)) continue;
        const follower = { config: host.config, reports: !!host.threadStates, controller: new AbortController(), threads: undefined };
        const update = threads => { follower.threads = threads; wake(); };
        followers.set(host, follower);
        if (!host.connect) followThreads(host, follower.controller.signal, update);
        // A computer from before this has nothing to say yet, so it counts as away.
        else if (host.threadStates) void poll(host, follower.controller.signal, update);
        else follower.threads = null;
      }
    }

    async function compose() {
      const rows = [], away = [];
      for (const host of computers()) {
        const threads = followers.get(host)?.threads;
        if (!threads) away.push(host.name);
        for (const thread of threads ?? []) {
          // A result ends with its notification, also on a computer where nothing else changes.
          if (["failed", "finished"].includes(thread.status) && Date.parse(thread.since) < Date.now() - notificationWindow) continue;
          rows.push({ ref: liveRef(host.environmentId, thread.id), thread, computer: host.name });
        }
      }
      // A subagent never gets here, but only a listed thread has a Space.
      await loadThreads(readers, rows.map(row => row.ref)).catch(() => {});
      if (signal.aborted) return;
      const spaces = new Map(lib.spaces().map(space => [space.id, space]));
      for (const row of rows) row.spaceId = lib.spaceOf(row.ref);
      label(rows);
      const threads = rows.filter(row => !row.helper && row.hiddenHelper === undefined).map(({ thread, computer, spaceId }) => {
        const { id, title, status, question, since, startedAt } = thread, space = spaces.get(spaceId);
        // As in a notification, a Space hidden from the others, or not known yet, keeps the words to itself.
        const open = !!space?.visibleToOthers;
        return { id, ...(open && { title }), ...(space && { space: space.name }), computer, status,
          ...(open && question !== undefined && { question }), since, startedAt };
      }).sort((a, b) => (b.since ?? "").localeCompare(a.since ?? "") || a.id.localeCompare(b.id));
      return { version: 1, threads, tet: tetFace({ offline: !home.ready, ...tet() }), quiet: quiet(), away: away.sort() };
    }
    async function refresh() {
      if (running) return void (again = true);
      running = true;
      try {
        sync();
        // The first answer waits a moment for every computer that is there.
        if (Date.now() - begun < patience && [...followers.values()].some(row => row.threads === undefined)) return;
        if (!granted(home)) return;
        const state = await compose();
        if (state) publish(state);
      } catch { /* The next change tries again. */ } finally {
        running = false;
        if (again) { again = false; wake(); }
      }
    }
    wake = () => {
      if (signal.aborted) return;
      timer ??= setTimeout(() => { timer = undefined; void refresh(); }, settle);
    };
    const first = setTimeout(wake, patience);
    // Quiet hours begin and end without any other change.
    const clock = setInterval(wake, 30_000);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      clearTimeout(first);
      clearInterval(clock);
      for (const { controller } of followers.values()) controller.abort();
    });
    void refresh();
  });
  return { read, stop, wake: () => wake() };
}

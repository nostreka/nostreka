// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from "node:timers/promises";
import { granted } from "../shared/seszat.mjs";

// The bubble beside Tet says what a turn is about. A tool without an entry leaves the three dots of a forming reply.
const tools = [
  [/^(ask_memory|search_history)$/, "🧠"],
  [/^(read_skill|run_skill|edit_guidance|lookup_context)$/, "📚"],
  [/^(find|call|edit)_helper$/, "🧩"],
  [/^(remind|postpone_reminder|change_matter)$/, "⏰"],
  [/^(monitor|watch_release)$/, "👀"],
  [/^(start_matter|write_to_matter|read_matter|stop_matter|threads)$/, "💻"],
  [/^read_file$/, "📄"],
  [/^(ask_person|answer_person|person_request)$/, "💬"],
  [/^(list_spaces|space_status|space_report|edit_space|move_to_space|collect_into_project|offer_project)$/, "🗂️"],
];
const sources = [
  [/calend|event/i, "📅"],
  [/mail|message|inbox/i, "✉️"],
  [/weather|forecast|imgw/i, "🌤️"],
  [/home.?assistant|hass|entit/i, "🏠"],
  [/todo|task/i, "✅"],
  [/git(hub|lab)/i, "💻"],
  [/drive|file|doc/i, "📄"],
];
const match = (list, value) => list.find(([pattern]) => pattern.test(value ?? ""))?.[1];

function toolTopic({ type, toolName, input }) {
  if (type === "web_search") return "🔎";
  const name = toolName?.replace(/^mcp__[\w-]+?__/, "");
  if (!/_integration$/.test(name ?? "")) return match(tools, name);
  return match(sources, input?.tool) ?? match(sources, input?.integration) ?? "🔌";
}

/** What Tet's own conversation shows: a running turn, the topic of its current tool, the last turn if it failed and
 * whether something waits for the person. */
export function contactPresence({ thread, runs, turnItems, runtimeRequests }) {
  const waiting = runtimeRequests?.some(request => request.status === "pending") && { waiting: true };
  // Event turns are private until they speak.
  const run = runs.findLast(run => run.threadId === thread.id && !run.applicationEvent &&
    run.status !== "queued" && run.status !== "cancelled");
  if (run?.status === "failed") return { running: false, failed: run.id, ...waiting };
  if (!run || run.completedAt) return { running: false, ...waiting };
  const item = turnItems.findLast(item => item.threadId === thread.id && item.runId === run.id && item.status === "running" &&
    (item.type === "web_search" || item.type === "dynamic_tool"));
  return { running: true, topic: item && toolTopic(item), ...waiting };
}

// Follows Tet's conversation so every client can show the avatar at work, also when the conversation is closed.
export function followPresence({ home, contact, onChange, settle = 400 }) {
  let session, timer, value;
  function publish(next) {
    clearTimeout(timer);
    if (JSON.stringify(next) === JSON.stringify(value)) return;
    const change = () => { value = next; onChange(); };
    // A question and its answer reach every client at once, even while the turn streams.
    if (next.waiting !== value?.waiting) return change();
    // Tools that finish at once would only make the bubble flicker and every client read the catalog again.
    timer = setTimeout(change, settle);
    timer.unref?.();
  }
  function stop() {
    session?.controller.abort();
    session = undefined;
    clearTimeout(timer);
    value = undefined;
  }
  async function watch({ threadId, generation, controller: { signal } }) {
    while (!signal.aborted) {
      try {
        for await (const { state } of home.client.threads.subscribe(threadId, { signal, acceptBoundedSnapshot: true })) {
          if (signal.aborted || !home.ready || !granted(home) || home.generation !== generation) return;
          if (state?.projection) publish(contactPresence(state.projection));
        }
      } catch { /* The home reconnects on its own. */ }
      await delay(5000, undefined, { signal, ref: false }).catch(() => {});
    }
  }
  return {
    get value() { return value; },
    sync() {
      const threadId = home.ready && granted(home) ? contact()?.threadId : undefined;
      if (session?.threadId === threadId && session?.generation === home.generation) return;
      stop();
      if (!threadId) return;
      session = { threadId, generation: home.generation, controller: new AbortController() };
      void watch(session);
    },
    close: stop,
  };
}

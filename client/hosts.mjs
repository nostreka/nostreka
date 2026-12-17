// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WS_METHODS } from "@seszat/contracts";
import { browserTabs, serveTabs } from "./browser.mjs";
import { bindThreadReads, readResource } from "./thread-read.mjs";
import { answerText } from "./transcript.mjs";
import { connectHost, fail, online } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;

function summary(thread) {
  const { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId,
    activeRunId, pendingRuntimeRequest, settledAt, archivedAt, latestVisibleMessage, runningSubagentCount } = thread;
  // The compact shell omits message bodies. A visit, title edit or settlement
  // also updates the thread, so updatedAt is not evidence of a new reply.
  const message = time(latestVisibleMessage?.updatedAt);
  const reply = Math.max(latestVisibleMessage?.role === "assistant" ? message : 0, time(thread.latestRunCompletedAt));
  const last = Math.max(message, reply, time(thread.latestUserAuthoredMessageAt));
  return { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId, activeRunId,
    runningSubagentCount, unread: reply > time(thread.lastVisitedAt),
    pendingRuntimeRequest: !!pendingRuntimeRequest,
    pendingBackgroundTasks: thread.pendingBackgroundTasks?.length ? [true] : [],
    nested: !!(thread.delegatedFrom || thread.lineage?.relationshipToParent === "subagent" ||
      thread.lineage?.sideChat || thread.lineage?.workflowStep),
    lastMessageId: latestVisibleMessage?.id, lastRole: latestVisibleMessage?.role,
    lastMessageAt: last ? new Date(last).toISOString() : createdAt,
    preview: answerText(latestVisibleMessage?.id, latestVisibleMessage?.text)?.replace(/\[[^\]\n]+\]\(t3-context:\/\/[^)]+\)/g, "")
      .replace(/\s+/gu, " ").trim().slice(0, 200), settledAt, archivedAt };
}

function projects(rows = []) {
  return rows.map(({ id, title, workspaceRoot, archivedAt }) => ({ id, title, workspaceRoot, archivedAt }));
}

export function draftAccount({ environmentId, url, person }) {
  return person && createHash("sha256").update(JSON.stringify([environmentId, url, person.subject])).digest("base64url");
}

export function connections({ emit, native, changed }) {
  const hosts = new Map();

  async function observeModels(host, signal) {
    for await (const event of host.client.subscribeConfig(signal)) {
      if (!["snapshot", "providerStatuses", "providerStatusDeltas", "settingsUpdated", "settingsPatched"].includes(event.type)) continue;
      const config = await host.client.getConfig();
      if (signal.aborted) return;
      host.config = config;
      changed(host, []);
    }
  }

  async function observe(host, signal) {
    const { client, environmentId } = host;
    let previous;
    // Start the full listing concurrently with the shell subscription so both
    // requests overlap instead of running back-to-back over Connect.
    const initial = client.threads.list({ includeArchived: true, includeOlderSettled: true, includeSubagents: true });
    initial.catch(() => {});
    for await (const { state } of client.shell.subscribe({ signal })) {
      const current = state.snapshot;
      if (!current || signal.aborted) continue;
      if (previous?.projects !== current.projects) {
        host.projectModels = new Map(current.projects.map(p => [p.id, p.defaultModelSelection]));
      }
      if (!previous) {
        // The streaming shell intentionally omits older settlements. Ask for
        // all shells once per connection, never for a transcript while typing.
        const threads = await initial;
        if (signal.aborted) break;
        const prior = host.threads;
        const merged = new Map(threads.map(row => [row.id, summary(row)]));
        for (const row of current.threads) merged.set(row.id, summary(row));
        host.threads = merged;
        host.projects = projects(current.projects);
        host.tabs?.refresh();
        emit("snapshot", { environmentId, threads: [...host.threads.values()], projects: host.projects });
        host.onSnapshot?.();
        host.onSnapshot = null;
        changed(host, undefined, [...prior.keys()].filter(id => !host.threads.has(id)));
      } else {
        const rows = new Map(previous.threads.map(row => [row.id, row]));
        const updates = [];
        for (const row of current.threads) {
          const old = rows.get(row.id);
          rows.delete(row.id);
          if (row === old) continue;
          const item = summary(row);
          host.threads.set(row.id, item);
          updates.push(item);
        }
        let removed = [];
        if (rows.size) {
          // A shell eviction can also mean archive or settlement. Confirm it
          // before purging a protected local search entry.
          const all = await client.threads.list({ includeArchived: true, includeOlderSettled: true, includeSubagents: true });
          if (signal.aborted) break;
          for (const thread of all) {
            if (!rows.delete(thread.id)) continue;
            const item = summary(thread);
            host.threads.set(thread.id, item);
            updates.push(item);
          }
          removed = [...rows.keys()];
          for (const id of removed) host.threads.delete(id);
        }
        if (previous.projects !== current.projects) host.projects = projects(current.projects);
        if (updates.length || removed.length || previous.projects !== current.projects) {
          host.tabs?.refresh();
          emit("delta", { environmentId, threads: updates, removed, projects: host.projects });
          changed(host, updates, removed);
        }
      }
      previous = current;
    }
  }

  function register(spec) {
    const { environmentId, url, auth, name, browserProof, routeId } = spec;
    const existing = hosts.get(environmentId);
    if (existing && existing.person?.subject !== spec.person?.subject) detach(environmentId);
    else if (existing) {
      if (!existing.suspended && !existing.parked && existing.url === url && existing.auth.token === auth.token) return;
      if (!existing.parked) suspend(environmentId);
    }
    const resuming = !!(existing?.parked && existing.person?.subject === spec.person?.subject && existing.routeId === routeId);
    const connection = spec.threadReadSocket ? { ...spec, webSocketConstructor: spec.threadReadSocket } : spec;
    const host = connectHost(connection, current => {
      if (hosts.get(environmentId) !== current || current.parked) return;
      host.controller?.abort();
      host.limitRequest = null;
      host.pools = undefined;
      if (!current.ready) {
        host.projectModels = null;
        if (current.denied) {
          current.threads.clear();
          current.projects = [];
          host.onReady?.(false);
          host.onReady = null;
        }
        emit("disconnected", { environmentId, denied: current.denied, routeId });
        changed(host);
        return;
      }
      const { signal } = host.controller = new AbortController();
      if (spec.threadReadSocket) bindThreadReads(host, (input, signal) => readResource(host.client, input, signal));
      else if (spec.readThreadResource) bindThreadReads(host, spec.readThreadResource, spec.readAllowed);
      const { capabilities } = host.config.environment;
      host.canReact = !!capabilities.threadReactions && typeof host.client.threads.react === "function";
      if (browserProof && capabilities.browserTabs && WS_METHODS.subscribeBrowserTabs) {
        void serveTabs(host, { proof: browserProof }, native, emit, signal);
      } else if (!browserProof && routeId && spec.browserSocket && spec.browserAllowed) {
        host.tabs = browserTabs(host, native, emit, spec);
      }
      observeModels(host, signal).catch(() => {});
      void (async () => {
        while (!signal.aborted) {
          try { await observe(host, signal); } catch { /* Retry a transient read only. */ }
          if (signal.aborted) break;
          emit("disconnected", { environmentId, denied: false, routeId });
          await delay(3000, undefined, { signal }).catch(() => {});
        }
      })();
      host.onReady?.(true);
      host.onReady = null;
      changed(host, []);
    });
    host.threads = resuming ? existing.threads : new Map();
    host.routeId = routeId;
    host.onReady = spec.onReady;
    host.onSnapshot = spec.onSnapshot;
    host.projects = resuming ? existing.projects : [];
    host.projectModels = resuming ? existing.projectModels : null;
    hosts.set(environmentId, host);
    // Managed profiles have no local grant record. Keep their saved drafts
    // separate across people, even when they use the same host and thread.
    const account = spec.draftAccount ?? draftAccount(host);
    emit("registered", { environmentId, url, name, account, routeId });
  }

  // Keep the summary and draft namespace while the remote SDK is idle.
  function park(environmentId) {
    const host = hosts.get(environmentId);
    if (!host?.ready || !host.routeId) return false;
    host.parked = true;
    host.controller?.abort();
    void host.close();
    return true;
  }

  function suspend(environmentId) {
    const host = hosts.get(environmentId);
    if (!host || host.suspended) return;
    host.suspended = true;
    host.controller?.abort();
    void host.close();
    emit("disconnected", { environmentId, denied: false, routeId: host.routeId });
    changed(host);
  }

  function detach(environmentId) {
    const host = hosts.get(environmentId);
    if (!host) return;
    hosts.delete(environmentId);
    if (!host.suspended) {
      host.controller?.abort();
      void host.close();
    }
    emit("removed", { environmentId, routeId: host.routeId });
    changed(host);
  }

  async function dispatch({ environmentId, command }) {
    const { client } = online(hosts, environmentId);
    if (command.type === "project.create") return client.rpc("projects.mutate", command);
    if (command.type === "threads.moveWorkspace") {
      const { threadId, target } = command;
      return client.rpc("threads.moveWorkspace", { threadId, target });
    }
    if (!["thread.unsettle", "thread.settle", "thread.unarchive"].includes(command.type)) {
      fail(400, "Invalid command.");
    }
    return client.threads.dispatch(command);
  }
  return { hosts, register, park, suspend, detach, dispatch };
}

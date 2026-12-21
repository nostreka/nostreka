// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  AuthOrchestrationOperateScope, isLiveSubagentShell, isProviderNativeSubagentThread, linkOriginIsFenced, managedCapabilityDenial,
  ORCHESTRATION_V2_WS_METHODS, sessionGrantsScope, threadDrivenBy, WS_METHODS,
} from "@seszat/contracts";
import { applyShellStreamItem, initialShellStreamState, isEnvironmentAuthorizationError } from "@seszat/sdk";
import { browserTabs, serveTabs } from "./browser.mjs";
import { threadTabs } from "./thread-tabs.mjs";
import { deviceScreenshot, openMedia } from "../shared/media.mjs";
import { bindThreadReads, readResource } from "./thread-read.mjs";
import { answerText } from "./transcript.mjs";
import { connectHost, fail, online } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;
const viewer = host => host.person?.subject === host.environmentOwnerSubject ? null : host.person?.subject;

export function personalState(host, thread) {
  const person = viewer(host);
  return person ? thread.personalStates?.[person] : thread;
}

function summary(thread, host) {
  const { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId,
    activeRunId, pendingRuntimeRequest, settledAt, archivedAt, latestVisibleMessage, runningSubagentCount } = thread;
  // The compact shell omits message bodies. A visit, title edit or settlement
  // also updates the thread, so updatedAt is not evidence of a new reply.
  const message = time(latestVisibleMessage?.updatedAt);
  const reply = Math.max(latestVisibleMessage?.role === "assistant" ? message : 0, time(thread.latestRunCompletedAt));
  const last = Math.max(message, reply, time(thread.latestUserAuthoredMessageAt));
  const child = !thread.deletedAt && !thread.delegatedFrom && !thread.lineage?.sideChat &&
    !thread.lineage?.workflowStep && thread.lineage?.relationshipToParent === "subagent";
  const personal = personalState(host, thread);
  const approval = pendingRuntimeRequest && pendingRuntimeRequest.kind !== "user_input";
  const woke = approval || thread.pendingGuestMessageCount ||
    time(pendingRuntimeRequest?.createdAt) > time(personal?.snoozedAt) ||
    (thread.status === "failed" && time(thread.latestRunCompletedAt) > time(personal?.snoozedAt));
  return { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId, activeRunId,
    workspaceRoot: thread.workspaceRoot, branch: thread.branch,
    recipient: !threadDrivenBy(thread, viewer(host)),
    readOnly: (projectId != null && thread.workspaceRoot == null) ||
      !!(thread.handoff && thread.handoff.state !== "failed"),
    fenced: !!thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin),
    pinned: !!personal?.pinnedAt, snoozedUntil: woke ? null : personal?.snoozedUntil,
    regenerating: !!thread.titleRegeneration,
    canMarkUnread: !!thread.latestRunCompletedAt && !["cancelled", "interrupted"].includes(thread.status),
    canSnooze: !approval && !thread.pendingGuestMessageCount && !["queued", "preparing", "starting"].includes(thread.status),
    ...(child && { parentId: thread.lineage.parentThreadId, providerNative: isProviderNativeSubagentThread(thread),
      live: isLiveSubagentShell(thread),
      status: thread.activityRunStatus || thread.latestRunStatus || thread.status }),
    runningSubagentCount, unread: reply > time(personal?.lastVisitedAt),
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

export function connections({ emit, native, changed, openHost = connectHost }) {
  const hosts = new Map();

  let localBrowser, staleBrowserRoute = false;
  function setLocalBrowser(route, stale = false) {
    if (localBrowser === route && staleBrowserRoute === stale) return;
    localBrowser = route;
    staleBrowserRoute = stale;
    for (const host of hosts.values()) host.bindLocalBrowser?.();
  }

  async function observeModels(host, signal) {
    for await (const event of host.client.subscribeConfig(signal)) {
      if (!["snapshot", "providerStatuses", "providerStatusDeltas", "settingsUpdated", "settingsPatched"].includes(event.type)) continue;
      const config = await host.client.getConfig();
      if (signal.aborted) return;
      host.config = config;
      changed(host, []);
      if (native && (event.type === "snapshot" || event.type.startsWith("settings"))) {
        const session = await host.client.getSessionState().catch(() => null);
        if (signal.aborted) return;
        const { capabilities } = config.environment;
        emit("threadMenu", { environmentId: host.environmentId, routeId: host.routeId, options: {
          operate: !!session && sessionGrantsScope(session, AuthOrchestrationOperateScope),
          move: !viewer(host) && !!capabilities.threadWorkspaceMoves,
          handoff: !viewer(host) && !!capabilities.peerLinks && !managedCapabilityDenial(config.managedPolicy, "linkedEnvironments"),
          presets: config.settings.snoozePresets,
        } });
      }
    }
  }

  async function observe(host, signal, firstSnapshot, synced) {
    const { client, environmentId } = host;
    let previous;
    let state = initialShellStreamState;
    // The unfiltered socket includes settled threads and idle children. Only
    // the archive needs a separate request. Start both reads in parallel.
    const archive = client.threads.listArchived();
    archive.catch(() => {});
    for await (const item of client.subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}, { signal })) {
      if (signal.aborted) return;
      // These only change repositoryIdentity, which the catalog doesn't use.
      // Their sequence can be ahead of pending thread edits.
      if (item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots !== undefined) continue;
      state = applyShellStreamItem(state, item);
      const current = state.snapshot;
      if (!current || (previous?.threads === current.threads && previous.projects === current.projects)) continue;
      if (!previous) clearTimeout(firstSnapshot);
      if (previous?.projects !== current.projects) {
        host.projectModels = new Map(current.projects.map(p => [p.id, p.defaultModelSelection]));
      }
      if (!previous) {
        const prior = host.threads;
        const merged = new Map(current.threads.map(row => [row.id, summary(row, host)]));
        host.projects = projects(current.projects);
        // A cold desktop can show active rows immediately. A portal navigation
        // request or restored catalog needs a complete list including archives.
        const early = native && !prior.size && merged.size;
        if (early) {
          host.threads = merged;
          host.threadTabs.refresh([]);
          emit("snapshot", { environmentId, threads: [...merged.values()], projects: host.projects });
          changed(host);
        }
        const { threads } = await archive;
        if (signal.aborted) return;
        const added = [];
        for (const row of threads) {
          if (merged.has(row.id)) continue;
          const entry = summary(row, host);
          merged.set(row.id, entry);
          added.push(entry);
        }
        host.threads = merged;
        host.threadTabs.refresh(added);
        host.tabs?.refresh();
        if (!early) emit("snapshot", { environmentId, threads: [...merged.values()], projects: host.projects });
        else if (added.length) emit("delta", { environmentId, threads: added, removed: [], projects: host.projects });
        synced.resolve(true);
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
          const item = summary(row, host);
          host.threads.set(row.id, item);
          updates.push(item);
        }
        let removed = [];
        if (rows.size) {
          // A removed active row may have moved into the archive.
          const { threads: all } = await client.threads.listArchived();
          if (signal.aborted) break;
          for (const thread of all) {
            if (!rows.delete(thread.id)) continue;
            const item = summary(thread, host);
            host.threads.set(thread.id, item);
            updates.push(item);
          }
          removed = [...rows.keys()];
          for (const id of removed) host.threads.delete(id);
        }
        if (previous.projects !== current.projects) host.projects = projects(current.projects);
        if (updates.length || removed.length || previous.projects !== current.projects) {
          host.threadTabs.refresh(updates);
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
    const host = openHost(connection, current => {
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
      host.openMedia = spec.openMedia ?? ((input, signal) => openMedia(spec, input, signal));
      host.deviceScreenshot = spec.deviceScreenshot ?? ((input, signal) => deviceScreenshot(spec, input, signal));
      host.mediaAllowed = spec.readAllowed;
      host.threadTabs = threadTabs(host, threads => {
        emit("delta", { environmentId, threads, removed: [], projects: host.projects });
        changed(host, threads);
      });
      host.canReact = !!capabilities.threadReactions && typeof host.client.threads.react === "function";
      if (browserProof && spec.personalHome) {
        let direct;
        host.bindLocalBrowser = () => {
          if (signal.aborted) return;
          const route = localBrowser;
          const match = route && route.personalHome === spec.personalHome && route.environmentId === environmentId &&
            route.url === url && host.personal && !host.person && route.authorized() && route.online();
          host.browserRouteId = match ? route.id : undefined;
          delete host.tabs;
          direct?.abort();
          if (match) {
            const scope = AbortSignal.any([signal, route.stop.signal]);
            host.tabs = browserTabs(host, native, emit, { routeId: route.id,
              browserSocket: route.browserSocket(host, scope), browserAllowed: () => localBrowser === route }, scope);
          } else if (!route && !staleBrowserRoute && capabilities.browserTabs && WS_METHODS.subscribeBrowserTabs) {
            direct = new AbortController();
            void serveTabs(host, { proof: browserProof }, native, emit, AbortSignal.any([signal, direct.signal]));
          }
          emit("localBrowser", { environmentId, browserRouteId: host.browserRouteId, stale: staleBrowserRoute || (!!route && !match) });
        };
        host.bindLocalBrowser();
      } else if (!browserProof && routeId && spec.browserSocket && spec.browserAllowed) {
        host.tabs = browserTabs(host, native, emit, spec);
      }
      observeModels(host, signal).catch(() => {});
      void (async () => {
        while (!signal.aborted) {
          // A silent initial subscription needs its own retry, even if RPCs still work.
          const attempt = new AbortController();
          const firstSnapshot = setTimeout(() => attempt.abort(), 75000);
          const synced = Promise.withResolvers();
          host.catalogSynced = synced.promise;
          const reset = () => {
            if (host.catalogSynced === synced.promise) host.catalogSynced = null;
            synced.resolve(false);
          };
          signal.addEventListener("abort", reset, { once: true });
          try { await observe(host, AbortSignal.any([signal, attempt.signal]), firstSnapshot, synced); } catch (error) {
            if (signal.aborted) return;
            if (isEnvironmentAuthorizationError(error) || [401, 403].includes(error?.status)) {
              host.denied = true;
              host.threads.clear();
              host.projects = [];
              host.onReady?.(false);
              host.controller.abort();
              void host.close();
              emit("disconnected", { environmentId, denied: true, routeId });
              changed(host);
              return;
            }
          } finally {
            clearTimeout(firstSnapshot);
            signal.removeEventListener("abort", reset);
            reset();
          }
          if (signal.aborted) break;
          // Only the SDK connection observer can report a transport outage.
          await delay(3000, undefined, { signal }).catch(() => {});
        }
      })();
      host.onReady?.(true);
      host.onReady = null;
      changed(host, []);
    });
    host.threads = resuming ? existing.threads : new Map();
    host.routeId = routeId;
    host.browserOperator = spec.browserOperator;
    host.loopback = spec.loopback;
    host.onReady = spec.onReady;
    host.onSnapshot = spec.onSnapshot;
    host.projects = resuming ? existing.projects : [];
    host.projectModels = resuming ? existing.projectModels : null;
    hosts.set(environmentId, host);
    // Managed profiles have no local grant record. Keep their saved drafts
    // separate across people, even when they use the same host and thread.
    const account = spec.draftAccount ?? draftAccount(host);
    emit("registered", { environmentId, url, name, account, routeId, loopback: spec.loopback });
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
    const host = online(hosts, environmentId);
    const { client } = host;
    if (command.type === "project.create") return client.rpc("projects.mutate", command);
    if (command.type === "threads.moveWorkspace") {
      const { threadId, target } = command;
      return client.rpc("threads.moveWorkspace", { threadId, target });
    }
    if (command.type === WS_METHODS.threadHandoffOptions) return client.rpc(command.type, { threadId: command.threadId });
    if (command.type === WS_METHODS.threadHandoffStart) {
      const { threadId, environmentId, projectId } = command;
      return client.rpc(command.type, { threadId, environmentId, projectId });
    }
    if (!["thread.pin", "thread.unpin", "thread.settle", "thread.unsettle", "thread.snooze", "thread.unsnooze",
      "thread.metadata.update", "thread.mark-unread", "thread.archive", "thread.unarchive", "thread.delete"].includes(command.type)) {
      fail(400, "Invalid command.");
    }
    const result = await client.threads.dispatch(command);
    // Archived rows came from listArchived and never leave the active shell a second time.
    if (command.type === "thread.delete" && hosts.get(environmentId) === host &&
        host.threads.get(command.threadId)?.archivedAt) {
      host.threads.delete(command.threadId);
      const removed = [command.threadId];
      emit("delta", { environmentId, threads: [], removed, projects: host.projects });
      changed(host, [], removed);
    }
    return result;
  }
  return { hosts, register, park, suspend, detach, dispatch, setLocalBrowser };
}

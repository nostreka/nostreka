// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  PROVIDER_DISPLAY_NAMES, AuthOrchestrationOperateScope, isLiveSubagentShell, isProviderNativeSubagentThread, linkOriginIsFenced, managedCapabilityDenial,
  ORCHESTRATION_V2_WS_METHODS, sessionGrantsScope, threadDrivenBy, WS_METHODS,
} from "@seszat/contracts";
import { applyShellStreamItem, initialShellStreamState, isEnvironmentAuthorizationError } from "@seszat/sdk";
import { linkedRequests, pullRequest } from "./pull-requests.mjs";
import { browserTabs, serveTabs } from "./browser.mjs";
import { threadTabs } from "./thread-tabs.mjs";
import { hostDictation } from "../shared/dictation.mjs";
import { deviceScreenshot, openMedia } from "../shared/media.mjs";
import { threadNotices } from "./notices.mjs";
import { pageBack, pageReply } from "./view/integration.js";
import { bindThreadReads, readResource } from "./thread-read.mjs";
import { backgroundCommands } from "./background-commands.mjs";
import { answerText } from "./transcript.mjs";
import { connectHost, fail, granted, online } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value) || 0;
// Whether this computer transcribes for this person now: it is theirs, and they chose what it uses.
const dictates = ({ dictation, config }) => !!(dictation && config?.environment.capabilities.dictationChoice && config.settings.dictationEngine);
export const viewer = host => host.person?.subject === host.environmentOwnerSubject ? null : host.person?.subject;

// Outlives individual connections() pools so per-channel web workspaces and desktop
// reconnects can resume the shell from the last applied sequence.
const SHELL_CACHE_LIMIT = 8;
const shellCache = new Map();

function shellCacheKey(host) {
  return JSON.stringify([
    host.environmentId,
    host.url ?? null,
    host.routeId ?? null,
    host.person?.subject ?? null,
    host.environmentOwnerSubject ?? null,
    Boolean(host.personal),
    Boolean(host.omitIdleSubagents),
  ]);
}

function readShellCache(key) {
  const entry = shellCache.get(key);
  if (!entry) return null;
  shellCache.delete(key);
  shellCache.set(key, entry);
  return entry;
}

function writeShellCache(key, environmentId, state, archived, authoritative = false) {
  if (!state.snapshot) return;
  const existing = shellCache.get(key);
  if (!authoritative && existing && existing.state.sequence > state.sequence) return;
  shellCache.delete(key);
  shellCache.set(key, { environmentId, state, archived });
  while (shellCache.size > SHELL_CACHE_LIMIT) {
    shellCache.delete(shellCache.keys().next().value);
  }
}

function dropShellCache(environmentId) {
  for (const [key, entry] of shellCache) {
    if (entry.environmentId === environmentId) shellCache.delete(key);
  }
}

export function personalState(host, thread) {
  const person = viewer(host);
  return person ? thread.personalStates?.[person] : thread;
}

// Seszat packages/shared/src/orchestrationV2PendingBackgroundWork.ts is not in the SDK.
// Keep the old close guard when a host only reports the presence of a task.
const holdsCompletion = task => !task.kind || task.awaited === true ||
  task.kind === "subagent" || task.kind === "background_task";

export function threadStates(threads) {
  const children = new Map();
  for (const row of threads) {
    const parent = row.lineage?.parentThreadId;
    if (!parent || row.lineage.relationshipToParent !== "subagent" || row.deletedAt ||
        row.lineage.sideChat || row.lineage.workflowStep || !isLiveSubagentShell(row)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  const states = new Map();
  function resolve(row) {
    if (states.has(row.id)) return states.get(row.id);
    // A malformed lineage must not recurse indefinitely or conceal activity.
    states.set(row.id, "running");
    const tasks = row.pendingBackgroundTasks ?? [];
    const agents = children.get(row.id) ?? [];
    const childStates = agents.map(resolve);
    const active = row.activeRunId || row.activityRunStatus;
    // Some providers report only a count, or omit the child id on a task.
    const subagents = tasks.filter(task => task.kind === "subagent");
    const unseen = row.runningSubagentCount > agents.length || subagents.length > agents.length ||
      subagents.some(t => t.childThreadId && !agents.some(a => a.id === t.childThreadId));
    let state = "";
    if (row.pendingRuntimeRequest || tasks.some(t => t.needsUserAction) || childStates.includes("waiting")) {
      state = "waiting";
    } else if ((active && !row.blockedOnThreadWait) || childStates.includes("running") ||
        unseen || tasks.some(t => !t.kind)) {
      state = "running";
    } else if (active || childStates.includes("background") || tasks.some(holdsCompletion)) {
      state = "background";
    } else if (row.lineage?.relationshipToParent === "subagent" && !tasks.length && isLiveSubagentShell(row)) {
      // The engine's own "waiting" is a run that closes or an agent that waits for another. A question comes as a request.
      state = row.status === "waiting" ? "background" : "running";
    }
    states.set(row.id, state);
    return state;
  }
  for (const row of threads) resolve(row);
  return states;
}

// Do not forward the agent’s continuation prompt or any upload references to the page.
export function handoffStatus(handoff) {
  if (!handoff) return;
  const { state, environmentId, threadId, handoffId, label, lastError } = handoff;
  return { state, environmentId, threadId, handoffId, label, lastError };
}

export function summary(thread, host, workState) {
  const { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId,
    activeRunId, pendingRuntimeRequest, settledAt, archivedAt, latestVisibleMessage, runningSubagentCount } = thread;
  // The compact shell omits message bodies. A visit, title edit or settlement
  // also updates the thread, so updatedAt is not evidence of a new reply.
  const message = time(latestVisibleMessage?.updatedAt);
  const ended = time(thread.latestRunCompletedAt);
  const reply = Math.max(latestVisibleMessage?.role === "assistant" ? message : 0, ended);
  // A new run clears the end of the previous one, so it counts from its own request and start.
  const last = Math.max(message, reply, time(thread.latestUserAuthoredMessageAt),
    time(thread.latestRunRequestedAt), time(thread.latestRunStartedAt));
  const child = !thread.deletedAt && !thread.delegatedFrom && !thread.lineage?.sideChat &&
    !thread.lineage?.workflowStep && thread.lineage?.relationshipToParent === "subagent";
  const personal = personalState(host, thread);
  const tasks = thread.pendingBackgroundTasks ?? [];
  const personalWork = tasks.length && (!workState || workState === "background") &&
    !viewer(host) && !thread.ownerSubject && !thread.sharedWith?.length;
  const approval = pendingRuntimeRequest && pendingRuntimeRequest.kind !== "user_input";
  const woke = approval || thread.pendingGuestMessageCount ||
    tasks.some(task => task.needsUserAction && time(task.needsUserActionAt) > time(personal?.snoozedAt)) ||
    time(pendingRuntimeRequest?.createdAt) > time(personal?.snoozedAt) ||
    (thread.status === "failed" && time(thread.latestRunCompletedAt) > time(personal?.snoozedAt));
  return { id, title, createdBy, updatedAt, createdAt, projectId, worktreePath, latestRunId, activeRunId,
    scheduledInBackground: thread.background === true,
    backgroundReturnId: thread.backgroundReturnId,
    workspaceRoot: thread.workspaceRoot, branch: thread.branch,
    pullRequests: !viewer(host) && !thread.ownerSubject && !thread.applicationAgent
      ? linkedRequests(thread, host.threads.get(id)?.pullRequests) : undefined,
    recipient: !threadDrivenBy(thread, viewer(host)),
    readOnly: (projectId != null && thread.workspaceRoot == null) ||
      !!(thread.handoff && thread.handoff.state !== "failed"),
    handoff: handoffStatus(thread.handoff), arrived: !!thread.linkOrigin && id.startsWith("thread:import:"),
    handoffBlocked: !!thread.handoffBlocked,
    subagentsWorking: !!runningSubagentCount || tasks.some(t => t.kind === "subagent"),
    fenced: !!thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin),
    pinned: !!personal?.pinnedAt, snoozedUntil: woke ? null : personal?.snoozedUntil,
    regenerating: !!thread.titleRegeneration,
    canMarkUnread: !!thread.latestRunCompletedAt && !["cancelled", "interrupted"].includes(thread.status),
    canSnooze: !approval && !thread.pendingGuestMessageCount && !["queued", "preparing", "starting"].includes(thread.status),
    ...(child && { parentId: thread.lineage.parentThreadId, providerNative: isProviderNativeSubagentThread(thread),
      live: isLiveSubagentShell(thread),
      // The summary names only one request. Others can wait behind it, so only reading the subagent tells what it asks.
      ...(pendingRuntimeRequest && { waits: pendingRuntimeRequest.id + ":" + time(updatedAt) }),
      status: thread.activityRunStatus || thread.latestRunStatus || thread.status }),
    runningSubagentCount, unread: reply > time(personal?.lastVisitedAt),
    ...(thread.status === "failed" && ended > time(personal?.lastVisitedAt) &&
      { outcome: thread.lastErrorClass === "usage_limit" ? "limit" : "failed" }),
    pendingRuntimeRequest: !!pendingRuntimeRequest,
    workState,
    ...(tasks.length && { holdsCompletion: tasks.some(holdsCompletion), hasPendingAgents: tasks.some(t => t.kind === "subagent") }),
    backgroundCommands: threadDrivenBy(thread, viewer(host)) && !thread.applicationAgent
      ? backgroundCommands(thread) : undefined,
    pendingBackgroundTasks: tasks.length ? [true] : [],
    ...(workState === "background" && { lastRunEnded: time(thread.latestRunCompletedAt) }),
    ...(personalWork && { backgroundDescription: tasks.find(t => t.kind !== "command" && t.description &&
      (!workState || holdsCompletion(t)))?.description }),
    nested: !!(thread.delegatedFrom || thread.lineage?.relationshipToParent === "subagent" ||
      thread.lineage?.sideChat || thread.lineage?.workflowStep),
    lastMessageId: latestVisibleMessage?.id, lastRole: latestVisibleMessage?.role,
    lastMessageAt: last ? new Date(last).toISOString() : createdAt,
    preview: answerText(latestVisibleMessage?.id, latestVisibleMessage?.text)?.replace(/\[[^\]\n]+\]\(t3-context:\/\/[^)]+\)/g, "")
      .replace(/\s+/gu, " ").trim().slice(0, 200),
    ...(pageReply(latestVisibleMessage?.text) === pageBack && { handedBack: true }), settledAt, archivedAt };
}

function projects(rows = []) {
  return rows.map(({ id, title, workspaceRoot, archivedAt }) => ({ id, title, workspaceRoot, archivedAt }));
}

// An expired session is no refusal. The same person can come back.
export const refused = host => !!host.denied && !(Date.parse(host.person?.expiresAt) <= Date.now());

export function draftAccount({ environmentId, url, person }) {
  return person && createHash("sha256").update(JSON.stringify([environmentId, url, person.subject])).digest("base64url");
}

export function connections({ emit, native, changed, saved, openHost = connectHost }) {
  const hosts = new Map();
  // Copies from before the last restart, until their computer answers.
  const restored = new Map();

  function forget(environmentId) {
    dropShellCache(environmentId);
    restored.delete(environmentId);
    saved?.forget(environmentId);
  }
  function keep(host, state, archived) {
    if (saved?.keeps(host)) saved.saveThreads(host, state, archived);
  }
  // Even an unchanged list was confirmed until now.
  function keepLast(host, current) {
    const copy = current && saved && shellCache.get(shellCacheKey(host));
    if (copy) keep(host, copy.state, copy.archived);
    saved?.flush(host.environmentId);
  }
  // The computer confirms or replaces these rows when it connects.
  function showRestored(host) {
    const copy = restored.get(host.environmentId);
    if (!copy || host.threads.size || copy.key !== shellCacheKey({ ...host, environmentOwnerSubject: copy.host.environmentOwnerSubject })) return;
    host.environmentOwnerSubject ??= copy.host.environmentOwnerSubject;
    const { threads, projects: folders } = copy.state.snapshot;
    const states = threadStates(threads);
    for (const row of [...copy.archived, ...threads]) host.threads.set(row.id, summary(row, host, states.get(row.id)));
    host.projects = projects(folders);
    emit("saved", { environmentId: host.environmentId, routeId: host.routeId, threads: [...host.threads.values()], projects: host.projects });
  }
  function restore({ host: spec, state, archived }) {
    const { environmentId, routeId, name, ownName, url, account } = spec;
    if (!granted(spec)) return forget(environmentId);
    const key = shellCacheKey(spec);
    writeShellCache(key, environmentId, state, archived, true);
    restored.set(environmentId, { host: spec, key, state, archived });
    // Any other computer registers by itself from the browser's own list.
    if (!routeId || hosts.has(environmentId)) return;
    const host = { ...spec, auth: {}, ready: false, denied: false, generation: null, restored: true, suspended: true,
      threads: new Map(), projects: [], close() {} };
    hosts.set(environmentId, host);
    emit("registered", { environmentId, url, name, ownName, account, routeId, operator: spec.browserOperator });
    showRestored(host);
  }
  function forgetRestored(routes) {
    for (const host of hosts.values()) if (host.restored && !routes.has(host.routeId)) detach(host.environmentId);
  }

  // What Fleet calls the computers, by route. Empty while Fleet is locked. Every other computer has its own name.
  let names = new Map();
  const computerName = (routeId, own) => names.get(routeId) ?? own;
  function rename(host) {
    const name = computerName(host.routeId ?? host.browserRouteId, host.ownName);
    if (host.name === name) return;
    host.name = name;
    emit("renamed", { environmentId: host.environmentId, routeId: host.routeId, name });
    changed(host, []);
  }
  function setNames(next = {}) {
    names = new Map(Object.entries(next));
    for (const host of hosts.values()) rename(host);
  }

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
      const settings = event.type === "snapshot" || event.type.startsWith("settings");
      const [config, session] = await Promise.all([host.client.getConfig(),
        settings && host.client.getSessionState().catch(() => null)]);
      if (signal.aborted) return;
      if (settings) host.operate = !!session && sessionGrantsScope(session, AuthOrchestrationOperateScope);
      host.config = config;
      if (host.dictates !== dictates(host)) {
        host.dictates = dictates(host);
        // Other pages learn it from the web navigation.
        if (!native) emit("delta", { environmentId: host.environmentId, threads: [], removed: [], projects: host.projects });
      }
      changed(host, []);
      // Settings mark Providers while an agent the person turned on cannot start without them.
      const signIn = config.providers.filter(p => p.enabled && p.installed && !p.applicationOnly && p.auth.status === "unauthenticated")
        .map(p => p.displayName && p.displayName !== p.instanceId ? p.displayName : PROVIDER_DISPLAY_NAMES[p.driver] ?? p.instanceId);
      if (native && (event.type === "snapshot" || String(signIn) !== String(host.signIn))) {
        host.signIn = signIn;
        emit("providerSignIn", { environmentId: host.environmentId, routeId: host.routeId, providers: signIn });
      }
      if (settings) {
        const { capabilities } = config.environment;
        host.threadMenu = {
          operate: host.operate,
          move: !viewer(host) && !!capabilities.threadWorkspaceMoves,
          handoff: !viewer(host) && !managedCapabilityDenial(config.managedPolicy, "linkedEnvironments"),
          presets: config.settings.snoozePresets,
        };
        if (native) emit("threadMenu", { environmentId: host.environmentId, routeId: host.routeId, options: host.threadMenu });
        else emit("delta", { environmentId: host.environmentId, threads: [], removed: [], projects: host.projects });
      }
    }
  }

  async function observe(host, signal, firstSnapshot, synced) {
    const { client, environmentId } = host;
    host.refreshPullRequests = async (id, cancel, manual) => {
      const row = host.threads.get(id);
      let failed = false;
      const results = await Promise.all(row.pullRequests.map(async link => {
        if (!manual && link.state === "merged") return;
        const { host, repository, number } = link;
        try {
          // Without allowStale: false the engine repeats the last answer it holds, however old.
          const value = await client.rpc(WS_METHODS.pullRequestsSummary, {
            projectId: row.projectId ?? "seszat:host-pull-requests", host, repository, number, allowStale: false,
          }, cancel);
          return pullRequest(link, { ...value, observedAt: value.observedAt ?? Date.now() });
        } catch { failed = true; }
      }));
      const current = host.threads.get(id);
      if (signal.aborted || cancel.aborted || !current?.pullRequests) return false;
      current.pullRequests = current.pullRequests.map(link => {
        const result = results.find(item => item?.url === link.url);
        return result?.readAt >= link.readAt ? result : link;
      });
      emit("delta", { environmentId, threads: [current], removed: [], projects: host.projects });
      changed(host, [current]);
      return !failed;
    };
    const trim = host.omitIdleSubagents ? { omitIdleSubagents: true } : {};
    // A long history takes seconds to list. Show what is current first, without threads closed long ago.
    async function showCurrent(signal) {
      const archive = native ? { threads: [] } : client.threads.listArchived();
      const shell = (async () => {
        for await (const item of client.subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, { ...trim, omitOlderSettled: true }, { signal })) {
          if (item.kind === "snapshot") return item.snapshot;
        }
      })();
      const [snapshot, { threads: archived }] = await Promise.all([shell, archive]);
      if (signal.aborted || !snapshot?.threads.length) return;
      const states = threadStates(snapshot.threads);
      host.threads = new Map([...archived, ...snapshot.threads].map(row => [row.id, summary(row, host, states.get(row.id))]));
      host.projects = projects(snapshot.projects);
      host.threadTabs.refresh([]);
      host.notices.refresh(snapshot.threads, []);
      emit("snapshot", { environmentId, threads: [...host.threads.values()], projects: host.projects, partial: true,
        standingBrowserTabs: host.config.environment.capabilities.standingBrowserTabs === true });
      changed(host);
    }
    const key = shellCacheKey(host);
    let previous;
    let cached = readShellCache(key);
    // The host always sends another person the whole list.
    if (!cached && !host.threads.size && !viewer(host) && host.config.environment.capabilities.shellOlderSettled === true) {
      const reading = new AbortController();
      await showCurrent(AbortSignal.any([signal, reading.signal])).catch(() => {});
      reading.abort();
      if (signal.aborted) return;
    }
    resubscribe: while (!signal.aborted) {
      let state = cached ? { snapshot: cached.state.snapshot, sequence: cached.state.sequence, synchronized: false }
        : initialShellStreamState;
      let archived = cached?.archived ?? null;
      const resuming = !!state.snapshot;
      let confirmed = false;
      let archiveNeeded = archived === null;
      // The active shell omits idle subagent children when the server supports
      // thread families. Only the archive needs a separate request. Start both reads in parallel on a cold load.
      let archive = !resuming || archiveNeeded ? client.threads.listArchived() : null;
      archive?.catch(() => {});
      const input = resuming
        ? { afterSequence: state.sequence, requestCompletionMarker: true, ...trim }
        : { requestCompletionMarker: true, ...trim };
      for await (const item of client.subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, input, { signal })) {
        if (signal.aborted) return;
        if (item.kind === "thread.removed") {
          host.omittedThreads?.delete(item.threadId);
          host.missingThreads?.delete(item.threadId);
        }
        // These only change repositoryIdentity, which the catalog doesn't use.
        // Their sequence can be ahead of pending thread edits.
        if (item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots !== undefined) continue;
        if (item.kind === "snapshot-required") {
          shellCache.delete(key);
          cached = null;
          previous = undefined;
          if (!resuming) return;
          continue resubscribe;
        }
        const prevState = state;
        state = applyShellStreamItem(state, item);
        if (item.kind === "synchronized" && typeof item.throughSequence === "number" &&
            item.throughSequence > state.sequence && state.snapshot) {
          state = {
            ...state,
            sequence: item.throughSequence,
            snapshot: { ...state.snapshot, snapshotSequence: item.throughSequence },
          };
        }
        const authoritative = item.kind === "snapshot";
        const mayAffectArchive = authoritative || item.kind === "thread.removed" ||
          ((item.kind === "thread.updated" || item.kind === "thread.patched") && item.location !== "active");
        if (mayAffectArchive) archiveNeeded = true;
        if (authoritative || item.kind === "synchronized") confirmed = true;
        const current = state.snapshot;
        // Never publish cached rows or replay deltas before the server confirms the stream.
        if (!confirmed || !current) continue;
        if (previous && previous.threads === current.threads && previous.projects === current.projects) {
          if (state !== prevState) {
            writeShellCache(key, environmentId, state, archived, authoritative);
            keep(host, state, archived);
          }
          continue;
        }
        // A child can change its parent's indicator without changing the parent shell.
        const states = threadStates(current.threads);
        if (!previous) clearTimeout(firstSnapshot);
        if (previous?.projects !== current.projects) {
          host.projectModels = new Map(current.projects.map(p => [p.id, p.defaultModelSelection]));
        }
        if (!previous) {
          const prior = host.threads;
          const merged = new Map(current.threads.map(row => [row.id, summary(row, host, states.get(row.id))]));
          host.projects = projects(current.projects);
          // A cold desktop can show active rows immediately. A portal navigation
          // request or restored catalog needs a complete list including archives.
          const early = native && !prior.size && merged.size && archiveNeeded;
          if (early) {
            host.threads = merged;
            host.threadTabs.refresh([]);
            host.notices.refresh(current.threads, []);
            emit("snapshot", { environmentId, threads: [...merged.values()], projects: host.projects,
              standingBrowserTabs: host.config.environment.capabilities.standingBrowserTabs === true });
            changed(host);
          }
          if (archiveNeeded) {
            const { threads } = await (archive ?? client.threads.listArchived());
            if (signal.aborted) return;
            archived = threads.filter(row => !merged.has(row.id));
          } else {
            archived = archived.filter(row => !merged.has(row.id));
          }
          archive = null;
          archiveNeeded = false;
          const added = [];
          for (const row of archived) {
            if (merged.has(row.id)) continue;
            const entry = summary(row, host);
            merged.set(row.id, entry);
            added.push(entry);
          }
          writeShellCache(key, environmentId, state, archived, authoritative);
          restored.delete(environmentId);
          keep(host, state, archived);
          host.threads = merged;
          if (host.omittedThreads) {
            for (const id of merged.keys()) host.omittedThreads.delete(id);
            for (const [id, row] of host.omittedThreads) {
              if (!merged.has(row.parentId)) host.omittedThreads.delete(id);
            }
          }
          host.threadTabs.refresh(added);
          host.notices.refresh(current.threads, added);
          host.tabs?.refresh();
          if (!early) emit("snapshot", { environmentId, threads: [...merged.values()], projects: host.projects,
              standingBrowserTabs: host.config.environment.capabilities.standingBrowserTabs === true });
          else if (added.length) emit("delta", { environmentId, threads: added, removed: [], projects: host.projects });
          host.shellCurrent = true;
          synced.resolve(true);
          host.onSnapshot?.();
          host.onSnapshot = null;
          const gone = [];
          for (const [id, row] of prior) {
            if (host.threads.has(id)) continue;
            if (host.omitIdleSubagents && row.parentId && host.threads.has(row.parentId)) {
              host.omittedThreads?.set(id, row);
            } else {
              gone.push(id);
            }
          }
          changed(host, undefined, gone);
        } else {
          const rows = new Map(previous.threads.map(row => [row.id, row]));
          const activeIds = new Set();
          const updates = [];
          for (const row of current.threads) {
            activeIds.add(row.id);
            host.omittedThreads?.delete(row.id);
            host.missingThreads?.delete(row.id);
            const old = rows.get(row.id);
            rows.delete(row.id);
            if (row === old && host.threads.get(row.id)?.workState === states.get(row.id)) continue;
            const entry = summary(row, host, states.get(row.id));
            host.threads.set(row.id, entry);
            updates.push(entry);
          }
          const removed = [];
          const refreshArchive = rows.size > 0 || mayAffectArchive;
          if (refreshArchive) {
            // A removed active row may have moved into the archive, and a remote
            // archive edit/deletion or authoritative snapshot can also change it.
            const { threads: all } = await client.threads.listArchived();
            if (signal.aborted) return;
            const previousArchived = new Map((archived ?? []).map(row => [row.id, row]));
            archived = all.filter(row => !activeIds.has(row.id));
            const nextArchived = new Map(archived.map(row => [row.id, row]));
            for (const [id, thread] of nextArchived) {
              const movedFromActive = rows.delete(id);
              if (movedFromActive || !previousArchived.has(id) ||
                  (item.kind === "thread.removed" && id === item.threadId)) {
                const entry = summary(thread, host);
                host.threads.set(id, entry);
                updates.push(entry);
              }
            }
            for (const id of rows.keys()) {
              if (host.threads.delete(id)) removed.push(id);
            }
            for (const id of previousArchived.keys()) {
              if (!activeIds.has(id) && !nextArchived.has(id) && host.threads.delete(id)) {
                removed.push(id);
              }
            }
            if (host.omittedThreads && removed.length) {
              const removedSet = new Set(removed);
              for (const [id, row] of host.omittedThreads) {
                if (removedSet.has(id) || removedSet.has(row.parentId)) host.omittedThreads.delete(id);
              }
            }
          } else if (archived?.length && updates.length) {
            archived = archived.filter(row => !activeIds.has(row.id));
          }
          archiveNeeded = false;
          writeShellCache(key, environmentId, state, archived, authoritative);
          keep(host, state, archived);
          if (previous.projects !== current.projects) host.projects = projects(current.projects);
          if (updates.length || removed.length || previous.projects !== current.projects) {
            host.threadTabs.refresh(updates);
            host.notices.refresh(current.threads, updates);
            host.tabs?.refresh();
            emit("delta", { environmentId, threads: updates, removed, projects: host.projects });
            changed(host, updates, removed);
          }
        }
        previous = current;
      }
      return;
    }
  }

  function register(spec) {
    const { environmentId, url, auth, name, browserProof, routeId } = spec;
    const existing = hosts.get(environmentId);
    if (existing && (existing.person?.subject !== spec.person?.subject || (existing.restored && existing.routeId !== routeId))) detach(environmentId);
    else if (existing) {
      if (!existing.suspended && !existing.parked && existing.url === url && existing.auth.token === auth.token) return;
      if (!existing.parked) suspend(environmentId);
    }
    // With copies on disk the last known rows stay through any reconnection, so nothing disappears meanwhile.
    const resuming = !!((existing?.parked || saved) && existing && hosts.has(environmentId) && existing.routeId === routeId);
    const connection = spec.threadReadSocket ? { ...spec, webSocketConstructor: spec.threadReadSocket } : spec;
    const host = openHost(connection, current => {
      if (hosts.get(environmentId) !== current || current.parked) return;
      const { shellCurrent } = host;
      host.controller?.abort();
      host.limitRequest = null;
      host.pools = undefined;
      if (!current.ready) {
        host.projectModels = null;
        host.dictates = false;
        host.missingThreads?.clear();
        host.loadingThreads?.clear();
        if (current.denied) {
          forget(environmentId);
          current.threads.clear();
          host.omittedThreads?.clear();
          current.projects = [];
          host.onReady?.(false);
          host.onReady = null;
        }
        else keepLast(host, shellCurrent);
        emit("disconnected", { environmentId, denied: current.denied, lost: refused(current), routeId });
        changed(host);
        return;
      }
      const { signal } = host.controller = new AbortController();
      host.peerStatus = viewer(host) ? "owner" : spec.peerStatus;
      if (spec.threadReadSocket) bindThreadReads(host, (input, signal) => readResource(host.client, input, signal));
      else if (spec.readThreadResource) bindThreadReads(host, spec.readThreadResource, spec.readAllowed);
      const { capabilities } = host.config.environment;
      host.omitIdleSubagents = capabilities.shellThreadFamilies === true;
      host.omittedThreads ??= new Map();
      host.missingThreads = new Set();
      host.loadingThreads = new Map();
      host.readThread = id => host.threads.get(id) ?? host.omittedThreads.get(id);
      host.loadThread = async id => {
        if (!id) return;
        const existing = host.readThread(id);
        if (existing) return existing;
        if (!host.omitIdleSubagents || !host.ready || !granted(host) || host.missingThreads.has(id)) return;
        const pending = host.loadingThreads.get(id);
        if (pending) return pending;
        const generation = host.generation;
        const task = (async () => {
          try {
            const family = await host.client.threads.getFamily(id);
            if (!host.ready || !granted(host) || host.generation !== generation) return;
            for (const row of family?.threads ?? []) {
              if (row.deletedAt) {
                host.omittedThreads.delete(row.id);
                continue;
              }
              if (!host.threads.has(row.id) && !row.lineage?.sideChat && !row.lineage?.workflowStep &&
                  row.lineage?.relationshipToParent === "subagent" && row.lineage.parentThreadId) {
                host.omittedThreads.set(row.id, summary(row, host));
                host.missingThreads.delete(row.id);
              }
            }
            // The thread or its parent can be among those the first list left out.
            if (!host.shellCurrent && family?.threads.some(row => !row.deletedAt && !host.readThread(row.id))) await host.catalogSynced;
            const found = host.readThread(id);
            if (!found && host.shellCurrent) host.missingThreads.add(id);
            return found;
          } catch {
            return undefined;
          } finally {
            if (host.loadingThreads.get(id) === task) host.loadingThreads.delete(id);
          }
        })();
        host.loadingThreads.set(id, task);
        return task;
      };
      host.openMedia = spec.openMedia ?? ((input, signal) => openMedia(spec, input, signal));
      host.deviceScreenshot = spec.deviceScreenshot ?? ((input, signal) => deviceScreenshot(spec, input, signal));
      // A remote host says itself whether it takes dictation from this person.
      host.dictation = spec.fetch ? spec.dictation : viewer(host) ? undefined : hostDictation(spec, host.client);
      host.dictates = dictates(host);
      host.mediaAllowed = spec.readAllowed;
      const update = threads => {
        emit("delta", { environmentId, threads, removed: [], projects: host.projects });
        changed(host, threads);
      };
      host.threadTabs = threadTabs(host, update);
      host.notices = threadNotices(host, update);
      host.canReact = !!capabilities.threadReactions && typeof host.client.threads.react === "function";
      if (browserProof && spec.personalHome) {
        let direct;
        host.bindLocalBrowser = () => {
          if (signal.aborted) return;
          const route = localBrowser;
          const match = route && route.personalHome === spec.personalHome && route.environmentId === environmentId &&
            route.url === url && host.personal && !host.person && route.authorized() && route.online();
          host.browserRouteId = match ? route.id : undefined;
          host.peerStatus = match ? route.peerStatus : undefined;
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
          rename(host);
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
          const firstSnapshot = setTimeout(() => {
            // A resume that is never confirmed must not be retried from the same cursor.
            dropShellCache(environmentId);
            attempt.abort();
          }, 75000);
          const synced = Promise.withResolvers();
          host.catalogSynced = synced.promise;
          const reset = () => {
            if (host.catalogSynced === synced.promise) { host.catalogSynced = null; host.shellCurrent = false; }
            synced.resolve(false);
          };
          signal.addEventListener("abort", reset, { once: true });
          try { await observe(host, AbortSignal.any([signal, attempt.signal]), firstSnapshot, synced); } catch (error) {
            if (signal.aborted) return;
            if (isEnvironmentAuthorizationError(error) || [401, 403].includes(error?.status)) {
              forget(environmentId);
              host.denied = true;
              host.threads.clear();
              host.projects = [];
              host.onReady?.(false);
              host.controller.abort();
              void host.close();
              emit("disconnected", { environmentId, denied: true, lost: refused(host), routeId });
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
    host.ownName = name;
    host.name = computerName(routeId, name);
    host.browserOperator = spec.browserOperator;
    host.interrupted = spec.interrupted;
    host.loopback = spec.loopback;
    host.onReady = spec.onReady;
    host.onSnapshot = spec.onSnapshot;
    host.projects = resuming ? existing.projects : [];
    host.projectModels = resuming ? existing.projectModels : null;
    host.dictates = resuming && existing.dictates;
    hosts.set(environmentId, host);
    // Managed profiles have no local grant record. Keep their saved drafts
    // separate across people, even when they use the same host and thread.
    const account = host.account = spec.draftAccount ?? draftAccount(host);
    emit("registered", { environmentId, url, name: host.name, ownName: name, account, routeId, operator: host.browserOperator, loopback: spec.loopback });
    if (saved) showRestored(host);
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
    const { shellCurrent } = host;
    host.controller?.abort();
    void host.close();
    keepLast(host, shellCurrent);
    emit("disconnected", { environmentId, denied: false, routeId: host.routeId });
    changed(host);
  }

  function detach(environmentId, { keepCache = false } = {}) {
    const host = hosts.get(environmentId);
    if (!keepCache || host?.denied) forget(environmentId);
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
    if (!["thread.pin", "thread.unpin", "thread.settle", "thread.unsettle", "thread.snooze", "thread.unsnooze",
      "thread.metadata.update", "thread.mark-unread", "thread.archive", "thread.unarchive", "thread.delete"].includes(command.type)) {
      fail(400, "Invalid command.");
    }
    const result = await client.threads.dispatch(command);
    // Archived rows came from listArchived and never leave the active shell a second time.
    if (command.type === "thread.delete" && hosts.get(environmentId) === host &&
        host.threads.get(command.threadId)?.archivedAt) {
      host.threads.delete(command.threadId);
      const cacheKey = shellCacheKey(host);
      const cached = shellCache.get(cacheKey);
      if (cached?.archived) {
        shellCache.set(cacheKey, { ...cached, archived: cached.archived.filter(row => row.id !== command.threadId) });
      }
      const removed = [command.threadId];
      emit("delta", { environmentId, threads: [], removed, projects: host.projects });
      changed(host, [], removed);
    }
    return result;
  }
  return { hosts, computerName, setNames, restore, forgetRestored, register, park, suspend, detach, dispatch, setLocalBrowser };
}

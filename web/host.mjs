// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readLimits } from "../client/usage.mjs";
import { connections } from "../client/hosts.mjs";
import { readHostLoad } from "../client/inspection.mjs";
import { scheduledTasks } from "../client/scheduled-tasks.mjs";
import { deliveredFileMethods, spaceFileMethods } from "../client/home.mjs";
import { deleteThread } from "../client/thread-delete.mjs";
import { workspace } from "../client/workspace.mjs";
import { canonicalBase64 } from "../client/transcript.mjs";
import { busy, fail, granted, online } from "../shared/seszat.mjs";
import { openMedia } from "../shared/media.mjs";
import { changedParts } from "../shared/parts.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Attach to an existing personal service. No raw RPC endpoint, native browser
// proof or host credential is ever exposed by the web listener.
export async function attach(home, hostOnly, environmentId, ended, { ownerLibrary = false, ownerSession = false, manage = false } = {}) {
  const child = spawn(root + "nostreka-ai", ["session", "--attach",
    ...(hostOnly ? ["--host-only"] : []),
    ...(manage ? [manage === "settings" ? "--manage-settings" : "--manage"] : ownerLibrary ? ["--owner-library"] : ownerSession ? ["--owner-session"] : []),
    home, root + "seszat", root], { stdio: ["pipe", "pipe", "ignore"] });
  const result = Promise.withResolvers();
  let payload = Buffer.alloc(0);
  let attached = false;
  const timer = setTimeout(() => result.reject(), 35_000);
  child.stdin.on("error", () => {});
  child.on("error", () => result.reject());
  child.stdout.on("end", () => attached ? ended() : result.reject());
  child.stdout.on("data", bytes => {
    payload = Buffer.concat([payload, bytes]);
    if (payload.length < 4) return;
    const length = payload.readUInt32LE(0);
    if (length > 65536) return result.reject();
    if (payload.length < length + 4) return;
    try {
      const frame = JSON.parse(payload.subarray(4));
      if (frame.environmentId !== environmentId || !frame.access || frame.browserProof) throw new Error();
      attached = true;
      result.resolve({ frame, manageSettings: manage === "settings", close: () => child.stdin.end() });
    } catch { result.reject(); }
  });
  try {
    return await result.promise;
  } catch {
    child.stdin.end();
    throw new Error("Cannot attach. Run serve first and use the same home and --host-only setting.");
  } finally { clearTimeout(timer); }
}

export function upload({ name, mime, base64, path, stream, size, reuse }) {
  if (path !== undefined || typeof name !== "string" || !name || name.length > 255 || /[\\/\p{Cc}]/u.test(name) ||
      typeof mime !== "string" || mime.length > 255 || /[\p{Cc}]/u.test(mime)) fail(400, "Invalid file upload.");
  const selection = reuse ? { reuse: { itemId: reuse.itemId, revisionId: reuse.revisionId } } : {};
  if (stream instanceof ReadableStream) return { name, mime, size, stream, ...selection };
  if (typeof base64 !== "string" || Buffer.byteLength(base64, "base64") > 50 * 1024 * 1024 ||
      !canonicalBase64(base64)) fail(400, "Invalid file upload.");
  return { name, mime, base64, ...selection };
}

function changes(before, next) {
  const patch = {};
  for (const key of Object.keys(before)) {
    if (before[key] !== undefined && next[key] === undefined) (patch.remove ??= []).push(key);
  }
  for (const [key, value] of Object.entries(next)) {
    const old = before[key];
    if (value === undefined || isDeepStrictEqual(old, value)) continue;
    if (key === "text" && typeof old === "string" && typeof value === "string" && value.startsWith(old)) {
      patch.append = value.slice(old.length);
    } else (patch.set ??= {})[key] = value;
  }
  return patch;
}

function viewDelta(base, { messages, ...state }) {
  const { messages: previous, ...fields } = base.state;
  const delta = { base: base.version, ...changes(fields, state) };
  // Only a structural edit needs an order. Indices refer to the delivered
  // page, so prepending history or removing a row never resends its neighbors.
  if (messages.length < previous.length || previous.some((row, i) => row.id !== messages[i].id)) {
    const positions = new Map(previous.map((row, i) => [row.id, i]));
    delta.order = messages.map(row => positions.get(row.id) ?? -1);
  }
  messages.forEach((row, i) => {
    const prior = previous[delta.order?.[i] ?? i];
    if (prior === row) return;
    const patch = prior ? changes(prior, row) : { set: row };
    if (patch.set || patch.append || patch.remove) (delta.rows ??= []).push([i, patch]);
  });
  return delta;
}

function menuOptions(host, row) {
  if (!host?.ready || !granted(host) || !host.threadMenu?.operate || !row || row.nested || row.readOnly) return;
  const idle = !busy(row) && !row.runningSubagentCount;
  const stop = !!row.pendingBackgroundTasks?.length && !row.activeRunId && !row.pendingRuntimeRequest &&
    row.holdsCompletion === false && !row.runningSubagentCount && !row.workState;
  return { edit: !row.recipient, idle, stop, snoozedUntil: row.snoozedUntil, canSnooze: row.canSnooze,
    mark: idle && (row.unread ? !!host.config?.environment.capabilities.threadVisitedTracking : row.canMarkUnread),
    handoff: host.threadMenu.handoff && !row.fenced, agents: row.subagentsWorking, blocked: row.handoffBlocked };
}

// Build the command from the current view and shell. Never forward a client-supplied command or thread ID.
export function threadMenuCommand(host, state, params) {
  const { threadId } = state;
  const row = host?.threads.get(threadId);
  const menu = menuOptions(host, row);
  if (!menu || state.mode !== "thread" || state.parentThreadId || state.readOnly || state.recordKind ||
      state.loading || state.error || state.environmentId !== host.environmentId) fail(409, "This thread changed.");
  const command = (type, fields) => ({ type, commandId: randomUUID(), threadId, ...fields });
  const { action } = params;
  if (row.archivedAt) {
    if (menu.edit && action === "unarchive") return command("thread.unarchive");
    if (menu.edit && action === "delete") return command("thread.delete");
    fail(409, "This thread is archived.");
  }
  const sleeping = Date.parse(row.snoozedUntil?.toJSON?.() ?? row.snoozedUntil) > Date.now();
  if (action === "pin" && !row.pinned) return command("thread.pin");
  if (action === "unpin" && row.pinned) return command("thread.unpin");
  if (action === "wake" && sleeping) return command("thread.unsnooze", { reason: "user" });
  if (action === "snooze" && !sleeping && menu.canSnooze && typeof params.until === "string" && Date.parse(params.until) > Date.now())
    return command("thread.snooze", { snoozedUntil: new Date(params.until).toISOString() });
  if (menu.mark && row.unread && action === "read" && state.reading?.at)
    return command("thread.visit", { visitedAt: state.reading.at });
  if (menu.mark && !row.unread && action === "unread") return command("thread.mark-unread");
  if (menu.edit) {
    if (action === "rename" && typeof params.title === "string" && params.title.trim())
      return command("thread.metadata.update", { title: params.title.trim() });
    if (action === "unsettle" && row.settledAt) return command("thread.unsettle", { reason: "user" });
    if (!row.settledAt && !state.running) {
      if (action === "settle" && menu.idle) return command("thread.settle", { onlyIfIdle: true });
      if (action === "settleAndStop" && menu.stop) return command("thread.settle");
    }
    if (action === "archive" && menu.idle && !state.running) return command("thread.archive");
    if (action === "delete" && menu.idle && !state.running) return command("thread.delete");
  }
  fail(409, "This thread changed.");
}

export function threadNavigation(hosts, primary, catalog, hasHome) {
  const threads = [], environments = [];
  const home = !!catalog && !hosts.get(primary)?.denied;
  const history = home ? catalog.history ?? [] : [];
  const spaces = home ? catalog.spaces : [];
  const byId = new Map(spaces.map(space => [space.id, space]));
  function activity(row, space) {
    if (!row) return {};
    if (row.scheduledInBackground) return { scheduledInBackground: true };
    const stoppable = busy(row) || !!row.runningSubagentCount;
    const state = row.workState ?? (row.pendingRuntimeRequest ? "waiting" : stoppable ? "running" : "");
    return { prAttention: row.pullRequests?.some(pr => pr.attention), waiting: state === "waiting", running: state === "running", stoppable,
      outcome: !state || state === "background" ? row.outcome : undefined,
      ...(state === "background" && { background: true, lastRunEnded: row.lastRunEnded,
        backgroundDescription: space?.open ? row.backgroundDescription : undefined }) };
  }
  function add(row) {
    const space = byId.get(row.spaceId);
    if (home && !space) return;
    if (space?.visibleToOthers === false && row.notices) {
      // The owner's list names everything. Its notices also feed system notifications, which say only that something waits.
      row.page = row.notices.find(notice => notice.page)?.page;
      row.notices = row.notices.map(({ page, ...notice }) => ({ ...notice, title: "Nostreka", body: notice.plain }));
    }
    threads.push(row);
  }
  for (const host of hosts.values()) {
    if (host.denied) continue;
    const { name, environmentId, ready } = host;
    const projects = host.projects.filter(p => !p.archivedAt).map(({ id, title }) => ({ id, title }));
    environments.push({ name, environmentId, ready, projects,
      threadMenu: { presets: host.threadMenu?.operate ? host.threadMenu.presets : undefined },
      ...(host.peerStatus && { peerStatus: host.peerStatus }),
      ...(host.dictates && { dictation: true }) });
    if (hasHome && !home) continue;
    const linked = new Set(history.filter(row => row.live?.environmentId === environmentId).map(row => row.live.threadId));
    if (catalog?.contact?.environmentId === environmentId) linked.add(catalog.contact.threadId);
    const omittedByParent = new Map();
    for (const child of host.omittedThreads?.values() ?? []) {
      if (!child.parentId) continue;
      if (!omittedByParent.has(child.parentId)) omittedByParent.set(child.parentId, []);
      omittedByParent.get(child.parentId).push({ threadId: child.id, title: child.title || "Subagent" });
    }
    for (const row of host.threads.values()) {
      if (row.nested || linked.has(row.id)) continue;
      const key = JSON.stringify([environmentId, row.id]);
      const spaceId = catalog?.threadSpaces[key];
      const liveAgents = row.tabs?.filter(tab => tab.kind === "agent").map(tab => ({ threadId: tab.childId, title: tab.title })) ?? [];
      const extraAgents = omittedByParent.get(row.id);
      const agents = extraAgents?.length
        ? [...liveAgents, ...extraAgents.filter(extra => !liveAgents.some(live => live.threadId === extra.threadId))]
        : liveAgents.length ? liveAgents : undefined;
      add({ environmentId, threadId: row.id, spaceId, ...(catalog?.threadProjects?.[key] && { projectId: catalog.threadProjects[key] }), hiddenHelper: catalog?.hiddenHelpers?.[key], title: row.title, date: row.lastMessageAt,
        agents, menu: menuOptions(host, row),
        ...activity(row, byId.get(spaceId)),
        ...(row.handoff && { handoff: { ...row.handoff, lastError: undefined } }), ...(row.arrived && { arrived: true }),
        unread: row.unread, notices: row.notices, archived: !!row.archivedAt,
        ...(row.pinned && { pinned: true }), ...(row.settledAt && { settled: true }) });
    }
  }
  for (const row of history) {
    if (!["chatgpt", "backup"].includes(row.ref.source) || row.isDocument) continue;
    const environmentId = row.live?.environmentId ?? primary;
    const host = hosts.get(environmentId);
    if (!host || host.denied) continue;
    const live = host.threads.get(row.live?.threadId);
    add({ environmentId, originRef: row.ref, liveThreadId: live?.id, title: row.title, date: live?.lastMessageAt ?? row.createdAt,
      ...activity(live, byId.get(row.spaceId)),
      unread: live?.unread, notices: live?.notices, spaceId: row.spaceId, ...(row.projectId && { projectId: row.projectId }), archived: true });
  }
  return { environments, threads, spaces, home, homeId: home ? primary : undefined, defaultEnvironmentId: primary };
}

export function connect({ hosts, tet, storageHosts, standaloneLibrary, remote = false }, authorized, disconnected) {
  const homeOnly = !!tet?.homeEnvironmentId && hosts?.length === 0;
  if (!Array.isArray(hosts) || (!homeOnly && !hosts.length) || new Set(hosts.map(h => h.environmentId)).size !== hosts.length ||
      (tet && !homeOnly && !hosts.some(host => host.environmentId === tet.homeEnvironmentId))) {
    throw new Error("Assign unique hosts and include Tet's home.");
  }
  const views = new Map();
  // The first list can leave out threads closed long ago. The shell has them all.
  const firstList = Promise.withResolvers();
  const firstShell = Promise.withResolvers();
  let whole = false;
  const primary = tet?.homeEnvironmentId ?? hosts[0].environmentId;
  let catalog;
  let revision = randomUUID();
  let cachedNavigation;
  const pool = connections({ emit, changed: (...args) => app.changed(...args) });
  const app = workspace({
    emit,
    hosts: pool.hosts,
    pickedFile: upload,
    standaloneLibrary,
    localOwner: host => Boolean(host && (host.environmentId === standaloneLibrary?.environmentId ||
      (tet?.socket && host.environmentId === tet.homeEnvironmentId))),
  });
  try {
    for (const { environmentId, name, url, auth, person, local, readThreadResource } of hosts) {
      pool.register({ environmentId, name, url, auth, person, personal: !person, local, readThreadResource,
        openMedia: (input, signal) => openMedia({ url, auth, local }, input, signal, remote) });
    }
    if (tet) app.setHome(tet);
    if (storageHosts) {
      for (const [hostId, handle] of storageHosts instanceof Map ? storageHosts : Object.entries(storageHosts)) {
        app.setStorageHost(hostId, handle);
      }
    }
  } catch {
    closeAll();
    throw new Error("Check the web host assignments and Tet connection.");
  }

  function close(v) {
    views.delete(v.id);
    app.close(v.id);
    v.wake?.();
  }
  function emit(type, data) {
    if (type === "view") {
      const v = views.get(data.id);
      if (!v) return;
      if (data.update.type === "clear") return close(v);
      setState(v, data.update.state);
      v.wake?.();
      return;
    }
    switch (type) {
      case "disconnected":
        if (disconnected) return disconnected();
        break;
      case "snapshot":
        firstList.resolve(true);
        if (!data.partial) {
          whole = true;
          firstShell.resolve(true);
        }
        void resolveTaskSubagents(); break;
      case "delta": break;
      case "catalog": catalog = data.catalog; void resolveTaskSubagents(); break;
      case "homeOffline": catalog = null; break;
      default: return;
    }
    publishNavigation();
  }
  function publishNavigation() {
    if (!cachedNavigation) return;
    const next = buildNavigation();
    if (isDeepStrictEqual(cachedNavigation, next)) return;
    cachedNavigation = next;
    revision = randomUUID();
    for (const v of views.values()) v.wake?.();
  }
  async function resolveTaskSubagents() {
    const ids = [...new Set((catalog?.taskLinks ?? []).flatMap(task => task.threadIds ?? []))];
    if (!ids.length) return;
    const missing = ids.filter(id => ![...pool.hosts.values()].some(h => h.readThread?.(id) ?? h.threads.has(id)));
    if (!missing.length) return;
    const trimmed = [...pool.hosts.values()].filter(h => h.ready && !h.denied && h.omitIdleSubagents && typeof h.loadThread === "function");
    if (!trimmed.length) return;
    let found = false;
    await Promise.all(trimmed.map(async host => {
      for (const id of missing) {
        if (host.readThread?.(id) || host.missingThreads?.has(id)) continue;
        if (await host.loadThread(id).catch(() => null)) found = true;
      }
    }));
    if (found) publishNavigation();
  }
  function navigation() {
    return cachedNavigation ??= buildNavigation();
  }
  function buildNavigation() {
    const contact = catalog?.contact;
    const thread = contact && pool.hosts.get(contact.environmentId)?.threads.get(contact.threadId);
    const waiting = thread?.workState == null ? thread?.pendingRuntimeRequest : thread.workState === "waiting";
    const inbox = { contact, unread: catalog?.unread ?? 0, notices: catalog?.notices, waitingJobs: catalog?.waitingJobs,
      integrationActions: catalog?.integrationActions?.filter(a => a.origin),
      integrationSignIns: catalog?.integrationSignIns, fileDeliveryVersion: catalog?.fileDeliveryVersion, fileSearchVersion: catalog?.fileSearchVersion, projectsVersion: catalog?.projectsVersion, lookupOff: catalog?.lookupOff,
      taskLinks: catalog?.taskLinks, decisions: catalog?.decisions, decisionsPartial: catalog?.decisionsPartial,
      contactWaiting: waiting ?? catalog?.contactWaiting, contactPresence: catalog?.contactPresence };
    if (homeOnly) return { environments: [], threads: [], home: !!catalog, homeId: catalog?.homeEnvironmentId, ...inbox,
      spaces: catalog?.spaces, handoffs: catalog?.handoffs, continuationsFollow: catalog?.continuationsFollow, assignments: catalog?.assignments, hiddenHelpers: catalog?.hiddenHelpers,
      history: catalog?.history, files: catalog?.files, feeds: catalog?.feeds };
    return { ...threadNavigation(pool.hosts, primary, catalog, !!tet), ...inbox };
  }
  function check(v) {
    if (!authorized(v.client)) {
      close(v);
      fail(401, "Access ended.");
    }
    if (pool.hosts.get(v.state?.environmentId)?.denied) close(v);
    if (!views.has(v.id)) fail(410, "Reopen this thread.");
  }
  function setState(v, state) {
    if (v.pagesOnly) {
      const threadTabs = state.threadTabs?.filter(t => t.kind === "preview") ?? [];
      if (v.state && isDeepStrictEqual(v.state.threadTabs, threadTabs)) return;
      state = { environmentId: state.environmentId, threadId: state.threadId, threadTabs };
    }
    v.version++;
    // A one-shot focus can be followed by several states before the next poll.
    if (v.state?.threadId !== state.threadId || v.state?.environmentId !== state.environmentId) v.focus = null;
    if (state.focusId) v.focus = { id: state.focusId, version: v.version };
    v.state = state;
  }
  function snapshot(v, after, seen, delta, have) {
    check(v);
    const reply = { id: v.id, version: v.version, revision,
      navigation: seen === revision ? undefined : changedParts(navigation(), have) };
    if (after !== v.version) {
      const state = { ...v.state, focusId: v.focus?.id };
      if (!v.pagesOnly && delta && v.base && after === v.base.version) reply.delta = viewDelta(v.base, state);
      else reply.state = state;
      v.base = { version: v.version, state };
    }
    return reply;
  }
  async function open(client, { mode = "thread", environmentId, threadId, parentThreadId, spaceId = "personal", spaceProjectId, originRef,
    focusId, section, all, show, projectId, choice, runtimeMode, chatModes, autoTiers, seen, have, pagesOnly }, signal) {
    if (!authorized(client)) fail(401, "Access ended.");
    if (homeOnly && (threadId || parentThreadId || projectId || (environmentId && environmentId !== primary) ||
        (mode === "thread" && !["chatgpt", "backup"].includes(originRef?.source)) || (["spaces", "space"].includes(mode) && originRef) ||
        (mode === "tet" && originRef && originRef.source !== "tet"))) fail(403, "Access to this computer is unavailable.");
    if (mode !== "thread" || originRef) environmentId = primary;
    environmentId ??= primary;
    const host = pool.hosts.get(environmentId);
    if (!homeOnly && (!host || host.denied)) fail(403, "Access to this computer ended.");
    if (!host?.ready && (threadId || projectId)) fail(503, "This computer is offline.");
    if (mode === "thread" && threadId && host?.ready && !(host.readThread?.(threadId) ?? host.threads.has(threadId))) {
      await host.loadThread?.(threadId).catch(() => {});
    }
    if (!["thread", "tet", "spaces", "space"].includes(mode) ||
        (threadId && !(host.readThread?.(threadId) ?? host.threads.has(threadId))) ||
        (projectId && !host.projects.some(p => p.id === projectId && !p.archivedAt)) ||
        (originRef && !["tet", "chatgpt", "backup"].includes(originRef.source))) fail(404, "Thread unavailable.");
    if (mode === "thread" && threadId) {
      if (environmentId === catalog?.contact?.environmentId && threadId === catalog.contact.threadId) {
        mode = "tet";
        spaceId = "personal";
      }
      originRef = catalog?.history.find(row => row.live?.environmentId === environmentId &&
        row.live.threadId === threadId)?.ref;
    }
    if (mode !== "thread" && !catalog && !homeOnly) fail(503, "Tet is offline.");
    if (originRef?.source === "tet" && mode !== "tet") fail(400, "Open this conversation with Tet.");
    if (originRef && !catalog) fail(503, "History is offline.");
    if (views.size >= 64) fail(429, "Close an unused page first.");
    const id = randomUUID();
    if (pagesOnly && (mode !== "thread" || !threadId || originRef)) fail(403, "Job unavailable.");
    const v = { id, client, version: 0, touched: Date.now(), originRef, pagesOnly };
    views.set(id, v);
    try {
      const initial = await app.open({ id, environmentId, mode, threadId: mode === "thread" ? threadId : null,
        parentThreadId, spaceId, spaceProjectId, originRef, focusId, section, all, show, projectId, choice, runtimeMode, chatModes, autoTiers });
      // A panel update may precede the contact subscription during open.
      if (!v.state || (initial.contactOnly && !v.state.contactOnly)) setState(v, initial);
      // On a remote channel, a quick projection fits in the opening reply and saves a round trip.
      // Local web listeners return immediately and load over the normal long poll.
      if (remote && signal && v.state.loading && (homeOnly || (mode === "thread" && threadId && !originRef))) {
        await wait(v, signal, 250, () => !v.state.loading);
      }
      // A caller that left during open never receives the view ID to close it.
      signal?.throwIfAborted();
      const checkpoint = (v.state.mode === "thread" && !originRef) || catalog?.postCheckpoints === true;
      return { ...snapshot(v, undefined, seen, false, have), checkpoint };
    } catch (error) {
      close(v);
      throw error;
    }
  }
  function wait(v, signal, timeout, ready = () => true) {
    v.wake?.();
    if (signal.aborted || !views.has(v.id)) return;
    return new Promise(resolve => {
      const timer = setTimeout(finish, timeout);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        v.wake = null;
        resolve();
      }
      v.wake = () => { if (!views.has(v.id) || ready()) finish(); };
      signal.addEventListener("abort", finish, { once: true });
    });
  }
  // Only the encrypted, single-host channel calls this. Keep it out of request()
  // so the HTTP listener and conversation actions cannot select a host.
  async function hostLoad(client, signal) {
    if (tet || hosts.length !== 1 || !authorized(client)) fail(403, "Access to this computer is unavailable.");
    const host = pool.hosts.get(primary);
    if (!host?.ready || !granted(host)) return null;
    const access = AbortSignal.any([signal, host.controller.signal]);
    const sample = await readHostLoad(host.client, access);
    if (!authorized(client) || !granted(host)) fail(403, "Access to this computer ended.");
    return sample;
  }
  async function usageLimits(client, signal) {
    if (homeOnly || !authorized(client)) fail(403, "Access to this computer is unavailable.");
    const result = await readLimits(pool.hosts, signal);
    signal.throwIfAborted();
    if (!authorized(client)) fail(403, "Access to this computer ended.");
    return result;
  }
  async function tasks(client, { environmentId = primary, ...params }, signal) {
    if (homeOnly || !authorized(client)) fail(403, "Access to this computer is unavailable.");
    const result = await scheduledTasks(online(pool.hosts, environmentId), params, signal);
    if (!authorized(client)) fail(403, "Access to this computer ended.");
    return result;
  }
  async function request(client, action, data, signal, transfer) {
    const { id, seen, method, params = {} } = data;
    const v = views.get(id);
    if (action === "search" || action === "resolve") {
      if (!authorized(client)) fail(401, "Access ended.");
      if (id !== undefined) {
        if (!v || v.client.id !== client.id) fail(410, "Reopen this thread.");
        check(v);
      }
      const result = action === "resolve" ? await app.resolveConversation(data) :
        data.files ? await app.findMessageFiles(data, signal) : data.similar ? await app.similarThreads(data, signal) : await app.searchConversations(data, signal);
      signal.throwIfAborted();
      if (v) check(v);
      if (!authorized(client)) fail(401, "Access ended.");
      return result;
    }
    if (!v || v.client.id !== client.id) fail(410, "Reopen this thread.");
    check(v);
    v.touched = Date.now();
    if (action === "close") return close(v);
    if (action === "poll") {
      // Only the last reply can be acknowledged. A lost reply needs a fresh snapshot.
      const after = data.after === v.base?.version ? data.after : undefined;
      if (v.focus && after >= v.focus.version) v.focus = null;
      if (after === v.version && seen === revision && !signal.aborted) {
        await wait(v, signal, 20_000);
      }
      return snapshot(v, after, seen, data.delta === true, data.have);
    }
    if (action !== "call") fail(404, "Unknown request.");
    const { spaceId, threadId, mode, readOnly, environmentId } = v.state;
    const host = pool.hosts.get(environmentId);
    const call = (name, input) => app.call(id, name, input, transfer ?? { signal, operationId: data.operationId });
    if (homeOnly && mode === "spaces" && method === "addToChats") return call(method, params);
    if (!v.pagesOnly && method === "resolveIntegrationAction") return call(method, params);
    if (!v.pagesOnly && method === "usageLimits") return usageLimits(v.client, signal);
    if (!v.pagesOnly && method === "scheduledTasks") return tasks(v.client, params, signal);
    if (!v.pagesOnly && method === "peekThreads") return app.peekThreads(params, signal);
    if (mode === "space") {
      if (!spaceFileMethods.includes(method) && !["library", "previewSaved", "savedChunk", "fileSearch", "messageFiles", ...deliveredFileMethods, "spaceTasks", "spaceDocuments", "spaceTopics", "editSpaceTopics", "spaceDecisions", "documentDecisions", "projectTasks", "projectDocuments", "resolveTaskProposal", "resolveTask", "documentLinks", "citedSource", "taskBoard", "createTask", "changeTasks", "answerTask", "caretaker", "delivery", "frictionReports", "spaceStorageBindings", "spaceStorageStatus", "recreateSpaceFolder", "createProject", "editSpace"].includes(method))
        fail(403, "Unavailable in Space view.");
      const result = await call(method, params);
      check(v);
      return result;
    }
    if (v.pagesOnly && (!["threadMediaOpen", "threadMediaRead", "threadMediaSend", "threadMediaClose", "threadSessionClose", "threadSessionReopen", "threadTabOpened"].includes(method) ||
        (params.tab && params.tab.kind !== "preview")))
      fail(403, "Only job pages are available.");
    if (method === "prepareSend" || method === "sendOutcome") {
      if (homeOnly && (mode !== "tet" || params.method === "startWork" || (method === "sendOutcome" && params.kind !== "tet"))) {
        fail(403, "Access to this computer is unavailable.");
      }
      // The native host re-encodes messages with sorted keys, so the order of fields must not matter.
      const scope = pending => createHash("sha256").update(JSON.stringify([client.id, host?.person?.subject,
        tet?.owner, environmentId, mode, spaceId, v.originRef, pending], (_, value) =>
        value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort()) : value)).digest("hex");
      if (method === "prepareSend") {
        const pending = await call(method, params);
        check(v);
        return { ...pending, scope: scope(pending) };
      }
      const { scope: expected, ...pending } = params;
      if (expected !== scope(pending)) fail(403, "This send belongs to another session.");
      const result = await call(method, pending);
      check(v);
      return result;
    }
    if (homeOnly && (["project", "startWork", "steerWork", "stopWork"].includes(method) ||
        (mode !== "tet" && ["send", "askMemory", "respond"].includes(method)))) fail(403, "Access to this computer is unavailable.");
    switch (method) {
      case "feedback": {
        if (!host?.ready || readOnly || params.version !== v.version) fail(409, "Check the preview again.");
        const preview = await call(method, params);
        check(v);
        if (params.version !== v.version) fail(409, "Check the preview again.");
        return preview;
      }
      case "project": {
        const { projectId } = params;
        const row = host.threads.get(threadId);
        if (!host?.ready || mode !== "thread" || v.state.parentThreadId || readOnly || v.state.running ||
            (threadId && (!row || busy(row) || row.settledAt || row.archivedAt || row.worktreePath)) ||
            (projectId !== null && !host.projects.some(p => p.id === projectId && !p.archivedAt))) {
          fail(409, "Cannot change the folder in this thread.");
        }
        if (!threadId) return app.update({ id, projectId });
        const target = projectId ? { type: "project", projectId } : { type: "scratch" };
        return pool.dispatch({ environmentId, command: { type: "threads.moveWorkspace", threadId, target } }).then(() => null);
      }
      case "threadMenu": {
        if (homeOnly) fail(403, "Access to this computer is unavailable.");
        const command = threadMenuCommand(host, v.state, params);
        if (command.type === "thread.visit") return call("visit", { threadId, at: command.visitedAt });
        return pool.dispatch({ environmentId, command }).then(() => null);
      }
      case "deleteThread": {
        if (homeOnly) fail(403, "Access to this computer is unavailable.");
        threadMenuCommand(host, v.state, { action: "delete" });
        return deleteThread(pool, app, { environmentId, threadId, files: params.files, pending: params.pending });
      }
      // The person is done with this thread, or wants it back. The computer itself refuses while anything still runs.
      case "settleThread": {
        if (!host?.ready || mode !== "thread" || !threadId || v.state.parentThreadId || readOnly || !host.threads.has(threadId))
          fail(409, "This thread changed.");
        return pool.dispatch({ environmentId, command: { threadId, commandId: randomUUID(),
          ...(params.settled === false ? { type: "thread.unsettle", reason: "user" } : { type: "thread.settle", onlyIfIdle: true }) } }).then(() => null);
      }
      case "openFile": {
        const { ref } = params;
        const target = await call("reference", { ref });
        check(v);
        return app.file({ ref: target.ref, spaceId: target.spaceId }, transfer);
      }
      case "openSaved":
        return app.file({ item: { id: params.id, versionId: params.versionId }, spaceId }, transfer);
      // Only the conversation view's operations are reachable. A web upload
      // supplies bytes, never a native file-picker path or an executable.
      case "send": case "askMemory": {
        await call(method, params);
        const { threadId, environmentId } = v.state;
        return { threadId, environmentId };
      }
      case "threadMediaOpen": case "threadMediaRead": case "threadMediaSend": case "threadMediaClose":
      case "threadDeviceOpen": case "threadSessionClose": case "threadSessionReopen": case "threadTabOpened":
        return call(method, params);
      case "dictation": case "dictate":
        if (!v.state.dictation) fail(403, "Dictation is unavailable.");
        return call(method, params);
      case "readThreadResource":
        if (!host?.readThreadResource) fail(403, "File access unavailable.");
        return call(method, params);
      case "getGuidance": case "editGuidance": case "undoGuidance":
        if (!v.state.guidanceTargets?.some(target => target.unified) || params.sharing) fail(403, "Editing unavailable.");
        return call(method, params);
      case "listGitSources": case "attachGitSource": case "updateGitSourceScope":
      case "refreshGitSource": case "detachGitSource":
        if (!v.state.guidanceTargets?.some(target => target.unified) ||
            (params?.spaceId !== undefined && params.spaceId !== "personal")) {
          fail(403, "Git repository sources are unavailable.");
        }
        return call(method, params);
      case "threadFiles": case "handoffOptions": case "respond": case "reference": case "stop": case "cancelQueued": case "retryTet": case "focusMessage": case "forkThread":
      case "backgroundCommand": case "threadCommand": case "retryMessage": case "rewindMessage": case "limitRecovery": case "skills":
      case "visit": case "older": case "inspectThread": case "changePermissions": case "devLink": case "prepareLocation": case "retryLocation": case "editQueued": case "promoteQueued": case "resumeQueue": case "refreshPullRequests": case "retryFileDelivery": case "savedChunk": case "workDetail": case "previewFile": case "waitingRequests":
      case "checkProviders": case "chooseModel": case "choosePermissions": case "curateModels": case "react": case "fileSearch": case "messageFiles": case "fileHistory": case "separateFile": case "mergeFiles": case "chooseFileVersion": case "restoreFileVersion": case "undoFileCorrection":
      case "search": case "library": case "startWork":
      case "resolveGuidanceProposal": case "resolveTask": case "citedSource": case "conversationLookup":
      case "spaceStorageBindings": case "spaceStorageStatus": case "setSpaceStorage": case "recreateSpaceFolder":
      case "integrations":
      case "searchSettings": case "memoryPages": case "contactMemory": case "reminders": case "watches": case "changeReminder": case "collection": case "quietHours": case "backgroundSettings": case "autonomySettings": case "tetModel":
      case "spaceFilesList": case "spaceFilesStat": case "spaceFilesRead":
      case "spaceFilesWrite": case "spaceFilesMkdir": case "spaceFilesMove": case "spaceFilesRemove":
      case "spaceFilesTrash": case "spaceFilesDeletePreview": case "spaceFilesDeletePermanently":
      case "spaceFilesDeletionStatus": case "spaceFilesDeletedTexts":
      case "spaceFilesLinks": case "spaceFilesCreateLink": case "spaceFilesWithdrawLink":
      case "spaceFilesUploadStart": case "spaceFilesUploadStatus":
      case "spaceFilesUploadCommit": case "spaceFilesUploadAbort":
      case "spaceFilesUndoList": case "spaceFilesUndoRead": case "spaceFilesUndoRestore":
      case "steerWork": case "stopWork": case "watch": case "pause": case "resume": case "cancel":
      case "helper": case "readNotification": case "createSpace": case "createProject": case "setThreadProject": case "previewProjectMove": case "editSpace": case "spaceDeletePreview": case "deleteSpace":
      case "previewMove": case "move": case "moveSaved": case "saveFile": case "saveNote": case "undoSave":
        return call(method, params);
      default: fail(400, "Unknown conversation action.");
    }
  }
  const clean = setInterval(() => {
    const access = new Map();
    const now = Date.now();
    for (const v of views.values()) {
      const { id } = v.client;
      if (!access.has(id)) access.set(id, authorized(v.client));
      if (!access.get(id) || now - v.touched > 90_000) close(v);
    }
  }, 1500);
  function closeAll(keepCache = false) {
    firstList.resolve();
    firstShell.resolve();
    for (const v of views.values()) close(v);
    app.dispose();
    for (const id of [...pool.hosts.keys()]) pool.detach(id, keepCache ? { keepCache: true } : undefined);
  }
  return {
    open, request, hostLoad, usageLimits, scheduledTasks: tasks, resolve: app.resolve, stopListedThread: app.stopListedThread, peekThreads: app.peekThreads,
    setStorageHost: app.setStorageHost,
    suspendStorageHost: app.suspendStorageHost,
    readSpaceFileStream(client, id, params = {}, signal) {
      const v = views.get(id);
      if (!v || v.client.id !== client.id) fail(409, "Reopen this view.");
      check(v);
      return app.call(id, "spaceFilesReadStream", params, signal);
    },
    uploadSpaceFileChunk(client, id, params = {}, signal) {
      const v = views.get(id);
      if (!v || v.client.id !== client.id) fail(409, "Reopen this view.");
      check(v);
      if (!Buffer.isBuffer(params.bytes) && !(params.bytes instanceof Uint8Array)) {
        fail(400, "Binary chunk buffer is required.");
      }
      return app.call(id, "spaceFilesUploadChunk", params, signal);
    },
    firstList: firstList.promise,
    firstShell: firstShell.promise,
    async ensureHome() {
      if (!catalog) {
        await app.refresh();
        if (!catalog) fail(503, "Tet is offline.");
      }
    },
    refreshHome: () => app.refresh(),
    navigation: () => ({ ...navigation(), revision, ...(!homeOnly && !whole && { partial: true }) }),
    revoke(id) { for (const v of views.values()) if (v.client.id === id) close(v); },
    dispose({ revoked = false } = {}) {
      clearInterval(clean);
      closeAll(!revoked);
    },
  };
}

// SPDX-License-Identifier: MPL-2.0
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { PREVIEW_ZOOM_LEVELS, WS_METHODS } from "@seszat/contracts";
import { isEnvironmentAuthorizationError } from "@seszat/sdk";
import { fail } from "../shared/seszat.mjs";

function previewTab({ tabId, navStatus, revealRequest, remoteBrowser, remoteBrowserState }, seen) {
  // URLs can contain login challenges or tokens. Do not copy them into the
  // sidebar, search index or saved view when a site has no title yet.
  let origin;
  try {
    const url = new URL(navStatus.url);
    if (url.protocol === "https:" || url.protocol === "http:") origin = url.origin;
  } catch {}
  const title = navStatus.title;
  return { kind: "preview", tabId, origin, ...(remoteBrowser && { remoteBrowser, remoteBrowserState }),
    title: title && !/^https?:\/\//i.test(title) ? title : origin || "Browser",
    attention: revealRequest?.force === true && revealRequest.id !== seen };
}

const sameDevice = (a, b) => a.hostId === b.hostId && a.deviceId === b.deviceId;
// A Simlock host speaks serve-sim, the iOS hub's protocol, for Android devices too.
const deviceTab = ({ hostId, deviceId, platform, openedAt }, { title, serveSim }) =>
  ({ kind: "device", hostId, deviceId, platform, openedAt, title: title || deviceId, ...(serveSim && { serveSim }) });

function devices(state, kinds) {
  const hosts = new Map(state.hosts.filter(h => kinds.includes(h.kind)).map(h => [h.id, h.kind]));
  return state.devices.filter(d => !d.physical && hosts.has(d.hostId))
    .map(d => deviceTab({ ...d, deviceId: d.id }, { title: d.name, serveSim: hosts.get(d.hostId) === "simlock" }));
}

export async function openDevice(host, threadId, input, signal) {
  // The picker opens local/SSH simulators only. A cloud boot can start billing.
  const list = devices(await host.client.rpc(WS_METHODS.deviceList, {}, signal), ["local", "ssh"]);
  if (input.deviceId === undefined && input.hostId === undefined) return { devices: list };
  const selected = list.find(d => sameDevice(input, d));
  if (!selected) fail(404, "Device unavailable.");
  const { hostId, deviceId, platform } = selected;
  signal.throwIfAborted();
  const session = await host.client.rpc(WS_METHODS.deviceOpen, { threadId, hostId, deviceId, platform }, signal);
  return { tab: deviceTab(session, selected) };
}

export function matchMediaTab(tabs, requested) {
  return tabs?.find(tab => tab.kind === requested?.kind &&
    (tab.kind === "preview" ? tab.tabId === requested.tabId : tab.kind === "device" && sameDevice(tab, requested)));
}

// One catalog per connected host. Only descriptors cross into a thread's
// sidebar. Neither subscribing nor restoring a window attaches a viewer.
export function threadTabs(host, notify) {
  const { client, controller: { signal } } = host;
  const previews = new Map(), changes = new Map(), seen = new Map();
  const viewers = new Set();
  let shellPending = true, previewsPending = !!host.config.environment.capabilities.serverBrowser;
  let sessions = [];
  let previous = new Map();

  function refresh(updates) {
    if (updates) shellPending = false;
    const grouped = new Map();
    function add(id, tab) {
      const row = host.threads.get(id);
      if (!row || row.nested || (tab.kind !== "agent" && (row.archivedAt || row.settledAt))) return;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(tab);
    }
    for (const [id, tab] of changes) {
      if (!host.threads.has(id)) changes.delete(id);
      else add(id, tab);
    }
    for (const preview of previews.values()) {
      if (preview.runtime !== "server") continue;
      // Background automation belongs in the list without taking focus.
      if (preview.reveal === false && !preview.automationOwner && !preview.remoteBrowser) {
        const opener = previews.get(preview.openerTabId);
        if (!opener || opener.threadId !== preview.threadId || opener.reveal === false) continue;
      }
      const tab = previewTab(preview, seen.get(preview.tabId));
      const session = host.threads.get(preview.threadId);
      if (!session || session.archivedAt || session.settledAt || session.fenced || session.recipient) continue;
      // Some hosts keep a child's own session. Others put its pages in the
      // parent session and identify the caller with sharedServerBrowserAgentId.
      // The automation owner only supplies a label, never a route or a grant.
      const parent = session.parentId || session.id;
      let child;
      if (session.parentId) {
        child = session;
        tab.sessionThreadId = session.id;
      } else {
        const prefix = "server-thread:" + host.environmentId + "\0";
        if (preview.automationOwner?.startsWith(prefix)) {
          const caller = host.threads.get(preview.automationOwner.slice(prefix.length));
          if (caller?.parentId === parent) child = caller;
        }
      }
      if (child) tab.title = (child.title || "Subagent") + " · " + tab.title;
      add(parent, tab);
    }
    for (const { threadId, tab } of sessions) {
      // The hub binds a simulator to the caller. A local subagent's session
      // is visible in its parent, but close must still address that caller.
      const parent = host.threads.get(threadId)?.parentId;
      const owner = parent || threadId;
      const list = grouped.get(owner);
      const existing = matchMediaTab(list, tab);
      if (!existing) add(owner, parent ? { ...tab, sessionThreadId: threadId } : tab);
      else if (!parent) list[list.indexOf(existing)] = tab;
    }
    for (const row of host.threads.values()) {
      if (row.parentId) add(row.parentId, { kind: "agent", childId: row.id,
        title: row.title || "Subagent",
        live: row.live, status: row.status, workState: row.workState });
    }
    // Preserve identity across unrelated shell deltas and never publish a
    // second update for a parent already in the current snapshot.
    const extra = [];
    const present = new Set(updates?.map(row => row.id));
    for (const id of new Set([...previous.keys(), ...grouped.keys()])) {
      const row = host.threads.get(id);
      if (!row) continue;
      const same = isDeepStrictEqual(previous.get(id), grouped.get(id));
      if (same) grouped.set(id, previous.get(id));
      row.tabs = grouped.get(id);
      if (!same && !present.has(id)) extra.push(row);
    }
    previous = grouped;
    if (updates) updates.push(...extra);
    else if (extra.length) notify(extra);
  }

  function edited(id, log) {
    if (signal.aborted || changes.has(id) || !log?.some(group => group.entries.some(entry =>
      entry.type === "file_change" && entry.runId && entry.files?.length && entry.status === "completed"))) return;
    changes.set(id, { kind: "changes", title: "Changes" });
    refresh();
  }

  function viewed(tabId) {
    const request = previews.get(tabId)?.revealRequest;
    if (!request?.force || request.id === seen.get(tabId)) return;
    seen.set(tabId, request.id);
    refresh();
  }

  // Only an attached viewer receives the full address. Same-document
  // changes can arrive without a repaint (e.g. history.pushState).
  function watchNavigation(threadId, tabId, update, life) {
    function publish(id) {
      if (id !== tabId) return;
      const page = previews.get(id);
      if (page?.threadId !== threadId) return;
      const { navStatus, canGoBack, canGoForward, zoomFactor = 1 } = page;
      const url = URL.parse(navStatus.url);
      if (url) url.username = url.password = "";
      update({ type: "navigation", canGoBack, canGoForward, zoomFactor,
        canZoomIn: zoomFactor < PREVIEW_ZOOM_LEVELS.at(-1), canZoomOut: zoomFactor > PREVIEW_ZOOM_LEVELS[0],
        ...((url?.protocol === "https:" || url?.protocol === "http:") && { origin: url.origin, url: url.href }) });
    }
    viewers.add(publish);
    life.addEventListener("abort", () => viewers.delete(publish), { once: true });
    publish(tabId);
  }

  async function zoom(threadId, tabId, step, life) {
    const page = previews.get(tabId);
    if (page?.threadId !== threadId || ![-1, 0, 1].includes(step)) fail(400, "Invalid zoom.");
    const index = PREVIEW_ZOOM_LEVELS.indexOf(page.zoomFactor ?? 1);
    const zoomFactor = step === 0 ? 1 : PREVIEW_ZOOM_LEVELS[index + step];
    if (zoomFactor) await client.rpc(WS_METHODS.previewAdjust, { threadId, tabId, zoomFactor }, life);
  }

  async function observePreviews(stop) {
    // Listen before taking the snapshot. A process restart or a missed
    // revision invalidates the whole list, including any old tab IDs.
    const events = client.subscribe(WS_METHODS.subscribePreviewEvents, {}, { signal: stop });
    const iterator = events[Symbol.asyncIterator]();
    let pending = iterator.next();
    pending.catch(() => {});
    const snapshot = await client.rpc(WS_METHODS.previewList, {}, stop);
    stop.throwIfAborted();
    let { revision } = snapshot;
    previews.clear();
    for (const row of snapshot.sessions) previews.set(row.tabId, row);
    for (const id of seen.keys()) if (!previews.has(id)) seen.delete(id);
    refresh();
    // A native Browser tab may be waiting for a row absent from this snapshot.
    if (previewsPending) {
      previewsPending = false;
      if (!shellPending) notify([]);
    }
    while (!stop.aborted) {
      const { value: event, done } = await pending;
      if (stop.aborted || done || event.serverEpoch !== snapshot.serverEpoch || event.revision > revision + 1) return;
      if (event.revision > revision) {
        revision = event.revision;
        if (event.type === "closed") {
          previews.delete(event.tabId);
          seen.delete(event.tabId);
        }
        else if (event.snapshot) previews.set(event.tabId, event.snapshot);
        else if (event.type === "failed" && previews.has(event.tabId))
          previews.set(event.tabId, { ...previews.get(event.tabId), navStatus: event,
            canGoBack: event.canGoBack, canGoForward: event.canGoForward });
        refresh();
        for (const publish of viewers) publish(event.tabId);
      }
      pending = iterator.next();
    }
  }

  async function observeDevices(stop) {
    for await (const state of client.subscribe(WS_METHODS.subscribeDeviceState, {}, { signal: stop })) {
      if (stop.aborted) return;
      const known = devices(state, ["local", "ssh", "simlock"]);
      sessions = state.sessions.flatMap(session => {
        const d = known.find(d => sameDevice(d, session));
        return d ? [{ threadId: session.threadId, tab: deviceTab(session, d) }] : [];
      });
      refresh();
    }
  }

  async function watch(observe) {
    while (!signal.aborted) {
      const attempt = new AbortController();
      try { await observe(AbortSignal.any([signal, attempt.signal])); }
      catch (error) {
        if (signal.aborted || isEnvironmentAuthorizationError(error) || [401, 403, 404].includes(error?.status)) {
          if (!signal.aborted && observe === observePreviews && previewsPending) {
            previewsPending = false;
            notify([]);
          }
          break;
        }
      } finally {
        attempt.abort();
        if (observe === observePreviews) previews.clear();
        else sessions = [];
        if (!signal.aborted) refresh();
      }
      await delay(3000, undefined, { signal }).catch(() => {});
    }
  }
  if (host.config.environment.capabilities.serverBrowser) {
    void watch(observePreviews);
    void watch(observeDevices);
  }
  return { refresh, edited, viewed, watchNavigation, zoom, get pending() { return shellPending || previewsPending; } };
}

// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { open as openFile } from "node:fs/promises";
import { checkReplyBudget, contextMessage, fail, granted, liveRef, online, refreshLimits, send } from "../shared/seszat.mjs";
import { readAttachment, outgoing, validPoint } from "./transcript.mjs";
import { connectHome } from "./home.mjs";
import { follow } from "./thread.mjs";
import { availableMode, modeChoice, picker } from "./models.mjs";

const personal = { id: "personal", name: "Personal", sources: [], archived: false };
const empty = () => ({ messages: [], requests: [], running: false });
const direct = v => v.mode === "thread" && !v.originRef;
const isDocument = page => page?.recordKind === "page" || page?.recordKind === "library";
const threadKey = ({ environmentId, threadId }) => JSON.stringify([environmentId, threadId]);
const reactions = new Set(["👍", "👎", "❤️", "👀", "🤔", "😂"]);
const same = (left, right) => left?.threadId === right?.threadId && left?.environmentId === right?.environmentId;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function picked({ path, name, mime, size, modified, base64 }) {
  if (!path && typeof base64 === "string") return { name, mime, base64 };
  // A file picker grants this revision, not whatever later replaces its path.
  const file = await openFile(path, "r");
  try {
    async function check() {
      const current = await file.stat();
      if (!current.isFile() || current.size !== size || Math.trunc(current.mtimeMs) !== Math.trunc(modified)) {
        fail(409, "This attachment changed. Choose it again.");
      }
      if (current.size > 50 * 1024 * 1024) fail(413, "Choose a file up to 50 MiB.");
    }
    await check();
    const bytes = await file.readFile("base64");
    await check();
    return { name, mime, base64: bytes };
  } finally { await file.close(); }
}

export function workspace({ hosts, emit, native, pickedFile = picked }) {
  const views = new Map();
  const placement = new Map();
  let home;
  let homeConfig;
  let catalog;
  let homeOffline = false;
  let version = 0;
  let accessRevision = 0;
  let access = new AbortController();
  let metadataTimer;

  function active(v) {
    return views.get(v.id) === v;
  }
  function ensure(v) {
    if (!active(v)) fail(409, "This view changed.");
  }
  function readable(ref) {
    if (ref?.source !== "seszat") return true;
    const host = hosts.get(ref.environmentId);
    return granted(host) && host.threads.has(ref.threadId);
  }
  const visible = row => readable(row.ref);
  function visibleThreads() {
    return [...hosts.values()].filter(granted).flatMap(host =>
      [...host.threads.keys()].map(id => liveRef(host.environmentId, id)));
  }
  async function library(method, space, params, signal) {
    if (!home) fail(503, "Connect to Tet to use your library.");
    if (!readable(params.ref) || !readable(params.statement)) fail(403, "Host access is unavailable.");
    // Tet has its own sessions. A device can search only the threads it can still open.
    if (method === "search" || method === "askMemory" || method === "sendTet" || params.askMemory) {
      params = { ...params, visibleThreads: visibleThreads() };
    }
    const result = await home.call(method, space, params, signal);
    signal?.throwIfAborted();
    if (!readable(params.ref) || !readable(params.statement)) fail(403, "Host access is unavailable.");
    if (method === "search") return { ...result, hits: result.hits.filter(visible) };
    if (method === "askMemory" && !result.citations.every(visible)) fail(403, "Memory access changed.");
    return result;
  }
  function currentSpace(v) {
    return v.ref && placement.get(threadKey(v.ref)) || v.spaceId || "personal";
  }

  // A restored tab or a cross-thread link may name the live thread behind
  // the contact before the home has advertised it to the shell.
  function resolveContact(v) {
    if (v.mode !== "thread" || !v.ref || !catalog) return;
    const contact = catalog.contacts?.find(row => same(row.ref, v.ref));
    if (!contact && !same(catalog.contact, v.ref)) return;
    v.mode = "tet";
    v.spaceId = contact?.spaceId || "personal";
    v.choice = undefined;
  }

  async function searchConversations({ spaceId, query }) {
    if (typeof query !== "string" || query.length < 2 || query.length > 200) fail(400, "Invalid query.");
    const signal = AbortSignal.any([access.signal, AbortSignal.timeout(12000)]);
    const currentHome = homeConfig;
    if (home && catalog && !homeOffline) {
      const { hits, gaps } = await library("search", spaceId, { query }, signal);
      if (currentHome !== homeConfig || homeOffline) fail(409, "Access changed.");
      return { partial: !!gaps.length, hits: hits.filter(h => h.ref.messageId && h.ref.source !== "library")
        .map(({ ref, text }) => ({ ref, text: text.slice(0, 600) })) };
    }
    // A standalone profile has no Tet index. Keep even a direct search scoped
    // to the same visible thread shells that populate the conversation list.
    const hits = [];
    let partial = !!home;
    await Promise.all([...hosts.values()].filter(granted).map(async host => {
      if (!host.ready || !host.config?.environment.capabilities.scopedThreadSearch) {
        partial = true;
        return;
      }
      const { environmentId, generation } = host;
      const threadIds = [...host.threads.values()].filter(row => !row.nested &&
        (placement.get(threadKey({ environmentId, threadId: row.id })) || "personal") === spaceId)
        .map(row => row.id);
      if (!threadIds.length) return;
      try {
        const { matches } = await host.client.threads.search({ query, threadIds, limit: 50 });
        if (!host.ready || hosts.get(environmentId) !== host || host.generation !== generation) return;
        for (const { threadId, messageId, snippet } of matches) {
          if (!threadIds.includes(threadId) || !messageId) continue;
          hits.push({ ref: { ...liveRef(environmentId, threadId), messageId }, text: snippet });
        }
      } catch { partial = true; }
    }));
    signal.throwIfAborted();
    if (currentHome !== homeConfig) fail(409, "Access changed.");
    return { hits: hits.filter(visible), partial };
  }
  function needsHome(v) {
    return v.mode !== "thread" || v.originRef || currentSpace(v) !== "personal";
  }
  function readOnly(v) {
    return !!(v.live.readOnly || catalog?.spaces.find(item => item.id === currentSpace(v))?.archived ||
      isDocument(v.prefix) || (v.originRef?.source === "chatgpt" && !v.prefix));
  }
  function choiceFor(v, host, choice = v.choice) {
    if (v.mode !== "thread" || readOnly(v) || v.live.modelLocked) return { view: {} };
    const creating = !v.ref || (!direct(v) && !host?.threads.has(v.ref.threadId) && !v.live.modelSelection);
    if (!host?.ready || !granted(host) || (!creating && (!v.live.modelSelection || !readable(v.ref)))) {
      return { view: { modelRequired: true } };
    }
    return picker(host, { choice, creating, chatModes: v.chatModes, inherited: v.live.modelSelection,
      projectId: creating ? v.projectId ?? null : v.live.projectId, runtimeMode: v.live.workspace?.runtimeMode });
  }
  function state(v) {
    const host = hosts.get(v.environmentId);
    const spaceId = currentSpace(v);
    const archive = v.originRef?.source === "chatgpt";
    const { modelSelection, ...live } = v.live;
    const projectId = v.ref && live.projectId !== undefined ? live.projectId : v.projectId;
    return {
      ...live, ...v.panel, mode: v.mode, pinned: v.pinned, section: v.section, query: v.query, accessRevision,
      watches: v.panel.watches?.filter(visible), jobs: v.panel.jobs?.filter(visible),
      notifications: v.panel.notifications?.filter(visible),
      recordKind: v.prefix?.recordKind, archived: live.archived ?? v.prefix?.archived,
      ...choiceFor(v, host).view,
      title: v.mode === "tet" ? "Tet" : v.prefix?.title || live.title || "New conversation",
      host: host?.name || "Seszat", spaceId, spaces: catalog?.spaces ?? [personal],
      environmentId: v.environmentId, threadId: v.ref?.threadId ?? v.originRef?.threadId,
      projectId, project: host?.projects.find(p => p.id === projectId)?.title || (archive ? "ChatGPT" : "No project"),
      offline: !host?.ready || !!(needsHome(v) && (!catalog || homeOffline)), readOnly: readOnly(v),
      homeOffline: !!(homeOffline && needsHome(v)),
      feeds: catalog?.feeds ?? [], libraryAvailable: !!catalog && !homeOffline,
      messages: (v.prefix?.messages || []).concat(live.messages.map(message => {
        const ref = message.agentRef;
        if (!ref) return message;
        if (!readable(ref)) return { ...message, agentRef: undefined };
        const sender = hosts.get(ref.environmentId).threads.get(ref.threadId);
        return { ...message, author: sender.title || message.author };
      })),
      hasOlder: !!(live.hasOlder || v.prefix?.cursor),
      running: !!(v.pendingRun || live.running), activity: v.pendingRun ? v.activity : live.activity,
      promptSuggestion: v.stream?.promptSuggestion(),
      focusId: v.focusId ?? live.focusId,
    };
  }
  function push(v) {
    if (!active(v)) return;
    const next = state(v);
    v.lastSuggestion = next.promptSuggestion;
    emit("view", { id: v.id, update: { type: "state", state: next } });
    v.focusId = undefined;
    delete v.live.focusId;
  }
  function close(id, clear = false) {
    const v = views.get(id);
    if (!v) return;
    views.delete(id);
    v.stream?.stop();
    v.pendingRun?.abort();
    v.cancel.abort();
    if (clear) emit("view", { id, update: { type: "clear" } });
  }
  async function panel(v) {
    if (!catalog || v.mode === "thread") return;
    const s = currentSpace(v);
    const data = await library("panel", s, {}, v.cancel.signal);
    if (!active(v) || s !== currentSpace(v)) return;
    v.panel = data;
    push(v);
  }
  async function history(v, older = false) {
    const page = await library("history", currentSpace(v), older ? v.prefix.cursor : { ref: v.originRef }, v.cancel.signal);
    ensure(v);
    // Imported text, authors and cards are records. Only live messages supply actionable citations.
    for (const message of page.messages) {
      message.historical = true;
      message.canReact = false;
      delete message.citations;
    }
    if (older) {
      v.prefix.messages.unshift(...page.messages);
      v.prefix.cursor = page.cursor;
    } else {
      v.prefix = page;
      v.ref = isDocument(page) ? null : page.live;
      if (v.ref) v.environmentId = v.ref.environmentId;
    }
  }
  function subscribe(v) {
    const host = hosts.get(v.environmentId);
    if (!active(v) || v.mode === "spaces" || !v.ref || !host?.ready || v.stream?.threadId === v.ref.threadId) return;
    // Tet can return a reserved ID before launch. The host's shell update calls subscribe again.
    if ((v.mode === "tet" || v.originRef) && !host.threads.has(v.ref.threadId)) return;
    v.stream?.stop();
    const id = v.ref.threadId;
    const focus = v.originRef?.messageId ? undefined : v.focusId;
    v.stream = follow(host, id, focus, data => {
      if (!active(v) || v.ref?.threadId !== id) return;
      if (data.removed) return close(v.id, true);
      const { files, ...rest } = data;
      if (files?.length) {
        const refs = rest.messages.flatMap(message => message.files).filter(file => file.version).map(file => file.ref);
        emit("documents", { environmentId: v.environmentId, threadId: id, files, refs });
      }
      Object.assign(v.live, rest);
      push(v);
    });
  }

  async function refresh() {
    if (!home) return;
    const current = ++version;
    const threads = visibleThreads();
    const next = await library("catalog", "personal", { threads });
    if (version !== current) return;
    if ((homeConfig.owner && next.owner !== homeConfig.owner) ||
        (homeConfig.homeEnvironmentId && next.homeEnvironmentId !== homeConfig.homeEnvironmentId)) {
      setHome(null);
      fail(403, "The Tet home does not match your account.");
    }
    const previous = catalog;
    catalog = next;
    homeOffline = false;
    placement.clear();
    for (const { ref, spaceId } of next.assignments) placement.set(threadKey(ref), spaceId);
    const { owner, ...metadata } = next;
    emit("catalog", { catalog: metadata });
    for (const v of views.values()) {
      resolveContact(v);
      if (!next.spaces.some(space => space.id === currentSpace(v))) {
        close(v.id, true);
        continue;
      }
      if (v.mode === "tet" && (!previous || !v.ref) || (v.originRef && !v.prefix)) {
        history(v).then(() => { subscribe(v); push(v); }).catch(() => {});
      }
      panel(v).catch(() => {});
      push(v);
    }
    const { notifications } = await library("panel", "personal", {});
    if (version === current) emit("inbox", { unread: notifications.filter(item => visible(item) && !item.readAt).length });
  }

  function scheduleRefresh() {
    if (!home || metadataTimer) return;
    metadataTimer = setTimeout(() => {
      metadataTimer = null;
      refresh().catch(() => {});
    }, 140);
  }
  function offline() {
    homeOffline = true;
    emit("homeOffline");
    for (const v of views.values()) push(v);
  }
  function suspendHome() {
    home?.close();
    ++version;
    home = null;
    offline();
  }
  function setHome(spec) {
    if (spec && home && homeConfig === spec) return;
    const previous = homeConfig;
    home?.close();
    ++version;
    home = homeConfig = catalog = null;
    homeOffline = false;
    if (!spec || (previous && (spec.owner !== previous.owner || spec.homeEnvironmentId !== previous.homeEnvironmentId))) {
      for (const v of views.values()) {
        if (needsHome(v)) close(v.id, true);
        else push(v);
      }
      emit("catalog", { catalog: null });
      emit("inbox", { unread: 0 });
    }
    placement.clear();
    if (!spec) return;
    homeConfig = spec;
    home = connectHome(spec, status => {
      if (spec !== homeConfig) return;
      if (status.denied) return setHome(null);
      if (status.ready) scheduleRefresh();
      else offline();
    });
  }

  function loadLimits(host) {
    if (!host?.ready || !host.config.environment.capabilities.threadModelRouting || host.limitRequest) return;
    const signal = host.controller?.signal;
    refreshLimits(host, signal).then(() => {
      if (!signal?.aborted) changed(host, []);
    }).catch(() => {});
  }

  function changed(host, updates, removed = []) {
    const gone = !hosts.has(host.environmentId) || host.denied;
    if (gone || removed.length) {
      access.abort();
      access = new AbortController();
      accessRevision++;
      if (gone && host.environmentId === homeConfig?.homeEnvironmentId) setHome(null);
    }
    for (const v of views.values()) {
      if (v.environmentId !== host.environmentId) {
        if ((gone || removed.length) && v.mode !== "thread") push(v);
        continue;
      }
      if (gone || removed.includes(v.ref?.threadId)) { close(v.id, true); continue; }
      if (v.mode === "thread" && host.pools === undefined) loadLimits(host);
      if (!host.ready) {
        v.stream?.stop();
        v.stream = null;
      } else subscribe(v);
      if (!updates || !host.ready || removed.length || (v.mode !== "spaces" && !updates.length) ||
          v.lastSuggestion !== v.stream?.promptSuggestion()) push(v);
    }
    if (!updates || removed.length || updates.some(row => row.settledAt || row.archivedAt)) scheduleRefresh();
    if (updates?.length && catalog) {
      for (const v of views.values()) {
        if (v.panel?.jobs?.some(job => updates.some(row => row.id === job.ref.threadId))) {
          panel(v).catch(() => {});
        }
      }
    }
  }

  async function open(spec) {
    const previous = views.get(spec.id);
    close(spec.id);
    const { id, environmentId, threadId, spaceId, projectId, pinned, originRef, focusId, pending } = spec;
    if (hosts.has(environmentId) && !granted(hosts.get(environmentId))) fail(403, "Host access is unavailable.");
    const v = { id, environmentId, spaceId: spaceId || "personal", projectId, pinned, originRef, pending,
      focusId, mode: spec.mode || "thread", ref: threadId && !originRef ? liveRef(environmentId, threadId) : null,
      query: spec.query, section: spec.section, cancel: new AbortController(), live: empty(),
      panel: { watches: [], notifications: [], jobs: [], helpers: [] } };
    const sameView = previous?.mode === v.mode && previous.environmentId === environmentId &&
      previous.ref?.threadId === v.ref?.threadId && previous.spaceId === v.spaceId;
    const choice = spec.choice !== undefined ? spec.choice : sameView ? previous.choice : pending?.choice;
    v.chatModes = spec.chatModes;
    if (v.mode === "thread" && choice && typeof choice.id === "string" && Array.isArray(choice.options)) {
      if (choice.options.some(o => typeof o?.id !== "string" || !["string", "boolean"].includes(typeof o.value))) {
        fail(400, "Invalid model options.");
      }
      v.choice = { id: choice.id, mode: choice.mode, options: choice.options.map(({ id, value }) => ({ id, value })) };
    }
    views.set(id, v);
    if (v.mode === "thread") loadLimits(hosts.get(environmentId));
    if (home && !catalog) await refresh().catch(() => {});
    ensure(v);
    if (catalog) {
      resolveContact(v);
      if (v.mode === "tet" || originRef) await history(v);
      if (v.mode !== "thread") await panel(v);
    }
    ensure(v);
    subscribe(v);
    return state(v);
  }

  function update({ id, pinned, projectId, focusId }) {
    const v = views.get(id);
    if (!v) return;
    if (pinned !== undefined) v.pinned = pinned;
    if (projectId !== undefined) v.projectId = projectId;
    if (focusId) {
      v.focusId = focusId;
      v.stream?.focus(focusId);
    }
    push(v);
  }

  async function file({ ref, spaceId = "personal", item }) {
    if (item) return library("openSaved", spaceId, item);
    if (ref.source !== "seszat") return library("openFile", spaceId, { ref });
    const host = online(hosts, ref.environmentId);
    if (catalog) await library("reference", spaceId, { ref });
    if (!host.threads.has(ref.threadId)) fail(404, "Conversation unavailable.");
    const result = await readAttachment(host, ref);
    online(hosts, ref.environmentId);
    if (catalog) await library("reference", spaceId, { ref });
    return result;
  }

  function visibleFile(v, ref) {
    if (!ref?.messageId || !ref.fileId) fail(404, "This attachment is unavailable.");
    const matches = m => m.id === ref.messageId && same(m.ref, ref) && m.ref?.source === ref.source;
    const message = v.live.messages.find(matches) ?? v.prefix?.messages.find(matches);
    const match = message?.files?.find(f => !f.missing && (f.ref?.fileId ?? f.id) === ref.fileId);
    if (!match || !readable(ref)) fail(404, "This attachment is unavailable.");
    return { ...match, ref: match.ref ?? { ...message.ref, fileId: match.id } };
  }

  function feedback(v, point) {
    if (!point) return;
    if (!validPoint(point)) fail(400, "Mark a point on the preview again.");
    const { ref, x, y, width, height, offsetY } = point;
    const target = visibleFile(v, ref);
    const label = target.name + (target.version ? " · v" + target.version : "");
    return {
      text: label + "\nPoint (" + x + ", " + y + ") from the top left of a " + width + " × " + height +
        " preview" + (offsetY ? " scrolled down " + offsetY + " px." : "."),
      point: { ref: target.ref, label, x, y, width, height, offsetY },
    };
  }

  async function react(v, message, reaction) {
    const host = online(hosts, v.environmentId);
    if (!host.canReact || !v.ref || !message?.canReact || !message.itemId || !same(message.ref, v.ref) ||
        (reaction !== null && !reactions.has(reaction))) fail(409, "This reaction is unavailable.");
    await host.client.threads.react(v.ref.threadId, message.itemId, reaction);
  }

  async function deliver(v, input, asking) {
    const view = state(v);
    if (v.sending || view.readOnly || v.mode === "spaces") fail(409, "This view cannot send now.");
    const text = asking ? input.question : input.text ?? "";
    const { source, quote, files = [], targetRunId } = input;
    const steering = targetRunId !== undefined;
    function checkTarget() {
      if (steering && (asking || !v.ref || !targetRunId || v.live.steerRunId !== targetRunId)) {
        fail(409, "This run ended. Your draft is still here.");
      }
    }
    checkTarget();
    const preview = feedback(v, input.point);
    if (typeof text !== "string" || !(text.trim() || quote || source || files.length)) fail(400, "Write a message first.");
    const host = online(hosts, v.environmentId);
    const spaceId = currentSpace(v);
    const contact = v.mode === "tet";
    const archive = v.originRef?.source === "chatgpt";
    const modelSelection = steering ? undefined : choiceFor(v, host).selection;
    const fingerprint = hash({ text, quote, source, preview, files, spaceId, asking, modelSelection, targetRunId });
    const pending = v.pending?.fingerprint === fingerprint ? v.pending :
      { commandId: randomUUID(), messageId: randomUUID(), fingerprint, choice: v.choice };
    const controller = new AbortController();
    const signal = AbortSignal.any([v.cancel.signal, controller.signal, ...((asking || contact) ? [access.signal] : [])]);
    const special = !steering && !files.length && !quote && !source && !preview && !asking && reactions.has(text.trim());
    const last = special && v.live.messages.findLast(row => row.canReact);
    if (last) {
      await react(v, last, text.trim());
      return native("ack", { id: v.id, clearDraft: true });
    }
    if (!steering && (view.modelRequired || v.choice) && !view.currentModel?.available) {
      push(v);
      fail(409, "Choose an available model before sending.");
    }
    const check = () => {
      ensure(v);
      signal.throwIfAborted();
      checkTarget();
      if (spaceId !== currentSpace(v) || host !== online(hosts, v.environmentId)) {
        fail(409, "The conversation changed. Review your message.");
      }
    };
    v.sending = true;
    v.pending = pending;
    if (asking || contact) {
      v.pendingRun = controller;
      v.activity = asking ? "Checking memory…" : "Sending to Tet…";
      push(v);
    }
    try {
      if (!contact && !archive && !pending.ref) {
        pending.ref = v.ref ?? (spaceId !== "personal"
          ? await library("reserve", spaceId, { environmentId: host.environmentId }, signal)
          : liveRef(host.environmentId));
        pending.create = !v.ref;
      }
      check();
      await native("checkpoint", { id: v.id, pending });
      const attachments = [];
      for (const entry of files) {
        attachments.push(entry.ref ? await file({ ref: entry.ref, spaceId }) : await pickedFile(entry));
      }
      check();
      let ref;
      if (contact || archive) {
        const result = await library(contact ? "sendTet" : "continueArchive", spaceId, {
          text, quote, source, preview, modelSelection, targetRunId, files: attachments, origin: v.originRef,
          commandId: pending.commandId, askMemory: asking,
        }, signal);
        ref = result.ref;
      } else {
        ref = pending.ref;
        const context = [];
        if (quote || source) context.push(["selection", "Shared selection", { text: quote || "", ...(source && { source }) }]);
        if (preview) context.push(["selection", "Preview feedback", preview]);
        if (asking || attachments.length) {
          await checkReplyBudget(host, { threadId: v.ref?.threadId, projectId: view.projectId, modelSelection, signal });
          check();
        }
        if (asking) {
          const result = await library("askMemory", spaceId, { question: text }, signal);
          context.push(["memory", "Answer and sources", result]);
        }
        check();
        const message = contextMessage(text, context);
        message.attachments = await outgoing(attachments, host);
        check();
        await send(host, ref, message, { ...pending, projectId: v.projectId ?? null, modelSelection,
          delivery: steering ? "steer" : "auto", targetRunId, signal });
      }
      ensure(v);
      v.ref = ref;
      v.environmentId = ref.environmentId;
      if (spaceId !== "personal") placement.set(threadKey(ref), spaceId);
      await native("ack", { id: v.id, ref, clearDraft: !asking });
      v.pending = null;
      v.choice = null;
      subscribe(v);
      scheduleRefresh();
    } finally {
      v.sending = false;
      v.pendingRun = null;
      if (active(v)) {
        emit("finished", { id: v.id });
        push(v);
      }
    }
  }

  async function call(id, method, params = {}) {
    const v = views.get(id);
    if (!v) fail(409, "Reopen this view.");
    const { signal } = v.cancel;
    const space = currentSpace(v);
    const action = (name, data) => library(name, space, data, signal);
    const thread = () => {
      if (!v.ref || !hosts.get(v.environmentId)?.threads.has(v.ref.threadId)) fail(404, "Conversation unavailable.");
      return online(hosts, v.environmentId).client.threads;
    };
    let result;
    switch (method) {
      case "previewDraft": {
        const result = await pickedFile(params.file);
        ensure(v);
        return result;
      }
      case "workDetail": {
        const stream = v.stream;
        if (!direct(v) || !stream || stream.threadId !== v.ref?.threadId) fail(404, "Work details unavailable.");
        thread();
        const detail = await stream.workDetail(params.id);
        ensure(v);
        if (stream !== v.stream || stream.threadId !== v.ref?.threadId) fail(409, "Conversation changed.");
        thread();
        return detail;
      }
      case "feedback": return feedback(v, params.point);
      case "previewFile": {
        const { ref } = visibleFile(v, params.ref);
        const revision = accessRevision;
        const result = await file({ ref, spaceId: space });
        ensure(v);
        if (revision !== accessRevision || currentSpace(v) !== space) fail(409, "Access changed.");
        visibleFile(v, ref);
        return result;
      }
      case "chooseModel": {
        const host = online(hosts, v.environmentId);
        if (v.sending || v.live.modelLocked || readOnly(v) || v.mode !== "thread" ||
            (needsHome(v) && (!catalog || homeOffline))) fail(409, "Cannot change the model here.");
        const { id, option, mode, setMode, effort } = params;
        if (setMode) {
          const { view } = choiceFor(v, host);
          const model = view.modelOptions?.find(row => row.id === id);
          if (!view.chatModes?.some(m => m.name === setMode) || (id !== "" && !availableMode(model, effort))) {
            fail(409, "This mode is unavailable.");
          }
          v.chatModes = { ...v.chatModes };
          if (id === "") delete v.chatModes[setMode];
          else v.chatModes[setMode] = { id, effort };
          push(v);
          return v.chatModes;
        }
        let choice = null;
        if (mode) {
          choice = modeChoice(choiceFor(v, host).view, mode);
          if (!choice) fail(409, "This mode is unavailable.");
        } else if (id !== "") {
          const options = v.choice && v.choice.id === id ? v.choice.options.filter(o => o.id !== option?.id) : [];
          if (option) options.push({ id: option.id, value: option.value });
          choice = { id, options };
        }
        if (choice && !choiceFor(v, host, choice).view.currentModel?.available) {
          push(v);
          fail(409, "This model or option is unavailable.");
        }
        v.choice = choice;
        push(v);
        return choice;
      }
      case "send": case "askMemory": return deliver(v, params, method === "askMemory");
      case "stop":
        if (v.pendingRun) return v.pendingRun.abort();
        await thread().stop(v.ref.threadId);
        return;
      case "respond": {
        const { requestId, decision, answers, feedback } = params;
        const request = v.live.requests.find(row => row.id === requestId);
        if (!request || (request.kind === "approval" &&
            !request.options.some(option => option.decision === decision))) fail(409, "This request changed.");
        await thread().respondToRequest(v.ref.threadId, { requestId, decision, answers, feedback });
        return;
      }
      case "react": {
        const row = v.live.messages.find(m => m.id === params.ref?.messageId && same(m.ref, params.ref));
        return react(v, row, params.reaction);
      }
      case "older":
        if (await v.stream?.older()) return;
        if (v.prefix?.cursor) { await history(v, true); push(v); }
        return;
      case "search": return library("search", space, { query: params.query }, AbortSignal.any([signal, access.signal]));
      case "reference": {
        const { ref } = params;
        if (!readable(ref)) fail(403, "Host access is unavailable.");
        if (catalog) return action("reference", { ref });
        const sender = !ref?.fileId && !ref?.messageId && v.live.messages.some(m => m.agentRef && same(ref, m.agentRef));
        if (ref?.source !== "seszat" || (!same(ref, v.ref) && !sender)) fail(404, "Connect to Tet to open this source.");
        return { ref, spaceId: space };
      }
      case "library": return action(method, {});
      case "startWork":
        result = await action(method, { text: params.text, commandId: randomUUID(), targetEnvironmentId: params.targetEnvironmentId });
        break;
      case "steerWork": case "stopWork": case "watch": case "pause": case "resume": case "cancel":
      case "helper": case "readNotification": case "createSpace": case "editSpace": case "deleteSpace":
        result = await action(method, params);
        break;
      case "previewMove": case "move": {
        const ref = v.originRef ?? v.ref;
        if (!ref || v.sending) fail(409, "This conversation is not ready to move.");
        const to = params.spaceId;
        result = await action(method, { ref, to, preview: v.movePreview });
        if (method === "previewMove") { v.movePreview = result.preview; return result; }
        v.spaceId = to;
        if (v.ref) placement.set(threadKey(v.ref), to);
        await native("placement", { id: v.id, spaceId: to });
        break;
      }
      case "moveSaved":
        result = await action(method, { id: params.id, to: params.spaceId });
        break;
      case "saveFile": case "saveNote": case "undoSave":
        result = await action(method, params);
        break;
      default: fail(400, "Unknown view request.");
    }
    ensure(v);
    scheduleRefresh();
    await panel(v).catch(() => {});
    return result;
  }
  function dispose() {
    clearTimeout(metadataTimer);
    for (const id of views.keys()) close(id);
    home?.close();
  }
  return { setHome, suspendHome, changed, open, close, update, call, file, searchConversations, dispose };
}

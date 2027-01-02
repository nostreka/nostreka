// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { aborted } from "node:util";
import { readFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { AuthOrchestrationOperateScope, managedCapabilityDenial, PROVIDER_SEND_TURN_MAX_FILE_BYTES, RuntimeMode, sessionGrantsScope, WS_METHODS } from "@seszat/contracts";
import { isEnvironmentAuthorizationError, isRpcClientError, isSeszatConnectionError, isSeszatHttpError } from "@seszat/sdk";
import { joinParts, readHosts, refusals, storageRoute, reconcileHandoffs } from "../shared/transport.mjs";
import { busy, checkReplyModel, contextMessage, continuationDeleted, fail, granted, liveRef, online, refreshLimits, refreshModelRoutingPreview, refuseTaken, routingPreviewKey, send } from "../shared/seszat.mjs";
import { findFile, forkableRuns, rewindTargets, readAsset, readAttachment, outgoing, pendingRequests, replySelection, validPoint } from "./transcript.mjs";
import { answerError } from "../shared/answer.mjs";
import { maxRecording } from "../shared/dictation.mjs";
import { imageLabels, messageFile, readFileRef, retryable, selectedFiles, supportsRetry } from "../shared/file-ref.mjs";
import { parallel } from "../shared/parallel.mjs";
import { fromSelected } from "./chosen-files.mjs";
import { isOpen, sees } from "../shared/spaces.mjs";
import { handoffStatus, refused, viewer } from "./hosts.mjs";
import { answerCard, cardChoices, cardReads } from "./cards.mjs";
import { chunkSize } from "./space-download.mjs";
import { connectHome, deliveredFileMethods, followContact, spaceFileMethods, spaceFileReads, tetRequest } from "./home.mjs";
import { changeDevLink } from "./dev-links.mjs";
import { allowedModes, inspect, modelLabel } from "./inspection.mjs";
import { forPerson, peekThread } from "./notices.mjs";
import { follow, savedThread } from "./thread.mjs";
import { controlCommand } from "./background-commands.mjs";
import { goalControls, threadCommands } from "./thread-status.mjs";
import { matchMediaTab, openDevice } from "./thread-tabs.mjs";
import { browserRequest, closeRemoteTab, closeUnusedRemoteTabs, inviteTab, keptSignIns, onePassword, pageHolders, personalTab, remoteTabCatalog, remoteViewer, reopenRemoteTab } from "./browser-service.mjs";
import { mediaSession } from "./thread-media.mjs";
import { excerpt, searchQuery, searchThreads, threadsFirst } from "./search.mjs";
import { AUTO_TIERS, availableMode, draftPermissions, modeChoice, picker } from "./models.mjs";

const personal = { id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true, archived: false };
const empty = () => ({ messages: [], requests: [], running: false });
const direct = v => v.mode === "thread" && !v.originRef;
// An imported chat keeps its origin after a reply. The thread that continues it is as live as any other.
const hasThread = v => v.mode === "thread" && !!v.ref;
const supportedProvider = p => (p.driver === "codex" || p.driver === "claudeAgent" || p.driver === "antigravity") &&
  p.enabled && p.installed && p.availability !== "unavailable" && !p.applicationOnly;
const imported = v => ["chatgpt", "backup"].includes(v.originRef?.source);
const isDocument = page => page?.recordKind === "page" || page?.recordKind === "library";
const threadKey = ({ environmentId, threadId }) => JSON.stringify([environmentId, threadId]);
const reactions = new Set(["👍", "👎", "❤️", "👀", "🤔", "😂"]);
const same = (left, right) => left?.threadId === right?.threadId && left?.environmentId === right?.environmentId;
// Only an answer refuses a message. A broken connection reports itself in many ways, so every other failure counts as one.
const refuses = error => error.status ? error.status >= 400 && error.status < 500 && ![408, 410, 429].includes(error.status) :
  !!error._tag && ![isRpcClientError, isSeszatConnectionError, isSeszatHttpError].some(check => check(error));
const isLate = error => [408, 429, 502, 503, 504].includes(error.status) || ["AbortError", "TimeoutError"].includes(error.name) ||
  [isRpcClientError, isSeszatConnectionError, isSeszatHttpError].some(check => check(error));
const contactKept = 50, patience = 5000, waitingFiles = 40 * 1024 * 1024;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function picked({ path, name, mime, size, modified, base64 }, stream) {
  if (!path && typeof base64 === "string") return { name, mime, base64 };
  if (stream) return { name, mime, size, stream: ReadableStream.from(read()) };
  const chunks = [];
  for await (const chunk of read()) chunks.push(chunk);
  return { name, mime, base64: Buffer.concat(chunks).toString("base64") };

  // A file picker grants this revision, not whatever later replaces its path.
  async function* read() {
    const file = await openFile(path, "r");
    async function check() {
      const current = await file.stat();
      if (!current.isFile() || current.size !== size || Math.trunc(current.mtimeMs) !== Math.trunc(modified)) {
        fail(409, "This attachment changed. Choose it again.");
      }
      if (current.size > 50 * 1024 * 1024) fail(413, "Choose a file up to 50 MiB.");
    }
    try {
      await check();
      for await (const chunk of file.createReadStream({ autoClose: false, end: Math.max(0, size - 1) })) yield chunk;
      await check();
    } finally { await file.close(); }
  }
}

// The last day whose changes this copy has, so that Tet tells only about what is in it. Missing when it runs from the sources.
let through;
try { through = JSON.parse(readFileSync(new URL("../changes.json", import.meta.url), "utf8")).through; } catch {}

export function workspace({ hosts, emit, native, watchJobs, answerLink, pickedFile = picked, localOwner = () => false, followThread = follow, standaloneLibrary, saved,
  useHost = (host, run) => run(host) }) {
  let standalonePost;
  function setStandalone(spec) {
    standaloneLibrary = spec;
    standalonePost = spec?.request ?? (spec?.socket && spec?.token ? tetRequest(spec) : null);
  }
  setStandalone(standaloneLibrary);
  const views = new Map();
  const warmed = new Map();
  const editors = new Map();
  const browserHosts = new Map();
  // A standalone viewer has no conversation, draft or Tet subscription.
  const browserViews = new Map();
  const redialing = new Map();
  const browserWaiters = new Set();
  function setBrowserHost(id, entry, routeId, revoked = false) {
    const previous = browserHosts.get(id);
    const route = previous?.route.id ?? redialing.get(id);
    if (!entry && route && route !== routeId) return;
    previous?.stop.abort(revoked ? "revoked" : undefined);
    browserHosts.delete(id);
    if (entry && native) {
      const stop = new AbortController();
      browserHosts.set(id, { ...entry, stop, signal: stop.signal });
      let timer;
      const unwatch = entry.client?.subscribe?.(() => {
        if (recordsWanted) void readPageRecords();
        timer ??= setTimeout(() => { timer = null; emit("browserChanged", {}); }, 500);
      });
      stop.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      stop.signal.addEventListener("abort", () => unwatch?.(), { once: true });
      if (recordsWanted) void readPageRecords();
    }
    if (entry || revoked) {
      redialing.delete(id);
      for (const ready of browserWaiters) ready(id, revoked);
    } else if (previous) redialing.set(id, routeId);
    if (native) emit("browserChanged", {});
  }
  // An unknown destination may have no grant. A previously active route,
  // however, redials until its next handshake or withdrawal. Keep just the
  // pending open, never the old viewer's commands or pixels.
  async function browserHost(id, signal) {
    signal.throwIfAborted();
    if (!browserHosts.has(id)) {
      const { promise, resolve } = Promise.withResolvers();
      const ready = (host, revoked) => { if (host === id) resolve(revoked); };
      browserWaiters.add(ready);
      signal.addEventListener("abort", resolve, { once: true });
      const timer = redialing.has(id) ? undefined : setTimeout(resolve, 10000);
      const revoked = await promise;
      clearTimeout(timer);
      signal.removeEventListener("abort", resolve);
      browserWaiters.delete(ready);
      signal.throwIfAborted();
      if (revoked) fail(403, "Browser access ended.");
    }
    return browserHosts.get(id);
  }
  const signInActions = { browserSignIns: "signIns", browserSignOut: "signOut", browserSignOutAll: "signOutAll", browserKeepSignIns: "keepSignIns" };
  // Native owner controls only. This never goes through a conversation's call API.
  async function browserAdmin(method, { host, routeId, tab, worker, generation, tabSet, liveTabs, site, keep, url, page, pages, target, ref }) {
    const service = browserHosts.get(host);
    if (!service || service.route.id !== routeId || service.info.scope !== "owner")
      fail(403, "Browser access unavailable.");
    if (method === "browserCatalog") return remoteTabCatalog(service);
    if (method === "browserCloseUnused") return closeUnusedRemoteTabs(service, pages);
    if (method === "browserPersonal") {
      const address = URL.parse(url);
      if (address?.protocol !== "https:" || address.username || address.password || address.port || !address.hostname.includes("."))
        fail(400, "Use a public HTTPS address.");
      return personalTab(service, address.href, ref);
    }
    if (method === "browserInvite" || method === "browserAddress") {
      const current = (await remoteTabCatalog(service)).find(row => row.remote.tab === page.remote.tab);
      if (!current || current.generation !== page.generation || current.environmentId !== page.environmentId ||
          !["browser", "worker", "peer", "thread"].every(key => current.remote[key] === page.remote[key]))
        fail(409, "Remote tab changed.");
      if (method === "browserAddress") {
        if (current.private) fail(403, "Private tab.");
        const { worker, tab } = current.remote;
        const { url } = await browserRequest(service, { op: "command", worker, tab, generation: current.generation,
          command: { op: "inspect", metadataOnly: true } });
        return url;
      }
      if (!current.personal) fail(403, "Only personal tabs can be shared.");
      if (target === null) return inviteTab(service, current, null, ref);
      if (current.private || current.controller !== "you" || current.remote.peer !== "@personal") fail(409, "Take control first.");
      const { environmentId: environment, threadId, routeId: route, peer } = target;
      const executor = online(hosts, environment);
      // For the built-in host only chrome knows which Fleet peer owns its local Browser route.
      const allowed = () => executor === hosts.get(environment) && executor.ready && granted(executor) &&
        executor.operate && !viewer(executor) && peer && route && (executor.routeId
          ? peer === executor.browserOperator && route === executor.routeId : route === executor.browserRouteId);
      if (!allowed()) fail(403, "Thread unavailable.");
      let thread = threadId;
      if (target.create) {
        // A conversation without an initial message never launches a turn.
        ({ threadId: thread } = await executor.client.threads.create({ threadId: ref, commandId: ref, title: target.title }));
        service.signal.throwIfAborted();
        if (!allowed()) fail(403, "Thread access changed.");
      } else {
        const row = executor.threads.get(thread);
        if (!row || row.archivedAt || row.settledAt || row.readOnly || row.recipient || row.fenced || row.nested)
          fail(403, "Thread unavailable.");
      }
      const invited = await inviteTab(service, current, { peer, environment, thread }, ref);
      if (allowed()) void Promise.try(() => executor.client.rpc(WS_METHODS.previewList, { threadId: thread })).catch(() => {});
      return invited;
    }
    const request = body => browserRequest(service, body);
    const action = signInActions[method];
    if (action) return keptSignIns(service, action, { site, keep });
    if (method === "browserOnePassword") return onePassword(service, target);
    if (method === "browserCloseTab") {
      if (worker !== service.info.worker || !tab || !Number.isSafeInteger(generation))
        fail(409, "Tab changed.");
      const result = await request({ op: "close", tab, worker, generation });
      if (!result.closed) fail(409, "Tab changed.");
      return result;
    }
    if (method === "browserStatus") {
      // Bracket the maintenance snapshot so a same-count replacement cannot
      // bind the displayed inventory to a different restart token.
      const before = await request({ op: "catalog" });
      const status = await request({ op: "status" });
      const { tabs } = await request({ op: "catalog" });
      const ids = rows => rows.map(row => row.tab).sort();
      const stable = tabs.length === status.liveTabs && JSON.stringify(ids(before.tabs)) === JSON.stringify(ids(tabs));
      return { ...status, tabs, tabSet: stable ? status.tabSet : null };
    }
    if (method !== "browserUpdate" && method !== "browserRestart") fail(400, "Invalid Browser action.");
    const status = await request({ op: "status" });
    if (status.managedImage !== false) fail(403, "Managed Browser.");
    if (method === "browserUpdate") return request({ op: "update" });
    if (!/^[a-f0-9]{64}$/.test(tabSet) || status.tabSet !== tabSet || status.liveTabs !== liveTabs ||
        status.pendingOpens !== 0 || status.draining !== false) return { accepted: false };
    return request({ op: "restart", tabSet });
  }
  const storageHosts = new Map();
  const storageMeta = new Map();
  const placement = new Map();
  let knownSpaces = new Map();
  let listed = {};
  let home;
  let homeConfig;
  let catalog;
  let homeOffline = false;
  let latestRefresh;
  let accessRevision = 0;
  let libraryRevision = 0;
  let personalFiles;
  let access = new AbortController();
  let metadataTimer, refreshDelay = 4000, refreshing = false, changedMeanwhile = false;
  let desktopInfo = null;
  function setDesktopInfo(info) {
    if (!native || !info || typeof info !== "object") return;
    const next = {
      computer: info.computer,
      name: info.name,
      version: info.version,
      buildId: info.buildId,
      keepsTabs: info.keepsTabs,
      pending: info.pending ?? null,
    };
    if (JSON.stringify(next) === JSON.stringify(desktopInfo)) return;
    desktopInfo = next;
    if (home) scheduleRefresh();
  }

  function active(v) {
    return views.get(v.id) === v;
  }
  function ensure(v) {
    if (!active(v)) fail(409, "This view changed.");
  }
  const threadOf = (host, id) => host?.readThread ? host.readThread(id) : host?.threads.get(id);
  function readable(ref, parentThreadId) {
    if (ref?.source !== "seszat") return true;
    const host = hosts.get(ref.environmentId);
    return granted(host) && (Boolean(threadOf(host, ref.threadId)) ||
      Boolean(host.omitIdleSubagents && parentThreadId && host.threads.has(parentThreadId)));
  }
  function contactRef(ref) {
    return ref?.source === "seszat" && same(catalog?.contact, ref);
  }
  function guidanceHome(v) {
    if (!catalog || (v.originRef && !hasThread(v)) || readOnly(v) || v.parentThreadId) return;
    if (v.mode === "tet" || v.mode === "guidance") {
      if (v.ref && !contactRef(v.ref)) return;
    } else if (v.mode !== "thread" || !guided(currentSpace(v)) || v.live.modelLocked) return;
    return { environmentId: catalog.homeEnvironmentId, threadId: catalog.contact?.threadId, remote: !!homeConfig?.remote };
  }
  function memoryRevision(v) {
    if (!guidanceHome(v)) return;
    return catalog?.memoryRevisions?.[guidanceSpace(v)];
  }
  const visible = row => readable(row.ref, row.parentThreadId);
  function agentParent(host, threadId) {
    const parentId = threadOf(host, threadId)?.parentId;
    const parent = parentId && host.threads.get(parentId);
    if (parent && !parent.nested) return parentId;
  }
  async function resolve(ref, spaceId = "personal") {
    if (ref?.source === "seszat" && ref.fileId === undefined && !readable(ref)) {
      const targetHost = hosts.get(ref.environmentId);
      if (targetHost?.ready && granted(targetHost) && targetHost.omitIdleSubagents) {
        await targetHost.loadThread?.(ref.threadId).catch(() => {});
      }
    }
    if (ref?.source !== "seszat" || ref.fileId !== undefined || !readable(ref)) fail(403, "Access to this computer is unavailable.");
    const { environmentId, threadId, messageId } = ref;
    const host = online(hosts, environmentId);
    const generation = host.generation;
    if (messageId !== undefined && (typeof messageId !== "string" || !messageId)) fail(400, "Invalid message.");
    const result = { ref: { source: "seszat", environmentId, threadId, messageId }, spaceId: "personal" };
    if (threadOf(host, threadId)?.nested) {
      const parentThreadId = agentParent(host, threadId);
      if (!parentThreadId) fail(404, "Thread unavailable.");
      result.parentThreadId = parentThreadId;
      result.spaceId = spaceId;
      // Tet grants access to the parent. The child stream verifies lineage before locating the message.
      if (homeConfig && !homeConfig.remote) {
        const parent = liveRef(environmentId, parentThreadId);
        const source = await library("reference", spaceId, { ref: parent }, access.signal);
        if (source.ref?.source !== "seszat" || !same(source.ref, parent) || agentParent(host, threadId) !== parentThreadId)
          fail(404, "Thread unavailable.");
        result.spaceId = source.spaceId;
      }
    } else if (homeConfig && !homeConfig.remote && !catalog?.tetOnly) {
      const target = await library("reference", spaceId, { ref: liveRef(environmentId, threadId) }, access.signal);
      result.spaceId = target.spaceId;
    }
    if (!result.parentThreadId && messageId !== undefined) {
      try {
        const includeQuestionAnswers = host.config?.environment?.capabilities?.questionAnswerSearch === true;
        const { thread, target } = await host.client.threads.readMessageContext({
          threadId, messageId, before: 0, after: 0,
          ...(includeQuestionAnswers && { includeQuestionAnswers: true }),
        });
        if (thread?.id !== threadId || thread.deletedAt || target?.messageId !== messageId) fail(404, "Message unavailable.");
      } catch (error) {
        // An inline HTML publication is anchored by its visible turn item, which has no chat message.
        if (error._tag !== "SeszatMessageNotFoundError" || !await findFile(host.client, ref)) throw error;
      }
    }
    if (!readable(ref) || host !== online(hosts, environmentId) || host.generation !== generation) fail(403, "Access changed.");
    return result;
  }
  function visibleThreads() {
    return [...hosts.values()].filter(granted).flatMap(host =>
      [...host.threads.keys()].map(id => liveRef(host.environmentId, id)));
  }
  async function library(method, space, params, signal) {
    if (!home) fail(503, "Connect to Tet to use your library.");
    const permitted = () => (readable(params.ref) || (["reference", "retryFileDelivery"].includes(method) && contactRef(params.ref))) &&
      readable(params.statement);
    if (!permitted()) fail(403, "Access to this computer is unavailable.");
    // Tet has its own sessions. A device can search only the threads it can still open.
    if (method === "search" || method === "fileSearch" || method === "askMemory" || method === "sendTet" || params.askMemory) {
      params = { ...params, visibleThreads: homeConfig.remote ? [] : visibleThreads() };
    }
    // Over a remote grant the home never searches a thread that the device names. The view asks for its files by version.
    if (method === "fileSearch" && homeConfig.remote && params.thread) return { items: [], nextOffset: null, incomplete: false, gaps: [] };
    const result = await home.call(method, space, params, signal);
    signal?.throwIfAborted();
    if (!permitted()) fail(403, "Access to this computer is unavailable.");
    if (method === "fileSearch" && result.items.some(({ match: { ref } }) => !readable(ref) && !contactRef(ref))) fail(403, "File access changed.");
    if (method === "search") return { ...result, hits: result.hits.filter(visible) };
    if (method === "askMemory" && !result.citations.every(visible)) fail(403, "Memory access changed.");
    return result;
  }
  // Whether the person turned off lookup_context in this conversation. Undefined where they cannot choose.
  function lookupOff(v) {
    const off = !homeOffline && !readOnly(v) && catalog?.lookupOff;
    if (!off) return;
    if (v.mode === "tet") return off.tet;
    if (v.mode === "thread" && v.ref && !v.parentThreadId) return off.threads.some(ref => threadKey(ref) === threadKey(v.ref));
  }
  function currentSpace(v) {
    if (v.mode === "tet") return v.spaceId || "personal";
    const ref = v.parentThreadId ? liveRef(v.environmentId, v.parentThreadId) : v.ref;
    return ref && placement.get(threadKey(ref)) || v.spaceId || "personal";
  }

  // A thread follows the Rules & Skills of Personal in every Space. The switches limit only what its agents find.
  const guided = id => id === "personal" || knownSpaces.has(id);
  const guidanceSpace = v => v.mode === "thread" ? "personal" : currentSpace(v);

  // A restored tab or a cross-thread link may name the live thread behind
  // the contact before the home has advertised it to the shell.
  function resolveContact(v) {
    if (v.mode !== "thread" || !v.ref || !catalog) return;
    if (!same(catalog.contact, v.ref)) return;
    v.mode = "tet";
    v.spaceId = "personal";
    v.choice = undefined;
  }

  // A first search shows what is ready. With `wait`, a repeat gives sleeping computers time to wake up.
  // Without a Space the owner searches all of them, whichever conversation is open.
  async function searchConversations({ spaceId, query, wait, own }, cancel, useHost = (host, run) => run(host)) {
    query = searchQuery(query);
    const signal = AbortSignal.any([access.signal, AbortSignal.timeout(12000), ...(cancel ? [cancel] : [])]);
    const currentHome = homeConfig;
    const connected = home && catalog && !homeOffline;
    async function searchHome(stop) {
      const { hits, gaps = [], partial: incomplete, missed = [] } = await library("search", spaceId ?? "personal", { query, ...(!spaceId && { everywhere: true }) }, stop);
      if (currentHome !== homeConfig || homeOffline) fail(409, "Access changed.");
      return { partial: incomplete ?? !!gaps.length, missed, hits: hits.flatMap(({ ref, text, title }) => {
        if (!ref.messageId || ref.source === "library" ||
            (ref.source === "seszat" && hosts.get(ref.environmentId)?.threads.get(ref.threadId)?.nested)) return [];
        const snippet = excerpt(text, query);
        const contact = ref.source === "tet" || contactRef(ref);
        return snippet ? [{ ref, text: snippet, title, contact }] : [];
      }) };
    }
    if (connected && !own && !homeConfig.remote && !catalog.tetOnly) {
      const { partial, missed, hits } = await searchHome(signal);
      return { partial, ...(missed.length && { missed }), hits: threadsFirst(hits) };
    }
    // Independent home and host grants never borrow one another's access.
    const missed = new Set();
    const miss = name => { if (name) missed.add(name); };
    let partial = !!currentHome && !connected;
    let truncated = false;
    if (own) partial = false;
    if (partial) miss("Tet");
    const sources = [...hosts.values()].filter(granted).sort((a, b) => Number(b.ready) - Number(a.ready));
    const contact = connected && !own ? home : null;
    if (contact) sources.unshift(contact);
    const answered = new Set();
    const groups = await readHosts(sources, async (source, stop) => {
      if (currentHome !== homeConfig) fail(409, "Access changed.");
      if (source === contact) {
        const [history, live] = await Promise.all([searchHome(stop), contact.call("contactSearch", spaceId ?? "personal", { query }, stop)]);
        answered.add(source);
        const livePartial = !!(live.partial && !live.truncated);
        const sourceMissed = [...history.missed, ...(livePartial ? ["Tet"] : [])];
        return { hits: [...history.hits.filter(hit => !hit.contact),
          ...live.hits.map(hit => ({ ...hit, title: "Tet", contact: true }))],
          partial: history.partial || livePartial, truncated: !!live.truncated, missed: sourceMissed };
      }
      const result = await useHost(source, host => search(host, stop));
      answered.add(source);
      return result;
    }, signal, 9000, wait ? 9000 : 1500);
    async function search(host, stop) {
      stop.throwIfAborted();
      const { environmentId, generation, catalogSynced: synced } = host;
      if (!synced || await Promise.race([synced, aborted(stop, host)]) !== true || stop.aborted ||
          host.catalogSynced !== synced || !host.ready || !granted(host)) fail(503, "Computer unavailable.");
      const threadIds = [...host.threads.values()].filter(row => {
        const ref = liveRef(environmentId, row.id);
        const key = threadKey(ref);
        // An explicit null means the home could not verify this thread.
        const source = placement.has(key) ? placement.get(key) : "personal";
        // Only a home that answers now can say where the threads of other Spaces are.
        return !row.nested && !contactRef(ref) && (source === (spaceId ?? "personal") || (home && catalog && !homeOffline &&
          knownSpaces.has(source) && (!spaceId || (knownSpaces.has(spaceId) && sees(knownSpaces.get(spaceId), knownSpaces.get(source))))));
      }).map(row => row.id);
      const matches = await searchThreads(host, threadIds, query);
      return { host, generation, synced, hits: matches };
    }
    if (currentHome !== homeConfig || (contact && (contact !== home || homeOffline))) fail(409, "Access changed.");
    if (groups.partial) {
      for (const source of sources) {
        if (!answered.has(source)) miss(source === contact ? "Tet" : source.name);
      }
    }
    const hits = groups.values.flatMap(({ host, generation, synced, hits, partial: missing, truncated: cut, missed: groupMissed }) => {
      partial ||= !!missing;
      truncated ||= !!cut;
      for (const name of groupMissed ?? []) miss(name);
      if (!host) return hits;
      if (!granted(host) || !host.ready || hosts.get(host.environmentId) !== host ||
          host.generation !== generation || host.catalogSynced !== synced) {
        partial = true;
        miss(host.name);
        return [];
      }
      return hits.map(hit => ({ ...hit, title: threadOf(host, hit.ref.threadId)?.title }));
    });
    return { partial: partial || groups.partial, ...(truncated && { truncated: true }), ...(missed.size && { missed: [...missed] }),
      hits: threadsFirst(hits.filter(hit => hit.contact ? hit.ref.source === "tet" || contactRef(hit.ref) : visible(hit))) };
  }
  // The home finds files by words in messages only where it can read them itself. On a computer that this device reaches with
  // its own grant, the device looks and then asks the home which of the versions it may see.
  async function findMessageFiles({ query, thread }, cancel) {
    const signal = AbortSignal.any([access.signal, ...(cancel ? [cancel] : [])]);
    const { hits, partial, missed = [] } = await searchConversations({ query, own: true }, signal, useHost);
    const found = [], gaps = new Set(missed), counts = new Map();
    let incomplete = partial;
    for (const { ref } of hits) counts.set(ref.environmentId, (counts.get(ref.environmentId) ?? 0) + 1);
    // Seszat stops at 50 messages, so more of them can hold a file.
    for (const [environmentId, count] of counts) if (count >= 50) gaps.add(hosts.get(environmentId)?.name);
    await parallel(hits.filter(({ ref }) => !thread || same(ref, thread)), 4, async ({ ref, text }) => {
      signal.throwIfAborted();
      const host = hosts.get(ref.environmentId);
      if (!granted(host) || !host.ready || !readable(ref)) return void gaps.add(host?.name);
      const { generation } = host;
      try {
        const include = host.config?.environment?.capabilities?.questionAnswerSearch === true;
        const { thread: row, target } = await host.client.threads.readMessageContext({ threadId: ref.threadId, messageId: ref.messageId,
          before: 0, after: 0, ...(include && { includeQuestionAnswers: true }) });
        if (hosts.get(ref.environmentId) !== host || host.generation !== generation || !granted(host) || !readable(ref)) return void gaps.add(host.name);
        if (row?.id !== ref.threadId || row.deletedAt || target?.messageId !== ref.messageId) return;
        const revisionIds = (target.attachments ?? []).map(file => readFileRef(file.fileRef))
          .filter(file => file?.delivery === "confirmed").map(file => file.revisionId);
        if (revisionIds.length) found.push({ ref: { source: "seszat", environmentId: ref.environmentId, threadId: ref.threadId, messageId: ref.messageId },
          text: excerpt(imageLabels(target.text ?? ""), query) ?? text, revisionIds });
      } catch (error) {
        if (error._tag !== "SeszatMessageNotFoundError") gaps.add(host.name);
      }
    });
    signal.throwIfAborted();
    gaps.delete(undefined);
    return { hits: found, partial: incomplete || gaps.size > 0, missed: [...gaps] };
  }
  // Tet names the threads closest in meaning only by ID. The list shows those it can already open.
  async function similarThreads({ spaceId, query }, cancel) {
    query = searchQuery(query);
    if (!home || !catalog || homeOffline) return { refs: [] };
    return home.call("similarThreads", spaceId ?? "personal", { query, ...(!spaceId && { everywhere: true }) },
      AbortSignal.any([access.signal, AbortSignal.timeout(12000), ...(cancel ? [cancel] : [])]));
  }
  async function resolveConversation({ ref, spaceId = "personal", contact }) {
    if (!ref?.messageId || ref.fileId !== undefined) fail(400, "Invalid message.");
    if (catalog && (["chatgpt", "backup"].includes(ref.source) || (!homeConfig.remote && !catalog.tetOnly && (contact || ref.source === "tet")))) {
      return library("reference", spaceId, { ref }, access.signal);
    }
    if (contact || ref.source === "tet") {
      const currentHome = home;
      if (!home || homeOffline) fail(503, "Tet is offline.");
      const target = await home.call("contactReference", spaceId, { ref }, access.signal);
      if (home !== currentHome || homeOffline || !target.contact || target.spaceId !== spaceId ||
          target.ref?.source !== ref.source || !same(target.ref, ref) ||
          target.ref.messageId !== ref.messageId) fail(403, "Contact access changed.");
      return target;
    }
    return resolve(ref, spaceId);
  }
  // Only a hosted page from before hidden Spaces were listed like the others still calls this.
  function stopListedThread({ environmentId, threadId }) {
    const host = online(hosts, environmentId);
    const row = host.threads.get(threadId);
    if (!row || row.nested || (!busy(row) && !row.runningSubagentCount)) fail(409, "This thread changed.");
    return host.client.threads.stop(threadId);
  }
  // For rows of a Space's page. One read for each thread, on its own computer, instead of opening them all as views.
  async function peekThreads({ environmentId, threadIds }, signal) {
    const host = online(hosts, environmentId);
    if (!Array.isArray(threadIds) || threadIds.length > 100) fail(400, "Invalid threads.");
    const rows = [];
    await parallel(threadIds, 4, async threadId => {
      if (!host.threads.has(threadId) || host.threads.get(threadId).nested || contactRef(liveRef(environmentId, threadId))) return;
      try { rows.push({ threadId, ...await peekThread(host.client, threadId) }); }
      catch { /* Its row still opens the thread. */ }
    });
    signal?.throwIfAborted();
    if (hosts.get(environmentId) !== host || !granted(host)) fail(403, "Access to this computer ended.");
    return rows;
  }
  // A chat continued on a work host only gets its older messages from the home.
  // Only the home can put a new thread in a Space other than Personal. One that is there goes on without it, since
  // its agent reaches other Spaces only through the home, which checks the switches itself.
  function needsHome(v) {
    return v.mode !== "thread" || (!v.ref && currentSpace(v) !== "personal") || (v.originRef && !(v.ref && pairedArchive(v)));
  }
  function pairedArchive(v) {
    // A thread that moved away from the home's own computer is answered where it is now.
    return imported(v) && (homeConfig?.remote || catalog?.tetOnly || (!!v.ref && !!catalog && v.environmentId !== catalog.homeEnvironmentId));
  }
  // An older home sends no context for a ChatGPT conversation and refuses to continue it.
  function canContinue(v) {
    return !!v.prefix && !isDocument(v.prefix) && !!(v.ref || v.prefix.context);
  }
  function readOnly(v) {
    return !!(v.live.readOnly || isDocument(v.prefix) || (imported(v) && !v.prefix) ||
      (pairedArchive(v) && !(canContinue(v) && granted(hosts.get(v.environmentId)))));
  }
  // Some cards offer choices only the host knows. Read them once per connection. A refusal is final,
  // an interrupted read repeats while the view is open.
  function withChoices(v, host, card) {
    if (card.kind === "handoff" && host?.ready) {
      const action = moveAction(v, host);
      if (action?.blocked === "update") return { ...card, unavailable: "Update Nostreka AI on this computer." };
      if (action?.blocked === "home") return { ...card, unavailable: "Tet must be online to keep this thread in its Space." };
    }
    const read = cardReads[card.kind];
    if (!read || !host?.ready || !hasThread(v)) return card;
    const { generation } = host;
    v.cardReads ??= new Map();
    let entry = v.cardReads.get(card.id);
    if (entry?.generation !== generation) {
      entry = { generation };
      v.cardReads.set(card.id, entry);
      read(host, v.ref.threadId).catch(async error => {
        if (error._tag === "ThreadHandoffError" || isEnvironmentAuthorizationError(error)) return { error: error.message };
        await delay(5000, undefined, { signal: v.cancel.signal });
      }).then(value => {
        if (v.cardReads.get(card.id) !== entry || !active(v)) return;
        if (value) entry.value = value;
        else v.cardReads.delete(card.id);
        push(v);
      }).catch(() => {});
    }
    return cardChoices(card, entry.value, hosts, host);
  }
  // The home cannot run threads. A client with its own work host may still reply there and take this chat along.
  function continuable(v) {
    return pairedArchive(v) && canContinue(v) && !v.live.readOnly;
  }
  // Only versions of the same view with unchanged access may share a live preview.
  // The host independently evaluates the actual provider policy on every request.
  function threadRead(v) {
    const host = hosts.get(v.environmentId);
    const thread = hasThread(v) && v.stream?.projection()?.thread;
    const instanceId = v.live.activeModel?.instanceId ?? thread?.modelSelection?.instanceId;
    const allowed = thread && thread.id === v.ref?.threadId && v.stream.threadId === thread.id &&
      host?.ready && granted(host) && host.readThreadResource && host.threadReadSignal && !host.threadReadSignal.aborted &&
      (thread.ownerSubject == null || thread.ownerSubject === host.person?.subject) &&
      host.config?.providers.some(p => p.instanceId === instanceId && supportedProvider(p)) &&
      host.threads.has(thread.id) &&
      !v.contactOnly && !v.live.archived && !v.live.error && !readOnly(v) &&
      !thread.applicationAgent && !thread.workflowRun && (!thread.linkOrigin || thread.linkOrigin.adopted) &&
      (!needsHome(v) || (catalog && !homeOffline));
    const key = allowed && JSON.stringify([host.generation, currentSpace(v), thread.id, thread.ownerSubject,
      thread.workspaceRoot, thread.runtimeMode, thread.interactionMode, thread.modelSelection?.instanceId,
      v.live.activeModel?.instanceId, v.live.steerRunId]);
    if (v.read && (!allowed || v.read.key !== key || v.read.stream !== v.stream ||
        v.read.host !== host || v.read.signal.aborted)) {
      v.read.stop.abort();
      v.read = undefined;
    }
    if (allowed && !v.read) {
      const stop = new AbortController();
      const signal = AbortSignal.any([v.cancel.signal, access.signal, host.threadReadSignal, stop.signal]);
      v.read = { key, host, stream: v.stream, threadId: thread.id, revision: randomUUID(), signal, stop };
    }
    return v.read;
  }
  function choiceFor(v, host, choice = v.choice) {
    if (v.mode !== "thread" || readOnly(v) || v.live.modelLocked) return { view: {} };
    const creating = !v.ref || (!direct(v) && !host?.threads.has(v.ref.threadId) && !v.live.modelSelection);
    if (!host?.ready || !granted(host) || (!creating && (!v.live.modelSelection || !readable(v.ref)))) {
      return { view: { modelRequired: true } };
    }
    return picker(host, v, creating, choice);
  }
  function permissionsFor(v, host, { selection }) {
    if (v.mode !== "thread" || v.ref || v.originRef || !host?.ready || !host.config || !granted(host)) return;
    return draftPermissions(host, v, selection, host.operate && !viewer(host));
  }
  // An older home needs a separate route for each edited Space. The operator verifies
  // and unlocks it independently of the Tet contact.
  function setGuidance(routeId, grant, disconnected = false) {
    const old = editors.get(routeId);
    old?.stop.abort(disconnected || grant ? Object.assign(new Error("Tet is offline."), { status: 503 }) :
      Object.assign(new Error("Editing access ended."), { status: 403 }));
    editors.delete(routeId);
    if (grant?.guidance.access === "edit") editors.set(routeId, { ...grant, stop: new AbortController() });
    // A disconnected channel may resume the same grant. Revocation ends access immediately.
    if (old && disconnected) editors.set(routeId, { guidance: old.guidance, stop: old.stop, offline: true });
    if (old && !grant && !disconnected) accessRevision++;
    for (const v of views.values()) {
      if (!guidanceHome(v)?.remote) continue;
      if (old && v.guidance?.editor === old) delete v.guidance;
      if ([old, grant].some(row => row?.guidance.homeEnvironmentId === catalog.homeEnvironmentId &&
          row.guidance.spaceId === guidanceSpace(v))) push(v);
    }
  }
  function editorFor(v) {
    if (!home || homeOffline || !homeConfig?.remote || !catalog?.available ||
        !guidanceHome(v)?.remote || v.contactOffline || readOnly(v) ||
        !catalog.spaces.some(s => s.id === guidanceSpace(v))) return;
    if (homeConfig.guidance) return home;
    return [...editors.values()].find(({ guidance }) =>
      guidance.homeEnvironmentId === catalog.homeEnvironmentId && guidance.spaceId === guidanceSpace(v));
  }
  async function remoteGuidance(v, method, params) {
    const { environmentId, spaceId, instanceId, ...fields } = params;
    const editorHome = home;
    const editor = editorFor(v);
    const edit = method === "editGuidance";
    function check() {
      ensure(v);
      const current = editorFor(v);
      if (homeOffline || editor?.offline || current?.offline) fail(503, "Tet is offline.");
      if (!editor || editor !== current || editorHome !== home || instanceId !== undefined ||
          v.environmentId !== environmentId || guidanceSpace(v) !== spaceId) fail(403, "Guidance access unavailable.");
    }
    check();
    if (edit && (v.guidance?.editor !== editor || v.guidance.home !== home ||
        !Number.isSafeInteger(fields.baseRevision) || fields.baseRevision > v.guidance.revision)) fail(409, "Reload this entry before applying your draft.");
    const passthrough = edit || method === "undoGuidance" || method === "resolveGuidanceProposal" ||
      ["listGitSources", "attachGitSource", "updateGitSourceScope", "refreshGitSource", "detachGitSource"].includes(method);
    const sent = passthrough
      ? fields
      : {
          ...(fields.sharing === true ? { sharing: true } : { context: fields.context }),
          ...(fields.guidanceFormat !== undefined ? { guidanceFormat: fields.guidanceFormat } : {}),
        };
    let value;
    if (editor === home) value = await home.call(method, spaceId, sent, v.cancel.signal).finally(check);
    else {
      const signal = AbortSignal.any([v.cancel.signal, editor.stop.signal]);
      const { status, data } = await editor.request({ method, spaceId, params: sent }, signal);
      check();
      if (status !== 200) fail(status, data.error);
      value = data.value;
    }
    if (value?.revision !== undefined) v.guidance = { home, editor, revision: value.revision };
    return value;
  }
  function hasStandaloneLibrary(host) {
    return !!(standalonePost && standaloneLibrary?.environmentId && host?.environmentId === standaloneLibrary.environmentId);
  }
  async function standaloneCall(method, params, signal) {
    if (!standalonePost) fail(403, "Guidance access unavailable.");
    const { status, data } = await standalonePost({ method, spaceId: "personal", params }, signal);
    if (status !== 200) fail(status, data?.error || "Guidance access unavailable.");
    return data.value;
  }
  function guidanceTargets(v, host) {
    const tet = v.mode === "tet" || (v.mode === "guidance" && !!home);
    if (homeConfig?.remote) {
      if (editorFor(v)) return [{ name: catalog.spaces.find(s => s.id === guidanceSpace(v)).name, unified: true }];
      return;
    }
    if ((!tet && v.mode !== "thread" && v.mode !== "guidance") || !granted(host) || (v.originRef && !hasThread(v)) || readOnly(v)) return;
    const owner = home ? hosts.get(catalog?.homeEnvironmentId) : host;
    if (!localOwner(owner, !!home)) return;
    if (tet) {
      const space = !homeOffline && !homeConfig?.remote && catalog?.spaces.find(s => s.id === currentSpace(v));
      return space ? [{ name: space.name, unified: true }] : undefined;
    }
    if (v.parentThreadId || v.live.modelLocked || !guided(currentSpace(v))) return;
    if (home && !homeOffline && catalog?.spaces.some(s => s.id === "personal"))
      return [{ name: host.name, unified: true }];
    if (!home && hasStandaloneLibrary(host)) return [{ name: host.name, unified: true, standalone: true }];
  }
  function ownsConversation(v, host) {
    const thread = hasThread(v) && v.stream?.projection()?.thread;
    return !!(thread && v.ref?.threadId === thread.id && v.stream.threadId === thread.id &&
      host?.ready && granted(host) && host.threads.has(thread.id) && !host.threads.get(thread.id).nested &&
      (thread.ownerSubject == null || thread.ownerSubject === host.person?.subject) &&
      !v.contactOnly && !thread.applicationAgent && !thread.workflowRun && (!thread.linkOrigin || thread.linkOrigin.adopted) && !v.live.modelLocked &&
      !v.live.archived && !v.live.error && !readOnly(v) && (!needsHome(v) || (catalog && !homeOffline)));
  }

  // A contact can receive work via the home even when this device has no
  // worker grant. Fetch metadata only for notifications in the loaded page.
  function syncWork(v) {
    if (v.mode !== "tet" || !v.ref || homeOffline || !contactRef(v.ref)) return;
    const targetThreadId = v.ref.threadId;
    const eventIds = v.live.messages.filter(m => m.eventId && same(m.ref, v.ref)).map(m => m.eventId);
    const spaceId = currentSpace(v);
    const key = JSON.stringify([libraryRevision, spaceId, targetThreadId, eventIds]);
    if (v.workSync?.key === key) return;
    clearTimeout(v.workSync?.retry);
    const sync = v.workSync = { key };
    library("contactWork", currentSpace(v), { targetThreadId, eventIds }, v.cancel.signal).then(result => {
      if (!active(v) || v.workSync !== sync || v.ref?.threadId !== targetThreadId) return;
      v.work = { targetThreadId, spaceId, matters: result.matters, jobThreads: result.jobThreads,
        files: Object.groupBy(result.files, f => f.eventId) };
      keepContact(v);
      watchJobs?.(v.id, result.jobThreads ?? [], v.cancel.signal);
      push(v);
    }).catch(() => {
      // An unchanged contact long-poll never pushes another snapshot.
      if (!active(v) || v.workSync !== sync) return;
      sync.retry = setTimeout(() => {
        v.workSync = null;
        syncWork(v);
      }, 3000);
    });
  }
  // A home or another computer knows a computer by its own name.
  const named = row => ({ ...row, name: hosts.get(row.environmentId)?.name ?? row.name });
  // Rules can name a computer. They match its own name, not the one from Fleet.
  const ownContext = context => context && { ...context, host: hosts.get(context.environmentId)?.ownName ?? context.host };
  function contactWork(v) {
    if (v.work && v.mode === "tet" && v.work.targetThreadId === v.ref?.threadId && v.work.spaceId === currentSpace(v) &&
        contactRef(v.ref)) return v.work;
  }
  function canRetryDelivery(v, file) {
    const { ref } = file;
    if (!retryable(file) || readOnly(v) || v.threadTab || ref?.source !== "seszat" || !same(ref, v.ref)) return false;
    if (v.contactOnly || ref.fileId?.startsWith("job-"))
      return !!(contactRef(ref) && !homeOffline && !v.contactOffline && file.canRetryDelivery);
    const host = hosts.get(ref.environmentId);
    return !!(host?.operate && readable(ref) && supportsRetry(host) &&
      (!viewer(host) || v.stream?.projection()?.thread?.ownerSubject === host.person.subject));
  }
  function messageFiles(v, message) {
    const files = message.eventId && same(message.ref, v.ref) && contactWork(v)?.files[message.eventId];
    return files ? files.map(({ id, name, mime, fileRef, delivery, fullSizeBytes, canRetryDelivery }) =>
      ({ id, name, mime, fileRef, delivery, fullSizeBytes, canRetryDelivery, ref: { ...message.ref, fileId: id } })) : message.files;
  }
  // A card's result files come with the card. The home keeps them under its result ID.
  function matterFiles(v, matter) {
    return matter.files?.map(file => ({ ...file, ref: { ...v.ref, messageId: matter.result, fileId: file.id } }));
  }
  function withRetry(v, file) {
    if (!file.delivery && !file.canRetryDelivery) return file;
    return { ...file, canRetryDelivery: canRetryDelivery(v, file) };
  }
  function matterResult(v, messageId) {
    for (const matter of contactWork(v)?.matters ?? []) {
      const result = matter.result === messageId && matter.files?.length ? matter : matter.replies?.find(reply => reply.result === messageId);
      if (result) return { id: messageId, ref: { ...v.ref, messageId }, files: matterFiles(v, result) };
    }
  }

  function canManageStorage(v) {
    return !!catalog?.canManageStorage && !homeOffline && !readOnly(v);
  }

  // The tasks a conversation and its subagents touched in one Space, open ones first.
  function threadTasks(spaceId, ids) {
    return (catalog?.taskLinks ?? []).filter(task => task.spaceId === spaceId && task.threadIds?.some(id => ids.includes(id)))
      .map(({ issue, title, closed }) => ({ ref: issue, title, closed: !!closed }))
      .toSorted((a, b) => a.closed - b.closed);
  }

  // Projects with an open task that a thread took up, or one that waits for the person's decision.
  function activeProjects() {
    return [...new Set([...(catalog?.taskLinks ?? []).filter(task => !task.closed), ...(catalog?.decisions ?? [])].map(task => task.spaceId))];
  }

  // An open native tab can outlive the work-host connection and its empty
  // first snapshot. Only reuse the descriptor already verified by Browser.
  function heldBrowser(v, host) {
    const saved = v.browserTab;
    if (!saved || !granted(host) || saved.threadId !== v.ref?.threadId || saved.environmentId !== v.environmentId ||
        saved.tab.remoteBrowser.peer !== host.browserOperator || saved.routeId !== host.routeId ||
        v.live.archived || v.live.error || readOnly(v)) return;
    if (!host.ready || host.suspended || !v.stream?.projection()?.thread || host.threadTabs?.pending)
      return saved.tab;
  }

  // A home that only runs Tet has no speech engine. Another of the person's computers transcribes there: this one
  // first, then the one that did it last, so the choice doesn't jump around.
  let lastVoice;
  function voices() {
    const rank = host => !host.routeId || host.loopback ? 0 : host.environmentId === lastVoice ? 1 : 2;
    return [...hosts.values()].filter(host => host.dictates && granted(host) && !host.suspended).sort((a, b) => rank(a) - rank(b));
  }
  async function askVoices(v, signal) {
    let answer;
    for (const { environmentId, name } of voices()) {
      const state = await useHost(hosts.get(environmentId), host =>
        host.dictation.state(AbortSignal.any([signal, AbortSignal.timeout(10_000)]))).catch(() => null);
      signal.throwIfAborted();
      ensure(v);
      if (state?.ready) {
        v.voice = lastVoice = environmentId;
        return { ...state, environmentId, computer: name };
      }
      if (state) answer ??= { ...state, environmentId, computer: name };
    }
    return answer ?? fail(503, "The computer that transcribes is offline.");
  }

  function canDictate(v) {
    if (v.mode === "tet" && v.contactOnly) return !readOnly(v) && voices().length > 0;
    const host = hosts.get(v.environmentId);
    return !!(host?.ready && granted(host) && host.dictation && host.config?.environment.capabilities.dictationChoice &&
      !v.contactOnly && !readOnly(v));
  }

  // A thread outside a project works in a scratch folder. Older hosts cannot search.
  function canSearchFiles(v) {
    return !!(threadRead(v) && v.live.projectId && hosts.get(v.environmentId)?.config?.environment.capabilities.threadFileSearch);
  }

  // Tet's conversation keeps none of this. Only the thread's owner can change it.
  function statusView(v, host, owner, chosen) {
    const { limit, context, goal } = v.live;
    if (v.mode !== "thread") return { limit: undefined, context: undefined, goal: undefined };
    const provider = selection => host?.config?.providers?.find(p => p.instanceId === selection?.instanceId);
    const current = provider(v.live.modelSelection);
    return { context, limit: owner ? limit : undefined,
      goal: goal && { ...goal, ...(owner && goalControls(goal, current?.driver, v.live.running)) },
      commands: owner || (!v.ref && !v.originRef && host?.ready) ? threadCommands({
        started: owner && v.live.messages.length > 0, current, next: provider(chosen.selection) ?? current,
        freshContext: host.config?.environment.capabilities.freshContext }) : undefined };
  }

  // The home has to learn where a thread went to keep it in its Space, or to keep an imported chat with it.
  // The project of the thread, or the one chosen for a new one, while it is in the same Space.
  function spaceProject(v) {
    if (v.mode === "tet" || v.mode === "spaces") return;
    const id = v.ref ? catalog?.assignments?.find(a => same(a.ref, v.ref))?.projectId :
      v.originRef ? catalog?.history?.find(h => same(h.ref, v.originRef))?.projectId : v.spaceProjectId;
    return id && catalog?.spaces?.find(s => s.id === id && s.parentId === currentSpace(v))?.id;
  }
  const mustReserveMove = v => currentSpace(v) !== "personal" || !!v.originRef;
  // The home also carries the project over. A computer that cannot reserve still moves a thread of Personal.
  const reservesMove = (v, reservation) => mustReserveMove(v) || !!(spaceProject(v) && reservation && catalog?.handoffs);
  function moveAction(v, host) {
    if (!hasThread(v) || !host?.ready || !granted(host) || v.parentThreadId || readOnly(v) ||
        catalog?.assignments.some(a => a.helper && same(a.ref, v.ref)) ||
        v.live.archived || v.live.error || v.contactOnly || viewer(host) ||
        managedCapabilityDenial(host.config?.managedPolicy, "linkedEnvironments")) return;
    const thread = v.stream?.projection()?.thread;
    const row = host.threads.get(v.ref.threadId);
    if (!thread || thread.id !== v.ref.threadId || !row || row.recipient || row.fenced || row.nested ||
        thread.applicationAgent || thread.delegatedFrom || thread.workflowRun || (thread.ownerSubject != null && thread.ownerSubject !== host.person?.subject) ||
        (thread.handoff && thread.handoff.state !== "failed")) return;
    const capabilities = host.config?.environment.capabilities;
    const reservation = !!capabilities?.threadHandoffReservation;
    const blocked = homeConfig && (!catalog || homeOffline || listed[threadKey(v.ref)] == null) ? "home" :
      !capabilities?.peerLinks || (homeConfig && mustReserveMove(v) && (!reservation || !catalog.handoffs)) ||
      (v.originRef && !catalog?.continuationsFollow) ? "update" :
      row.subagentsWorking || row.runningSubagentCount ? "agents" :
      row.handoffBlocked || v.live.running || busy(row) || v.outbox.sending || v.outbox.checking ? "working" : undefined;
    return { blocked, reservation };
  }

  function checkMove(v, host, answering = false) {
    const action = moveAction(v, host);
    if (action?.blocked === "home") fail(409, "Tet must be online to keep this thread in its Space.");
    if (action?.blocked === "update") fail(409, "Update Nostreka AI on this computer.");
    if (!action || (action.blocked && !(answering && action.blocked === "working"))) fail(409, "This thread cannot move now.");
    return action;
  }

  // The question and its page show in documents of their own, so the question's hears from Browser through here whether the
  // page is back. Nothing is asked while no page request waits.
  const pageRecords = new Map();
  let recordsWanted = "", reading = false, again = false;
  const pagesAsked = v => [...v.live.requests ?? [], ...childCards(v), ...contactWork(v)?.matters?.map(m => m.request) ?? []]
    .flatMap(card => card?.page?.remoteBrowser ? [card.page.remoteBrowser] : []);
  async function readPageRecords() {
    again = true;
    if (reading) return;
    reading = true;
    try {
      while (again) {
        again = false;
        const wanted = Map.groupBy([...views.values()].flatMap(pagesAsked), remote => remote.browser);
        const changed = new Set();
        for (const [id, remotes] of wanted) {
          const service = browserHosts.get(id);
          const tabs = new Set(remotes.map(remote => remote.tab));
          for (const [tab, holder] of service ? await pageHolders(service, tabs).catch(() => []) : []) {
            if (JSON.stringify(pageRecords.get(tab)) !== JSON.stringify(holder)) changed.add(tab);
            pageRecords.set(tab, holder);
          }
        }
        const asked = new Set([...wanted.values()].flat().map(remote => remote.tab));
        for (const tab of pageRecords.keys()) if (!asked.has(tab)) pageRecords.delete(tab);
        if (changed.size) for (const v of views.values()) if (pagesAsked(v).some(remote => changed.has(remote.tab))) push(v);
      }
    } finally { reading = false; }
  }
  function watchPages() {
    const wanted = [...new Set([...views.values()].flatMap(pagesAsked).map(remote => remote.tab))].sort().join();
    if (wanted === recordsWanted) return;
    recordsWanted = wanted;
    if (wanted) void readPageRecords();
  }

  function state(v) {
    const host = hosts.get(v.environmentId);
    const spaceId = currentSpace(v);
    if (v.mode === "space") return {
      projectsVersion: catalog?.projectsVersion, projectHome: catalog?.projectHomeVersion === 1 || undefined,
      mode: v.mode, folder: v.section?.folder, fileList: v.section?.fileList, document: v.section?.name ? v.section : undefined, issue: v.section?.issue,
      threadTasks: Array.isArray(v.section?.threads) ? threadTasks(spaceId, v.section.threads) : undefined,
      all: v.all, show: v.show, environmentId: v.environmentId, spaceId, spaces: catalog?.spaces ?? [], activeProjects: activeProjects(),
      accessRevision, offline: !catalog || homeOffline, readOnly: readOnly(v), messages: [],
      keepsDeliveries: catalog?.fileDeliveryVersion === 1 || undefined, copiesFiles: catalog?.fileCopiesVersion === 1 || undefined, searchesFiles: catalog?.fileSearchVersion === 1 || undefined,
      canManageStorage: canManageStorage(v), storageTransport: homeOffline ? home?.transport() : undefined,
      localFiles: !!homeConfig?.socket && localOwner(hosts.get(catalog?.homeEnvironmentId), true) &&
        (catalog?.spaces.find(s => s.id === spaceId)?.storageHostId ?? catalog?.defaultStorageHostId ?? catalog?.homeEnvironmentId) === catalog?.homeEnvironmentId,
    };
    const archive = imported(v);
    const { modelSelection, activeModel, ...live } = v.live;
    const inspectable = hasThread(v) && !!v.stream;
    if (live.modelLocked && host?.config) live.model = modelLabel(host.config, modelSelection);
    const owner = ownsConversation(v, host);
    const current = owner && threadOf(host, v.ref.threadId);
    v.lastPullRequests = current?.pullRequests;
    const move = moveAction(v, host);
    v.lastMoveBlock = move?.blocked;
    v.lastTabs = host?.threads.get(v.ref?.threadId)?.tabs;
    // A Tet grant names the jobs. Only an independent work-host session
    // supplies their live pages and opens the viewer.
    const withFiles = item => item.result ? { ...item, files: matterFiles(v, item)?.map(file => withRetry(v, file)) } : item;
    const matters = contactWork(v)?.matters?.map(matter => ({
      ...withFiles(matter), replies: matter.replies?.map(withFiles),
      ...(matter.adopted && { adopted: { ...matter.adopted, host: hosts.get(matter.thread?.environmentId)?.name ?? matter.adopted.host } }),
    }));
    const jobThreads = !homeOffline && !v.contactOffline && !readOnly(v) && contactWork(v)?.jobThreads;
    const pages = native && jobThreads && jobThreads.flatMap(job => {
      const worker = hosts.get(job.environmentId);
      if (!worker?.ready || !granted(worker) || (worker.mediaAllowed && !worker.mediaAllowed())) return [];
      return (worker.threads.get(job.threadId)?.tabs ?? []).filter(t => t.kind === "preview").map(t => ({ ...t, job }));
    });
    const held = heldBrowser(v, host);
    const connectedTab = !!(held && v.threadTab);
    const threadTabs = held ? [held] :
      current && !current.settledAt ? current.tabs ?? [] : pages?.length ? pages : undefined;
    if (v.browserTab) {
      const current = matchMediaTab(threadTabs, v.browserTab.tab);
      if (!current?.remoteBrowser || current.remoteBrowserState === "expired") v.browserTab = undefined;
    }
    if (v.viewer) {
      const tab = matchMediaTab(threadTabs, v.viewer.tab);
      if (!tab || tab.remoteBrowserState === "expired" || tab.openedAt !== v.viewer.tab.openedAt ||
          tab.sessionThreadId !== v.viewer.tab.sessionThreadId) stopViewer(v);
    }
    const deliveryHost = host?.config?.environment?.capabilities?.fileDeliveryVersion === 1;
    const projectId = v.ref && live.projectId !== undefined ? live.projectId : v.projectId;
    const chosen = choiceFor(v, host);
    const commandRow = v.mode === "thread" && !v.threadTab && v.ref && granted(host) &&
      threadOf(host, v.ref.threadId);
    v.lastCommands = commandRow?.backgroundCommands;
    v.lastDictation = canDictate(v);
    const handoff = hasThread(v) ? handoffStatus(v.stream?.projection()?.thread.handoff) : undefined;
    return {
      backgroundCommands: v.lastCommands, commandAccess: !!owner,
      handoff: handoff && { ...handoff, label: hosts.get(handoff.environmentId)?.name ?? handoff.label },
      moveAction: move,
      ...live, ...v.panel, inspectable: inspectable || connectedTab, workLog: inspectable ? live.workLog : undefined, canFork: owner,
      pullRequests: v.mode === "thread" && !v.threadTab ? current?.pullRequests : undefined,
      threadTabs, threadTab: v.threadTab, parentThreadId: v.parentThreadId, nativeTabs: !!native, jobThreads: jobThreads || undefined,
      deliveryHost,
      projectsVersion: catalog?.projectsVersion,
      spaceProjectId: spaceProject(v),
      canAttachRevision: catalog?.fileDeliveryVersion === 1 && !homeOffline &&
        (v.mode === "tet" || deliveryHost) &&
        catalog.files?.some(f => f.spaceId === spaceId && f.fileRef?.delivery === "confirmed"),
      canChooseFiles: catalog?.fileSearchVersion === 1 && !homeOffline || undefined,
      // An older engine drops the list of chosen files without a word, so the composer asks for this first.
      canReferenceFiles: v.mode !== "tet" || catalog?.fileSearchVersion === 1,
      readRevision: threadRead(v)?.revision, fileSearch: canSearchFiles(v) || undefined, dictation: v.lastDictation || undefined,
      matters,
      helper: direct(v) && !homeOffline ? catalog?.assignments.find(a => a.spaceId === spaceId && same(a.ref, v.ref))?.helper : undefined,
      integrationActions: v.mode === "tet" && catalog?.contact && !homeOffline ?
        catalog.integrationActions?.filter(a => a.origin?.threadId === catalog.contact.threadId) : undefined,
      entrusted: v.mode === "tet" && !homeOffline ? catalog?.entrusted : v.panel.entrusted,
      collections: v.mode === "tet" && !homeOffline ? catalog?.collections : undefined,
      pageRevision: v.mode === "tet" ? catalog?.pageRevision : undefined,
      memoryRevision: memoryRevision(v), guidanceHome: guidanceHome(v), lookupOff: lookupOff(v),
      requests: v.contactOnly && !catalog?.tetQuestions ? [] :
        [...live.requests.map(card => withChoices(v, host, card)), ...childCards(v)],
      // What a page needs to know about its requests, see hear in client/view/pages.js.
      childMarks: v.mode === "thread" && host?.ready && v.ref && modelSelection ? childMarks(v, host) : undefined,
      requestsOver: v.requestsOver,
      pageRecords: native && pagesAsked(v).flatMap(remote => pageRecords.has(remote.tab) ? [{ remote, holder: pageRecords.get(remote.tab) }] : []) || undefined,
      mode: v.mode, section: v.section, query: v.query, accessRevision,
      watches: v.panel.watches?.filter(visible),
      jobs: v.panel.jobs?.filter(job => visible(job) && !matters?.some(m => same(m.thread, job.ref))),
      notifications: v.panel.notifications?.filter(visible),
      unreadEvents: v.mode === "tet" ? catalog?.unreadEvents : undefined,
      recordKind: hasThread(v) || v.prefix?.recordKind === "conversation" ? undefined : v.prefix?.recordKind, archived: live.archived ?? v.prefix?.archived,
      ...chosen.view, ...statusView(v, host, owner, chosen), permissions: permissionsFor(v, host, chosen),
      loading: v.contactOnly ? v.contactOffline === undefined && !v.live.messages.length : !!v.ref && (direct(v) || !!v.stream) && !modelSelection && !live.error,
      title: v.mode === "tet" ? "Tet" : host?.threads.get(v.ref?.threadId)?.title || v.prefix?.title || live.title || "New thread",
      host: host?.name || "Seszat", spaceId, spaces: catalog?.spaces ?? [personal],
      activeProjects: v.mode === "spaces" ? activeProjects() : undefined,
      environmentId: v.environmentId, threadId: v.ref?.threadId ?? v.originRef?.threadId,
      projectId, project: host?.projects.find(p => p.id === projectId)?.title || (v.originRef?.source === "backup" ? "Nostreka" : archive ? "ChatGPT" : "No folder"),
      contactOnly: v.contactOnly, guidanceTargets: guidanceTargets(v, host),
      offline: (v.contactOnly ? !catalog?.available || v.contactOffline :
        !connectedTab && !(homeConfig?.remote && (v.mode === "spaces" || archive)) && !host?.ready) ||
        !!(needsHome(v) && (!catalog || homeOffline)), readOnly: readOnly(v), continuable: continuable(v) || undefined,
      ...(paused(v) && { reconnecting: true }),
      // Only another computer can be asleep. This one is restarting its host.
      remoteHost: !!(v.contactOnly || (homeOffline && needsHome(v)) ? homeConfig?.remote : host?.routeId && !host.loopback),
      unconfirmed: v.outbox.pending?.unconfirmed,
      canWait: canWait(v) || undefined, waiting: waitingFor(v),
      homeOffline: !!(homeOffline && needsHome(v)), guidanceOffline: homeOffline || !!editorFor(v)?.offline,
      canManageStorage: v.mode === "spaces" && canManageStorage(v),
      storageTransport: v.mode === "spaces" && homeOffline ? home?.transport() : undefined,
      feeds: catalog?.feeds ?? [], libraryAvailable: !!catalog && !homeOffline,
      canCurateModels: v.mode === "thread" && !!catalog && !homeOffline,
      libraryRevision: v.mode === "spaces" ? (spaceId === "personal" ? personalFiles : libraryRevision) : undefined,
      messages: (v.prefix?.messages || []).concat(live.messages.map(message => {
        const files = messageFiles(v, message);
        if (message.eventId) return { ...message, files: files?.map(file => withRetry(v, file)) };
        if (files?.length) message = { ...message, files: files.map(file =>
          // Without a home this computer doesn't know the Space of a thread, so the reference keeps its own.
          messageFile(catalog ? spaceId : readFileRef(file.fileRef)?.spaceId ?? spaceId, withRetry(v, file))) };
        if (message.queuedRunId && hasThread(v) && host?.config) {
          const run = v.stream?.projection()?.runs.find(r => r.id === message.queuedRunId);
          return { ...message, queuedModel: modelLabel(host.config, run?.modelSelection ?? modelSelection) };
        }
        const ref = message.agentRef;
        if (!ref) return message;
        if (!readable(ref)) return { ...message, agentRef: undefined };
        const sender = hosts.get(ref.environmentId).threads.get(ref.threadId);
        return { ...message, author: sender.title || message.author };
      })),
      hasOlder: !!(live.hasOlder || v.prefix?.cursor),
      running: !!(v.pendingRun || live.running), activity: v.pendingRun ? v.activity : live.activity,
      promptSuggestion: v.stream?.promptSuggestion?.(),
      focusId: v.focusId ?? live.focusId,
    };
  }
  function push(v) {
    if (v.mode === "guidance" || !active(v)) return;
    if (native) watchPages();
    syncWork(v);
    // Once the attempt is queued or running, the failed turn stops offering it. Withdrawing it offers it anew.
    if (!v.live.messages.some(m => m.id === v.retry?.failedId && m.error?.retryMessageId)) v.retry = undefined;
    const next = state(v);
    // Messages that load after the card would push it out of view.
    if (v.focusCard && v.live.messages.length && next.integrationActions?.some(a => "integration/" + a.id === v.focusCard)) {
      next.focusId = v.focusCard;
      v.focusCard = undefined;
    }
    v.lastSuggestion = next.promptSuggestion;
    emit("view", { id: v.id, update: { type: "state", state: next } });
    // Panel updates can arrive before the first page. Keep the requested
    // message for followContact and its history cursor until it is visible.
    if (v.focusId && next.messages.some(message => message.id === v.focusId)) v.focusId = undefined;
    delete v.live.focusId;
  }
  // An approval is drawn from the catalog, so its card has no message to ask the home for.
  const isCard = id => !!id?.startsWith("integration/");
  function close(id, clear = false, keepDraft = false) {
    const v = views.get(id) ?? browserViews.get(id);
    if (!v) return;
    browserViews.delete(id);
    views.delete(id);
    clearTimeout(v.workSync?.retry);
    stopViewer(v);
    v.stream?.stop();
    v.pendingRun?.abort();
    v.cancel.abort();
    for (const abort of v.uploads?.values() ?? []) void abort().catch(() => {});
    if (clear) emit("view", { id, update: { type: "clear", ...(keepDraft && { keepDraft }) } });
  }
  async function panel(v) {
    if (!catalog || v.mode === "guidance" || v.mode === "thread" || v.mode === "space") return;
    const s = currentSpace(v);
    const data = await library("panel", s, {}, v.cancel.signal);
    if (!active(v) || s !== currentSpace(v)) return;
    v.panel = data;
    push(v);
  }
  // A synced tab or a thread that just arrived here names only the thread. The home knows which imported chat it continues.
  async function joinArchive(v) {
    if (!direct(v) || !v.ref || v.parentThreadId || v.threadTab || v.joining || v.prepared || v.outbox.sending || v.outbox.pending || homeOffline) return;
    const row = catalog?.history?.find(row => same(row.live, v.ref) && ["chatgpt", "backup"].includes(row.ref.source));
    if (!row) return;
    v.joining = true;
    try {
      const page = await library("history", currentSpace(v), { ref: row.ref }, v.cancel.signal);
      ensure(v);
      if (!same(page.live, v.ref) || v.prepared || v.outbox.sending || v.outbox.pending) return;
      historical(page);
      v.originRef = row.ref;
      v.prefix = page;
      push(v);
    } finally { v.joining = false; }
  }
  function historical(page) {
    // Imported text, authors and cards are records. Only live messages supply actionable citations.
    for (const message of page.messages) {
      message.historical = true;
      message.group = page.recordKind === "group-chat";
      message.canReact = false;
      delete message.citations;
    }
  }
  async function history(v, older = false) {
    const page = await library("history", currentSpace(v), older ? v.prefix.cursor : { ref: v.originRef }, v.cancel.signal);
    ensure(v);
    historical(page);
    if (older) {
      v.prefix.messages.unshift(...page.messages);
      v.prefix.cursor = page.cursor;
    } else {
      // The chat moved on to another computer. This tab still shows the thread it left there.
      if (v.asked && page.live && !same(page.live, v.asked)) {
        v.originRef = undefined;
        v.ref = v.asked;
        return;
      }
      v.prefix = page;
      // A home archive can name a continuation on a separately granted host.
      v.ref = isDocument(page) ? null : page.live;
      if (v.ref && !v.contactOnly) v.environmentId = v.ref.environmentId;
    }
  }
  function dropWarm(key) {
    const entry = warmed.get(key);
    if (!entry) return;
    warmed.delete(key);
    clearTimeout(entry.timer);
    entry.stream.stop();
  }
  function dropWarmForHost(environmentId, removed) {
    for (const [key, entry] of warmed) {
      if (entry.host.environmentId === environmentId &&
          (!removed || removed.includes(entry.threadId))) dropWarm(key);
    }
  }
  function warm({ environmentId, threadId, focusId } = {}) {
    if (!environmentId || !threadId) return false;
    const host = hosts.get(environmentId);
    if (!host?.ready || !granted(host) || host.threads.get(threadId)?.nested) return false;
    const key = threadKey({ environmentId, threadId });
    const existing = warmed.get(key);
    if (existing && existing.host === host && existing.generation === host.generation) {
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => dropWarm(key), 10_000).unref();
      if (focusId) existing.stream.focus(focusId);
      return true;
    }
    dropWarm(key);
    while (warmed.size >= 4) dropWarm(warmed.keys().next().value);
    const entry = {
      host, generation: host.generation, threadId, live: empty(),
      files: null, removed: false, listener: null,
      timer: setTimeout(() => dropWarm(key), 10_000).unref(),
    };
    entry.stream = followThread(host, threadId, focusId, data => {
      if (entry.listener) return entry.listener(data);
      if (data.removed) {
        entry.removed = true;
        dropWarm(key);
        return;
      }
      const { files, ...rest } = data;
      if (files) entry.files = files;
      Object.assign(entry.live, rest);
    }, copyOf(host, threadId));
    warmed.set(key, entry);
    return true;
  }
  const copyOf = (host, threadId) => saved?.keeps(host) ? saved.thread(host, threadId) : undefined;
  async function showCopy(v, host) {
    const current = () => active(v) && !v.stream && !v.live.modelSelection && granted(host) && hosts.get(v.environmentId) === host;
    const { threadId } = v.ref;
    const copy = current() && await copyOf(host, threadId);
    const live = copy && await savedThread(host, copy);
    if (!live || !current() || v.ref?.threadId !== threadId) return;
    Object.assign(v.live, live);
    push(v);
  }
  // Tet's last known conversation, from before this launch or from a view closed since.
  let contactCopy;
  function showContact(v) {
    if (v.mode !== "tet" || v.originRef || !contactCopy || !homeConfig?.remote || !same(catalog?.contact, contactCopy.page.ref)) return false;
    const { ref, ...live } = contactCopy.page;
    Object.assign(v, { contactOnly: true, environmentId: catalog.homeEnvironmentId, ref, live, work: contactCopy.work });
    return true;
  }
  function keepContact(v) {
    if (!saved || !homeConfig?.remote || v.originRef || !v.ref) return;
    const { focusId, ...live } = v.live;
    const messages = live.messages.slice(-contactKept);
    contactCopy = { page: { ...live, ref: v.ref, messages, hasOlder: live.hasOlder || messages.length < live.messages.length }, work: v.work };
    saved.saveHome("contact", contactCopy);
  }
  function subscribe(v) {
    const host = hosts.get(v.environmentId);
    if (!active(v) || v.mode === "spaces" || v.mode === "space") return;
    if (v.mode === "tet" && catalog && (homeConfig.remote || catalog.tetOnly || !granted(host) || v.contactOnly)) {
      if ((v.contactOnly && v.stream) || !home) return;
      v.stream?.stop();
      v.resume = undefined;
      v.contactOnly = true;
      v.contactOffline = undefined;
      v.environmentId = catalog.homeEnvironmentId;
      v.stream = followContact(home, v.spaceId, v.originRef ? undefined : v.focusId, page => {
        const back = page && v.contactOffline;
        v.contactOffline = !page;
        if (page) {
          const { ref, version, ...live } = page;
          v.ref = ref;
          v.live = live;
          keepContact(v);
        }
        push(v);
        if (back) leaveAll(entry => entry.mode === "tet");
      }, () => {
        contactCopy = undefined;
        saved?.forgetHome();
        dropMessages(entry => entry.mode === "tet" && entry.environmentId === v.environmentId);
        close(v.id, true);
      });
      return;
    }
    if (!v.ref || v.stream?.threadId === v.ref.threadId) return;
    if (!host?.ready) return void showCopy(v, host).catch(() => {});
    // Tet can return a reserved ID before launch. The host's shell update calls subscribe again.
    if ((v.mode === "tet" || v.originRef) && !host.threads.has(v.ref.threadId)) return;
    v.stream?.stop();
    const id = v.ref.threadId;
    const focus = v.originRef?.messageId ? undefined : v.focusId;
    const keep = ({ messages, reconnecting, running }) => {
      const checkpoint = messages && !reconnecting && saved?.keeps(host) && v.stream.checkpoint();
      if (checkpoint) saved.saveThread(host, id, checkpoint, !running);
    };
    const handle = data => {
      if (!active(v) || v.ref?.threadId !== id) return;
      if (data.removed) {
        saved?.forget(host.environmentId, id);
        return close(v.id, true);
      }
      const { files, ...rest } = data;
      keep(rest);
      if (files && (files.length || v.documents)) {
        const refs = rest.messages.flatMap(message => message.files).filter(file => file.publishedHeight).map(file => file.ref);
        const documents = { environmentId: v.environmentId, threadId: id, files, refs };
        const signature = JSON.stringify(documents);
        if (signature !== v.documents) {
          v.documents = signature;
          emit("documents", documents);
        }
      }
      Object.assign(v.live, rest);
      if (ownsConversation(v, host)) host.threadTabs?.edited(id, rest.workLog);
      push(v);
    };
    const key = threadKey(v.ref);
    const pre = !v.parentThreadId && warmed.get(key);
    if (pre && pre.host === host && pre.generation === host.generation && !pre.removed) {
      warmed.delete(key);
      clearTimeout(pre.timer);
      v.stream = pre.stream;
      v.resume = undefined;
      pre.listener = handle;
      if (pre.files) {
        const refs = (pre.live.messages ?? []).flatMap(message => message.files).filter(file => file.publishedHeight).map(file => file.ref);
        const documents = { environmentId: v.environmentId, threadId: id, files: pre.files, refs };
        v.documents = JSON.stringify(documents);
        emit("documents", documents);
      }
      Object.assign(v.live, pre.live);
      keep(pre.live);
      if (ownsConversation(v, host)) host.threadTabs?.edited(id, pre.live.workLog);
      if (focus && !v.live.messages.some(message => message.id === focus)) v.stream.focus(focus);
      return;
    }
    v.stream = followThread(host, id, focus, handle, v.resume ?? copyOf(host, id), v.parentThreadId);
    v.resume = undefined;
  }

  // The person started the parent, not its subagents, so what only the person can answer also waits in the parent. A summary
  // is only a reason to read a subagent: it can be behind, and names one request at most. Only a reading that started with a
  // request and came back without it ends that request.
  const subagents = (v, host) => [...host.threads.values()].filter(row => row.parentId === v.ref.threadId);
  const childCards = v => [...v.children?.values() ?? []].flatMap(child => child.cards);
  function readChildren(v, host) {
    if (!hasThread(v) || !host?.ready) return;
    const children = v.children ??= new Map();
    const rows = granted(host) ? subagents(v, host).filter(row => !row.recipient) : [], listed = new Set(rows.map(row => row.id));
    for (const id of children.keys()) if (!listed.has(id)) children.delete(id);
    // A page opened again moves its question to the new tab without another change to the child.
    const tabs = (host.threads.get(v.ref.threadId)?.tabs ?? []).flatMap(tab => tab.kind === "preview" ? tab.tabId : []);
    for (const row of rows) {
      let child = children.get(row.id);
      if (!row.waits && !child) continue;
      if (!child) children.set(row.id, child = { cards: [], reads: 0 });
      const wanted = row.waits || child.cards.length ? ["read", row.waits, ...tabs].join("\n") : "";
      // A reading through an earlier connection may never come back, and a new one is a reason to repeat what failed.
      const last = child.reading ?? child.failed;
      if (last && last.generation !== host.generation) child.reading = child.failed = child.wanted = undefined;
      if (child.wanted === wanted || child.failed && child.failed.waits === row.waits) continue;
      child.wanted = wanted;
      child.known = !wanted;
      if (wanted && !child.reading) void readChild(v, host, row, child, tabs);
    }
  }
  async function readChild(v, host, { id, title, waits }, child, tabs) {
    const { wanted, cards: before } = child, turn = { generation: host.generation, waits }, current = () => active(v) && v.children.get(id) === child;
    const again = delay => child.timer = setTimeout(() => {
      if (!current()) return;
      child.wanted = child.failed = undefined;
      readChildren(v, hosts.get(v.environmentId));
    }, delay).unref();
    clearTimeout(child.timer);
    child.reading = turn;
    child.failed = undefined;
    let cards;
    try {
      const { projection } = await host.client.threads.getSnapshot(id, { bounded: true });
      // Its parent agent answers any other question.
      cards = pendingRequests(projection).filter(forPerson).map(r => ({ ...r, childId: id, job: title }));
    } catch {}
    if (!current() || child.reading !== turn) return;
    child.reading = undefined;
    if (!cards) {
      // It ends nothing. Only its own next change, a new connection or some time reads this one again.
      child.failed = turn;
      again(5000);
      return readChildren(v, hosts.get(v.environmentId));
    }
    const pending = new Set(cards.map(card => card.id));
    const over = before.flatMap(card => pending.has(card.id) ? [] : card.id);
    if (over.length) v.requestsOver = [...v.requestsOver ?? [], ...over];
    child.cards = cards;
    child.reads++;
    child.known = child.wanted === wanted;
    // The new tab can be listed a moment before Seszat moves the question there.
    const behind = cards.some(card => card.page && !tabs.includes(card.page.tabId));
    if (behind && !child.behind) again(2000);
    child.behind = behind;
    if (!child.known) child.wanted = undefined;
    readChildren(v, hosts.get(v.environmentId));
    push(v);
  }
  // Which subagents this view has nothing left to read of, and a mark that changes with whatever could make a page that
  // still holds a request of theirs ask again.
  const childMarks = (v, host) => Object.fromEntries(subagents(v, host).flatMap(row => {
    const child = v.children?.get(row.id);
    return row.recipient || (child ? child.known : !row.waits) ? [[row.id, [host.generation, child?.reads, row.waits].join(":")]] : [];
  }));
  async function waitingRequests(v, askerId) {
    if (!hasThread(v)) fail(409, "Thread changed.");
    const host = online(hosts, v.environmentId);
    if (askerId !== v.ref.threadId && host.threads.get(askerId)?.parentId !== v.ref.threadId) fail(404, "Thread unavailable.");
    const { projection } = await host.client.threads.getSnapshot(askerId, { bounded: true });
    return projection.runtimeRequests.filter(row => row.status === "pending").map(row => row.id);
  }

  function refresh() {
    if (!home) return Promise.resolve();
    const current = {};
    latestRefresh = current;
    current.done = loadCatalog(current);
    return current.done;
  }
  async function loadCatalog(current) {
    const threads = visibleThreads();
    const base = catalog;
    // A copy saved before digests were stripped names lists that it lacks.
    const have = base?.marks && Object.fromEntries(Object.entries(base.marks).filter(([name]) => base[name]));
    // The server of the web app reads this for every home. Only an open page means that somebody uses the web app.
    const client = native
      ? (through || desktopInfo ? { app: "desktop", ...(through && { through }), ...desktopInfo } : undefined)
      : (through && views.size ? { app: "web", through } : undefined);
    const next = joinParts(base, await library("catalog", "personal",
      { notices: true, ...(!homeConfig.remote && { threads }), have, ...(client && { client }) },
      // A read stuck on a lost channel must not hold the old list for minutes. The web app gives it as long.
      AbortSignal.timeout(20_000)));
    // A cold web channel can open History while navigation or a change
    // notification refreshes the same catalog. Wait for the winning read.
    if (current !== latestRefresh) return latestRefresh?.done;
    if ((homeConfig.owner && next.owner !== homeConfig.owner) ||
        (homeConfig.homeEnvironmentId && next.homeEnvironmentId !== homeConfig.homeEnvironmentId)) {
      setHome(null);
      fail(403, "The Tet home does not match your account.");
    }
    const previous = catalog;
    const reconnected = !previous || homeOffline;
    catalog = next;
    knownSpaces = new Map(next.spaces.map(space => [space.id, space]));
    // The catalog only lists the personal Space. Other Spaces use Tet's change notifications.
    personalFiles = hash(next.files ?? []);
    homeOffline = false;
    reconcileMoves();
    publishCatalog(threads);
    keepCatalog = () => saved?.saveHome("catalog", { owner: next.owner, homeEnvironmentId: next.homeEnvironmentId, routeId: homeConfig.routeId, operator: homeConfig.operator,
      // Without its digest, the home sends this list whole again.
      catalog: { ...next, notices: undefined, marks: { ...next.marks, notices: undefined } }, threads });
    if (homeConfig.remote) keepCatalog();
    for (const v of views.values()) {
      resolveContact(v);
      if (v.mode !== "space" && !next.spaces.some(space => space.id === currentSpace(v))) {
        close(v.id, true);
        continue;
      }
      if ((v.mode === "tet" && (!previous || !v.prefix || !v.stream)) || (v.originRef && !v.prefix)) {
        history(v).then(() => { subscribe(v); push(v); }).catch(() => {});
      }
      joinArchive(v).catch(() => {});
      if (reconnected && v.outbox.pending && v.outbox.pending.kind !== "thread") void recoverSend(v);
      panel(v).catch(() => {});
      push(v);
    }
    dropMessages(entry => entry.mode === "tet" && entry.environmentId === next.homeEnvironmentId && entry.addressee !== addressee(entry));
    if (reconnected) leaveAll(entry => entry.mode === "tet");
  }
  function homeInterrupted() {
    for (const v of views.values()) if (v.contactOnly) push(v);
    if (!homeConfig?.interrupted?.()) leaveAll(entry => entry.mode === "tet");
  }
  function publishCatalog(threads) {
    const next = catalog;
    const { owner, unreadEvents = [], marks, ...metadata } = next;
    placement.clear();
    // Keep every helper in the access and search indexes. Only the default chat list uses this flag.
    const hiddenHelpers = {}, threadProjects = {};
    for (const { ref, spaceId, projectId, helper, hiddenHelper } of next.assignments) {
      const key = threadKey(ref);
      placement.set(key, spaceId);
      if (projectId) threadProjects[key] = projectId;
      if (helper || hiddenHelper !== undefined) hiddenHelpers[key] = helper ? !helper.adopted && !helper.added : hiddenHelper;
    }
    // A shell snapshot can arrive before the catalog. Only a thread included in
    // this lookup can safely inherit Personal in a mixed list.
    listed = Object.fromEntries(threads.map(ref => {
      const key = threadKey(ref);
      // An explicit null means the home could not verify this thread.
      return [key, placement.has(key) ? placement.get(key) : "personal"];
    }));
    // Identical markers in the web list and the browser, even after a rename.
    const spaces = next.spaces.map(space => {
      let hue = 0;
      for (const c of space.id) hue = (hue * 31 + c.charCodeAt(0)) % 360;
      return { ...space, hue: space.id === "personal" ? 215 : hue, open: isOpen(space) };
    });
    emit("catalog", { catalog: { ...metadata, unread: unreadEvents.length, remote: homeConfig.remote, guidance: !!homeConfig.guidance,
      operator: native ? homeConfig.operator : undefined, spaces,
      threadSpaces: listed, threadProjects, hiddenHelpers, account: hash([owner, next.homeEnvironmentId]) } });
  }
  function restoreHome({ owner, homeEnvironmentId, routeId, operator, catalog: next, threads, contact }) {
    if (homeConfig) return;
    homeConfig = { owner, homeEnvironmentId, routeId, operator, remote: true, restored: true };
    contactCopy = contact ?? undefined;
    catalog = next;
    homeOffline = true;
    knownSpaces = new Map(next.spaces.map(space => [space.id, space]));
    publishCatalog(threads);
    offline();
  }
  function forgetRestored(routes) {
    if (homeConfig?.restored && !routes.has(homeConfig.routeId)) setHome(null);
  }

  function scheduleRefresh(wait = 140) {
    if (!home || metadataTimer) return;
    metadataTimer = setTimeout(() => {
      metadataTimer = null;
      // Overlapping reads would only hold each other up on a slow connection.
      if (refreshing) { changedMeanwhile = true; return; }
      refreshing = true;
      const source = home;
      // The next change may be far off, so a failed read is tried again.
      refresh().then(() => { refreshDelay = 4000; }, () => {
        if (home !== source) return;
        scheduleRefresh(refreshDelay);
        refreshDelay = Math.min(30_000, refreshDelay * 2);
      }).finally(() => {
        refreshing = false;
        if (changedMeanwhile) scheduleRefresh();
        changedMeanwhile = false;
      });
    }, wait);
  }
  let keepCatalog;
  function offline() {
    // Even an unchanged catalog was confirmed until now.
    if (saved && catalog && !homeOffline && homeConfig?.remote) {
      keepCatalog();
      saved.flush();
    }
    homeOffline = true;
    emit("homeOffline");
    for (const v of views.values()) push(v);
  }
  function suspendHome() {
    for (const v of views.values()) if (v.contactOnly) {
      v.stream?.stop();
      v.stream = null;
    }
    disconnectHome();
    offline();
  }
  function disconnectHome() {
    home?.close();
    latestRefresh = null;
    home = null;
  }
  function setStorageHost(hostId, handle, { revoked = false, name } = {}) {
    if (!hostId) return;
    if (handle) {
      storageHosts.set(hostId, handle);
      storageMeta.set(hostId, { name: handle.name || name || hostId, revoked: false, retryAt: 0 });
    } else {
      storageHosts.delete(hostId);
      const prev = storageMeta.get(hostId);
      storageMeta.set(hostId, { name: name || prev?.name || hostId, revoked: Boolean(revoked), retryAt: 0 });
    }
    libraryRevision++;
    for (const v of views.values()) if (v.mode === "spaces" || v.mode === "space" || v.mode === "tet") push(v);
  }
  function suspendStorageHost(hostId, { name, retryAt = 0 } = {}) {
    if (!hostId) return;
    storageHosts.delete(hostId);
    const prev = storageMeta.get(hostId);
    storageMeta.set(hostId, { name: name || prev?.name || hostId, revoked: false, retryAt });
    libraryRevision++;
    for (const v of views.values()) if (v.mode === "spaces" || v.mode === "space" || v.mode === "tet") push(v);
  }
  async function resolveSpaceBinding(spaceId, signal) {
    const info = await library("spaceStorageBindings", spaceId, {}, signal);
    const binding = info?.space;
    if (!binding) fail(404, "Space not found.");
    const homeEnv = homeConfig?.homeEnvironmentId ?? catalog?.homeEnvironmentId ?? null;
    const isRemote = Boolean(binding.storageHostId && homeEnv && binding.storageHostId !== homeEnv);
    return { binding, isRemote };
  }
  function requireRemoteStorage(hostId) {
    const handle = storageHosts.get(hostId);
    if (handle) return handle;
    const meta = storageMeta.get(hostId);
    if (meta?.revoked) fail(401, "Storage access ended.");
    fail(503, `${meta?.name || hostId} is offline`);
  }
  async function callSpaceFiles(v, method, params, signal) {
    const spaceId = currentSpace(v);
    const { binding, isRemote } = await resolveSpaceBinding(spaceId, signal);
    const handle = isRemote && requireRemoteStorage(binding.storageHostId);
    const sp = { id: spaceId, name: binding.name, folderName: binding.folderName, storageRootId: binding.storageRootId };
    if (method === "spaceFilesUploadStart" && v.mode === "space") {
      // Keep cleanup bound to the original host even if the Space moves or the tab closes during start.
      const source = home;
      const result = handle ? await handle.uploadStart(sp, params) : await library(method, spaceId, params);
      const { uploadId } = result;
      const abort = () => handle ? handle.uploadAbort(sp, uploadId) : source.call("spaceFilesUploadAbort", spaceId, { uploadId });
      if (signal.aborted) {
        await abort().catch(() => {});
        signal.throwIfAborted();
      }
      (v.uploads ??= new Map()).set(uploadId, abort);
      return result;
    }
    if (!handle) return library(method, spaceId, params, signal);
    switch (method) {
      case "spaceFilesList": return handle.list(sp, { path: params.path, recursive: params.recursive, includeConflicts: params.includeConflicts }, signal);
      case "spaceFilesStat": return handle.stat(sp, params.path, signal);
      case "spaceFilesRead": return handle.read(sp, params.path, { revisionId: params.revisionId, asBase64: params.asBase64, allowHydrate: params.allowHydrate !== false }, signal);
      case "spaceFilesDownloadChunk": {
        const { offset, length } = params;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > chunkSize)
          fail(400, "Invalid file range.");
        const { stream, revisionId } = await handle.readStream(sp, params.path, { offset, length, signal });
        const bytes = Buffer.from(await new Response(stream).arrayBuffer());
        if (bytes.length !== length) fail(409, "File size changed.");
        return { bytes, size: length, etag: JSON.stringify(revisionId) };
      }
      case "spaceFilesReadStream": return handle.readStream(sp, params.path, { offset: params.offset, length: params.length, allowHydrate: params.allowHydrate !== false, signal });
      case "spaceFilesWrite": return handle.write(sp, params.path, { text: params.text, base64: params.base64, baseRevisionId: params.baseRevisionId ?? null }, signal);
      case "spaceFilesLinks": return handle.links(sp, signal);
      case "spaceFilesCreateLink": return handle.createLink(sp, params, signal);
      case "spaceFilesWithdrawLink": return handle.withdrawLink(sp, params.link, signal);
      case "spaceFilesMkdir": return handle.mkdir(sp, params.path, signal);
      case "spaceFilesMove": return handle.move(sp, params.from, params.to, { baseRevisionId: params.baseRevisionId, expectedKind: params.expectedKind }, signal);
      case "spaceFilesRemove": return handle.remove(sp, params.path, { baseRevisionId: params.baseRevisionId, expectedKind: params.expectedKind, recursive: params.recursive === true }, signal);
      case "spaceFilesTrash": return handle.trash(sp, params.path, { baseRevisionId: params.baseRevisionId, expectedKind: params.expectedKind, operationId: params.operationId ?? null }, signal);
      case "spaceFilesDeletePreview": return handle.deletePreview(sp, params.path, { expectedKind: params.expectedKind }, signal);
      case "spaceFilesDeletePermanently": return handle.deletePermanently(sp, params.path, { confirmToken: params.confirmToken, operationId: params.operationId ?? null }, signal);
      case "spaceFilesDeletionStatus": return handle.deletionStatus(sp, { operationId: params.operationId ?? null, path: params.path }, signal);
      case "spaceFilesDeletedTexts": return handle.deletedTexts(sp, { cursor: params.cursor ?? null, limit: params.limit }, signal);
      case "spaceFilesUploadStart": return handle.uploadStart(sp, params, signal);
      case "spaceFilesUploadStatus": return handle.uploadStatus(sp, params.uploadId, signal);
      case "spaceFilesUploadChunk": {
        if (params.files) {
          const [file] = params.files;
          if (params.files.length !== 1 || !(file?.stream instanceof ReadableStream) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > chunkSize)
            fail(400, "Invalid upload chunk.");
          const bytes = await new Response(file.stream).bytes();
          if (bytes.length !== file.size) fail(400, "Incomplete upload chunk.");
          return handle.uploadChunk(sp, params.uploadId, params.offset, bytes, { signal });
        }
        if (!Buffer.isBuffer(params?.bytes) && !(params?.bytes instanceof Uint8Array)) {
          fail(400, "Binary chunk buffer is required.");
        }
        return handle.uploadChunk(sp, params.uploadId, params.offset, params.bytes, { signal });
      }
      case "spaceFilesUploadBuffer": {
        if (!Buffer.isBuffer(params?.bytes) && !(params?.bytes instanceof Uint8Array)) {
          fail(400, "Binary chunk buffer is required.");
        }
        return handle.uploadBuffer(sp, { ...params, signal });
      }
      case "spaceFilesUploadCommit": return handle.uploadCommit(sp, params.uploadId, params.sha256 ?? null, signal);
      case "spaceFilesUploadAbort": return handle.uploadAbort(sp, params.uploadId, signal);
      case "spaceFilesUndoList": return handle.undoList(sp, params.path, signal);
      case "spaceFilesUndoRead": return handle.undoRead(sp, params.path, params.revisionId, signal);
      case "spaceFilesUndoRestore": return handle.undoRestore(sp, params.path, params.revisionId, {
        baseRevisionId: params.baseRevisionId ?? null,
        ...(params.toPath !== undefined ? { toPath: params.toPath } : {}),
      }, signal);
      default: fail(400, "Unknown Space file operation.");
    }
  }
  async function mergeClientStorageStatus(snapshot, signal) {
    const base = { ...snapshot, transport: home?.transport?.() ?? snapshot.transport,
      hostName: hosts.get(snapshot.hostId)?.name ?? homeConfig?.computer?.() ?? snapshot.hostName };
    // The portal resolves its own device routes after receiving the home snapshot.
    if (!native && !storageHosts.size && !storageMeta.size) return base;
    const byId = new Map((base.remoteHosts ?? []).map(row => {
      const name = hosts.get(row.hostId)?.name ?? row.name;
      return [row.hostId, { ...row, name, error: row.error?.replace(row.name, name), online: false, transport: { mode: "offline" } }];
    }));
    await Promise.all([...storageHosts].map(async ([hostId, handle]) => {
      try {
        const row = await storageRoute(base, hostId, handle.name ?? byId.get(hostId)?.name, handle, signal);
        if (storageHosts.get(hostId) === handle) byId.set(hostId, row);
      } catch {
        byId.set(hostId, { hostId, name: handle.name, roots: handle.roots, online: false, transport: handle.transport() });
      }
    }));
    signal.throwIfAborted();
    for (const [hostId, meta] of storageMeta) {
      if (storageHosts.has(hostId)) continue;
      byId.set(hostId, {
        hostId,
        name: meta.name,
        online: false,
        revoked: meta.revoked,
        error: meta.revoked ? "Storage access ended." : `${meta.name} is offline`,
        roots: byId.get(hostId)?.roots ?? [],
        transport: { mode: "offline", relayLimited: (meta.retryAt ?? 0) > Date.now(), retryAt: (meta.retryAt ?? 0) > Date.now() ? meta.retryAt : null },
      });
    }
    return { ...base, remoteHosts: [...byId.values()] };
  }
  function setHome(spec, lost) {
    if (spec && home && homeConfig === spec) return;
    const previous = homeConfig;
    if (home) suspendHome();
    // The same home keeps its last catalog, so a reconnection takes nothing off the screen.
    const known = spec && previous && spec.owner === previous.owner && spec.homeEnvironmentId === previous.homeEnvironmentId && catalog;
    homeConfig = null;
    catalog = known || null;
    homeOffline = !!known;
    if (!spec || (previous && (spec.owner !== previous.owner || spec.homeEnvironmentId !== previous.homeEnvironmentId))) {
      if (previous) {
        contactCopy = undefined;
        saved?.forgetHome();
      }
      knownSpaces.clear();
      for (const v of views.values()) {
        if (v.originRef || needsHome(v) || currentSpace(v) !== "personal") close(v.id, true, true);
        else push(v);
      }
      emit("catalog", { catalog: null, lost });
      placement.clear();
      listed = {};
    }
    // The same home keeps its Spaces and placements until the next catalog, so a reconnect never moves an open thread.
    if (!spec) return;
    homeConfig = spec;
    if (native && !known) emit("catalogPending");
    home = connectHome(spec, status => {
      if (spec !== homeConfig) return;
      if (status.denied) {
        dropMessages(entry => entry.mode === "tet" && entry.environmentId === spec.homeEnvironmentId);
        return setHome(null, spec.homeEnvironmentId);
      }
      if (status.ready) {
        libraryRevision++;
        scheduleRefresh();
      } else offline();
    });
  }

  async function routingSettings(method, { homeEnvironmentId, remote, account, params = {} }) {
    const source = home;
    if (!source || homeOffline || !catalog?.available) fail(503, "Tet is offline.");
    if (!native || homeEnvironmentId !== catalog.homeEnvironmentId || !!homeConfig.remote !== remote ||
        account !== hash([catalog.owner, homeEnvironmentId])) fail(403, "Routing access changed.");
    const result = await source.call(method, "personal", params);
    if (home !== source || homeOffline) fail(409, "Routing access changed.");
    return Array.isArray(result?.hosts) ? { ...result, hosts: result.hosts.map(named) } : result;
  }

  function loadLimits(host) {
    if (!host?.ready || !host.config.environment.capabilities.threadModelRouting || host.limitRequest) return;
    const signal = host.controller?.signal;
    refreshLimits(host, signal).then(() => {
      if (!signal?.aborted) changed(host, []);
    }).catch(() => {});
  }

  function loadRoutingPreview(v, host, force = false) {
    if (!host?.ready || !host.config.environment.capabilities.threadModelRouting || v.mode !== "thread") return;
    const creating = !v.ref || (!direct(v) && !host.threads.has(v.ref.threadId) && !v.live.modelSelection);
    const projectId = creating ? v.projectId ?? null : v.live.projectId;
    const runtimeMode = v.live.workspace?.runtimeMode;
    const key = routingPreviewKey(projectId, runtimeMode, false);
    if (!force && (host.routingPreviews?.has(key) || host.routingPreviewRequests?.has(key))) return;
    const signal = AbortSignal.any([host.controller?.signal, AbortSignal.timeout(8000)].filter(Boolean));
    return refreshModelRoutingPreview(host, { projectId, runtimeMode, locationContext: false }, signal).then(result => {
      if (!signal?.aborted && result) {
        for (const view of views.values()) {
          if (view.environmentId === host.environmentId && view.mode === "thread") push(view);
        }
      }
    }).catch(() => {});
  }

  const pendingMoves = new Set();
  function reconcileMoves() {
    if (!home || homeOffline || !catalog?.handoffs?.length) return;
    reconcileHandoffs(catalog.handoffs, ({ environmentId, threadId }) => {
      const host = hosts.get(environmentId);
      if (host?.ready && host.shellCurrent && granted(host)) return host.threads.get(threadId);
    }, params => library("finishHandoff", "personal", params, access.signal), pendingMoves);
  }

  function changed(host, updates, removed = []) {
    reconcileMoves();
    const gone = !hosts.has(host.environmentId) || host.denied;
    if (gone || !host.ready) dropWarmForHost(host.environmentId);
    else if (removed.length) dropWarmForHost(host.environmentId, removed);
    // The computer may be gone only from here, as when Fleet is locked.
    const lost = refused(host);
    dropMessages(entry => entry.mode === "thread" && entry.environmentId === host.environmentId &&
      (lost || removed.includes(entry.threadId) || (host.ready && !updates && entry.addressee !== addressee(entry))));
    const resumed = host.paused && !host.interrupted?.();
    host.paused = !!host.interrupted?.();
    for (const id of gone ? [] : removed) saved?.forget(host.environmentId, id);
    if (gone || removed.length) {
      access.abort();
      access = new AbortController();
      accessRevision++;
    }
    for (const v of views.values()) {
      if (native && contactWork(v)?.jobThreads?.some(job => job.environmentId === host.environmentId &&
          (!updates?.length || removed.length || updates.some(row => row.id === job.threadId)))) push(v);
      if (v.contactOnly || v.mode === "space" || v.environmentId !== host.environmentId) {
        if (((gone || removed.length) && v.mode !== "thread") || (v.contactOnly && v.lastDictation !== canDictate(v))) push(v);
        continue;
      }
      if (gone || removed.includes(v.ref?.threadId) ||
          (v.parentThreadId && host.ready && agentParent(host, v.ref.threadId) !== v.parentThreadId)) {
        close(v.id, true, gone && !lost);
        continue;
      }
      if (v.fork && (!host.ready || host.threads.has(v.fork.threadId))) v.fork.resolve();
      if (v.mode === "thread" && host.pools === undefined) loadLimits(host);
      if (v.mode === "thread" && host.ready) loadRoutingPreview(v, host);
      if (!host.ready) {
        if (v.stream) v.resume = v.stream.checkpoint?.();
        v.stream?.stop();
        v.stream = null;
        v.picker = v.documents = undefined;
        host.routingPreviews = undefined;
      } else {
        subscribe(v);
        if (v.outbox.pending?.kind === "thread" && (!updates || updates.some(row => row.lastMessageId === v.outbox.pending.messageId))) {
          void recoverSend(v);
        }
      }
      if (!updates || !host.ready || removed.length || updates.some(row => row.parentId === v.ref?.threadId || row.id === v.ref?.threadId))
        readChildren(v, host);
      if (!updates || !host.ready || removed.length || (v.mode !== "spaces" && !updates.length) ||
          updates.some(row => row.id === v.ref?.threadId && (row.tabs !== v.lastTabs || row.pullRequests !== v.lastPullRequests ||
            row.backgroundCommands !== v.lastCommands || moveAction(v, host)?.blocked !== v.lastMoveBlock)) ||
          v.lastSuggestion !== v.stream?.promptSuggestion()) push(v);
    }
    if (host.ready && (!updates || resumed)) leaveAll(entry => entry.mode === "thread" && entry.environmentId === host.environmentId);
    if (!updates || removed.length || updates.some(row => row.settledAt || row.archivedAt ||
        !Object.hasOwn(listed, threadKey(liveRef(host.environmentId, row.id))))) scheduleRefresh();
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
    const { id, environmentId, threadId, parentThreadId, spaceId, spaceProjectId, projectId, originRef, focusId, pending } = spec;
    if (spec.mode === "browser") {
      // Only a conversation sets top-level environmentId. routes.mjs would wake a sleeping work host for it.
      if (!native || !spec.routeId || !spec.page?.environmentId || !spec.page.remote?.tab) fail(403, "Browser unavailable.");
      const { page: { remote, environmentId }, routeId } = spec;
      const threadTab = { kind: "preview", tabId: remote.tab, remoteBrowser: remote };
      browserViews.set(id, { id, environmentId, threadTab, routeId, cancel: new AbortController() });
      return { ...empty(), mode: "thread", environmentId, threadId: remote.thread, inspectable: true,
        nativeTabs: true, directBrowser: true, threadTab, threadTabs: [threadTab] };
    }
    const host = hosts.get(environmentId);
    // A settings editor shares the revision and access checks, without opening a conversation stream.
    if (spec.mode === "guidance") {
      if (!native) fail(403, "Use browser settings.");
      const v = { id, environmentId, spaceId, mode: spec.mode, outbox: {}, live: empty(), cancel: new AbortController() };
      const target = guidanceTargets(v, host)?.[0];
      if (!target || (home && catalog?.homeEnvironmentId !== environmentId)) fail(403, "Guidance access unavailable.");
      views.set(id, v);
      return target;
    }
    if (spec.mode !== "tet" && spec.mode !== "space" && host && !granted(host)) fail(403, "Access to this computer is unavailable.");
    if (spec.mode === "space" && (threadId || parentThreadId || originRef || projectId || pending || spec.threadTab))
      fail(400, "Invalid Space view.");
    // The desktop popover and tabs retry the same command and cannot send it concurrently.
    const peer = native && spec.mode === "tet" && [...views.values()].find(other =>
      other.mode === "tet" && other.environmentId === environmentId);
    const v = { id, environmentId, parentThreadId, spaceId: spaceId || "personal", spaceProjectId: spaceProjectId || null, projectId, originRef,
      outbox: peer?.outbox ?? { pending },
      ...(isCard(focusId) ? { focusCard: focusId } : { focusId }), mode: spec.mode || "thread", ref: threadId && !originRef ? liveRef(environmentId, threadId) : null,
      asked: threadId && originRef ? liveRef(environmentId, threadId) : undefined,
      query: spec.query, section: spec.section, all: (spec.mode === "space" && spec.all === true) || undefined, show: spec.show, threadTab: native ? spec.threadTab : undefined,
      cancel: new AbortController(), live: empty(),
      panel: { watches: [], notifications: [], jobs: [], helpers: [] } };
    if (parentThreadId) {
      if (!direct(v) || v.threadTab) fail(404, "Subagent unavailable.");
      if (agentParent(host, threadId) !== parentThreadId) {
        await host?.loadThread?.(threadId).catch(() => {});
        if (agentParent(host, threadId) !== parentThreadId) fail(404, "Subagent unavailable.");
      }
      // Mount the right composer with its saved draft while the first projection loads.
      v.live.readOnly = threadOf(host, threadId).providerNative;
    } else if (threadOf(host, threadId)?.nested) fail(404, "Thread unavailable.");
    const sameView = previous?.mode === v.mode && previous.environmentId === environmentId &&
      previous.ref?.threadId === v.ref?.threadId && previous.spaceId === v.spaceId;
    const choice = spec.choice !== undefined ? spec.choice : sameView ? previous.choice : pending?.choice;
    v.chatModes = spec.chatModes;
    v.autoTiers = spec.autoTiers && typeof spec.autoTiers === "object" ? { ...spec.autoTiers } : {};
    if (!parentThreadId && v.mode === "thread" && choice && typeof choice.id === "string" && Array.isArray(choice.options)) {
      if (choice.options.some(o => typeof o?.id !== "string" || !["string", "boolean"].includes(typeof o.value))) {
        fail(400, "Invalid model options.");
      }
      v.choice = { id: choice.id, mode: choice.mode, options: choice.options.map(({ id, value }) => ({ id, value })) };
    }
    v.runtimeMode = RuntimeMode.literals.find(mode => mode === spec.runtimeMode);
    views.set(id, v);
    if (v.mode === "thread") {
      loadLimits(host);
      // Refresh new drafts after Fleet edits without waiting for the host to reply.
      void loadRoutingPreview(v, host, !v.ref);
    }
    if (catalog) resolveContact(v);
    // What is known shows at once, and the home completes it when it answers.
    const shown = showContact(v);
    if (home && (!catalog || (homeOffline && (v.mode === "tet" || originRef)))) {
      if (shown || (v.mode === "thread" && !originRef)) scheduleRefresh();
      else await refresh().catch(() => {});
    } else if (home && through && !native && views.size === 1) scheduleRefresh(); // Says that the web app is in use.
    ensure(v);
    if (v.mode === "space") return state(v);
    if (catalog && !homeOffline && shown) {
      history(v).then(() => push(v)).catch(() => {});
      panel(v).catch(() => {});
    } else if (catalog && !homeOffline) {
      resolveContact(v);
      if (v.mode === "tet" || originRef) await history(v);
      // A work host can answer first and push this view without its history. The page keeps the last push.
      if (originRef) push(v);
      else joinArchive(v).catch(() => {});
      if (v.mode !== "thread") await panel(v);
    }
    ensure(v);
    subscribe(v);
    readChildren(v, host);
    if (v.outbox.pending) void recoverSend(v);
    return state(v);
  }

  function update({ id, projectId, focusId }) {
    const v = views.get(id);
    if (!v) return;
    if (projectId !== undefined) v.projectId = projectId;
    if (isCard(focusId)) v.focusCard = focusId;
    else if (focusId) {
      v.focusId = focusId;
      v.stream?.focus(focusId);
    }
    push(v);
  }

  async function file({ ref, spaceId = "personal", item }, transfer) {
    const signal = transfer?.signal ? AbortSignal.any([access.signal, transfer.signal]) : access.signal;
    if (item) return library("openSaved", spaceId, item, signal);
    if (ref.source !== "seszat") return library("openFile", spaceId, { ref }, signal);
    if (contactRef(ref) && (ref.fileId?.startsWith("job-") ||
        homeConfig.remote || catalog.tetOnly || !granted(hosts.get(ref.environmentId)))) {
      const { messageId, fileId } = ref;
      const result = await library("contactFile", spaceId, { messageId, fileId }, signal);
      if (!contactRef(ref)) fail(403, "Access changed.");
      return result;
    }
    const host = online(hosts, ref.environmentId);
    if (catalog && !homeConfig.remote) await library("reference", spaceId, { ref });
    if (!threadOf(host, ref.threadId)) fail(404, "Thread unavailable.");
    const result = await readAttachment(host, ref, { ...transfer, signal });
    online(hosts, ref.environmentId);
    if (catalog && !homeConfig.remote) await library("reference", spaceId, { ref });
    return result;
  }

  // A confirmed version opens from the library, also while the computer it came from is off.
  // Only a library out of reach leads back to the message's copy. A deleted version stays deleted.
  const withheld = refusals();
  async function keptFile(spaceId, fileRef, transfer) {
    if (fileRef?.delivery !== "confirmed") return;
    const item = { id: fileRef.itemId, versionId: fileRef.revisionId };
    const version = { spaceId: fileRef.spaceId, ...item };
    if (fileRef.spaceId === spaceId && catalog && !homeOffline) try {
      const result = await file({ item, spaceId }, transfer);
      withheld.forget(version);
      return result;
    } catch (error) {
      withheld.note(version, error);
      if (transfer?.signal?.aborted || error.status === 413) throw error;
    }
    const status = withheld.status(version);
    if (status) fail(status, "This file is no longer available.");
  }

  function visibleFile(v, ref) {
    if (!ref?.messageId || !ref.fileId) fail(404, "This attachment is unavailable.");
    const matches = m => m.id === ref.messageId && same(m.ref, ref) && m.ref?.source === ref.source;
    const message = v.live.messages.find(matches) ?? v.prefix?.messages.find(matches) ??
      (same(ref, v.ref) && ref.source === v.ref.source ? matterResult(v, ref.messageId) : undefined);
    const match = message && messageFiles(v, message)?.find(f => !f.missing && (f.ref?.fileId ?? f.id) === ref.fileId);
    if (!match || !(readable(ref) || (v.contactOnly && contactRef(ref)))) fail(404, "This attachment is unavailable.");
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
    if (readOnly(v) || !host.canReact || !v.ref || !message?.canReact || !message.itemId || !same(message.ref, v.ref) ||
        (reaction !== null && !reactions.has(reaction))) fail(409, "This reaction is unavailable.");
    await host.client.threads.react(v.ref.threadId, message.itemId, reaction);
  }

  // `gone` is the deleted thread that the imported chat still points at. The next reservation replaces it.
  function continueIn(v, ref, spaceId) {
    ensure(v);
    Object.assign(v, { ref, spaceId, asked: undefined, gone: undefined, live: empty() });
    // Another window may have started this thread already.
    subscribe(v);
    push(v);
  }

  async function reserveThread(v, spaceId, signal, { fork = false, reservedThreadId, repeat, continues } = {}) {
    const host = online(hosts, v.environmentId);
    const { environmentId } = host;
    const replaces = !fork && v.gone;
    if (!fork && v.ref && !replaces) return { ref: v.ref, create: pairedArchive(v) && !host.threads.has(v.ref.threadId) };
    // A split portal reserves on its Tet channel before preparing the host's create.
    if (reservedThreadId !== undefined) {
      if (native || home || standaloneLibrary || typeof reservedThreadId !== "string" ||
          !(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(reservedThreadId) ||
            // An imported chat can still point at a thread that moved here and was deleted.
            (continues && /^thread:import:[\da-f]{32}$/.test(reservedThreadId))) || (!repeat && host.threads.has(reservedThreadId)))
        fail(409, "Invalid thread reservation.");
      return { ref: liveRef(environmentId, reservedThreadId), create: true };
    }
    const connected = home && !homeOffline;
    if (spaceId !== "personal" && !connected) fail(503, "Tet must be online to keep this thread in its Space.");
    const archive = !fork && pairedArchive(v) ? v.originRef : undefined;
    // The same message again keeps the thread that was reserved for it.
    const again = repeat?.create && !archive && repeat.ref;
    if (again && (again.environmentId !== environmentId || typeof again.threadId !== "string")) fail(409, "Invalid thread reservation.");
    const ref = again ? liveRef(environmentId, again.threadId) :
      connected ? await library("reserve", spaceId, { environmentId, archive, ...(spaceProject(v) && { projectId: spaceProject(v) }), ...(replaces && { replaces }) }, signal) : liveRef(environmentId);
    if (replaces) continueIn(v, ref, spaceId);
    return { ref, create: true };
  }

  // A web view owns a single prepared operation. Only this view can consume it.
  // Reopening a view may read the outcome, but cannot dispatch the saved IDs.
  async function prepareSend(v, { operationId, method, targetEnvironmentId, reservedThreadId, archive, title, repeat }) {
    if (v.outbox.sending || readOnly(v) || v.mode === "spaces" || !["send", "askMemory", "startWork"].includes(method) ||
        (targetEnvironmentId !== undefined && (method !== "startWork" || typeof targetEnvironmentId !== "string")) ||
        typeof operationId !== "string" || !/^[\da-f-]{36}$/i.test(operationId)) fail(409, "Cannot prepare this send.");
    if (repeat && ![repeat.commandId, repeat.messageId].every(id => typeof id === "string" && /^[\da-f-]{36}$/i.test(id)))
      fail(400, "Invalid send operation.");
    const pending = await reserveSend(v, method, targetEnvironmentId, { reservedThreadId, repeat, continues: !!archive });
    v.prepared = { operationId, ...pending };
    if (!archive) return v.prepared;
    // The home's own record of an imported chat, relayed by a split portal. An older host never confirms it.
    if (!reservedThreadId || typeof archive !== "object" || !Array.isArray(archive.entries)) fail(400, "Invalid thread context.");
    v.prepared.archive = true;
    v.preparedArchive = archive;
    v.preparedTitle = typeof title === "string" && title.trim() ? title : undefined;
    return v.prepared;
  }

  // The engine replays a command it already accepted. Repeating an unconfirmed message under its own IDs never sends it twice.
  async function reserveSend(v, method, targetEnvironmentId, { reservedThreadId, repeat, continues, commandId = repeat?.commandId ?? randomUUID() } = {}) {
    const spaceId = currentSpace(v);
    const kind = method === "startWork" ? "work" : v.mode === "tet" ? "tet" : v.originRef && !pairedArchive(v) ? "archive" : "thread";
    const { signal } = v.cancel;
    const replaces = kind === "archive" ? v.gone : undefined;
    const { ref, messageId, create } = kind === "thread" ?
      { ...await reserveThread(v, spaceId, signal, { reservedThreadId, repeat, continues }), messageId: repeat?.messageId ?? randomUUID() } :
      await library("preparePost", spaceId, { kind, commandId, origin: v.originRef, targetEnvironmentId, ...(replaces && { replaces }) }, signal);
    if (replaces) continueIn(v, ref, spaceId);
    ensure(v);
    if (spaceId !== currentSpace(v)) fail(409, "The thread changed.");
    // Only the home knows where its conversation runs. Merged with a work engine, it keeps its own ID beside the engine's.
    const destination = kind === "tet" ? ref?.environmentId : targetEnvironmentId ?? v.environmentId;
    if (ref?.source !== "seszat" || !ref.environmentId || ref.environmentId !== destination || !ref.threadId || !messageId) {
      fail(502, "Unexpected send destination.");
    }
    return { method, commandId, kind, spaceId, targetEnvironmentId, projectId: v.projectId,
      ref: liveRef(ref.environmentId, ref.threadId), messageId, create };
  }

  async function sendOutcome(v, pending) {
    const { kind, commandId, ref, messageId, spaceId, targetEnvironmentId } = pending;
    if (spaceId !== currentSpace(v) || pending.projectId !== v.projectId) return null;
    if (kind !== "thread") {
      const result = await library("postOutcome", spaceId, { kind, commandId, origin: v.originRef, targetEnvironmentId }, v.cancel.signal);
      ensure(v);
      if (!result || (kind !== "tet" && result.ref?.environmentId !== (targetEnvironmentId ?? v.environmentId)) ||
          !ref || !same(ref, result.ref) || result.messageId !== messageId) return null;
      return result.ref;
    }
    if ((!direct(v) && !pairedArchive(v)) || ref?.source !== "seszat" || v.environmentId !== ref.environmentId ||
        (v.ref && !same(ref, v.ref)) || (!pending.create && !readable(ref))) return null;
    // A new thread can hold the message before the host lists it. Ask the engine instead of reading its absence as "not sent".
    const host = online(hosts, v.environmentId);
    const person = host.person?.subject ?? null;
    const generation = host.generation;
    const includeQuestionAnswers = host.config?.environment?.capabilities?.questionAnswerSearch === true;
    const { thread, target } = await host.client.threads.readMessageContext({
      threadId: ref.threadId, messageId, before: 0, after: 0,
      ...(includeQuestionAnswers && { includeQuestionAnswers: true }),
    })
      .catch(error => {
        if (error?._tag === "SeszatMessageNotFoundError") return {};
        throw error;
      });
    ensure(v);
    if (host !== online(hosts, v.environmentId) || host.generation !== generation ||
        thread?.id !== ref.threadId || (!readable(ref) && (thread.ownerSubject ?? person) !== person) || thread.deletedAt || target?.role !== "user" || target.messageId !== messageId) return null;
    return ref;
  }

  function account(v) {
    return hash([v.environmentId, v.mode, v.originRef, hosts.get(v.environmentId)?.person?.subject,
      ...(!direct(v) ? [catalog?.owner, catalog?.homeEnvironmentId] : [])]);
  }

  // Only a read may run on reconnect. A shell row or a Tet reservation
  // cannot acknowledge a send. Chrome checks the sealed command again so a
  // late result cannot clear a newer draft or another operation's checkpoint.
  async function recoverSend(v) {
    const pending = v.outbox.pending;
    if (!native || !pending?.kind || v.outbox.sending || v.outbox.checking || pending.account !== account(v)) return;
    v.outbox.checking = true;
    try {
      const ref = await sendOutcome(v, pending);
      if (!ref || v.outbox.pending !== pending || pending.account !== account(v)) return;
      const work = pending.kind === "work";
      await native("ack", { id: v.id, recovered: pending.commandId, ref: work ? undefined : ref,
        clearDraft: pending.method === "send", work });
      if (!active(v) || v.outbox.pending !== pending) return;
      v.outbox.pending = null;
      if (!work) {
        v.ref = ref;
        subscribe(v);
      }
      // Tet's popover and tab share one outbox, and so its warning.
      for (const other of views.values()) if (other.outbox === v.outbox) push(other);
    } catch { /* The unconfirmed draft remains local. */ }
    finally { v.outbox.checking = false; }
  }

  async function deliver(v, input, asking, cancel, prepared) {
    const view = state(v);
    if (v.outbox.sending || v.outbox.checking || view.readOnly || v.mode === "spaces") fail(409, "This view cannot send now.");
    const text = asking ? input.question : input.text ?? "";
    const { source, quote, targetRunId } = input;
    const files = [...(input.files ?? []), ...(input.revisions ?? []).map(revision => ({ revision }))];
    for (const entry of files) {
      if (!entry.revision) continue;
      const { itemId, revisionId, spaceId } = entry.revision;
      if (!view.canAttachRevision || spaceId !== currentSpace(v) || typeof revisionId !== "string" || !revisionId ||
          !catalog.files.some(f => f.id === itemId && f.spaceId === spaceId && f.fileRef?.delivery === "confirmed"))
        fail(409, "This version is no longer available here.");
    }
    const selected = selectedFiles(input.selected);
    if (selected && catalog && input.selected.some(({ space }) => !catalog.spaces.some(s => s.id === space))) fail(409, "This version is no longer available here.");
    const reply = replySelection(input.reply);
    if (input.reply != null && (!v.ref || !reply)) fail(400, "Select a message to reply to.");
    const steering = targetRunId !== undefined;
    const queue = input.queue === true;
    const freshContext = input.freshContext === true;
    if (freshContext && (steering || asking || !view.commands?.clear)) fail(409, "Cannot start a new session here.");
    if (queue && (steering || asking || !v.ref)) fail(409, "Cannot queue this message.");
    function checkTarget() {
      if (steering && (asking || !v.ref || !targetRunId || view.queueNext || v.live.steerRunId !== targetRunId)) {
        fail(409, "This run ended. Your draft is still here.");
      }
    }
    const preview = feedback(v, input.point);
    if (typeof text !== "string" || !(text.trim() || quote || reply || source || files.length || selected)) fail(400, "Write a message first.");
    const spaceId = currentSpace(v);
    const special = prepared?.method !== "retryMessage" && !steering && !queue && !freshContext && !files.length && !selected && !quote && !reply && !source && !preview && !asking && reactions.has(text.trim());
    const last = special && v.live.messages.findLast(row => row.canReact);
    const message = canWait(v) && !asking && !prepared && !last && { text, quote, reply, source, point: input.point, preview, freshContext, selected: input.selected,
      excludePersonalGuidance: input.excludePersonalGuidance === true,
      files: files.map(entry => entry.ref ? { ...entry, ref: visibleFile(v, entry.ref).ref } : entry) };
    if (special && view.offline) fail(503, (v.contactOnly ? "Tet" : view.host) + " is offline. Your draft is still here.");
    if (message && (view.offline || paused(v))) return keepWaiting(v, message);
    checkTarget();
    const contact = v.mode === "tet";
    if (v.contactOnly && view.offline) fail(503, "Tet is offline. Your draft is still here.");
    const host = v.contactOnly ? null : online(hosts, v.environmentId);
    const currentHome = home;
    const archive = imported(v) && !pairedArchive(v);
    const choice = choiceFor(v, host);
    const chosen = steering ? {} : choice;
    const modelSelection = chosen.selection;
    const routedComplexity = !steering && !v.ref ? chosen.routedComplexity : undefined;
    const runtimeMode = view.permissions?.mode;
    const fingerprint = !prepared && hash({ text, quote, reply, source, preview, files, selected: input.selected, spaceId, asking, modelSelection, routedComplexity, runtimeMode, targetRunId, queue, freshContext: freshContext || undefined, excludePersonalGuidance: input.excludePersonalGuidance === true });
    const previous = v.outbox.pending;
    const pending = prepared ?? (previous?.fingerprint === fingerprint &&
      (!previous.account || (previous.account === account(v) && previous.projectId === v.projectId)) ? previous :
      { commandId: randomUUID(), messageId: randomUUID(), fingerprint, choice: v.choice, account: account(v) });
    const controller = new AbortController();
    const signal = AbortSignal.any([v.cancel.signal, controller.signal, ...(cancel ? [cancel] : []),
      ...((asking || contact) ? [access.signal] : [])]);
    const retry = prepared?.method === "retryMessage";
    if (last) {
      await react(v, last, text.trim());
      return native?.("ack", { id: v.id, clearDraft: true });
    }
    if (!steering && (view.modelRequired || v.choice) && !view.currentModel?.available) {
      push(v);
      fail(409, "Choose an available model before sending.");
    }
    const check = () => {
      ensure(v);
      signal.throwIfAborted();
      checkTarget();
      const reconnected = v.contactOnly ? home !== currentHome : host !== online(hosts, v.environmentId);
      if (spaceId !== currentSpace(v) || reconnected) {
        fail(message && spaceId === currentSpace(v) ? 503 : 409, "The thread changed. Review your message.");
      }
    };
    let posted = false, checkpointed = false;
    // A dead connection can look alive for a while. After this long the message goes on by itself, under the same IDs.
    // Files keep their upload.
    const { promise: stalled, reject } = Promise.withResolvers();
    stalled.catch(() => {});
    const timer = message && !files.length ? setTimeout(() => reject(Object.assign(new Error("No answer yet."), { status: 504 })), patience) : undefined;
    const answer = request => Promise.race([request, stalled]);
    // Once the message left, an error alone does not say whether it arrived. Only a refusal does, or the host.
    async function settle(error) {
      if (!posted || retry || error.name === "AbortError") throw error;
      // The web page recovers lost replies itself. Only the host can distinguish an engine refusal from a transport error.
      if (!native && (prepared?.kind !== "thread" || !error._tag || !refuses(error))) throw error;
      if (message && !refuses(error)) {
        pending.unconfirmed = true;
        throw error;
      }
      if (error.status >= 400 && error.status < 500 && error.status !== 410) {
        posted = false;
        throw error;
      }
      const found = pending.kind ? await sendOutcome(v, pending).catch(() => undefined) : undefined;
      if (found) return found;
      if (found === null && error._tag && !isRpcClientError(error) && !isSeszatConnectionError(error)) {
        posted = pending.unconfirmed = false;
        if (!native) fail(409, "The computer refused the message.");
        throw new Error("Refused");
      }
      pending.unconfirmed = true;
      fail(502, `No confirmation received. Check the ${contact ? "conversation" : "thread"} before sending again.`);
    }
    v.outbox.sending = true;
    if (!retry) v.outbox.pending = pending;
    if (asking || contact) {
      v.pendingRun = controller;
      v.activity = asking ? "ask_memory" : "sending";
      push(v);
    }
    try {
      if (native && !pending.ref && (direct(v) || catalog?.postCheckpoints)) {
        Object.assign(pending, await answer(reserveSend(v, asking ? "askMemory" : "send", undefined, { commandId: pending.commandId })));
      } else if (!contact && !archive && !pending.ref) {
        Object.assign(pending, await reserveThread(v, spaceId, signal));
      }
      check();
      if (!retry) {
        await native?.("checkpoint", { id: v.id, pending });
        checkpointed = true;
      }
      const attachments = [];
      // The first reply takes the recent files of an imported chat along. Without them it would only name the photos.
      if (pairedArchive(v) && pending.create) {
        for (const { ref } of v.prefix.contextFiles ?? []) attachments.push(await file({ ref, spaceId }));
      }
      for (const entry of files) {
        attachments.push(entry.revision ? await selectedRevision(spaceId, entry.revision) : entry.ref ? await file({ ref: visibleFile(v, entry.ref).ref, spaceId }) :
          await pickedFile(entry, !contact && !archive));
      }
      check();
      let ref;
      if (contact || archive) {
        posted = true;
        const result = await answer(library(contact ? "sendTet" : "continueArchive", spaceId, {
          text, quote, reply, source, preview, modelSelection, targetRunId, queue, files: attachments, selected: input.selected, origin: v.originRef,
          commandId: pending.commandId, askMemory: asking,
        }, signal)).catch(async error => ({ ref: await settle(error) }));
        ref = result.ref;
      } else {
        ref = pending.ref;
        const context = [];
        const history = prepared?.archive ? v.preparedArchive : pairedArchive(v) && v.prefix.context;
        if (pending.create && history) context.push(["archive", "Historical reference only", history]);
        context.push(...selections({ reply, quote, source, preview, selected: input.selected }));
        if (asking || attachments.length) {
          // A thread about to start can't be read yet, and the one it replaces no longer can.
          await checkReplyModel(host, { threadId: pending.create ? undefined : v.ref?.threadId, projectId: view.projectId, modelSelection, runtimeMode, signal });
          check();
        }
        if (asking) {
          const result = await library("askMemory", spaceId, { question: text }, signal);
          context.push(["memory", "Answer and sources", result]);
        }
        check();
        const body = compose(text, context, spaceId, input.excludePersonalGuidance === true);
        body.attachments = await outgoing(attachments, host, signal);
        check();
        try {
          await answer(send(host, ref, body, { ...pending, title: v.prefix?.title ?? (prepared?.archive ? v.preparedTitle : undefined), projectId: v.projectId ?? null, modelSelection, picked: choice.selection, routedComplexity, runtimeMode, freshContext, fromApp: true,
            delivery: steering ? "steer" : queue ? "queue" : "auto", targetRunId, signal, projection: pending.create ? undefined : liveThread(ref),
            posting() { signal.throwIfAborted(); posted = true; } }));
        } catch (error) {
          if (error?.threadIdTaken) await refuseTaken(host, ref.threadId);
          if (routedComplexity) loadRoutingPreview(v, host, true);
          ref = await settle(error);
        }
        if (routedComplexity) {
          host.routingPreviews = undefined;
          loadRoutingPreview(v, host, true);
        }
      }
      ensure(v);
      v.ref = ref;
      if (!v.contactOnly) v.environmentId = ref.environmentId;
      if (!contact && spaceId !== "personal") placement.set(threadKey(ref), spaceId);
      if (!retry) await native?.("ack", { id: v.id, ref, clearDraft: !asking });
      v.outbox.pending = null;
      subscribe(v);
      scheduleRefresh();
    } catch (error) {
      if (error.message === continuationDeleted && active(v) && !v.gone) {
        v.gone = pending.ref;
        v.outbox.pending = null;
        // The web page prepares again by itself, so that it knows the new IDs before the message leaves.
        if (prepared) throw error;
        clearTimeout(timer);
        v.outbox.sending = false;
        return await deliver(v, input, asking, cancel);
      }
      // The message is written, so a lost connection only delays it. Under its own IDs it can't arrive twice.
      if (message && active(v) && error.name !== "AbortError" && (posted ? pending.unconfirmed : !refuses(error))) {
        // An attempt that has not left yet must not leave beside the waiting one.
        if (!posted) controller.abort();
        return await keepWaiting(v, message, { id: pending.commandId, messageId: pending.messageId, tried: posted });
      }
      if (posted || retry || error.name === "AbortError") throw error;
      // This message never left, but the one before it may still arrive.
      if (previous?.unconfirmed && previous !== pending) {
        if (checkpointed) await native?.("checkpoint", { id: v.id, pending: { ...previous, edited: true } });
        v.outbox.pending = previous;
      }
      // The web page reads any other status as an unknown outcome.
      if (error.status && (native || error.status < 500)) throw error;
      fail(409, error.status ? error.message : "The message wasn’t sent. Send it again.");
    } finally {
      clearTimeout(timer);
      v.outbox.sending = false;
      v.pendingRun = null;
      if (active(v)) {
        emit("finished", { id: v.id });
        push(v);
      }
    }
  }

  const selections = ({ reply, quote, source, preview, selected }) => [
    ...(reply ? [["selection", "Reply", reply]] : []),
    ...(quote || source ? [["selection", "Shared selection", { text: quote || "", ...(source && { source }) }]] : []),
    ...(preview ? [["selection", "Preview feedback", preview]] : []),
    ...(selected?.length ? [selectedFiles(selected)] : []),
  ];
  function compose(text, context, spaceId, excludePersonalGuidance) {
    const message = contextMessage(text, context);
    if (excludePersonalGuidance || !guided(spaceId)) {
      message.context = { version: 1, records: [], ...message.context, excludePersonalGuidance: true };
    }
    return message;
  }

  // Messages to an existing conversation that its computer has not confirmed yet, oldest first. They need no open view.
  // Each one keeps its command ID, which the engine and Tet accept once.
  const waiting = new Map();
  const leaving = new Map(), announced = new Set();
  const conversation = ({ mode, environmentId, threadId }) => JSON.stringify([mode, environmentId, mode === "tet" ? null : threadId]);
  const shownConversation = v => conversation({ mode: v.mode, environmentId: v.environmentId, threadId: v.ref?.threadId });
  // Whose conversation it was. Another person's grant for the same computer never sees or sends the message.
  const addressee = ({ mode, environmentId }) => hash(mode === "tet" ? [catalog?.owner, catalog?.homeEnvironmentId] :
    [environmentId, hosts.get(environmentId)?.person?.subject]);
  const waitingIn = key => [...waiting.values()].filter(entry => conversation(entry) === key && entry.addressee === addressee(entry));
  // The channels outlive a lost connection for a while, and requests simply wait in them.
  const paused = v => !!(v.contactOnly ? homeConfig : hosts.get(v.environmentId))?.interrupted?.();
  function canWait(v) {
    return !!saved && !v.originRef && !readOnly(v) &&
      (v.mode === "tet" ? !!catalog : hasThread(v) && !!v.live.modelSelection && !v.live.error);
  }
  function waitingFor(v) {
    const rows = saved && waitingIn(shownConversation(v)).map(({ id, text, quote, reply, files, selected, tried, stopped, error }) =>
      ({ id, text, quote, reply, files: [...files, ...fromSelected(selected)].map(({ name }) => ({ name })), tried, stopped, error }));
    return rows?.length ? rows : undefined;
  }
  function showWaiting(entry) {
    for (const v of views.values()) if (shownConversation(v) === conversation(entry)) push(v);
  }
  async function keepWaiting(v, message, sent) {
    if (message.files.reduce((sum, file) => sum + (file.base64?.length ?? 0), 0) > waitingFiles)
      fail(413, "These files are too large to wait for a connection. Your draft is still here.");
    const entry = { id: randomUUID(), messageId: randomUUID(), ...sent, ...message, at: Date.now(), mode: v.mode, environmentId: v.environmentId,
      threadId: v.ref?.threadId, spaceId: currentSpace(v), addressee: addressee(v), choice: v.choice,
      operator: v.mode === "tet" ? homeConfig?.operator : hosts.get(v.environmentId)?.browserOperator, latestRunId: v.live.latestRun?.id };
    v.outbox.sending = true;
    try {
      await saved.saveMessage(entry);
      waiting.set(entry.id, entry);
      v.outbox.pending = null;
      await native("ack", { id: v.id, clearDraft: true });
    } finally {
      v.outbox.sending = false;
      if (active(v)) emit("finished", { id: v.id });
      showWaiting(entry);
      void leave(conversation(entry));
    }
  }
  function dropWaiting(entry) {
    if (!waiting.delete(entry.id)) return;
    void saved.forgetMessage(entry);
    showWaiting(entry);
  }
  function dropMessages(matches) {
    for (const entry of [...waiting.values()].filter(matches)) {
      const going = leaving.get(conversation(entry));
      if (going?.entry === entry) going.stop.abort();
      dropWaiting(entry);
    }
  }
  // `routes` are all the grants this computer has left. A message outlives a locked Fleet, but not its grant.
  // `kept` are computers of a Connect server that the browser left and can return to.
  function endAccess(routes, kept = []) {
    dropMessages(({ mode, operator }) => operator && !kept.includes(operator) && !routes.some(route => route.side === "device" && route.host === operator &&
      route.service === (mode === "tet" ? "tet" : "host")));
  }
  const forgetMessages = environmentId => dropMessages(entry => entry.environmentId === environmentId);
  function leaveAll(matches) {
    for (const key of new Set([...waiting.values()].filter(matches).map(conversation))) {
      clearTimeout(leaving.get(key)?.timer);
      if (!leaving.get(key)?.entry) leaving.delete(key);
      void leave(key);
    }
  }
  async function leave(key) {
    const previous = leaving.get(key);
    if (previous?.entry) return void Object.assign(previous, { again: true, failures: 0, strange: 0 });
    const going = { failures: previous?.failures ?? 0, strange: previous?.strange ?? 0 };
    leaving.set(key, going);
    let lost = false;
    for (let entry; !lost && (entry = waitingIn(key)[0]) && !entry.stopped;) {
      const tet = entry.mode === "tet", host = hosts.get(entry.environmentId);
      if (tet ? !home || homeOffline || homeConfig.interrupted?.() : !(host?.ready && !host.interrupted?.()) && !host?.parked) break;
      Object.assign(going, { entry, stop: new AbortController(), again: false, posted: false });
      const signal = AbortSignal.any([going.stop.signal, access.signal]);
      function posting() {
        signal.throwIfAborted();
        going.posted = true;
        if (entry.tried) return;
        entry.tried = true;
        void saved.saveMessage(entry).catch(() => {});
      }
      try {
        if (tet) await sendToTet(entry, posting, signal);
        else await useHost(host, () => sendToThread(entry, posting, signal));
        dropWaiting(entry);
        if (tet) scheduleRefresh();
      } catch (error) {
        if (!waiting.has(entry.id) || entry.stopped) continue;
        going.failures++;
        // Losing access meanwhile says nothing about the message. A slow connection fails in ways that are known, and
        // a reconnection starts counting anew, so this many other failures have another reason.
        if (!signal.aborted && (refuses(error) || (!isLate(error) && ++going.strange > 5))) {
          Object.assign(entry, { stopped: true, error: error.status && !error._tag ? error.message : "The message wasn’t sent. Send it again." });
          void saved.saveMessage(entry).catch(() => {});
          showWaiting(entry);
        } else lost = !going.again;
      }
    }
    going.entry = undefined;
    // Its tab may be closed, also since before a restart. Once in each run is enough.
    const [first] = waitingIn(key);
    if (first?.error && !announced.has(first.id)) {
      announced.add(first.id);
      emit("unsent", { mode: first.mode, environmentId: first.environmentId, threadId: first.threadId });
    }
    if (!lost) return leaving.delete(key);
    // Reconnecting starts the next attempt at once. This one is for a connection that stays up and still fails.
    going.timer = setTimeout(() => void leave(key), Math.min(30_000, 1000 * 2 ** going.failures)).unref();
  }
  async function selectedRevision(spaceId, { itemId, revisionId, spaceId: original }) {
    if (original !== spaceId) fail(409, "This version is in another Space.");
    const result = await file({ spaceId, item: { id: itemId, versionId: revisionId } });
    const ref = result.fileRef;
    if (ref?.delivery !== "confirmed" || ref.spaceId !== spaceId || ref.itemId !== itemId || ref.revisionId !== revisionId)
      fail(409, "This version is no longer available here.");
    return result;
  }

  async function waitingUploads({ files, spaceId }) {
    const uploads = [];
    for (const entry of files) uploads.push(entry.revision ? await selectedRevision(spaceId, entry.revision) : entry.ref ? await file({ ref: entry.ref, spaceId }) :
      await pickedFile(entry).catch(error => fail(error.status ?? 409, error.status ? error.message : "This attachment is unavailable.")));
    return uploads;
  }
  async function sendToTet(entry, posting, signal) {
    const { id, spaceId, text, quote, reply, source, preview, selected } = entry;
    const files = await waitingUploads(entry);
    posting();
    await library("sendTet", spaceId, { text, quote, reply, source, preview, files, selected, commandId: id }, signal);
  }
  // An open conversation follows its thread, so it needs no other look before a message leaves.
  function liveThread(ref) {
    const v = [...views.values()].find(v => hasThread(v) && same(v.ref, ref) && v.stream && !v.live.reconnecting && !paused(v));
    return v?.stream.projection?.();
  }
  async function sendToThread(entry, posting, signal) {
    const { environmentId, threadId, spaceId, choice } = entry;
    const host = online(hosts, environmentId);
    if (await host.catalogSynced !== true) fail(503, host.name + " is offline.");
    const row = host.threads.get(threadId);
    if (!row) return;
    if (row.readOnly) fail(409, "This thread is read-only.");
    const projection = liveThread(entry) ?? (await host.client.threads.getSnapshot(threadId, { bounded: true })).projection;
    signal.throwIfAborted();
    const { thread, runs, messages } = projection;
    if (messages.some(message => message.id === entry.messageId)) return;
    // Rewound past what the person was answering.
    if (runs.some(run => run.id === entry.latestRunId && run.status === "rolled_back")) fail(409, "This conversation changed.");
    const chosen = choice && picker(host, { spaceId, live: { projectId: thread.projectId, modelSelection: thread.modelSelection,
      workspace: { runtimeMode: thread.runtimeMode } } }, false, choice);
    if (chosen && !chosen.view.currentModel?.available) fail(409, "Choose an available model before sending.");
    const body = compose(entry.text, selections(entry), spaceId, entry.excludePersonalGuidance);
    body.attachments = await outgoing(await waitingUploads(entry), host, signal);
    await send(host, liveRef(environmentId, threadId), body, { commandId: entry.id, messageId: entry.messageId,
      modelSelection: chosen?.selection, freshContext: entry.freshContext, fromApp: true, signal, posting, projection });
  }
  // The browser puts the message back into the draft, and only then is it dropped here.
  async function takeWaiting(v, id) {
    const entry = waiting.get(id), key = shownConversation(v);
    if (!entry || conversation(entry) !== key) fail(409, "This message is no longer queued.");
    const going = leaving.get(key);
    if (going?.entry === entry && going.posted) fail(409, "This message is being sent.");
    entry.stopped = true;
    if (going?.entry === entry) going.stop.abort();
    await saved.saveMessage(entry);
    const { text, quote, reply, source, point, selected, tried } = entry;
    const files = [...entry.files, ...fromSelected(selected)];
    return { text, quote, reply, source, point, files, tried };
  }
  function restoreMessages(entries) {
    for (const entry of entries) waiting.set(entry.id, entry);
  }

  // A split portal uses a temporary home view because the worker has no Tet catalog.
  async function addHelper(space, ref, { matterId, commandId }, signal) {
    const helper = catalog?.assignments.find(a => a.spaceId === space && same(a.ref, ref))?.helper;
    if (homeOffline || !catalog?.contact || !matterId || helper?.matterId !== matterId ||
        !catalog.spaces.some(s => s.id === space)) fail(409, "This matter changed.");
    const result = await library("writeMatter", space, { targetThreadId: catalog.contact.threadId,
      id: matterId, spaceId: space, commandId, addToChats: true }, signal);
    await refresh();
    return result;
  }

  async function respond(v, params, cancel) {
    const { requestId, threadId, answers, decision, feedback, files = [], questionIds = [], dismiss } = params;
    const space = currentSpace(v);
    const signal = AbortSignal.any([v.cancel.signal, access.signal, ...(cancel ? [cancel] : [])]);
    const host = v.contactOnly ? null : online(hosts, v.environmentId);
    const generation = host?.generation;
    function check() {
      signal.throwIfAborted();
      ensure(v);
      if (!threadId || v.ref?.threadId !== threadId || currentSpace(v) !== space || readOnly(v) ||
          (v.contactOnly ? !catalog?.tetQuestions || v.contactOffline || homeOffline :
            host !== online(hosts, v.environmentId) || host.generation !== generation || !threadOf(host, threadId)))
        fail(409, "This conversation changed.");
    }
    function pending() {
      check();
      const row = v.live.requests.find(r => r.id === requestId) ?? childCards(v).find(r => r.id === requestId);
      if (!row || (row.childId && host.threads.get(row.childId)?.parentId !== threadId))
        fail(409, "This request changed.");
      return row;
    }
    check();
    if (params.addToChats === true && direct(v)) return addHelper(space, v.ref, params, signal);
    if (params.matterId) {
      const card = contactWork(v)?.matters?.find(m => m.id === params.matterId);
      if (!card || (!card.thread && !params.stop) || !Array.isArray(files) || files.length > 100)
        fail(409, "This matter changed.");
      const uploads = await Promise.all(files.map(({ name, mime, base64, size, stream }) =>
        pickedFile({ name, mime, base64, size, stream })));
      check();
      const result = await library("writeMatter", space, { targetThreadId: threadId, id: card.id, spaceId: card.spaceId,
        commandId: params.commandId, runId: params.runId, requestId, decision, dismiss, stop: params.stop,
        addToChats: params.addToChats === true, text: params.text, answers, files: uploads }, signal);
      if (params.addToChats === true) await refresh();
      clearTimeout(v.workSync?.retry);
      v.workSync = null;
      push(v);
      return result;
    }
    const row = params.handoff && !requestId && !dismiss ? { kind: "handoff" } : pending();
    if (!Array.isArray(files) || !Array.isArray(questionIds) || files.length !== questionIds.length ||
        files.length > 100) fail(400, "Invalid attachments.");
    if (row.kind === "approval") {
      if (!host || dismiss || files.length || !row.options.some(o => o.decision === decision))
        fail(409, "This approval changed.");
      await host.client.threads.respondToRequest(row.childId ?? threadId, { requestId, decision, feedback });
      return;
    }
    if (["secret", "link", "handoff"].includes(row.kind)) {
      if (!host || decision || answers || files.length) fail(409, "This request changed.");
      if (row.kind === "handoff" && !dismiss) {
        if (!params.environmentId) fail(400, "Invalid destination.");
        const action = checkMove(v, host, !!requestId);
        let reservation = !homeConfig && !native && params.handoff && params.reservation;
        if (homeConfig && reservesMove(v, action.reservation)) {
          reservation = await library("reserve", space, { environmentId: params.environmentId, handoffFrom: v.ref }, signal);
        }
        if (reservation && (!action.reservation || !/^[a-f0-9]{32}$/.test(reservation.handoffId) ||
            reservation.environmentId !== params.environmentId)) fail(409, "Update Nostreka AI on this computer.");
        const finish = arrived => reservation && homeConfig && library("finishHandoff", "personal",
          { ...reservation, handoffFrom: v.ref, arrived }, access.signal).catch(() => {});
        let submitted = false;
        try {
          if (requestId) pending();
          else check();
          checkMove(v, host, !!requestId);
          submitted = true;
          const result = await answerCard(row, threadId, { environmentId: params.environmentId, projectId: params.projectId,
            addProject: params.addProject, handoffId: reservation?.handoffId, excludePersonalGuidance: reservation?.excludePersonalGuidance }, hosts, host);
          if (result.state === "departed" && result.threadId === reservation?.threadId) await finish(true);
          else if (result.state === "failed") await finish(false);
          return handoffStatus(result);
        } catch (error) {
          if (!submitted || error.notStarted) {
            if (reservation && !homeConfig) return { refused: error.message };
            await finish(false);
          }
          throw error;
        }
      }
      return answerCard(withChoices(v, host, row), threadId, params, hosts, host, row.kind === "link" ? answerLink : undefined);
    }
    if (decision || row.kind !== "question" || (dismiss && (!row.dismissible || files.length || answers)) ||
        questionIds.some(id => !row.questions.some(q => q.id === id)))
      fail(409, "This question changed.");
    // File objects supplied by a view are never grants to read paths on this machine.
    const uploads = await Promise.all(files.map(({ name, mime, base64, size, stream }) =>
      pickedFile({ name, mime, base64, size, stream })));
    check();
    if (v.mode === "tet") {
      return library("respondTet", space, { targetThreadId: threadId, requestId, answers,
        questionIds, files: uploads, dismiss }, signal);
    }
    if (dismiss) {
      await host.client.threads.dismissUserInput(row.childId ?? threadId, requestId);
      return;
    }
    const attachments = await outgoing(uploads, host, signal);
    const attachmentsByQuestionId = Object.groupBy(attachments, (_, i) => questionIds[i]);
    pending();
    await host.client.threads.respondToRequest(row.childId ?? threadId, { requestId, answers, feedback,
      ...(attachments.length && { attachmentsByQuestionId }) });
  }

  function stopViewer(v) {
    const viewer = v.viewer;
    v.viewer = undefined;
    viewer?.stop.abort();
  }

  // A view gets one socket. Validate both the current thread and the specific
  // live tab before sending input or returning pixels from an outstanding read.
  async function media(v, method, params, transfer) {
    const requestSignal = transfer?.signal;
    const standalone = browserViews.get(v.id) === v;
    const viewer = v.viewer;
    const attached = viewer?.tab.remoteBrowser && viewer.id === params.id &&
      ["threadMediaRead", "threadMediaSend", "threadMediaControl", "threadMediaClose", "separateThreadTab", "remoteSignIn", "threadTabOpened"].includes(method);
    const reopening = !standalone && method === "threadMediaOpen" && heldBrowser(v, hosts.get(v.environmentId));
    const host = standalone ? null : attached || reopening ? hosts.get(v.environmentId) : online(hosts, v.environmentId);
    const threadId = standalone ? v.threadTab.remoteBrowser.thread : v.ref?.threadId;
    async function service(id, signal) {
      const route = await browserHost(id, signal);
      if (standalone && (route?.route.id !== v.routeId || route.info.scope !== "owner")) fail(403, "Browser access ended.");
      return route;
    }
    function current() {
      if (standalone) {
        v.cancel.signal.throwIfAborted();
        return [v.threadTab];
      }
      ensure(v);
      const live = hosts.get(v.environmentId);
      const held = (attached || reopening) && heldBrowser(v, live);
      if (held) return [held];
      const row = live?.threads.get(threadId);
      if (!ownsConversation(v, live) || (!attached && !reopening && live !== host) || row.settledAt ||
          threadId !== v.ref?.threadId || (live.mediaAllowed && !live.mediaAllowed()))
        fail(403, "Thread access ended.");
      return row.tabs;
    }
    if (method === "threadMediaClose") {
      if (viewer && viewer.id === params.id) stopViewer(v);
      return;
    }
    const tabs = current();
    if (method === "separateThreadTab") {
      if (v.threadTab?.kind !== "preview" || !viewer || viewer.id !== params.id ||
          viewer.signal.aborted || !viewer.session?.privateControl ||
          !matchMediaTab(tabs, viewer.tab) || typeof params.separate !== "boolean")
        fail(403, "Take private control before moving this tab.");
      return true;
    }
    if (method === "remoteSignIn") {
      const { command } = params;
      if (!viewer || viewer.id !== params.id || !matchMediaTab(tabs, viewer.tab) || !viewer.session?.signIn ||
          !["login", "passkey"].includes(command?.op)) fail(409, "Viewer unavailable.");
      return viewer.session.signIn(params.epoch, command);
    }
    // A tab opened itself on the Browser. Wait until its conversation lists it.
    async function arrival(tabId, signal) {
      for (const deadline = Date.now() + 20000; Date.now() < deadline; await delay(100, undefined, { signal })) {
        const opened = matchMediaTab(current(), { kind: "preview", tabId });
        if (opened) return { tab: opened };
      }
      return {};
    }
    if (method === "threadTabOpened") {
      // A web page shows these tabs without a viewer here, so it names the tab.
      const opener = params.tab ? matchMediaTab(tabs, params.tab) : viewer?.id === params.id && viewer.tab;
      if (!opener?.remoteBrowser || typeof params.tabId !== "string") fail(409, "Viewer unavailable.");
      const { signal } = v.cancel;
      if (standalone) {
        if (!viewer || viewer.id !== params.id) fail(409, "Viewer unavailable.");
        const { browser, worker, tab } = opener.remoteBrowser;
        const { tabs } = await browserRequest(await service(browser, signal), { op: "catalog" });
        const child = tabs?.find(row => row.opener === tab && row.worker === worker && row.tab === params.tabId);
        if (child) return { tab: { kind: "preview", tabId: child.tab } };
        return {};
      }
      await host.client.rpc(WS_METHODS.previewList, { threadId }, signal).catch(() => {});
      return arrival(params.tabId, signal);
    }
    if (["threadMediaRead", "threadMediaSend", "threadMediaControl"].includes(method)) {
      if (!viewer || viewer.id !== params.id || !matchMediaTab(tabs, viewer.tab))
        fail(409, "Viewer unavailable.");
      viewer.signal.throwIfAborted();
      if (method === "threadMediaControl") {
        if (!viewer.session?.change) fail(400, "Unavailable for this tab.");
        const { change } = params, result = await viewer.session.change(change);
        // Seszat looks at Browser when somebody asks for the thread's tabs, so the agent goes on at once. Without this it
        // still finds out by itself.
        if (host && result.changed && !change.take && change.request)
          void Promise.try(() => host.client.rpc(WS_METHODS.previewList, { threadId })).catch(() => {});
        return result;
      }
      function checkViewer() {
        viewer.signal.throwIfAborted();
        if (viewer !== v.viewer || !matchMediaTab(current(), viewer.tab)) fail(409, "Viewer changed.");
      }
      if (method === "threadMediaRead") {
        // Keep one reader on the socket and at most one queued behind it.
        // Number replies here, in the order the broker receives the requests.
        if (viewer.reads >= 2) fail(409, "Too many media reads.");
        viewer.reads++;
        const sequence = viewer.sequence++;
        const read = viewer.tail.then(() => viewer.session.read(requestSignal, !!transfer?.write));
        viewer.tail = read.then(() => {}, () => {});
        try {
          let message = await read;
          checkViewer();
          if (!viewer.session.terminal && transfer?.write && message?.type === "frame") {
            const { bytes, ...metadata } = message;
            const writing = transfer.write(bytes);
            if (writing) await writing;
            checkViewer();
            message = { ...metadata, size: bytes.length };
          }
          // A socket close can overtake a binary transfer without changing the viewer.
          message = viewer.session.terminal ?? message;
          return params.pipelined ? { sequence, message } : message;
        } finally { viewer.reads--; }
      }
      const inputs = Array.isArray(params.data) ? params.data : [params.data];
      if (!inputs.length || inputs.length > 128) fail(400, "Invalid media input.");
      for (const data of inputs) {
        await viewer.session.send(data);
        checkViewer();
      }
      return;
    }
    if (!threadId || params.threadId !== threadId) fail(409, "Thread changed.");
    const signals = standalone || reopening ? [v.cancel.signal] : [v.cancel.signal, host.controller.signal];
    if (host?.mediaAllowed && host.threadReadSignal) signals.push(host.threadReadSignal);
    if (method === "threadDeviceOpen") {
      if (requestSignal) signals.push(requestSignal);
      const result = await openDevice(host, threadId, params, AbortSignal.any(signals));
      current();
      return result;
    }
    const tab = matchMediaTab(tabs, params.tab);
    if (!tab || (v.threadTab && !matchMediaTab([tab], v.threadTab))) fail(404, "Tab unavailable.");
    const remote = tab.remoteBrowser;
    if (standalone) {
      if (!["browser", "worker", "peer", "thread", "tab"].every(key => params.tab.remoteBrowser?.[key] === remote[key]))
        fail(409, "Remote tab changed.");
    } else if (remote) {
      const foreign = remote.tab !== tab.tabId || native && remote.peer !== host.browserOperator ||
        (!reopening && remote.thread !== threadId && host.threads.get(remote.thread)?.parentId !== threadId);
      // This host has no Browser grant of the owner. A web page with one never asks here to show a tab.
      if (!native && !foreign && method === "threadMediaOpen") fail(426, "This tab opens in Nostreka on a computer.");
      const reopened = !native && method === "threadSessionReopen" && typeof params.reopened === "string";
      if (!native && !reopened || foreign) fail(403, "Browser tab does not belong to this thread.");
    }
    if (method === "threadSessionReopen") {
      if (!remote) fail(400, "Invalid remote tab.");
      const tabId = native ? await reopenRemoteTab(await service(remote.browser, v.cancel.signal), remote) : params.reopened;
      if (standalone) return { tab: { kind: "preview", tabId } };
      const signal = AbortSignal.any(signals);
      const close = () => host.client.rpc(WS_METHODS.previewClose,
        { threadId: tab.sessionThreadId ?? threadId, tabId: tab.tabId, source: "tab-button" }, signal).catch(() => {});
      if (native) {
        // The new tab is confirmed. Closing the expired one makes its host look
        // for the thread's current tabs. An older host finds them later.
        await close();
        return arrival(tabId, signal);
      }
      // This host cannot check what a web page says about Browser. It waits for the new
      // tab and closes the old one only if it knows that it is gone.
      await host.client.rpc(WS_METHODS.previewList, { threadId }, signal).catch(() => {});
      const opened = await arrival(tabId, signal);
      const next = opened.tab;
      if (next && next.tabId !== tab.tabId && next.remoteBrowser?.browser === remote.browser && next.remoteBrowserState !== "expired" &&
          matchMediaTab(current(), tab)?.remoteBrowserState === "expired") await close();
      return opened;
    }
    if (remote && tab.remoteBrowserState === "expired") fail(410, "This remote tab has expired.");
    if (method === "threadSessionClose") {
      if (remote) {
        await closeRemoteTab(standalone ? await service(remote.browser, v.cancel.signal) : browserHosts.get(remote.browser), remote, v.environmentId);
        return;
      }
      if (tab.kind === "device" && (tab.openedAt !== params.tab.openedAt || tab.sessionThreadId !== params.tab.sessionThreadId))
        fail(409, "Device session changed.");
      const { tabId, hostId, deviceId } = tab;
      return tab.kind === "preview"
        ? host.client.rpc(WS_METHODS.previewClose, { threadId: tab.sessionThreadId ?? threadId, tabId, source: "tab-button" }, AbortSignal.any(signals))
        // Without a shutdown a Simlock lease goes on, and its device is no longer listed anywhere here.
        : host.client.rpc(WS_METHODS.deviceClose, { threadId: tab.sessionThreadId ?? threadId, hostId, deviceId,
          ...(tab.serveSim && { shutdown: true }) }, AbortSignal.any(signals));
    }
    stopViewer(v);
    const stop = new AbortController();
    const signal = AbortSignal.any(remote ? [v.cancel.signal, stop.signal] : [...signals, stop.signal]);
    const next = v.viewer = { id: randomUUID(), tab, threadId, environmentId: v.environmentId, signal, stop, reads: 0, sequence: 0, tail: Promise.resolve() };
    try {
      next.session = remote
        ? await remoteViewer(await service(remote.browser, signal), remote, v.environmentId, signal, params.languages)
        : await mediaSession(host, threadId, tab, signal, params.size, params.render);
      signal.throwIfAborted();
      if (v.viewer !== next || !matchMediaTab(current(), tab)) fail(409, "Viewer changed.");
      if (host && remote && v.threadTab) v.browserTab = { tab, threadId, environmentId: host.environmentId, routeId: host.routeId };
      if (tab.attention) host.threadTabs?.viewed(tab.tabId);
      // The portal and its work host can run different versions.
      return { id: next.id, pipelined: tab.kind === "preview" };
    } catch (error) {
      if (v.viewer === next) stopViewer(v);
      throw error;
    }
  }

  async function storageCall(v, method, params) {
    if (method !== "spaceStorageStatus" && !canManageStorage(v)) fail(403, "Manage storage on your own Tet home.");
    const result = await library(method, currentSpace(v), params, v.cancel.signal);
    if (method === "spaceStorageStatus") return mergeClientStorageStatus(result, v.cancel.signal);
    if (result?.status) return { ...result, status: await mergeClientStorageStatus(result.status, v.cancel.signal) };
    const transport = home?.transport?.();
    return transport ? { ...result, transport } : result;
  }

  // The global inbox and Tet both use the Personal catalog. Never forward caller-supplied arguments.
  function resolveIntegrationAction({ id, approve, choice, always }, signal = access.signal) {
    const action = catalog?.integrationActions?.find(a => a.id === id);
    if (homeOffline || !action?.origin || typeof approve !== "boolean") fail(403, "Action unavailable.");
    return library("resolveIntegrationAction", "personal", { id, approve, ...(choice !== undefined && { choice }),
      ...(always !== undefined && { always }) }, signal);
  }

  const citation = ({ space, itemId, revisionId, line }) => ({ space, itemId, revisionId, line });

  // The home already covers every computer unless it is reached through a grant of its own.
  const ownMessageFiles = (params, signal) => homeConfig?.remote ? findMessageFiles(params, signal) : { hits: [], partial: false, missed: [] };
  async function spaceCall(v, spaceId, method, params, transfer) {
    const space = catalog?.spaces.find(s => s.id === spaceId);
    if (!space || homeOffline) fail(403, "Space unavailable.");
    if (method === "localSpaceFile" && homeConfig?.socket && localOwner(hosts.get(catalog.homeEnvironmentId), true) &&
        v.section?.name && !v.section.revisionId) {
      return library(method, v.spaceId, { path: v.section.name }, v.cancel.signal);
    }
    if (spaceFileMethods.includes(method) || method === "spaceFilesReadStream" || method === "spaceFilesUploadBuffer") {
      if (readOnly(v) && !spaceFileReads.includes(method) && method !== "spaceFilesReadStream") fail(403, "Read-only Space.");
      const signal = transfer?.signal ? AbortSignal.any([v.cancel.signal, transfer.signal]) : v.cancel.signal;
      if (method === "spaceFilesUploadChunk" && typeof params.base64 === "string") {
        // The native WebChannel and the standalone web listener carry JSON only.
        if (Buffer.byteLength(params.base64, "base64") > chunkSize) fail(413, "Oversized upload chunk.");
        const blob = new Blob([Buffer.from(params.base64, "base64")]);
        params = { offset: params.offset, uploadId: params.uploadId, files: [{ size: blob.size, stream: blob.stream() }] };
      }
      const value = await callSpaceFiles(v, method, params, signal);
      if (method === "spaceFilesUploadCommit" || method === "spaceFilesUploadAbort") v.uploads?.delete(params.uploadId);
      if (method !== "spaceFilesDownloadChunk" || !transfer?.write) return value;
      const { bytes, ...metadata } = value;
      await transfer.write(bytes);
      return metadata;
    }
    if (method === "library") {
      // Agents here can reach other Spaces too. The page is about this one and its projects.
      const held = new Set([spaceId, ...catalog.spaces.filter(s => s.parentId === spaceId).map(s => s.id)]);
      return (await library(method, spaceId, {}, v.cancel.signal)).filter(item => held.has(item.spaceId) || item.projectIds?.includes(spaceId));
    }
    if (method === "savedChunk") return library(method, spaceId, params, v.cancel.signal);
    if (method === "fileSearch") return library(method, spaceId, params, v.cancel.signal);
    if (method === "messageFiles") return ownMessageFiles(params, v.cancel.signal);
    if (deliveredFileMethods.includes(method)) {
      if (readOnly(v) && !["fileHistory", "deletedFiles", "fileCopies"].includes(method)) fail(403, "Read-only Space.");
      const value = await library(method, spaceId, params, v.cancel.signal);
      if (method !== "deletedFiles") return value;
      const held = new Set([spaceId, ...catalog.spaces.filter(s => s.parentId === spaceId).map(s => s.id)]);
      return value.filter(item => held.has(item.spaceId));
    }
    if (method === "previewSaved") return library("openSaved", spaceId, { id: params.id, versionId: params.versionId }, v.cancel.signal);
    if (method === "resolveTask") return library(method, spaceId, { uid: params.uid, paused: params.paused }, v.cancel.signal);
    if (method === "spaceStorageBindings") return library(method, spaceId, {}, v.cancel.signal);
    if (method === "spaceStorageStatus" || method === "recreateSpaceFolder") return storageCall(v, method, {});
    if (method === "taskBoard") return library(method, spaceId, {}, v.cancel.signal);
    if (method === "citedSource") return library(method, spaceId, citation(params), v.cancel.signal);
    if (method === "documentLinks") return library(method, spaceId, { name: params.name }, v.cancel.signal);
    if (method === "spaceDecisions") return library(method, spaceId, {}, v.cancel.signal);
    if (method === "documentDecisions") {
      return library(method, spaceId, {
        ...(params.name !== undefined && { name: params.name }),
        ...(params.itemId !== undefined && { itemId: params.itemId }),
      }, v.cancel.signal);
    }
    // What the person just did shows without waiting for word from the home.
    if (method === "createTask") {
      if (readOnly(v)) fail(403, "Read-only Space.");
      const { project, title, body, priority, once, report, assessment } = params;
      return library(method, spaceId, { project, title, body, priority, once, report, assessment }, v.cancel.signal).finally(scheduleRefresh);
    }
    if (method === "createProject") {
      if (readOnly(v)) fail(403, "Read-only Space.");
      return library(method, spaceId, { name: params.name, parentId: spaceId }, v.cancel.signal).finally(scheduleRefresh);
    }
    // The page pins, and brings a project of its own back. Everything else about a Space is changed in Spaces.
    if (method === "editSpace") {
      const { id, pinned, pinnedFiles, archived } = params, target = catalog.spaces.find(s => s.id === id);
      if (readOnly(v) || !target || (target.parentId ? ![spaceId, space.parentId].includes(target.parentId) : pinnedFiles !== undefined || archived !== undefined)) fail(403, "Space unavailable.");
      return library(method, spaceId, { id, pinned, pinnedFiles, archived }, v.cancel.signal).finally(scheduleRefresh);
    }
    if (method === "changeTasks") return library(method, spaceId, { changes: params.changes }, v.cancel.signal).finally(scheduleRefresh);
    if (method === "caretaker") {
      const readParent = space.parentId && params.spaceId === space.parentId &&
        params.mode === undefined && params.threads === undefined && params.reviews === undefined;
      return library(method, readParent ? space.parentId : spaceId, { mode: params.mode, threads: params.threads, reviews: params.reviews }, v.cancel.signal);
    }
    if (method === "frictionReports") {
      const { remove, undo, task } = params;
      if ((remove !== undefined || undo !== undefined) && readOnly(v)) fail(403, "Read-only Space.");
      return library(method, spaceId, remove !== undefined ? { remove } : undo !== undefined ? { undo, task } : {}, v.cancel.signal);
    }
    if (method === "delivery") {
      const { look, add, change, remove } = params;
      return library(method, spaceId, { look, add, change, remove }, v.cancel.signal);
    }
    if (method === "answerTask") {
      const { project, ref, action, text, asked, involve } = params;
      // An answer goes out as the person leaves the page, so it outlives the view.
      return library(method, spaceId, { project, ref, action, text, asked, involve }, access.signal).finally(scheduleRefresh);
    }
    if (["spaceTasks", "spaceDocuments", "spaceTopics", "editSpaceTopics"].includes(method) && !space.kataProject)
      return library(method, spaceId, method === "spaceTopics" ? { includeDocuments: !!params.includeDocuments } : method === "editSpaceTopics" ? params : {}, v.cancel.signal);
    // The page of a Space opens the tasks of its projects in place.
    const project = params.project === undefined ? space :
      catalog.spaces.find(s => s.id === params.project && s.parentId === spaceId);
    if (!["projectTasks", "projectDocuments", "resolveTaskProposal"].includes(method) || !project?.kataProject)
      fail(403, "Project unavailable.");
    if (method === "resolveTaskProposal")
      return library(method, project.id, { id: params.id, action: params.action }, v.cancel.signal);
    const { issue, name, revisionId } = params;
    return library(method, project.id, method === "projectTasks" ? { issue } : { name, revisionId }, v.cancel.signal);
  }

  // The page of all Spaces. Each Space answers as it does to its own page, so an older home knows every request, and one
  // that fails hides no other.
  async function allSpacesCall(v, method, params) {
    if (!catalog || homeOffline) fail(403, "Space unavailable.");
    const { spaces } = catalog;
    const holder = id => spaces.find(s => s.id === id && s.kataProject)?.parentId ?? fail(403, "Project unavailable.");
    const ask = (spaceId, input = {}) => spaceCall(v, spaceId, method, input);
    if (["fileSearch", "messageFiles", "previewSaved", "savedChunk", "editSpace"].includes(method)) return ask("personal", params);
    if (method === "taskBoard" || method === "spaceDocuments") {
      const asked = spaces.filter(s => !s.parentId && !s.archived && (method !== "taskBoard" || spaces.some(p => p.parentId === s.id)));
      const answers = await Promise.allSettled(asked.map(s => ask(s.id)));
      const found = answers.flatMap(answer => answer.status === "fulfilled" ? [answer.value] : []);
      if (asked.length && !found.length) throw answers[0].reason;
      const partial = found.length < asked.length || found.some(row => row.partial);
      if (method === "spaceDocuments") return { partial,
        documents: found.flatMap(row => row.documents).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 20) };
      return { partial, canCreate: found.some(row => row.canCreate), canTrust: found.some(row => row.canTrust), projects: found.flatMap(row => row.projects),
        // First in line on top, then what changed last, as in one Space.
        tasks: found.flatMap(row => row.tasks).sort((a, b) => (b.priority === 0) - (a.priority === 0) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)) };
    }
    if (method === "changeTasks") {
      const groups = [...Map.groupBy(params.changes, change => holder(change.project))];
      const answers = await Promise.allSettled(groups.map(([id, changes]) => ask(id, { changes })));
      if (answers.every(answer => answer.status === "rejected")) throw answers[0].reason;
      return { tasks: answers.flatMap(answer => answer.value?.tasks ?? []), failed: answers.flatMap((answer, i) => answer.value?.failed ?? groups[i][1]) };
    }
    if (method === "caretaker" || method === "delivery") return ask(params.spaceId, params);
    if (["createTask", "answerTask", "projectTasks", "resolveTaskProposal"].includes(method)) return ask(holder(params.project), params);
    fail(403, "Choose a Space first.");
  }

  async function call(id, method, params = {}, transfer) {
    const browser = browserViews.get(id);
    if (browser) {
      if (!["threadMediaOpen", "threadMediaRead", "threadMediaSend", "threadMediaControl", "threadMediaClose",
        "threadSessionClose", "threadSessionReopen", "threadTabOpened", "remoteSignIn"].includes(method))
        fail(403, "Unavailable in a standalone viewer.");
      return media(browser, method, params, transfer);
    }
    const v = views.get(id);
    if (!v) fail(409, "Reopen this view.");
    if (method === "addToChats" && v.mode === "spaces") {
      const signal = AbortSignal.any([v.cancel.signal, access.signal, ...(transfer?.signal ? [transfer.signal] : [])]);
      return addHelper(currentSpace(v), liveRef(params.environmentId, params.threadId), params, signal);
    }
    if (method === "resolveIntegrationAction") {
      const signals = [v.cancel.signal, access.signal];
      if (transfer?.signal) signals.push(transfer.signal);
      return resolveIntegrationAction(params, AbortSignal.any(signals));
    }
    if (v.mode === "space") return v.all ? allSpacesCall(v, method, params) : spaceCall(v, v.spaceId, method, params, transfer);
    if (v.parentThreadId && method !== "sendOutcome" && (!v.live.modelSelection || !v.stream?.projection()))
      fail(409, "Wait for the thread to load.");
    if (v.threadTab && method === "reference" && params.ref?.fileId)
      return { ref: visibleFile(v, params.ref).ref, spaceId: currentSpace(v) };
    if (v.threadTab && !["inspectThread", "readThreadResource", "previewFile", "workDetail", "resolveTask", "citedSource", "threadMediaOpen",
      "threadMediaSend", "threadMediaRead", "threadMediaControl", "threadMediaClose", "threadSessionClose", "threadSessionReopen", "separateThreadTab", "remoteSignIn", "threadTabOpened", "waitingRequests"].includes(method))
      fail(403, "Use the thread to perform this action.");
    const { signal } = v.cancel;
    const space = currentSpace(v);
    const action = (name, data) => library(name, space, data, signal);
    let prepared;
    if (transfer?.operationId !== undefined) {
      prepared = v.prepared;
      if (!prepared || prepared.operationId !== transfer.operationId || prepared.method !== method ||
          prepared.spaceId !== space || prepared.projectId !== v.projectId || prepared.targetEnvironmentId !== params.targetEnvironmentId ||
          (prepared.kind === "thread" && ((!direct(v) && !pairedArchive(v)) || (v.ref && !same(v.ref, prepared.ref))))) {
        fail(409, "The thread changed. Review your message.");
      }
      v.prepared = null;
    }
    const thread = () => {
      if (!v.ref || !hosts.get(v.environmentId)?.threads.has(v.ref.threadId)) fail(404, "Thread unavailable.");
      return online(hosts, v.environmentId).client.threads;
    };
    let result;
    switch (method) {
      case "waitingRequests": return waitingRequests(v, params.askerId);
      case "threadMediaOpen": case "threadMediaSend": case "threadMediaRead": case "threadMediaControl": case "threadMediaClose":
      case "threadDeviceOpen": case "threadSessionClose": case "threadSessionReopen": case "separateThreadTab": case "remoteSignIn": case "threadTabOpened":
        return media(v, method, params, transfer);
      case "visit": {
        // Never accept a client-selected thread or an arbitrary timestamp.
        const { threadId, at } = params;
        if (v.mode !== "thread" || !at || at !== v.live.reading?.at || threadId !== v.ref?.threadId ||
            v.stream?.threadId !== threadId || v.live.error || !v.live.messages.length) return;
        await thread().dispatch({ type: "thread.visit", commandId: randomUUID(), threadId, visitedAt: at });
        return;
      }
      case "previewDraft": {
        const result = await pickedFile(params.file);
        ensure(v);
        return result;
      }
      case "readThreadResource": {
        const read = threadRead(v);
        const { kind, revision, path, locationId, rangeId, query } = params;
        if (!read || read.revision !== revision || read.threadId !== params.threadId) fail(403, "File access unavailable.");
        const input = { kind, threadId: read.threadId };
        if (["file", "image", "download"].includes(kind) || (kind === "diff" && path !== undefined)) {
          if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\0") ||
              (kind !== "diff" && path.startsWith("attachment:"))) fail(400, "Invalid file.");
          input.path = path;
        }
        if (kind === "image") {
          if (typeof params.inline !== "boolean") fail(400, "Invalid image request.");
          input.inline = params.inline;
        } else if (kind === "diff") {
          if (![locationId, rangeId].every(id => id === null || (typeof id === "string" && id.length > 0 && id.length <= 4096))) {
            fail(400, "Invalid Git selection.");
          }
          Object.assign(input, { locationId, rangeId });
        } else if (kind === "search") {
          if (!canSearchFiles(v) || typeof query !== "string" || query.length > 256) fail(400, "Invalid file search.");
          input.query = query;
        } else if (!["file", "download", "changes"].includes(kind)) fail(400, "Unknown request.");
        const signals = [read.signal];
        if (transfer?.signal) signals.push(transfer.signal);
        if (kind === "search") {
          // Only the last key matters, and the host should stop working for the others.
          v.fileSearch?.abort();
          v.fileSearch = new AbortController();
          signals.push(v.fileSearch.signal);
        }
        const signal = AbortSignal.any(signals);
        let value = await read.host.readThreadResource(input, signal);
        signal.throwIfAborted();
        if (value.kind === "download") {
          // An image in a reply loads by itself. A very large one waits for a click.
          const max = params.inline ? 16 * 1024 * 1024 : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
          value = value.sizeBytes > max ? { kind: "unavailable", reason: "too-large" } :
            { kind: "download", path: value.path,
              ...await readAsset(read.host, value.relativeUrl, { write: transfer?.write, signal }) };
          signal.throwIfAborted();
        }
        ensure(v);
        if (threadRead(v) !== read) fail(403, "File access changed.");
        return value;
      }
      case "inspectThread": case "changePermissions": case "prepareLocation": case "retryLocation": case "devLink": {
        const { threadId, mode } = params;
        const host = online(hosts, v.environmentId);
        const { generation } = host;
        const accessSignal = AbortSignal.any([signal, access.signal]);
        const stream = v.stream;
        const writable = () => !readOnly(v) && !v.live.archived && !v.live.error;
        function current() {
          accessSignal.throwIfAborted();
          ensure(v);
          const projection = stream?.projection();
          if (!hasThread(v) || !projection || v.stream !== stream || threadId !== v.ref?.threadId ||
              projection.thread.id !== threadId || host.generation !== generation ||
              host.client.threads !== thread()) fail(409, "Thread changed.");
          return projection;
        }
        const projection = current();
        if (method === "inspectThread") {
          const panel = await inspect(host, projection, writable(), accessSignal);
          current();
          return panel;
        }
        if (method === "devLink") {
          if (!writable()) fail(403, "Public links are unavailable on this computer.");
          return changeDevLink(host, threadId, params, AbortSignal.any([accessSignal, AbortSignal.timeout(30_000)]));
        }
        if (method === "prepareLocation" || method === "retryLocation") {
          if (!writable() || !sessionGrantsScope(await host.client.getSessionState(), AuthOrchestrationOperateScope))
            fail(403, "Workspace preparation unavailable.");
          current();
          if (method === "prepareLocation") {
            const sourceLocationId = typeof params.sourceLocationId === "string" ? params.sourceLocationId.trim() : "";
            if (!sourceLocationId) fail(400, "Select a location to prepare.");
            return host.client.locations.change({
              commandId: `location:prepare:${randomUUID()}`,
              threadId,
              change: { type: "prepare", sourceLocationId },
            });
          }
          const commandId = typeof params.commandId === "string" ? params.commandId.trim() : "";
          if (!commandId) fail(400, "Select a location operation to retry.");
          return host.client.locations.retry(threadId, commandId);
        }
        if (!writable() || !(await allowedModes(host, projection.thread, accessSignal)).includes(mode) ||
            current().thread.runtimeMode !== params.previous || !writable() ||
            (mode === "full-access" && params.confirm !== true)) fail(409, "Permission mode unavailable.");
        await thread().setRuntimeMode(threadId, mode);
        return;
      }
      case "refreshPullRequests": {
        const host = online(hosts, v.environmentId);
        if (v.mode !== "thread" || !ownsConversation(v, host) || params.threadId !== v.ref.threadId ||
            !host.threads.get(params.threadId)?.pullRequests) fail(403, "Thread unavailable.");
        return host.refreshPullRequests(params.threadId, signal, params.manual === true);
      }
      case "workDetail": {
        const stream = v.stream;
        if (!hasThread(v) || !stream || stream.threadId !== v.ref?.threadId) fail(404, "Work details unavailable.");
        thread();
        const detail = await stream.workDetail(params.id);
        ensure(v);
        if (stream !== v.stream || stream.threadId !== v.ref?.threadId) fail(409, "Thread changed.");
        thread();
        return detail;
      }
      case "feedback": return feedback(v, params.point);
      case "savedChunk": {
        const { id, versionId, offset } = params;
        return action(method, { id, versionId, offset });
      }
      case "retryFileDelivery": {
        const file = visibleFile(v, params.ref);
        if (!canRetryDelivery(v, file) || file.delivery.operationId !== params.operationId)
          fail(409, "This file is no longer waiting for a retry.");
        const { ref, delivery: { operationId } } = file;
        if (v.contactOnly || ref.fileId.startsWith("job-")) {
          try {
            return await action(method, { ref, operationId });
          } finally {
            if (active(v)) {
              clearTimeout(v.workSync?.retry);
              v.workSync = null;
              syncWork(v);
            }
          }
        }
        const { threadId, environmentId } = ref;
        return online(hosts, environmentId).client.rpc("attachments.retryDelivery", { threadId, operationId }, signal);
      }
      case "previewFile": {
        const { ref, fileRef } = visibleFile(v, params.ref);
        const revision = accessRevision;
        const result = await keptFile(space, fileRef, transfer) ?? await file({ ref, spaceId: space }, transfer);
        ensure(v);
        if (revision !== accessRevision || currentSpace(v) !== space) fail(409, "Access changed.");
        visibleFile(v, ref);
        return result;
      }
      case "memoryPages":
        if (v.mode !== "tet" || memoryRevision(v) === undefined) fail(403, "Use your own Tet conversation.");
        return action(method, { id: params.id, replacement: params.replacement, language: params.language, commandId: params.commandId,
          remove: params.remove, restore: params.restore });
      case "integrations":
        if (v.mode !== "tet" || readOnly(v) || memoryRevision(v) === undefined) fail(403, "Use your own Tet conversation.");
        return library(method, "personal", params, signal);
      case "searchSettings":
        if (v.mode !== "tet" || readOnly(v) || memoryRevision(v) === undefined) fail(403, "Use your own Tet conversation.");
        return action(method, { provider: params.provider, apiKey: params.apiKey });
      case "resolveTask": return action(method, { uid: params.uid, paused: params.paused });
      case "citedSource": return action(method, citation(params));
      // Without the library there is nothing to say about files, and no promise to make.
      case "threadFiles":
        if (v.mode !== "thread" || !v.ref || v.parentThreadId) fail(409, "This thread changed.");
        if (catalog?.fileDeliveryVersion !== 1) return { files: [], pending: [], kept: 0 };
        return library(method, "personal", { ref: v.ref }, signal);
      case "conversationLookup":
        if (lookupOff(v) === undefined) fail(403, "Use your own conversation.");
        return library(method, "personal", { ...(v.mode === "thread" && { ref: v.ref }), off: params.off === true }, signal).finally(scheduleRefresh);
      case "spaceStorageBindings": return action(method, {});
      case "spaceStorageStatus": return storageCall(v, method, {});
      case "recreateSpaceFolder":
        if (v.mode !== "spaces") fail(403, "Open Spaces to recreate the folder.");
        return storageCall(v, method, { spaceId: params.spaceId });
      case "spaceFilesList": case "spaceFilesStat": case "spaceFilesRead": case "spaceFilesReadStream":
      case "spaceFilesUndoList": case "spaceFilesUndoRead": case "spaceFilesDeletionStatus": case "spaceFilesDeletedTexts":
        return callSpaceFiles(v, method, params, signal);
      case "spaceFilesWrite": case "spaceFilesMkdir": case "spaceFilesMove": case "spaceFilesRemove":
      case "spaceFilesTrash": case "spaceFilesDeletePreview": case "spaceFilesDeletePermanently":
      case "spaceFilesUploadStart": case "spaceFilesUploadStatus": case "spaceFilesUploadChunk":
      case "spaceFilesUploadBuffer": case "spaceFilesUploadCommit": case "spaceFilesUploadAbort":
      case "spaceFilesUndoRestore":
        if (readOnly(v)) fail(403, "Read-only Space.");
        return callSpaceFiles(v, method, params, signal);
      case "setSpaceStorage":
        if (v.mode !== "spaces" && memoryRevision(v) === undefined) fail(403, "Manage storage on your own Tet home.");
        return storageCall(v, method, {
          scope: params.scope, spaceId: params.spaceId,
          storageHostId: params.storageHostId, storageRootId: params.storageRootId,
          expectedHostId: params.expectedHostId, expectedRootId: params.expectedRootId,
        });
      case "contactMemory": {
        const targetThreadId = catalog?.contact?.threadId;
        if (memoryRevision(v) === undefined || readOnly(v) || params.targetThreadId !== targetThreadId ||
            (!targetThreadId && params.undoRevision !== undefined)) fail(403, "Use your own Tet conversation.");
        return library(method, guidanceSpace(v), { targetThreadId, undoRevision: params.undoRevision,
          messageIds: params.messageIds, workPreview: ownContext(params.workPreview),
          ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}) }, signal);
      }
      case "undoGuidance": {
        if (homeConfig?.remote) return remoteGuidance(v, method, params);
        const host = hosts.get(v.environmentId);
        if (readOnly(v) || !(guidanceHome(v) || guidanceTargets(v, host))) fail(403, "Guidance access unavailable.");
        if (!home && hasStandaloneLibrary(host)) {
          const snapshot = await standaloneCall("undoGuidance", { expectedRevision: params.expectedRevision, ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}) }, signal);
          v.guidance = { home: standaloneLibrary, space: "personal", revision: snapshot.revision };
          return snapshot;
        }
        if (!home || homeOffline) fail(403, "Guidance access unavailable.");
        const targetSpace = guidanceSpace(v);
        const snapshot = await library("undoGuidance", targetSpace, { expectedRevision: params.expectedRevision, ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}) }, signal);
        v.guidance = { home, space: targetSpace, revision: snapshot.revision };
        return snapshot;
      }
      case "resolveGuidanceProposal": {
        if (v.mode === "guidance" && homeConfig?.remote) return remoteGuidance(v, method, params);
        const host = hosts.get(v.environmentId);
        if (readOnly(v) || !(guidanceHome(v) || guidanceTargets(v, host))) fail(403, "Guidance access unavailable.");
        if (!home && hasStandaloneLibrary(host)) {
          const snapshot = await standaloneCall("resolveGuidanceProposal", {
            threadId: v.mode === "guidance" ? params.workPreview?.threadId : v.ref?.threadId, proposalId: params.proposalId,
            approve: params.approve === true,
          }, signal);
          v.guidance = { home: standaloneLibrary, space: "personal", revision: snapshot.revision };
          return snapshot;
        }
        if (!home || homeOffline) fail(403, "Guidance access unavailable.");
        const targetSpace = guidanceSpace(v);
        const snapshot = await library("resolveGuidanceProposal", targetSpace, {
          workPreview: v.mode === "thread" ? { environmentId: v.environmentId, threadId: v.ref?.threadId } : params.workPreview,
          proposalId: params.proposalId,
          approve: params.approve === true,
        }, signal);
        if (homeConfig?.remote) return snapshot;
        v.guidance = { home, space: targetSpace, revision: snapshot.revision };
        return snapshot;
      }
      case "listGitSources":
      case "attachGitSource":
      case "updateGitSourceScope":
      case "refreshGitSource":
      case "detachGitSource": {
        if (guidanceSpace(v) !== "personal" || (params?.spaceId !== undefined && params.spaceId !== "personal")) {
          fail(403, "Git repository sources are only available in Personal.");
        }
        if (homeConfig?.remote) return remoteGuidance(v, method, params);
        const host = hosts.get(v.environmentId);
        if (readOnly(v) || !(guidanceHome(v) || guidanceTargets(v, host))) fail(403, "Guidance access unavailable.");
        const { environmentId: _env, spaceId: _space, instanceId: _inst, ...fields } = params ?? {};
        if (!home && hasStandaloneLibrary(host)) {
          const result = await standaloneCall(method, fields, signal);
          if (result?.revision !== undefined) {
            v.guidance = { home: standaloneLibrary, space: "personal", revision: result.revision };
          }
          return result;
        }
        if (!home || homeOffline) fail(403, "Guidance access unavailable.");
        const result = await library(method, "personal", fields, signal);
        if (result?.revision !== undefined) {
          v.guidance = { home, space: "personal", revision: result.revision };
        }
        return result;
      }
      case "getGuidance": case "editGuidance": {
        if (homeConfig?.remote) return remoteGuidance(v, method, params);
        const { environmentId, instanceId, spaceId, action: editAction, kind, name, purpose, instructions, files } = params;
        const host = online(hosts, v.environmentId);
        const { generation } = host;
        const threadId = v.ref?.threadId;
        const editorHome = home;
        const scope = AbortSignal.any([signal, access.signal, host.controller.signal]);
        let matchedTarget;
        function check() {
          scope.throwIfAborted();
          ensure(v);
          matchedTarget = guidanceTargets(v, host)?.find(target => !target.unavailable && target.instanceId === instanceId);
          if (v.environmentId !== environmentId || v.ref?.threadId !== threadId || host.generation !== generation ||
              guidanceSpace(v) !== spaceId || (!matchedTarget?.standalone && editorHome !== home) ||
              !matchedTarget)
            fail(403, "Local recipient unavailable.");
        }
        check();
        const standalone = matchedTarget?.standalone === true;
        const edit = method === "editGuidance";
        const targetSpace = guidanceSpace(v);
        const provider = v.mode === "thread"
          ? host.config?.providers?.find(p => p.instanceId === (v.live.activeModel ?? v.live.modelSelection)?.instanceId)
          : undefined;
        const viewContext = v.mode === "guidance" ? ownContext(params.context) : {
          mode: v.mode, threadId, messageIds: params.context?.messageIds,
          driver: provider?.driver ?? choiceFor(v, host).view.currentModel?.driver,
          host: host.ownName ?? host.name,
          environmentId: host.environmentId,
        };
        const data = edit
          ? {
              action: editAction,
              kind,
              name,
              ...(params.targetLayer !== undefined ? { targetLayer: params.targetLayer } : {}),
              ...(params.keep === true ? { keep: true } : {}),
              ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}),
            }
          : {
              ...(v.mode !== "thread" && params.sharing === true ? { sharing: true } : {}),
              context: viewContext,
              ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}),
            };
        if (edit && editAction === "save") {
          if (instructions !== undefined) data.instructions = instructions;
          if (kind === "skill") {
            if (purpose !== undefined) data.purpose = purpose;
            if (files !== undefined) data.files = files;
          } else if (purpose !== undefined) {
            data.purpose = purpose;
          }
          if (params.forRoles !== undefined) data.forRoles = params.forRoles;
          if (params.hosts !== undefined) data.hosts = params.hosts;
          if (params.harnesses !== undefined) data.harnesses = params.harnesses;
          if (params.invocation !== undefined) data.invocation = params.invocation;
          if (params.enabled !== undefined) data.enabled = params.enabled;
        }
        if (edit) {
          const expectedOwner = standalone ? standaloneLibrary : home;
          if (v.guidance?.home !== expectedOwner || v.guidance?.space !== targetSpace ||
              !Number.isSafeInteger(params.baseRevision) || params.baseRevision > v.guidance.revision) fail(409, "Reopen the guidance editor.");
          data.baseRevision = params.baseRevision;
          data.context = viewContext;
        }
        const rawSnapshot = standalone
          ? await standaloneCall(method, data, scope)
          : await library(method, targetSpace, data, scope);
        check();
        v.guidance = { home: standalone ? standaloneLibrary : home, space: targetSpace, revision: rawSnapshot.revision };
        return rawSnapshot;
      }
      case "checkProviders": {
        if (v.mode !== "thread" || readOnly(v)) fail(403, "Access to this computer is unavailable.");
        const host = online(hosts, v.environmentId);
        const generation = host.generation;
        const { providers } = await host.client.rpc(WS_METHODS.serverRefreshProviders, {}, signal);
        ensure(v);
        if (host !== online(hosts, v.environmentId) || host.generation !== generation) fail(409, "Access changed.");
        host.config = { ...host.config, providers };
        host.routingPreviews = undefined;
        loadRoutingPreview(v, host, true);
        push(v);
        return !!state(v).currentModel?.available;
      }
      case "curateModels": {
        if (!catalog || homeOffline) fail(503, "Tet is offline.");
        const text = params.language === "pl"
          ? "Sprawdź nasze podłączone harnessy i aktualną politykę routingu modeli narzędziem model_routing, zrób research aktualnych opinii, benchmarków oraz limitów/kosztów w sieci i zaproponuj zaktualizowane tiery routine, standard, complex oraz all_in do mojego zatwierdzenia."
          : "Inspect our connected harnesses and current model routing policy using model_routing, research current reviews, benchmarks and subscription limits on the web, and propose updated routine, standard, complex and all_in tiers for my confirmation.";
        await library("sendTet", "personal", { text, commandId: randomUUID() }, v.cancel.signal);
        return { opened: "tet" };
      }
      case "chooseModel": {
        const host = online(hosts, v.environmentId);
        if (v.outbox.sending || v.live.modelLocked || readOnly(v) || v.mode !== "thread" ||
            (needsHome(v) && (!catalog || homeOffline))) fail(409, "Cannot change the model here.");
        const { id, option, mode, setMode, effort, autoTier } = params;
        if (autoTier) {
          if (!AUTO_TIERS.includes(autoTier)) fail(400, "Invalid routing tier.");
          const space = currentSpace(v);
          v.autoTiers = { ...v.autoTiers, [space]: autoTier, "*": autoTier };
          v.choice = null;
          loadRoutingPreview(v, host);
          push(v);
          return { autoTiers: v.autoTiers, choice: null };
        }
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
          const options = params.options ?? (v.choice?.id === id ? v.choice.options : []);
          if (!Array.isArray(options) || options.length > 100 || options.some(o => typeof o?.id !== "string"))
            fail(400, "Invalid model options.");
          const changes = option ? [...options.filter(o => o.id !== option.id), option] : options;
          choice = { id, options: changes.map(({ id, value }) => ({ id, value })) };
        }
        const { view } = choiceFor(v, host, choice);
        if (choice && !view.currentModel?.available) {
          push(v);
          fail(409, "This model or option is unavailable.");
        }
        v.choice = choice;
        push(v);
        return choice;
      }
      case "choosePermissions": {
        const host = online(hosts, v.environmentId);
        const { mode } = params;
        if (v.outbox.sending || !permissionsFor(v, host, choiceFor(v, host))?.modes.includes(mode)) fail(409, "Permission mode unavailable.");
        v.runtimeMode = mode;
        push(v);
        return mode;
      }
      case "prepareSend": return prepareSend(v, params);
      case "forkThread": {
        const host = online(hosts, v.environmentId);
        const generation = host.generation;
        const { runId, messageId } = params;
        const valid = () => active(v) && ownsConversation(v, host) && currentSpace(v) === space &&
          host === hosts.get(v.environmentId) && host.generation === generation &&
          typeof messageId === "string" && forkableRuns(v.stream.projection()).get(runId) === messageId;
        if (v.fork || !valid()) fail(409, "This reply is unavailable.");
        const fork = v.fork = Promise.withResolvers();
        try {
          const { ref } = await reserveThread(v, space, signal, { fork: true, reservedThreadId: params.reservedThreadId });
          if (!valid()) fail(409, "This reply is unavailable.");
          fork.threadId = ref.threadId;
          await thread().fork(v.ref.threadId, { targetThreadId: ref.threadId, sourcePoint: { type: "run", runId } });
          ensure(v);
          // Both navigation surfaces resolve the new thread through the shell.
          if (!host.threads.has(ref.threadId)) {
            const stop = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
            stop.addEventListener("abort", fork.resolve, { once: true });
            await fork.promise;
          }
          ensure(v);
          if (host !== hosts.get(v.environmentId) || !host.ready || !granted(host) || host.generation !== generation ||
              !host.threads.has(ref.threadId) || currentSpace(v) !== space)
            fail(409, "The fork was created. Reopen it from the thread list.");
          if (space !== "personal") placement.set(threadKey(ref), space);
          scheduleRefresh();
          return { ref, spaceId: space };
        } finally { v.fork = null; }
      }
      case "sendOutcome": return sendOutcome(v, params);
      case "takeWaiting": return takeWaiting(v, params.id);
      case "dropWaiting": {
        const entry = waiting.get(params.id);
        if (entry?.stopped && conversation(entry) === shownConversation(v)) dropWaiting(entry);
        return void leave(shownConversation(v));
      }
      case "send": case "askMemory": return deliver(v, params, method === "askMemory", transfer?.signal, prepared);
      case "focusMessage": {
        const { messageId } = params;
        if (!v.ref || !v.stream || typeof messageId !== "string" || !messageId)
          fail(404, "Message unavailable.");
        if (v.live.messages.some(row => row.id === messageId && same(row.ref, v.ref))) {
          v.focusId = messageId;
          push(v);
        } else {
          v.stream.focus(messageId);
        }
        return;
      }
      case "dictation": {
        if (!canDictate(v)) fail(403, "Dictation is unavailable.");
        return v.contactOnly ? askVoices(v, signal) : hosts.get(v.environmentId).dictation.state(signal);
      }
      // A view records one thing at a time. Cancelling stops the transcription on the computer too.
      case "dictate": {
        v.dictating?.abort();
        if (params.cancel) return;
        if (!canDictate(v)) fail(403, "Dictation is unavailable.");
        // The recording goes only to the computer the person was told about.
        const voice = v.contactOnly ? voices().find(host => host.environmentId === v.voice) : online(hosts, v.environmentId);
        if (!voice) fail(503, "The computer that transcribes is offline.");
        const stop = v.dictating = new AbortController();
        const { stream, size, base64 } = params.files?.length === 1 ? await pickedFile(params.files[0]) : {};
        if (size > maxRecording) fail(413, "The recording is too long.");
        const samples = stream ? Buffer.concat(await Array.fromAsync(stream)) : Buffer.from(base64 ?? "", "base64");
        const result = await useHost(voice, ({ dictation }) => dictation.transcribe(samples, AbortSignal.any([signal, stop.signal])));
        ensure(v);
        return result;
      }
      case "skills": {
        if (!state(v).commands) fail(403, "Skills are unavailable here.");
        const host = online(hosts, v.environmentId);
        const instanceId = (choiceFor(v, host).selection ?? v.live.modelSelection)?.instanceId;
        const scope = v.ref ? { threadId: v.ref.threadId } : v.projectId ? { projectId: v.projectId } : {};
        const { skills } = await host.client.rpc(WS_METHODS.toolsList, scope, signal);
        ensure(v);
        // The list says which skills this thread has on. Only the provider's own scan says which are for agents alone.
        const provider = host.config?.providers.find(p => p.instanceId === instanceId);
        const agentOnly = new Set([provider, ...provider?.workspaceSnapshots ?? []].flatMap(row => row?.skills ?? [])
          .filter(skill => skill.userInvocable === false).map(skill => skill.name));
        return skills.filter(skill => skill.enabled && skill.providers.includes(instanceId) && !agentOnly.has(skill.name))
          .map(({ name, description }) => ({ name, description: description?.slice(0, 300) }));
      }
      case "backgroundCommand": {
        const host = online(hosts, v.environmentId);
        if (v.mode !== "thread" || !ownsConversation(v, host) || params.threadId !== v.ref.threadId)
          fail(403, "Thread unavailable.");
        return controlCommand(host, host.threads.get(v.ref.threadId), params, signal);
      }
      case "threadCommand": {
        const { goal, commands } = state(v);
        const { command } = params;
        if (!{ "/compact": commands?.compact, "/goal pause": goal?.canPause, "/goal resume": goal?.canResume,
          "/goal clear": goal?.canClear }[command]) fail(409, "This command is unavailable now.");
        await send(online(hosts, v.environmentId), v.ref, { text: command, attachments: [] },
          { commandId: randomUUID(), messageId: randomUUID(), signal });
        return;
      }
      case "rewindMessage": {
        const { messageId, runId, latestRunId, checkpointId, restoreFiles } = params;
        const host = online(hosts, v.environmentId);
        const ready = () => ownsConversation(v, host) && !v.live.running && !v.outbox.pending &&
          !v.outbox.sending && !v.prepared && v.live.latestRun?.id === latestRunId;
        if (!ready() || !runId || typeof restoreFiles !== "boolean") return { changed: true };
        const threadId = v.ref.threadId;
        const api = thread();
        const projection = await api.get(threadId);
        ensure(v);
        const target = rewindTargets(projection, viewer(host)).get(messageId);
        if (!ready() || target?.runId !== runId || target.latestRunId !== latestRunId ||
            target.checkpointId !== checkpointId || (restoreFiles && !target.files))
          return { changed: true };
        const commandId = randomUUID();
        v.outbox.sending = true;
        try {
          try {
            await api.dispatch({ type: "checkpoint.rollback", commandId, threadId, scopeId: target.scopeId,
              checkpointId, restoreFiles, expectedLatestRunId: latestRunId });
          } catch (reason) {
            if (reason?.message?.includes("The thread received another run before rollback."))
              return { changed: true };
            throw reason;
          }
          // Dispatch acknowledges scheduling only. Wait for the provider's result on our live stream.
          for (let i = 0; i < 150; i++) {
            const current = v.stream?.projection();
            if (current?.thread.rollbackFailure?.requestId === commandId) return { failed: true };
            if (current?.runs.some(r => r.id === runId && r.status === "rolled_back")) {
              const skipped = current.thread.rollbackUnrestored;
              return { skipped: skipped?.requestId === commandId ? skipped.repositories : [] };
            }
            await delay(100, undefined, { signal });
          }
          return { unconfirmed: true };
        } finally { v.outbox.sending = false; }
      }
      case "retryMessage": {
        const host = online(hosts, v.environmentId);
        const { runId, messageId } = params;
        const row = v.live.messages.find(m => m.id === messageId && m.retryRunId === runId);
        if (!runId || !row || !ownsConversation(v, host) || !same(row.ref, v.ref) || v.live.running ||
            v.live.limit || v.outbox.pending || v.prepared) fail(409, "This turn cannot be retried now.");
        // One new command per source turn, even across a lost acknowledgement or a second tab.
        // Rewinding past a retry makes the original turn eligible for a new attempt.
        const id = hash([v.ref.threadId, runId, v.stream.projection().thread.rollbackRequestId]);
        const { text, files, quote, quoteSource: source, reply, point } = row;
        return deliver(v, { text, files, quote, source, reply, point, excludePersonalGuidance: params.excludePersonalGuidance }, false, transfer?.signal,
          { method, ref: v.ref, commandId: "retry:" + id, messageId: "retried:" + id });
      }
      case "limitRecovery": {
        const { limit } = state(v);
        const { runId, resetAt, autoResume, snooze } = params;
        const change = typeof autoResume === "boolean" ? { autoResume } : { snooze: snooze === true };
        if (!limit || limit.runId !== runId || limit.resetAt !== resetAt) fail(409, "This limit changed.");
        await thread().dispatch({ type: "thread.metadata.update", commandId: randomUUID(), threadId: v.ref.threadId,
          limitRecovery: { runId, resetAt, ...change } });
        return;
      }
      case "retryTet": {
        const previous = v.retry?.failedId === params.messageId ? v.retry : undefined;
        // A second click can arrive before the conversation shows the first attempt.
        if (previous && !previous.unconfirmed) return;
        const { retryMessageId } = v.live.messages.find(row => row.id === params.messageId)?.error ?? {};
        const message = retryMessageId && v.live.messages.find(row => row.id === retryMessageId);
        if (v.mode !== "tet" || !message || readOnly(v) || v.outbox.sending) fail(409, "This message can’t be sent again.");
        const { text, quote, quoteSource: source, reply, point } = message;
        const retry = v.retry = { failedId: params.messageId, commandId: previous?.commandId ?? randomUUID() };
        let sending = false;
        try {
          const files = await Promise.all((message.files ?? []).map(entry => file({ ref: visibleFile(v, entry.ref).ref, spaceId: space })));
          const data = { text, quote, source, reply, preview: feedback(v, point), files, origin: v.originRef, commandId: retry.commandId };
          sending = true;
          await action("sendTet", data);
        } catch (error) {
          // As with an ordinary send, an unconfirmed message goes out again under its own ID, so the home accepts it once.
          // A refusal ends only the attempt it answers, never an earlier one that may have arrived.
          retry.unconfirmed = true;
          if (v.retry === retry && (!sending || (error.status >= 400 && error.status < 500))) v.retry = previous;
          throw error;
        }
        return;
      }
      // Seszat has no way to start one held message and keep holding the others.
      case "resumeQueue":
        if (!hasThread(v) || readOnly(v) || v.live.archived || !v.live.messages.some(row => row.held))
          fail(409, "This message is no longer queued.");
        await thread().resumeQueue(v.ref.threadId);
        return;
      case "editQueued": case "promoteQueued": case "cancelQueued": {
        const { targetRunId, messageId } = params;
        const message = v.live.messages.find(row => row.id === messageId);
        if (!v.ref || readOnly(v) || v.live.archived || !targetRunId ||
            message?.queuedRunId !== targetRunId || !same(message.ref, v.ref))
          fail(409, "This message is no longer queued.");
        if (method === "promoteQueued") {
          if (!hasThread(v) || !message.promoteToRunId || params.activeRunId !== message.promoteToRunId)
            fail(409, "This message cannot be sent now.");
          await thread().dispatch({ type: "queued-message.promote-to-steer", commandId: randomUUID(),
            threadId: v.ref.threadId, queuedRunId: targetRunId, targetRunId: message.promoteToRunId });
          return;
        }
        if (method === "editQueued") {
          const { text } = params;
          const original = v.stream?.projection()?.messages.find(row => row.id === messageId && row.threadId === v.ref.threadId);
          if (!hasThread(v) || !original || typeof text !== "string" || !text.trim() || text.length > 120000 ||
              params.original !== message.text || !original.text.startsWith(message.text))
            fail(409, "This message changed. Review the queue.");
          // Keep the host's context links, model selection and attachments on this run.
          await thread().dispatch({ type: "queued-run.edit", commandId: randomUUID(), threadId: v.ref.threadId,
            runId: targetRunId, text: text + original.text.slice(message.text.length) });
          return;
        }
        if (v.mode === "tet") return action("cancelQueuedTet", { targetRunId, messageId });
        await thread().cancelQueuedRun(v.ref.threadId, targetRunId);
        return;
      }
      case "stop":
        if (readOnly(v)) fail(409, "This thread is read-only.");
        if (v.pendingRun) return v.pendingRun.abort();
        if (v.contactOnly) {
          if (!v.live.steerRunId || params.targetRunId !== v.live.steerRunId) fail(409, "This run ended.");
          return action("stopTet", { targetRunId: params.targetRunId });
        }
        await thread().stop(v.ref.threadId);
        return;
      case "handoffOptions": {
        const host = online(hosts, v.environmentId);
        checkMove(v, host);
        if (params.threadId !== v.ref.threadId) fail(409, "This conversation changed.");
        const options = await cardReads.handoff(host, params.threadId).catch(error => {
          if (error._tag === "ThreadHandoffError" || isEnvironmentAuthorizationError(error)) fail(409, error.message);
          throw error;
        });
        ensure(v);
        return cardChoices({ kind: "handoff", manual: true }, options, hosts, host);
      }
      case "respond": return respond(v, params, transfer?.signal).catch(answerError);
      case "react": {
        const row = v.live.messages.find(m => m.id === params.ref?.messageId && same(m.ref, params.ref));
        return react(v, row, params.reaction);
      }
      case "older":
        if (await v.stream?.older()) return;
        if (v.prefix?.cursor) { await history(v, true); push(v); }
        return;
      // Search history in Spaces runs on request, so it also ranks by meaning. Conversation search while typing does not.
      case "search": return library("search", space, { query: params.query, meaning: true }, AbortSignal.any([signal, access.signal]));
      case "reference": {
        const { ref } = params;
        if (hasThread(v) && ref?.source === "seszat" && ref.fileId === undefined &&
            hosts.get(ref.environmentId)?.threads.get(ref.threadId)?.nested) return resolve(ref, space);
        if (v.contactOnly && ref?.fileId && contactRef(ref)) {
          const file = visibleFile(v, ref);
          const { fileId, ...message } = file.ref;
          const target = await action("reference", { ref: message });
          ensure(v);
          if (!target.contact || target.spaceId !== currentSpace(v)) fail(403, "Contact access changed.");
          return { ...target, ref: visibleFile(v, ref).ref };
        }
        if (v.mode === "tet" && ref?.source === "seszat" && !contactRef(ref) &&
            (v.contactOnly || !readable(ref))) {
          // A former contact can name a host this device never had access to.
          // Ask the home to translate only links to Tet itself.
          if (!catalog || !home) fail(503, "Tet is offline.");
          try {
            const target = await home.call("contactReference", space, { ref }, signal);
            ensure(v);
            if (!target.contact || target.spaceId !== currentSpace(v) || !same(target.ref, ref) ||
                target.ref.messageId !== ref.messageId || target.ref.fileId !== ref.fileId ||
                !(target.ref.source === "tet" || contactRef(target.ref))) fail(403, "Contact access changed.");
            return target;
          } catch (error) {
            if (error.status !== 404 || !readable(ref) || ref.fileId) throw error;
            ensure(v);
            return resolve(ref);
          }
        }
        if (homeConfig?.remote && ref?.source === "seszat" && !contactRef(ref)) {
          if (!ref.fileId) return resolve(ref);
          if (!hasThread(v)) fail(403, "Access to this computer is unavailable.");
          return { ref: visibleFile(v, ref).ref, spaceId: space };
        }
        const move = hasThread(v) && v.stream?.projection()?.thread.handoff;
        if (move?.state === "departed" && same(ref, move) && !ref.fileId && !ref.messageId) return resolve(ref, space);
        if (catalog) return action("reference", { ref });
        if (!readable(ref)) fail(403, "Access to this computer is unavailable.");
        const sender = !ref?.fileId && !ref?.messageId && v.live.messages.some(m => m.agentRef && same(ref, m.agentRef));
        if (ref?.source !== "seszat" || (!same(ref, v.ref) && !sender)) fail(404, "Connect to Tet to open this source.");
        return { ref, spaceId: space };
      }
      case "messageFiles": return ownMessageFiles(params, signal);
      case "fileSearch": case "fileHistory": case "separateFile": case "mergeFiles": case "chooseFileVersion": case "restoreFileVersion": case "undoFileCorrection":
        return action(method, params);
      case "reminders": case "watches": case "library": return action(method, {});
      // Reading must not refresh the panel that asked. A saved change shows in place.
      case "quietHours": case "backgroundSettings": case "autonomySettings": case "tetModel": return action(method, params);
      case "startWork": {
        const { targetEnvironmentId, text } = params;
        if (!native || !catalog?.postCheckpoints) {
          result = await action(method, { text, commandId: prepared?.commandId ?? randomUUID(), targetEnvironmentId });
          break;
        }
        if (v.outbox.sending || v.outbox.checking || v.mode !== "tet" || readOnly(v)) fail(409, "Cannot start work now.");
        const fingerprint = hash({ method, targetEnvironmentId, text, space });
        v.outbox.sending = true;
        try {
          const owner = account(v);
          const pending = v.outbox.pending?.fingerprint === fingerprint && v.outbox.pending.account === owner ? v.outbox.pending :
            { ...await reserveSend(v, method, targetEnvironmentId), fingerprint, account: owner };
          if (owner !== account(v)) fail(409, "The thread changed.");
          await native("checkpoint", { id, pending });
          ensure(v);
          if (owner !== account(v) || space !== currentSpace(v)) fail(409, "The thread changed.");
          v.outbox.pending = pending;
          result = await action(method, { text, commandId: pending.commandId, targetEnvironmentId });
          ensure(v);
          await native("ack", { id, work: true });
          v.outbox.pending = null;
        } finally {
          v.outbox.sending = false;
          if (active(v)) emit("finished", { id });
        }
        break;
      }
      case "readNotification": {
        const event = v.mode === "tet" && catalog?.unreadEvents?.find(row => row.id === params.id);
        result = await library(method, event?.spaceId ?? space, params, signal);
        break;
      }
      case "collection":
        result = await library(method, "personal", { id: params.id, action: params.action, keys: params.keys }, signal);
        break;
      case "changeReminder":
        result = await library(method, params.spaceId ?? space, params, signal);
        break;
      case "steerWork": case "stopWork": case "watch": case "pause": case "resume": case "cancel":
      case "helper": case "createSpace": case "createProject": case "previewProjectMove": case "editSpace": case "spaceDeletePreview": case "deleteSpace":
        result = await action(method, params);
        break;
      case "setThreadProject": {
        const ref = v.originRef ?? v.ref;
        const projectId = params.projectId ?? null;
        if (!ref) {
          v.spaceProjectId = projectId;
          push(v);
          return { spaceId: space, projectId };
        }
        if (v.parentThreadId || v.mode === "tet") fail(409, "This conversation cannot be assigned to a project.");
        result = await action(method, { ref, projectId });
        v.spaceProjectId = projectId;
        break;
      }
      case "previewMove": case "move": case "moveSaved": {
        const saved = method === "moveSaved" || (method === "previewMove" && params.id !== undefined);
        const ref = v.originRef ?? v.ref;
        if (!saved && (!ref || v.parentThreadId || v.outbox.sending)) fail(409, "This thread is not ready to move.");
        const { spaceId: to, preview } = params;
        // Files also lists items of other Spaces. Each one moves, and takes back its save, in the Space that holds it.
        result = saved ? await library(method, params.from ?? space, { id: params.id, to, preview }, signal) :
          await action(method, { ref, to, preview });
        if (method === "previewMove") return result;
        if (saved) break;
        v.spaceId = to;
        v.spaceProjectId = null;
        if (v.ref) placement.set(threadKey(v.ref), to);
        await native?.("placement", { id: v.id, spaceId: to });
        break;
      }
      case "undoSave":
        result = await library(method, params.from ?? space, { id: params.id, revisionId: params.revisionId }, signal);
        break;
      case "saveFile": case "saveNote":
        result = await action(method, params);
        break;
      default: fail(400, "Unknown view request.");
    }
    ensure(v);
    scheduleRefresh();
    await panel(v).catch(() => {});
    return result;
  }
  // No view of a deleted thread is left to ask through. The computer reports the thread as gone meanwhile, which ends
  // `access`, so the answer has its own time limit.
  async function deleteThreadFiles({ environmentId, threadId, files, pending }) {
    if (!home) fail(503, "Connect to Tet to use your library.");
    const result = await home.call("deleteThreadFiles", "personal", { ref: liveRef(environmentId, threadId), files, pending }, AbortSignal.timeout(60_000));
    scheduleRefresh();
    return result;
  }
  function dispose() {
    clearTimeout(metadataTimer);
    for (const { timer, stop } of leaving.values()) { clearTimeout(timer); stop?.abort(); }
    for (const key of [...warmed.keys()]) dropWarm(key);
    for (const id of views.keys()) close(id);
    for (const id of browserViews.keys()) close(id);
    for (const id of editors.keys()) setGuidance(id, null);
    disconnectHome();
  }
  return { routingSettings, setHome, restoreHome, homeInterrupted, restoreMessages, endAccess, forgetMessages, forgetRestored, setBrowserHost, browserAdmin, setStorageHost, suspendStorageHost, setStandalone, suspendHome, refresh, setDesktopInfo, setGuidance, changed, warm, open, close, update, call, file, resolve, resolveConversation, searchConversations, findMessageFiles, similarThreads, stopListedThread, peekThreads, resolveIntegrationAction, deleteThreadFiles, dispose };
}

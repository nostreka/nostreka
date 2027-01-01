// SPDX-License-Identifier: MPL-2.0
const piece = 48 * 1024;
const maxFile = 50 * 1024 * 1024;
const failure = (status, message) => Object.assign(new Error(message), { status });

// What a computer answers when it still knows a thread only as deleted, as in shared/seszat.mjs.
export const continuationDeleted = "The thread that continued this conversation was deleted.";

// One request covers the metadata and the ordered bodies of all attachments.
// Only the final RPC result confirms dispatch. A file acknowledgement never does.
export function binaryExchange(channel) {
  let next = 0;
  const pending = new Map();
  channel.onmessage = reply => pending.get(reply.request)?.finish(reply);
  channel.onbinary = (id, bytes) => pending.get(id)?.write(bytes);
  channel.onclose = () => {
    for (const request of pending.values()) request.finish();
  };
  return (action, data, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request = ++next;
    const method = action === "call" && data.method;
    const hostFile = method === "readThreadResource" && data.params.kind === "download";
    const download = hostFile || ["previewFile", "openFile", "openSaved", "spaceFilesDownloadChunk"].includes(method);
    const preview = method === "threadMediaRead" && data.params.pipelined;
    const files = ["send", "respond", "dictate", "spaceFilesUploadChunk"].includes(method) && data.params.files;
    const parts = [];
    let size = 0;
    function abort() {
      if (!pending.has(request)) return;
      void channel.send({ request, abort: true }).catch(() => {});
      finish();
    }
    function write(bytes) {
      if (!(download || preview) || !bytes.length || bytes.length > piece || (size += bytes.length) > maxFile) return abort();
      parts.push(bytes);
    }
    function finish(reply) {
      if (!pending.delete(request)) return;
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      if (!reply && action === "call") return reject(Object.assign(failure(503,
        "No confirmation received. Check the thread before repeating this action."), { unanswered: true }));
      if (!reply) return reject(action === "poll" ? failure(410, "Reopen this thread.") :
        failure(503, "This computer is offline. Try again when it reconnects."));
      if (reply.status !== 200) return reject(failure(reply.status, reply.error || "Couldn’t complete the request."));
      const { value } = reply;
      if ((!download && !(preview && value.message?.type === "frame")) || (hostFile && value.kind !== "download"))
        return resolve(value);
      if ((preview ? value.message.size : value?.size) !== size) return reject(failure(502, "Incomplete attachment."));
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      if (preview) return resolve({ ...value, message: { ...value.message, bytes } });
      // Inline previews use the same local bridge as the native client.
      resolve(method === "previewFile" ? { ...value, base64: bytes.toBase64() } : { ...value, bytes });
    }
    async function send() {
      if (files?.length) {
        const metadata = files.map(({ name, mime, file, reuse }) => ({ name, mime, size: file.size, ...(reuse && { reuse }) }));
        data = { ...data, params: { ...data.params, files: metadata } };
      }
      await channel.send({ request, action, data });
      if (!files) return;
      for (const { file } of files) {
        for (let i = 0; i < file.size; i += piece) {
          if (!pending.has(request)) return;
          const bytes = new Uint8Array(await file.slice(i, i + piece).arrayBuffer());
          if (!pending.has(request)) return;
          await channel.sendBinary(request, bytes);
        }
        if (!pending.has(request)) return;
        await channel.send({ request, end: true });
      }
    }
    pending.set(request, { finish, write });
    signal?.addEventListener("abort", abort, { once: true });
    void send().catch(abort);
  });
}

// Storage has its own request IDs and lane-1 frames, independent of conversation RPCs.
export function storageExchange(channel, { activityTimeoutMs = 30_000, writeTimeoutMs = 8_000 } = {}) {
  const pending = new Map();
  let next = 0, closed;
  const disconnected = () => closed ?? failure(503, "The computer with these files is offline.");
  const previous = channel.onclose;
  channel.onclose = code => {
    closed = code === 4003 ? failure(401, "Storage access ended.") : disconnected();
    for (const request of pending.values()) request.fail(closed);
    previous?.(code);
  };
  channel.onmessage = msg => pending.get(msg?.id)?.receive(msg);
  channel.onbinary = (id, bytes) => pending.get(id)?.write(bytes);

  async function call(action, params = {}, signal, upload) {
    signal?.throwIfAborted();
    if (closed || !channel.active) throw disconnected();
    const id = ++next;
    const ready = upload?.length ? Promise.withResolvers() : null;
    const done = Promise.withResolvers();
    // A rejection can arrive before send() returns or while awaiting binary credit.
    ready?.promise.catch(() => {});
    done.promise.catch(() => {});
    let timer, sink, writer, expected, received = 0, settled = false;
    function touch() {
      clearTimeout(timer);
      timer = setTimeout(() => abort(failure(503, "The computer with these files did not answer in time.")), activityTimeoutMs);
    }
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending.delete(id);
      signal?.removeEventListener("abort", onAbort);
    }
    function fail(error) {
      if (settled) return;
      finish();
      ready?.reject(error);
      done.reject(error);
      sink?.error(error);
    }
    function abort(error) {
      if (settled) return;
      fail(error);
      void channel.send({ id, abort: true }).catch(() => {});
    }
    function onAbort() { abort(signal.reason); }
    function receive(msg) {
      touch();
      if (msg.ready && ready) return ready.resolve();
      if (msg.start && params.stream && !writer) {
        expected = msg.start.length;
        const { readable, writable } = new TransformStream({ start(controller) { sink = controller; } },
          { highWaterMark: 4 });
        writer = writable.getWriter();
        writer.closed.catch(abort);
        done.resolve({ ...msg.start, stream: readable });
        return;
      }
      if (msg.end && writer) {
        if (received !== expected || msg.bytesSent !== received) return abort(failure(502, "Incomplete download."));
        void writer.close().then(finish, abort);
        return;
      }
      if (msg.ok && !writer) {
        finish();
        ready?.resolve();
        done.resolve(msg.value);
        return;
      }
      const error = failure(msg.status || 502, msg.error || "Storage request failed.");
      for (const key of ["code", "offset", "revisionId"]) if (msg[key] !== undefined) error[key] = msg[key];
      fail(error);
    }
    async function write(bytes) {
      if (!writer || !bytes.length || bytes.length > piece || (received += bytes.length) > expected) {
        return abort(failure(502, "Invalid download frame."));
      }
      touch();
      // Hold lane-1 credit until the reader accepts this frame or its own stall timer expires.
      const stall = setTimeout(() => abort(failure(503, "Storage reader stalled.")), writeTimeoutMs);
      try { await writer.write(bytes); }
      catch (error) { abort(error); }
      finally { clearTimeout(stall); }
    }
    async function send() {
      await channel.send({ ...params, id, action });
      if (!ready) return;
      await ready.promise;
      for (let i = 0; i < upload.length && !settled; i += piece) {
        touch();
        await channel.sendBinary(id, upload.subarray(i, i + piece));
      }
      if (!settled) await channel.send({ id, end: true });
    }
    pending.set(id, { receive, write, fail });
    signal?.addEventListener("abort", onAbort, { once: true });
    touch();
    void send().catch(() => fail(disconnected()));
    return done.promise;
  }

  return {
    call,
    transport() {
      const limited = channel.limitedUntil > Date.now();
      return { mode: !channel.active ? "offline" : channel.path || "connecting",
        relayLimited: limited, retryAt: limited ? channel.limitedUntil : null };
    },
    hello: signal => call("hello", {}, signal),
    status: (spaces, signal) => call("status", { spaces }, signal),
    list: (space, { path, recursive } = {}, signal) => call("list", { space, path, recursive }, signal),
    stat: (space, path, signal) => call("stat", { space, path }, signal),
    read: (space, path, { allowHydrate = true, revisionId, asBase64 } = {}, signal) =>
      call("read", { space, path, allowHydrate, revisionId, asBase64 }, signal),
    async downloadChunk(space, { path, offset, length }, signal) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 2 * 1024 * 1024)
        throw failure(400, "Invalid file range.");
      const { stream, revisionId } = await this.readStream(space, path, { offset, length, signal });
      const bytes = await new Response(stream).bytes();
      if (bytes.length !== length) throw failure(409, "File size changed.");
      return { bytes, size: length, etag: JSON.stringify(revisionId) };
    },
    readStream: (space, path, { offset, length, allowHydrate = true, signal } = {}) =>
      call("read", { space, path, offset, length, allowHydrate, stream: true }, signal),
    write: (space, path, { text, base64, baseRevisionId } = {}, signal) =>
      call("write", { space, path, text, base64, baseRevisionId }, signal),
    links: (space, signal) => call("links", { space }, signal),
    createLink: (space, { path, receive, expires } = {}, signal) => call("createLink", { space, path, receive, expires }, signal),
    withdrawLink: (space, link, signal) => call("withdrawLink", { space, link }, signal),
    mkdir: (space, path, signal) => call("mkdir", { space, path }, signal),
    move: (space, from, to, { baseRevisionId, expectedKind } = {}, signal) => call("move", { space, from, to, baseRevisionId, expectedKind }, signal),
    remove: (space, path, { baseRevisionId, expectedKind, recursive } = {}, signal) =>
      call("remove", { space, path, baseRevisionId, expectedKind, recursive }, signal),
    trash: (space, path, { baseRevisionId, expectedKind, operationId } = {}, signal) =>
      call("trash", { space, path, baseRevisionId, expectedKind, operationId }, signal),
    deletePreview: (space, path, { expectedKind } = {}, signal) =>
      call("deletePreview", { space, path, expectedKind }, signal),
    deletePermanently: (space, path, { confirmToken, operationId } = {}, signal) =>
      call("deletePermanently", { space, path, confirmToken, operationId }, signal),
    deletionStatus: (space, { operationId, path } = {}, signal) =>
      call("deletionStatus", { space, operationId, path }, signal),
    deletedTexts: (space, { cursor, limit } = {}, signal) =>
      call("deletedTexts", { space, cursor, limit }, signal),
    uploadStart: (space, { path, baseRevisionId, size, sha256 } = {}, signal) =>
      call("uploadStart", { space, path, baseRevisionId, size, sha256 }, signal),
    uploadStatus: (space, uploadId, signal) => call("uploadStatus", { space, uploadId }, signal),
    async uploadChunk(space, uploadId, offset, bytes, { signal } = {}) {
      if (!(bytes instanceof Uint8Array)) throw failure(400, "Binary chunk required.");
      return call("uploadChunk", { space, uploadId, offset, size: bytes.length }, signal, bytes);
    },
    uploadCommit: (space, uploadId, sha256 = null, signal) => call("uploadCommit", { space, uploadId, sha256 }, signal),
    uploadAbort: (space, uploadId, signal) => call("uploadAbort", { space, uploadId }, signal),
    undoList: (space, path, signal) => call("undoList", { space, path }, signal),
    undoRead: (space, path, revisionId, signal) => call("undoRead", { space, path, revisionId }, signal),
    undoRestore: (space, path, revisionId, { baseRevisionId, toPath } = {}, signal) =>
      call("undoRestore", { space, path, revisionId, baseRevisionId, ...(toPath !== undefined ? { toPath } : {}) }, signal),
  };
}

// A host's Personal default is only for navigation. Guidance requires an explicit home assignment.
export function guidanceSpace(nav, state) {
  const id = state.mode === "thread" ? nav.assignments?.find(({ ref }) =>
    ref.environmentId === state.environmentId && ref.threadId === state.threadId)?.spaceId : state.spaceId;
  return id && nav.spaces.find(space => space.id === id);
}

// Split-portal host views have no Tet catalog. Personal guidance needs a Space that portal navigation knows.
export function excludesPersonalGuidance(nav, { environmentId, threadId, spaceId } = {}) {
  if (!nav?.home) return false;
  const assigned = threadId && nav.assignments?.find(({ ref }) =>
    ref.environmentId === environmentId && ref.threadId === threadId)?.spaceId;
  const resolvedId = assigned || spaceId || "personal";
  if (resolvedId === "personal") return false;
  return !nav.spaces?.some(s => s.id === resolvedId);
}

// The person's computers that can transcribe for Tet now. The one that did it last stays first.
export function dictationHosts(executors, last) {
  return executors.flatMap(host => (host.request && host.nav?.environments || []).filter(row => row.ready && row.dictation)
    .map(row => ({ environmentId: row.environmentId, operator: host.route.host, name: row.name })))
    .sort((a, b) => Number(b.environmentId === last) - Number(a.environmentId === last));
}

// Build from the current grants every time. Never attach home metadata to a cached host listing.
export function portalNavigation(executors, homes, names) {
  const home = homes.length === 1 && homes[0].nav?.home ? homes[0] : null;
  const { homeId, contact = null, spaces = [], assignments: rawAssignments = [], history: rawHistory = [], files = [], feeds = [], unread, notices,
    taskLinks, decisions, decisionsPartial, contactWaiting, contactPresence, waitingJobs, integrationActions, integrationSignIns, lookupOff } = home?.nav ?? {};
  const key = ({ environmentId, threadId }) => JSON.stringify([environmentId, threadId]);
  const byId = new Map(spaces.map(space => [space.id, space]));
  const moves = home?.moves;
  const stricterId = (from, to) => {
    const a = byId.get(from), b = byId.get(to);
    if (!a || !b) return !b ? to : from;
    if (b.visibleToOthers === false) return to;
    if (a.visibleToOthers === false) return from;
    if (b.seesOthers === false) return to;
    if (a.seesOthers === false) return from;
    if (!b.open) return to;
    if (!a.open) return from;
    return to;
  };
  // It left the Space where the page knew it. Until the home says where it is, nothing names it.
  const lost = move => !!move && !move.confirmed && !!move.elsewhere;
  let assignments = rawAssignments;
  let history = rawHistory;
  if (moves?.size) {
    assignments = [...rawAssignments];
    for (const [id, move] of moves) {
      if (move.elsewhere) continue;
      const spaceId = move.confirmed ? move.to : stricterId(move.from, move.to);
      const index = assignments.findIndex(entry => key(entry.ref) === id);
      if (index >= 0) assignments[index] = { ...assignments[index], spaceId };
      else {
        const [environmentId, threadId] = JSON.parse(id);
        assignments.push({ ref: { environmentId, threadId }, spaceId });
      }
    }
    history = rawHistory.map(row => {
      const move = row.live && moves.get(key(row.live));
      if (!move || move.elsewhere) return row;
      return { ...row, spaceId: move.confirmed ? move.to : stricterId(move.from, move.to) };
    });
  }
  const placement = new Map(assignments.map(({ ref, spaceId }) => [key(ref), spaceId]));
  // A thread that moved has left the project of its old Space.
  const projects = new Map(assignments.map(({ ref, spaceId, projectId }) => [key(ref), byId.get(projectId)?.parentId === spaceId ? projectId : undefined]));
  // Its row stays where it was, but nothing may act on a Space the thread is known to have left.
  if (moves?.size) assignments = assignments.filter(({ ref }) => !moves.get(key(ref))?.elsewhere);
  const environments = [], threads = [];
  // An imported chat and the thread that continues it are one row. A reservation without a thread is not a continuation yet.
  const imported = new Map(history.filter(row => row.live && ["chatgpt", "backup"].includes(row.ref?.source)).map(row => [key(row.live), row]));
  const continued = new Set();
  function add(row, hide) {
    const space = byId.get(row.spaceId);
    if (!space) return;
    if (row.notices && (hide || space.visibleToOthers === false)) {
      // The owner's list names everything. Its notices also feed system notifications, which say only that something waits.
      row.page = row.notices.find(notice => notice.page)?.page;
      row.notices = row.notices.map(({ page, ...notice }) => ({ ...notice, title: "Nostreka", body: notice.plain }));
    }
    if (hide) {
      delete row.title;
      delete row.page;
      if (row.agents) row.agents = row.agents.map(({ threadId }) => ({ threadId }));
    }
    threads.push(row);
  }
  for (const host of executors) {
    if (!host.nav) continue;
    for (const row of host.nav.environments) {
      environments.push({ ...row, name: names.get(host.route.host) ?? row.name, ready: !!host.request && row.ready });
    }
    // Do not flash private titles while the home channel is still loading.
    if (homes.length && !home) continue;
    for (const row of host.nav.threads) {
      if (row.environmentId === homeId && row.threadId === contact?.threadId) continue;
      if (!home) {
        threads.push(row);
        continue;
      }
      // Older unassigned threads are still visible in the Personal list.
      const id = key(row);
      const archive = imported.get(id);
      if (archive) continued.add(archive);
      const move = moves?.get(id);
      add({ ...row, ...(archive && { originRef: archive.ref, title: row.title || archive.title }),
        hiddenHelper: home.nav.hiddenHelpers?.[id], ...(projects.get(id) && { projectId: projects.get(id) }),
        // The work host can list a new thread before the home publishes its reservation.
        spaceId: placement.has(id) ? placement.get(id) : home.placed?.get(id) ?? "personal",
        ...(move?.elsewhere && { unplaced: true }) }, lost(move));
    }
  }
  // Imported history is opened through the home, independently of live host grants.
  for (const row of history) {
    if (!["chatgpt", "backup"].includes(row.ref?.source) || row.isDocument || continued.has(row)) continue;
    add({ environmentId: homeId, originRef: row.ref, title: row.title, date: row.createdAt, spaceId: row.spaceId, ...(row.projectId && { projectId: row.projectId }), archived: true },
      !!row.live && lost(moves?.get(key(row.live))));
  }
  return { environments, threads, home: !!home, homeId, fileDeliveryVersion: home?.nav.fileDeliveryVersion, fileSearchVersion: home?.nav.fileSearchVersion, projectsVersion: home?.nav.projectsVersion, contact, split: home?.route.host, unread, notices,
    spaces, assignments, history, files, feeds, taskLinks, decisions, decisionsPartial, contactWaiting, contactPresence, waitingJobs, integrationActions, integrationSignIns, lookupOff,
    defaultEnvironmentId: executors.length === 1 ? environments[0]?.environmentId ?? null : null };
}

// What this page may say about a remote tab, and the thread it opens in. Browser knows nothing about Spaces,
// so a tab whose Space nobody can name now is concealed while any Space is hidden from the others.
export function remoteTabPlace({ environmentId, personal, remote: { peer, thread } }, executors, homes, nav) {
  // The person's own tab, with no agent invited, belongs to no thread or Space.
  if (personal && peer === "@personal") return { own: true, concealed: false, reason: null };
  const host = executors.find(h => h.route.host === peer);
  const environment = host?.nav?.environments.some(e => e.environmentId === environmentId) &&
    nav.environments.find(e => e.environmentId === environmentId);
  const row = environment && nav.threads.find(row => row.environmentId === environmentId &&
    ([row.threadId, row.liveThreadId].includes(thread) || row.agents?.some(agent => agent.threadId === thread)));
  const spaceId = row?.spaceId ?? nav.assignments.find(({ ref }) => ref.environmentId === environmentId && ref.threadId === thread)?.spaceId;
  const space = nav.spaces.find(space => space.id === spaceId);
  const concealed = homes.length > 0 && (!nav.home ||
    ((!space || !!row?.unplaced) && nav.spaces.some(space => space.visibleToOthers === false)));
  const reason = homes.length && !nav.home ? "tet" : !host ? "access" : !host.request ? "offline" : !host.nav ? "loading" :
    !row ? "thread" : !environment.ready ? "offline" : row.archived || row.settled ? "closed" : null;
  return { row, space, concealed, reason, agent: row?.agents?.find(agent => agent.threadId === thread) };
}

// The request with which an agent waits for the person on a remote tab. Its computer says so, not Browser.
export function waitingTabs({ threads, notices }) {
  const requests = new Map([...threads.flatMap(row => row.notices ?? []), ...notices ?? []]
    .filter(notice => notice.tag).map(({ tag, requestId }) => [tag, requestId]));
  return ({ environmentId, remote }) => requests.get(JSON.stringify(["page", environmentId, remote.tab]));
}

// What a person typed or a link says, as an address that a remote tab can open. Browser decides whether it is public.
export function remoteAddress(text) {
  if (typeof text !== "string") return;
  const typed = text.trim();
  if (!typed || /[\s\\]/.test(typed)) return;
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : "https://" + typed);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.href.length > 4096) return;
  const name = url.hostname.replace(/\.$/, "");
  if (!/[^.]\.[^.]/.test(name) || name.includes("[") || /\.(localhost|local|internal)$/.test(name) ||
      /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.[\d.]+$/.test(name)) return;
  return url.href;
}

export function waitingRows({ threads, decisions = [], contactWaiting, waitingJobs = [], integrationActions = [], integrationSignIns = [], contact }, selected = new Set()) {
  const rows = threads.filter(row => row.waiting);
  if (contactWaiting) rows.push({ tet: true, title: "Tet", waiting: true });
  // Tet can relay a job question even on devices without the worker grant.
  for (const job of waitingJobs) {
    const { environmentId, threadId } = job;
    if (threads.some(row => row.environmentId === job.environmentId && (row.threadId ?? row.liveThreadId) === job.threadId)) continue;
    rows.push({ tet: true, spaceId: job.spaceId, title: job.title, page: job.page, requestId: job.requestId, job: { environmentId, threadId }, waiting: true });
  }
  for (const action of integrationActions) {
    if (!action.origin || (action.status !== "pending" && !selected.has(action.id))) continue;
    const { threadId } = action.origin;
    if (threadId === contact?.threadId) {
      rows.push({ action, tet: true, spaceId: action.spaceId, title: "Tet", waiting: true });
      continue;
    }
    const parent = threads.find(row => row.spaceId === action.spaceId &&
      ([row.threadId, row.liveThreadId].includes(threadId) || row.agents?.some(a => a.threadId === threadId)));
    const child = parent?.agents?.find(a => a.threadId === threadId);
    rows.push({ action, spaceId: action.spaceId, title: child?.title || parent?.title, waiting: true,
      environmentId: parent?.environmentId, threadId, parentThreadId: child && parent.threadId });
  }
  for (const { id, spaceId, name } of integrationSignIns) rows.push({ integration: id, spaceId, title: name, waiting: true });
  for (const task of decisions) rows.push({ ...task, waiting: true });
  return rows;
}

// The words of a typed query, without a final Polish case vowel. Matches client/search.mjs.
export const normalize = text => text.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");
export const searchTerms = query => normalize(query).split(/\s+/u).filter(Boolean)
  .map(word => word.replace(/^(\p{L}{5,})[auiey]$/u, "$1"));

// Show every conversation once before any repeats, so a long one such as Tet cannot bury the rest.
function threadsFirst(hits) {
  const seen = new Set(), first = [], more = [];
  for (const hit of hits) {
    const { source, environmentId, threadId } = hit.ref;
    const key = hit.contact ? "tet" : JSON.stringify([source, environmentId, threadId]);
    (seen.has(key) ? more : first).push(hit);
    seen.add(key);
  }
  return [...first, ...more];
}

export function searchResults(results, current, hasHome) {
  const visible = new Set(current.threads.filter(row => !row.unplaced)
    .map(row => JSON.stringify([row.environmentId, row.threadId])));
  let partial = results.partial || (!current.home && hasHome);
  let truncated = false;
  const missed = new Set();
  const miss = name => { if (name) missed.add(name); };
  // Each computer reports its own name. The page shows the one from Fleet.
  const missEnvironment = env => miss(current.environments?.find(e => e.environmentId === env.environmentId)?.name ?? env.name);
  if (!current.home && hasHome) miss("Tet");
  const answeredEnvs = new Set();
  let answeredTet = false;
  const hits = [];
  for (const result of results.values) {
    const isTet = result.host.route?.service === "tet";
    if (isTet) answeredTet = true;
    else for (const env of result.host.nav?.environments ?? []) answeredEnvs.add(env.environmentId);
    if (result.host.request !== result.request || result.host.session !== result.session) {
      partial = true;
      if (isTet) miss("Tet");
      else for (const env of result.host.nav?.environments ?? []) missEnvironment(env);
      continue;
    }
    const { host, value } = result;
    partial ||= !!value.partial;
    truncated ||= !!value.truncated;
    for (const name of value.missed ?? []) {
      const env = host.nav?.environments?.find(e => e.name === name);
      if (env) missEnvironment(env);
      else miss(name);
    }
    for (const hit of value.hits) {
      const { environmentId, threadId } = hit.ref;
      if (host.route.service === "tet") {
        if (current.split === host.route.host && (hit.contact || ["chatgpt", "backup"].includes(hit.ref.source))) hits.push(hit);
      } else if (!hit.contact && hit.ref.source === "seszat" &&
          host.nav.threads.some(row => row.threadId === threadId && row.environmentId === environmentId) &&
          visible.has(JSON.stringify([environmentId, threadId]))) hits.push(hit);
    }
  }
  if (results.partial) {
    if (current.home && !answeredTet) miss("Tet");
    for (const env of current.environments ?? []) {
      if (!answeredEnvs.has(env.environmentId)) miss(env.name);
    }
  }
  return { hits: threadsFirst(hits), partial, ...(truncated && { truncated: true }), ...(missed.size && { missed: [...missed] }) };
}

// What each computer found in its own messages. One that is away, or too old to look for files, is named instead.
export function messageFileResults(results, current) {
  const missed = new Set(), answered = new Set(), hits = [];
  const environments = current.environments ?? [];
  const visible = new Set(current.threads.filter(row => !row.unplaced).map(row => JSON.stringify([row.environmentId, row.threadId])));
  const nameOf = env => environments.find(e => e.environmentId === env.environmentId)?.name ?? env.name;
  for (const { host, request, session, value } of results.values) {
    const own = host.nav?.environments ?? [];
    const complete = host.request === request && host.session === session && value.hits.every(hit => Array.isArray(hit.revisionIds));
    for (const env of own) {
      answered.add(env.environmentId);
      if (!complete || value.partial) missed.add(nameOf(env));
    }
    if (complete) hits.push(...value.hits.filter(({ ref }) => own.some(env => env.environmentId === ref.environmentId) &&
      visible.has(JSON.stringify([ref.environmentId, ref.threadId]))));
  }
  for (const env of environments) if (!answered.has(env.environmentId)) missed.add(env.name);
  return { hits, partial: missed.size > 0, missed: [...missed] };
}

// The Tet channel only identifies jobs. Subscribe to page descriptors through
// each work host's own grant and keep all media calls on that same view.
export function jobPages(post, target, signal, notify) {
  const jobs = new Map();
  const tabs = () => [...jobs.values()].flatMap(job => job.tabs);
  function close(job) {
    clearTimeout(job.retry);
    job.controller.abort();
    if (job.id) void post("close", { id: job.id }).catch(() => {});
    job.id = job.viewer = undefined;
    job.tabs = [];
  }
  signal.addEventListener("abort", () => {
    for (const job of jobs.values()) close(job);
    jobs.clear();
  }, { once: true });

  async function follow(job) {
    const { signal } = job.controller;
    const { route } = job;
    try {
      let { value } = await post("open", { ...route, pagesOnly: true }, signal);
      job.id = value.id;
      if (signal.aborted) return close(job);
      while (!signal.aborted) {
        if (value.state) {
          const { environmentId, threadId, threadTabs } = value.state;
          if (environmentId !== route.environmentId || threadId !== route.threadId) throw failure(403);
          job.tabs = threadTabs.filter(tab => tab.kind === "preview").map(tab => ({ ...tab, job: { environmentId, threadId } }));
          notify(tabs());
        }
        ({ value } = await post("poll", { id: job.id, after: value.version, seen: value.revision }, signal));
      }
    } catch {
      if (signal.aborted) return;
      close(job);
      notify(tabs());
      job.retry = setTimeout(() => {
        if (jobs.get(job.key) === job) {
          job.controller = new AbortController();
          void follow(job);
        }
      }, 3000);
    }
  }

  return {
    sync(threads = []) {
      const wanted = new Map();
      for (const { environmentId, threadId } of threads) {
        const route = { environmentId, threadId, mode: "thread" };
        try { target(route); } catch { continue; }
        wanted.set(JSON.stringify([environmentId, threadId, route.grant]), route);
      }
      for (const [key, job] of jobs) if (!wanted.has(key)) {
        jobs.delete(key);
        close(job);
      }
      for (const [key, route] of wanted) if (!jobs.has(key)) {
        const job = { key, route, controller: new AbortController(), tabs: [] };
        jobs.set(key, job);
        void follow(job);
      }
      return tabs();
    },
    async call(method, params) {
      const job = [...jobs.values()].find(j => params.tab ?
        params.tab.kind === "preview" && j.tabs.some(t => t.tabId === params.tab.tabId) :
        params.id && params.id === j.viewer);
      if (!job?.id) throw failure(403, "Job page unavailable.");
      const { signal } = job.controller;
      const { value } = await post("call", { id: job.id, method,
        params: { ...params, threadId: job.route.threadId } }, signal);
      signal.throwIfAborted();
      if (method === "threadMediaOpen") job.viewer = value.id;
      return value;
    },
  };
}

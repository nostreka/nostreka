// SPDX-License-Identifier: MPL-2.0
const piece = 48 * 1024;
const maxFile = 50 * 1024 * 1024;
const failure = (status, message) => Object.assign(new Error(message), { status });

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
    const download = ["previewFile", "openFile", "openSaved"].includes(method);
    const files = (method === "send" || method === "respond") && data.params.files;
    const parts = [];
    let size = 0;
    function abort() {
      if (!pending.has(request)) return;
      void channel.send({ request, abort: true }).catch(() => {});
      finish();
    }
    function write(bytes) {
      if (!download || !bytes.length || bytes.length > piece || (size += bytes.length) > maxFile) return abort();
      parts.push(bytes);
    }
    function finish(reply) {
      if (!pending.delete(request)) return;
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      if (!reply && action === "call") return reject(failure(503,
        "No confirmation received. Check the conversation before repeating this action."));
      if (!reply) return reject(action === "poll" ? failure(410, "Reopen this conversation.") :
        failure(503, "This computer is offline. Try again when it reconnects."));
      if (reply.status !== 200) return reject(failure(reply.status, reply.error || "Couldn’t complete the request."));
      const { value } = reply;
      if (!download) return resolve(value);
      if (value?.size !== size) return reject(failure(502, "Incomplete attachment."));
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      // Inline previews use the same local bridge as the native client.
      resolve(method === "previewFile" ? { ...value, base64: bytes.toBase64() } : { ...value, bytes });
    }
    async function send() {
      if (files?.length) {
        const metadata = files.map(({ name, mime, file }) => ({ name, mime, size: file.size }));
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

// A host's Personal default is only for navigation. Guidance requires an explicit home assignment.
export function guidanceSpace(nav, state) {
  const id = state.mode === "thread" ? nav.assignments?.find(({ ref }) =>
    ref.environmentId === state.environmentId && ref.threadId === state.threadId)?.spaceId : state.spaceId;
  return id && nav.spaces.find(space => space.id === id && !space.archived);
}

// Build from the current grants every time. Never attach home metadata to a cached host listing.
export function portalNavigation(executors, homes, names) {
  const home = homes.length === 1 && homes[0].nav?.home ? homes[0] : null;
  const { homeId, contact = null, spaces = [], assignments = [], history = [], files = [], feeds = [], unread,
    taskLinks, decisions, decisionsPartial, contactWaiting, waitingJobs } = home?.nav ?? {};
  const key = ({ environmentId, threadId }) => JSON.stringify([environmentId, threadId]);
  const placement = new Map(assignments.map(({ ref, spaceId }) => [key(ref), spaceId]));
  const byId = new Map(spaces.map(space => [space.id, space]));
  const environments = [], threads = [];
  function add(row) {
    const space = byId.get(row.spaceId);
    if (!space) return;
    if (space.visibleToOthers === false) {
      delete row.title;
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
      add({ ...row, spaceId: placement.has(id) ? placement.get(id) : "personal" });
    }
  }
  // Imported history is opened through the home, independently of live host grants.
  for (const row of history) {
    if (row.ref?.source !== "chatgpt" || row.isDocument) continue;
    add({ environmentId: homeId, originRef: row.ref, title: row.title, date: row.createdAt, spaceId: row.spaceId, archived: true });
  }
  return { environments, threads, home: !!home, homeId, contact, split: home?.route.host, unread,
    spaces, assignments, history, files, feeds, taskLinks, decisions, decisionsPartial, contactWaiting, waitingJobs,
    defaultEnvironmentId: executors.length === 1 ? environments[0]?.environmentId ?? null : null };
}

export function waitingRows({ threads, decisions = [], contactWaiting, waitingJobs = [] }) {
  const rows = threads.filter(row => row.waiting);
  if (contactWaiting) rows.push({ tet: true, title: "Tet", waiting: true });
  // Tet can relay a job question even on devices without the worker grant.
  for (const job of waitingJobs) {
    if (threads.some(row => row.environmentId === job.environmentId && (row.threadId ?? row.liveThreadId) === job.threadId)) continue;
    rows.push({ tet: true, spaceId: job.spaceId, title: job.title, waiting: true });
  }
  for (const task of decisions) rows.push({ ...task, waiting: true });
  return rows;
}

export function searchResults(results, current, hasHome, spaceId = "personal") {
  const readable = new Set([spaceId]);
  if (current.spaces?.find(space => space.id === spaceId)?.seesOthers) {
    for (const space of current.spaces) if (space.visibleToOthers) readable.add(space.id);
  }
  const visible = new Set(current.threads.filter(row => !current.home || readable.has(row.spaceId))
    .map(row => JSON.stringify([row.environmentId, row.threadId])));
  let partial = results.partial || (!current.home && hasHome);
  const hits = [];
  for (const result of results.values) {
    if (result.host.request !== result.request || result.host.session !== result.session) {
      partial = true;
      continue;
    }
    const { host, value } = result;
    partial ||= !!value.partial;
    for (const hit of value.hits) {
      const { environmentId, threadId } = hit.ref;
      if (host.route.service === "tet") {
        if (current.split === host.route.host && (hit.contact || hit.ref.source === "chatgpt")) hits.push(hit);
      } else if (!hit.contact && hit.ref.source === "seszat" &&
          host.nav.threads.some(row => row.threadId === threadId && row.environmentId === environmentId) &&
          visible.has(JSON.stringify([environmentId, threadId]))) hits.push(hit);
    }
  }
  return { hits, partial };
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
          job.tabs = threadTabs.filter(tab => tab.kind === "preview");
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

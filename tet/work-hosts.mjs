// SPDX-License-Identifier: MPL-2.0
import { openPeer, peerStatus } from "../connect/peer.mjs";
import { lstatSync, watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { binding, bindingPath, requireBinding } from "../connect/pair.mjs";
import { observe, serve } from "../connect/listener.mjs";
import { localPullActions, toolPullActions } from "../connect/pull-actions.mjs";
import { localDeliveryTool, releaseOf, stateOf, targetsOf } from "../connect/delivery-tool.mjs";
import { localReleaseJobs, offered as localOffer, releaseJobs } from "../connect/release-jobs.mjs";
import { requireWorkHost } from "../shared/host-grant.mjs";
import { operator } from "../connect/directory.mjs";
import { routingDocument } from "../client/model-routing.mjs";
import { workClient } from "../connect/work.mjs";
import { executorBridge, forgetBrowser } from "../connect/gecko.mjs";
import { routes } from "../shared/routes.mjs";
import { validPattern } from "../shared/delivery-patterns.mjs";
import { deliveryActions } from "../shared/delivery-targets.mjs";
import { storageClient } from "../shared/storage-protocol.mjs";
import { readHosts } from "../shared/transport.mjs";
import { fail, liveRef } from "../shared/seszat.mjs";
import { serveContact } from "../web/channel.mjs";

// These endpoints are not general SDK hosts. Only this home can direct the
// jobs it created or adopted with the current tools grant, in their original Space.
// Memory reads the person's own threads on each work host as a reader in `readers`. With `db` the home
// remembers each reader's grant, so a host asleep after a restart still reports a gap and keeps its vectors.
// What a computer says about its operator's own delivery tool. An older computer says nothing.
function toolOffer(offer) {
  const list = (value, test) => Array.isArray(value) ? value.filter(test) : [];
  const pulls = list(offer?.pulls, validPattern), timetable = list(offer?.timetable, row => typeof row?.job === "string" && typeof row.zone === "string" && Array.isArray(row.hours));
  return { ...(pulls.length && { pulls }), ...(timetable.length && { timetable }), ...(offer?.schedule && { schedule: offer.schedule }), ...(typeof offer?.project === "string" && { project: offer.project }) };
}

export function workHosts(file, home, changed, tet, people, onImportGrants, onStorageEvent, connectRoutes = routes,
  { readers = new Map(), db, observeHandoffs, jobSettled, onStatus, notifications, contactOnly, links } = {}) {
  const targets = new Map();
  let routingHostVersion = 0;
  // Storage-only and remote storage hosts live in their own registry and NEVER appear in workHosts.list().
  const storageTargets = new Map();
  const storageByHostId = new Map();
  const storageRevoked = new Set();
  // A personal installation has one credential for the host, contact and
  // outbound work. The local Tet supervisor already lives as long as that host.
  const local = file && !tet ? resolve(dirname(file), "../..") : null;
  const pullAction = local && db ? localPullActions(db, local, home.environmentId, home.person?.subject) :
    tet?.engineHome && db ? toolPullActions(db, tet.engineHome) : null;
  // What the operator of this computer lists by name needs no other grant.
  const listed = local ?? tet?.engineHome;
  const releaseJob = listed && db ? localReleaseJobs(db, listed) : null;
  const tool = releaseJob ? localDeliveryTool(listed) : null;
  const browser = local && !home.person ? executorBridge(local, home.environmentId) : null;
  let saved;
  function idle(target) {
    clearTimeout(target.idle);
    if (!target.lazy || target.users || target.guided?.size) return;
    // Stay open past tet/matters.mjs's 15 s running-job retry so consecutive checks share one channel.
    target.idle = setTimeout(() => {
      if (!target.users && targets.get(target.id) === target && update.park(target.id)) target.request = null;
    }, 30_000);
  }
  async function invoke(target, action, fields, signal) {
    target.users++;
    clearTimeout(target.idle);
    try {
      if (!target.request) await update.acquire(target.id);
      if (!target.request || targets.get(target.id) !== target) fail(503, "Reconnect to the selected host.");
      if (action === "adopt" && !target.adopt) fail(503, "Update the work host to adopt agent threads.");
      if (action === "modelChoices" && !target.modelChoices) fail(503, "Update Nostreka AI on this work host before choosing its helper's model.");
      if (action === "prepare" && !target.prepare) fail(503, "Update the work host before starting work here.");
      if (action === "retryFileDelivery" && !target.fileDeliveryRetry) fail(503, "Update the work host to retry file delivery.");
      if (action === "settle" && !target.settle) fail(503, "Update the work host to close finished threads.");
      if ((action === "result" || action === "write" || fields.requireResult) && !target.result) {
        fail(503, "Update the work host to run matters.");
      }
      const request = target.request;
      const result = await request(action, fields, signal);
      // The host may already have acted, so a change after the call leaves the outcome uncertain.
      if (target.request !== request || targets.get(target.id) !== target) fail(503, "Work access changed.");
      // A guided job can request a private skill long after the ordinary idle timeout.
      if ((action === "start" || action === "write") && result?.guided) {
        (target.guided ??= new Set()).add(action === "start" ? result.ref.threadId : fields.threadId);
        const { guided, ...rest } = result;
        return rest;
      }
      if (action === "result" && fields.runId == null && ["completed", "failed", "cancelled"].includes(result?.status)) {
        target.guided?.delete(fields.threadId);
      }
      return result;
    } finally { target.users--; idle(target); }
  }
  // Serialize pushes, including reconnects. A delayed wake-up always reads the
  // latest home revision instead of replaying the document that woke it.
  function pushRouting(target, reset) {
    const push = async () => {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12000), ...(reset ? [reset.signal] : [])]);
      const document = await routingDocument(home.client, signal);
      if (reset && !document) fail(409, "No Fleet policy has been saved yet.");
      if (reset && document.revision !== reset.expectedRevision) fail(409, "Fleet policy changed.");
      if (!document) return;
      return invoke(target, "syncRouting", { document, resetRevision: reset?.hostRevision }, signal);
    };
    const pending = (target.routing ?? Promise.resolve()).then(push);
    target.routing = pending.catch(() => {});
    return pending;
  }
  async function readRoutingHost(target, signal, { includeRuntime = false } = {}) {
    await target.routing;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const { models, revision, override, routingSource, policy, effectiveTiers, pools } =
      await invoke(target, "routingCatalog", includeRuntime ? { includeRuntime: true } : {}, deadline);
    target.routingCatalog = { environmentId: target.environmentId, name: target.name, models, ready: true };
    return {
      environmentId: target.environmentId, name: target.name, models, revision, override, ready: true,
      ...(routingSource ? { routingSource } : {}),
      ...(policy ? { policy } : {}),
      ...(effectiveTiers ? { effectiveTiers } : {}),
      ...(Array.isArray(pools) ? { pools } : {}),
    };
  }
  // A reader makes the history actions look like the SDK reads memory and its index already make.
  // A new connection gets a new config, which drops lineage and searches from the old one.
  const expiry = 30 * 86_400_000;
  function reader({ environmentId, routeId, name, seen = Date.now() }) {
    const call = (action, fields) => current.target ? invoke(current.target, action, fields) : fail(503, name + " is offline.");
    const current = { environmentId, routeId, name, seen, observeHandoffs, connect: true, ready: false, config: null, target: null,
      // A host unseen for 30 days counts as revoked, so the index deletes its vectors on its next sync.
      get denied() { return !current.ready && current.seen < Date.now() - expiry; },
      scheduleFailures(restore, signal) {
        if (!current.target?.scheduleFailures) {
          if (restore) fail(503, "Reconnect to the work host.");
          return [];
        }
        return invoke(current.target, "scheduleFailures", { restore }, signal);
      },
      client: { threads: {
        list: () => call("historyThreads", {}),
        search: ({ query, threadIds, includeQuestionAnswers }) => call("historySearch", {
          query, threadIds, ...(includeQuestionAnswers === true && { includeQuestionAnswers: true }),
        }),
        readMessageContext: ({ threadId, messageId, before, after, includeQuestionAnswers }) => call("historyContext", {
          threadId, messageId, before, after, ...(includeQuestionAnswers === true && { includeQuestionAnswers: true }),
        }),
        getTurnUsage: ({ threadIds, since, until }) => call("historyUsage", { threadIds, since, until }),
        getSnapshot: threadId => call("historySnapshot", { threadId }),
        getHistoryPage: (threadId, { cursor }) => call("historyPage", { threadId, cursor }),
      } },
      // The index keeps one channel for a whole host, so it is not parked between pages.
      async hold(run) {
        const { target } = current;
        if (!target) return run();
        target.users++;
        clearTimeout(target.idle);
        try { return await run(); } finally { target.users--; idle(target); }
      },
    };
    return current;
  }
  const remembered = db ? db.createTagStore() : null;
  if (remembered) {
    db.exec(`CREATE TABLE IF NOT EXISTS tet_work_hosts (environmentId TEXT PRIMARY KEY, routeId TEXT NOT NULL,
      name TEXT NOT NULL, seen INTEGER NOT NULL)`);
    // A grant unseen for 30 days is dropped with its vectors, as a revocation would be.
    remembered.run`DELETE FROM tet_work_hosts WHERE seen<${Date.now() - expiry}`;
    for (const row of remembered.all`SELECT environmentId, routeId, name, seen FROM tet_work_hosts`) {
      if (!readers.has(row.environmentId)) readers.set(row.environmentId, reader(row));
    }
  }
  function connectReader(target, routeId) {
    const existing = readers.get(target.environmentId);
    if (existing && !existing.connect) return;
    const current = existing?.target === target ? existing : reader({ ...target, routeId });
    if (current.ready !== target.history || current !== existing) {
      current.config = target.history ? { environment: { capabilities: { scopedThreadSearch: true, questionAnswerSearch: true } } } : null;
    }
    Object.assign(current, { target, name: target.name, ready: target.history, seen: Date.now(),
      threadStates: target.threadStates ? (after, signal) => invoke(target, "threadStates", { after }, signal) : undefined });
    readers.set(target.environmentId, current);
    if (remembered) remembered.run`INSERT OR REPLACE INTO tet_work_hosts
      VALUES (${target.environmentId},${routeId},${target.name},${Date.now()})`;
  }
  // A dropped control connection empties the route list as a revocation does, so a lost
  // channel only takes its reader offline. Only a confirmed directory snapshot ends a grant.
  function dropReader(target) {
    const current = readers.get(target.environmentId);
    if (current?.target === target) Object.assign(current, { ready: false, config: null });
  }
  function reconcile(wanted) {
    const live = wanted.map(route => route.id);
    for (const [environmentId, current] of readers) {
      if (current.connect && (!live.includes(current.routeId) || current.denied)) readers.delete(environmentId);
    }
    if (remembered) remembered.run`DELETE FROM tet_work_hosts WHERE seen<${Date.now() - expiry}
      OR routeId NOT IN (SELECT value FROM json_each(${JSON.stringify(live)}))`;
    notifications?.retain([...new Set(wanted
      .filter(r => r.side === "host" && r.service === "tet" && !r.web && r.expires === undefined)
      .map(r => r.device))]);
  }
  function idleStorage(target) {
    clearTimeout(target.idle);
    if (!target.lazy || target.users) return;
    target.idle = setTimeout(() => {
      if (!target.users && storageTargets.get(target.id) === target && update.park(target.id)) target.client = null;
    }, 15_000);
  }
  async function invokeStorage(target, fn) {
    target.users++;
    clearTimeout(target.idle);
    try {
      if (!target.client) await update.acquire(target.id);
      if (!target.client || storageTargets.get(target.id) !== target) {
        fail(503, `${target.name || target.hostId} is offline`);
      }
      return await fn(target.client);
    } finally {
      target.users--;
      idleStorage(target);
    }
  }
  const update = connectRoutes(async (route, channel, current) => {
    if (route.service === "peer") return openPeer(local, saved, route, channel, current);
    if (route.side === "host") {
      if (local) return serve(local, saved, null, route, channel, current, undefined, undefined, notifications?.register);
      if (route.service === "manage") {
        // A --tet-only launch stores its operator one directory below the combined binding.
        if (!home.tetOnly || home.person || !tet?.operatorHome) return channel.close();
        return serve(tet.operatorHome, saved, null, route, channel, current);
      }
      return serveContact(channel, route, home, tet, current, notifications?.register);
    }
    if (route.service === "browser") {
      if (!browser || saved.person) return channel.close();
      return browser.open(route, channel, current);
    }
    if (route.service === "storage") {
      const client = storageClient(channel);
      const info = await client.hello();
      if (!current()) return;
      const { storage, hostId, name, roots, limits } = info ?? {};
      if (storage !== 1 || typeof hostId !== "string" || !hostId || hostId === home.environmentId ||
          [...storageTargets.values()].some(t => t.id !== route.id && t.hostId === hostId)) {
        update.park(route.id);
        return channel.close();
      }
      const target = storageTargets.get(route.id) ?? { id: route.id, hostId, device: route.host, users: 0 };
      if (target.hostId !== hostId) {
        update.park(route.id);
        return channel.close();
      }
      const wasReady = target.ready === true;
      storageRevoked.delete(hostId);
      Object.assign(target, {
        name: name || hostId,
        roots: Array.isArray(roots) ? roots : [],
        limits: limits ?? null,
        client,
        ready: true,
        lazy: route.mode === "control",
        retryAt: 0,
      });
      storageTargets.set(route.id, target);
      storageByHostId.set(hostId, target);
      if (!wasReady) {
        changed();
        onStorageEvent?.({ type: "connected", hostId, name: target.name, routeId: route.id });
      }
      idleStorage(target);
      return;
    }
    const request = workClient(channel, (space, threadId) => {
      const target = targets.get(route.id);
      if (current() && target?.request === request) jobSettled?.(space, liveRef(target.environmentId, threadId));
    });
    const { environmentId, name, result, adopt, prepare, guidanceSync, gitSources, modelRouting, modelChoices, history, scheduleFailures, threadStates, settle, fileDeliveryRetryVersion, machine, pullActions, releaseJobs: offered, deliveryTool } = await request("hello");
    // An older computer names nothing it can do on a pull request.
    const actions = Array.isArray(pullActions) ? pullActions.filter(action => typeof action === "string") : [];
    const jobs = Array.isArray(offered) ? offered.filter(job => typeof job === "string") : [];
    const own = toolOffer(deliveryTool);
    if (!current()) return;
    // A home that moved onto its work host still holds the grant to it. Only closing the channel would dial it again
    // every few seconds for good, and each time the host prepares a whole session.
    if (environmentId === home.environmentId) {
      update.park(route.id);
      return channel.close();
    }
    if (!environmentId ||
        [...targets].some(([id, t]) => id !== route.id && t.environmentId === environmentId)) return channel.close();
    const target = targets.get(route.id) ?? { id: route.id, environmentId, device: route.host, users: 0 };
    if (target.environmentId !== environmentId) return channel.close();
    // Reserve the environment before a second grant can complete its hello.
    targets.set(route.id, target);
    const reconnect = !target.ready;
    const refresh = reconnect || target.fileDeliveryRetry !== (fileDeliveryRetryVersion === 1) || target.name !== name || target.result !== (result >= 3) || target.adopt !== (adopt === true) ||
      target.guidanceSync !== (guidanceSync === true) || target.gitSources !== (gitSources === true) ||
      target.modelRouting !== (modelRouting === true) || target.modelChoices !== (modelChoices === true) || target.history !== (history === 1) || target.threadStates !== (threadStates === true) || target.machine !== machine ||
      target.delivery?.join() !== actions.join() || target.releaseJobs?.join() !== jobs.join() || JSON.stringify(target.tool) !== JSON.stringify(own);
    Object.assign(target, { name, machine, request, ready: true, lazy: route.mode === "control", result: result >= 3, adopt: adopt === true, prepare,
      modelRouting: modelRouting === true, modelChoices: modelChoices === true, guidanceSync: guidanceSync === true, gitSources: gitSources === true,
      fileDeliveryRetry: fileDeliveryRetryVersion === 1, history: history === 1, scheduleFailures: scheduleFailures === true, threadStates: threadStates === true, settle: settle === true, delivery: actions, releaseJobs: jobs, tool: own });
    connectReader(target, route.id);
    if (reconnect && target.modelRouting && home.ready) {
      void pushRouting(target).catch(() => {}).then(() => {
        if (target.ready && targets.get(route.id) === target) {
          return readRoutingHost(target, stop.signal).catch(() => {});
        }
      });
    }
    if (refresh) { routingHostVersion++; changed(); }
    idle(target);
  }, (route, removed, error) => {
    if (route.service === "storage") {
      const item = storageTargets.get(route.id);
      if (!item) return;
      clearTimeout(item.idle);
      item.ready = false;
      item.client = null;
      if (error?.reason === "relay_limited" && error.retryAt) item.retryAt = error.retryAt;
      if (removed) {
        storageTargets.delete(route.id);
        if (storageByHostId.get(item.hostId) === item) storageByHostId.delete(item.hostId);
        storageRevoked.add(item.hostId);
      }
      changed();
      onStorageEvent?.({ type: removed ? "revoked" : "offline", hostId: item.hostId, name: item.name, routeId: route.id });
      return;
    }
    const item = targets.get(route.id);
    if (!item) return;
    clearTimeout(item.idle);
    item.guided?.clear();
    item.ready = false;
    item.request = null;
    dropReader(item);
    if (removed) targets.delete(route.id);
    routingHostVersion++;
    changed();
  });
  const stop = new AbortController();
  let timer, watcher, directory, key, guidanceKey = null, selfDeviceId = null;
  function syncGuidanceState() {
    if (stop.signal.aborted) return;
    const confirmed = directory?.guidanceFor("personal");
    if (confirmed && onImportGrants) {
      onImportGrants(confirmed.importGrants ?? []);
    }
    const next = confirmed
      ? JSON.stringify({ host: confirmed.host, syncGrants: confirmed.syncGrants, importGrants: confirmed.importGrants ?? [] })
      : null;
    if (next !== guidanceKey) {
      guidanceKey = next;
      changed();
    }
  }
  function waitForBinding() {
    timer = setTimeout(refresh, 30_000);
    try {
      const current = watch(dirname(file), (_event, name) => {
        if (watcher !== current || (name && name !== basename(file))) return;
        clearTimeout(timer);
        void refresh();
      });
      current.on("error", () => current.close());
      watcher = current;
    } catch { /* The parent directory may not exist yet. */ }
  }

  async function refresh() {
    watcher?.close();
    watcher = null;
    if (stop.signal.aborted) return;
    let stat;
    try {
      stat = lstatSync(file, { throwIfNoEntry: false });
      // ctime also invalidates a cached private-file check on chmod, chown or link.
      const current = stat && [stat.mtimeMs, stat.ino, stat.size, stat.ctimeMs].join(":");
      if (!stat || current !== key) {
        directory?.close();
        directory = key = selfDeviceId = null;
        syncGuidanceState();
        if (!stat) return;
        saved = binding(file);
        if (!saved || saved.hostOnly || saved.person || saved.home || saved.environmentId !== (tet?.homeEnvironmentId ?? home.environmentId) ||
            (tet && (!tet.owner || tet.owner !== saved.owner || tet.homeEnvironmentId !== saved.environmentId))) return;
        requireBinding(saved);
        if (local) {
          if (file !== bindingPath(local) || saved.owner) return;
          await requireWorkHost(local);
        }
        const client = await Connect.restore(saved.credentials);
        if (stop.signal.aborted) return;
        key = current;
        selfDeviceId = client.id;
        directory = operator(saved, client, update, {
          file, people, contactOnly, links: links?.(), services: local ? ["host", "tet"] : ["tet"], signal: stop.signal, reconcile,
          peerAvailable: () => local && peerStatus(local, saved) === "ready",
          // Runs only once the listing matches the live control version, unlike `reconcile`.
          onStatus(status, id, routes) {
            if (browser && !routes.some(r => r.side === "device" && r.service === "browser")) forgetBrowser(local, id, true);
            onStatus?.(status, id);
          },
          async observe(service, signal, hint) {
            if (local) return observe(local, saved, null, service, signal, hint);
            let after;
            while (!signal.aborted) {
              const { data } = await tet.request({ method: "changes", spaceId: "personal", params: { after } }, signal);
              if (!data.revision) throw new Error("Missing Tet revision.");
              if (after !== data.revision) hint();
              after = data.revision;
            }
          },
          select: r => r.side === "device" ? (r.service === "tools" || r.service === "storage" || (browser && r.service === "browser"))
            : ["tet", "guidance", "manage"].includes(r.service) || (local && r.service === "host"),
          onHint(routeId) {
            const target = storageTargets.get(routeId);
            if (target) onStorageEvent?.({ type: "hint", hostId: target.hostId, name: target.name, routeId });
          },
        });
      }
      await directory?.tick()?.catch(error => {
        if (error.code === "revoked" || [401, 403].includes(error.status)) throw error;
      });
      syncGuidanceState();
    } catch (error) {
      if (error.code === "revoked" && browser && selfDeviceId) forgetBrowser(local, selfDeviceId, true);
      if (!stat || [401, 403].includes(error.status)) directory?.close();
      else directory?.reset();
      syncGuidanceState();
    } finally {
      if (!stop.signal.aborted) {
        if (!stat) waitForBinding();
        else timer = setTimeout(refresh, 2000);
      }
    }
  }
  if (file) void refresh();
  function syncHosts() {
    return [...targets.values()].filter(t => t.ready && t.guidanceSync === true)
      .map(({ device, environmentId, name, gitSources }) => ({ device, environmentId, name, gitSources: gitSources === true }));
  }
  return {
    close() { stop.abort(); clearTimeout(timer); watcher?.close(); directory?.close(); browser?.close(); },
    notify(event) { return !!directory?.notify(event); },
    // The directory calls this with each confirmed snapshot of the grants.
    reconcile,
    get routingHostVersion() { return routingHostVersion; },
    async routingHosts(signal, options) {
      return Promise.all([...targets.values()].map(async target => {
        const { environmentId, name, modelRouting, ready } = target;
        let unsupported = !modelRouting;
        if (ready && modelRouting) {
          try {
            return await readRoutingHost(target, signal, options);
          } catch (error) {
            signal.throwIfAborted();
            unsupported = error?.status === 426;
          }
        }
        return { environmentId, name, ready: false, unsupported, models: [] };
      }));
    },
    cachedRoutingHosts() {
      return [...targets.values()]
        .filter(t => t.ready && t.modelRouting && t.routingCatalog)
        .map(t => t.routingCatalog);
    },
    syncRouting() {
      return Promise.allSettled([...targets.values()].filter(t => t.ready && t.modelRouting).map(t => pushRouting(t)));
    },
    resetRouting(params, signal) {
      const target = [...targets.values()].find(t => t.environmentId === params.environmentId);
      if (!target?.ready || !target.modelRouting) fail(503, "Reconnect to the selected host.");
      if (!params.hostRevision) fail(400, "Provide the local routing revision.");
      return pushRouting(target, { ...params, signal });
    },
    syncOptions() {
      const scope = directory?.guidanceFor("personal");
      if (scope) return { host: scope.host, syncGrants: scope.syncGrants, importGrants: scope.importGrants ?? [], syncHosts: syncHosts() };
    },
    async sharing(spaceId) {
      const current = directory;
      const scope = current?.guidanceFor(spaceId);
      if (!scope) return;
      const peers = [...targets.values()].filter(t => t.ready);
      const recipients = [];
      await Promise.all(Array.from({ length: Math.min(3, peers.length) }, async () => {
        while (peers.length) {
          const target = peers.shift();
          const providers = await invoke(target, "guidanceProviders", {}).catch(() => []);
          if (!target.ready || targets.get(target.id) !== target) continue;
          for (const { instanceId, driver, displayName } of providers) {
            recipients.push({ device: target.device, environmentId: target.environmentId, instanceId, driver, displayName });
          }
        }
      }));
      if (current !== directory || JSON.stringify(scope) !== JSON.stringify(current.guidanceFor(spaceId))) {
        fail(409, "Sharing changed. Reopen this list.");
      }
      return { ...scope, recipients, syncHosts: syncHosts() };
    },
    // The person's computers and what each can do on a pull request for them.
    deliveryHosts() {
      const hosts = Array.from(targets.values(), ({ environmentId, name, ready, delivery, releaseJobs, tool }) =>
        ({ environmentId, name, ready, actions: delivery ?? [], jobs: releaseJobs ?? [], ...tool }));
      if (!home.tetOnly && (!home.person || home.environmentOwnerSubject === home.person.subject))
        hosts.unshift({ environmentId: home.environmentId, name: home.name, ready: home.ready, actions: local && pullAction ? deliveryActions(home.config) : [],
          jobs: releaseJob ? releaseJobs(listed).jobs : [], ...(releaseJob && toolOffer(localOffer(listed))) });
      return hosts;
    },
    deliveryTargets(environmentId, input, signal) {
      return environmentId === home.environmentId ? targetsOf(tool, home.client, input, signal) : this.call(environmentId, "deliveryTargets", input, signal);
    },
    releaseState(environmentId, input, signal) {
      return environmentId === home.environmentId ? releaseOf(tool, home.client, input, signal) : this.call(environmentId, "releaseState", input, signal);
    },
    pullState(environmentId, input, signal) {
      return environmentId === home.environmentId ? stateOf(tool, home.client, input, signal) : this.call(environmentId, "pullState", input, signal);
    },
    // Asked only after the consent (tet/delivery-grants.mjs). An offline computer refuses and no other one takes over.
    pullAction(environmentId, { action, ...input }, signal) {
      if (environmentId !== home.environmentId) return this.call(environmentId, "pullAction", { ...input, kind: action }, signal);
      return pullAction ? pullAction({ ...input, action }, signal) : fail(503, "This computer can’t do that yet.");
    },
    // Asked only after the consent (tet/release-jobs.mjs), and never on another computer.
    releaseJob(environmentId, input, signal) {
      if (environmentId !== home.environmentId) return this.call(environmentId, "releaseJob", input, signal);
      return releaseJob ? releaseJob(input, signal) : fail(503, "This computer can’t do that yet.");
    },
    canRetryDelivery(environmentId) {
      return [...targets.values()].some(t => t.environmentId === environmentId && t.ready && t.fileDeliveryRetry);
    },
    list() {
      const hosts = Array.from(targets.values(), ({ environmentId, name, ready, result, adopt, machine }) =>
        ({ environmentId, name, ready, result, adopt, machine }));
      if (!home.tetOnly) hosts.unshift({ environmentId: home.environmentId, name: home.name, ready: home.ready, result: true, adopt: true,
        machine: home.config?.environment.platform?.machine });
      return hosts;
    },
    // A recurring task runs on the work host it names. Otherwise it takes a ready one that stays on, because a computer
    // that sleeps leaves a helper that waits for the person, and every later run, hanging.
    taskHost(environmentId) {
      const rest = { server: 0, cloud: 0, desktop: 2, laptop: 3 };
      const [host] = this.list().filter(row => row.ready && row.result !== false && (!environmentId || row.environmentId === environmentId))
        .sort((a, b) => (rest[a.machine] ?? 1) - (rest[b.machine] ?? 1));
      if (!host) fail(503, "No work host is ready for this task.");
      return host.environmentId;
    },
    hostName(deviceId, routes) {
      if (!deviceId) return null;
      for (const target of targets.values()) if (target.device === deviceId && target.name) return target.name;
      for (const target of storageTargets.values()) if (target.device === deviceId && target.name) return target.name;
      if (deviceId === selfDeviceId && home.name) return home.name;
      if (Array.isArray(routes)) {
        const routeIds = new Set(routes.filter(r => r?.host === deviceId && r.id).map(r => r.id));
        if (routeIds.size) {
          for (const item of readers.values()) if (routeIds.has(item.routeId) && item.name) return item.name;
        }
      }
      return deviceId;
    },
    async jobs(space, signal) {
      const pending = [...targets.values()].filter(t => t.ready);
      const batch = await readHosts(pending, async (target, stop) => {
        const rows = await invoke(target, "jobs", { space }, stop);
        return { target, request: target.request, rows: rows.filter(row => row.ref?.environmentId === target.environmentId) };
      }, signal, 3000);
      const current = batch.values.filter(({ target, request }) => target.ready && request &&
        targets.get(target.id) === target && target.request === request);
      return { jobs: current.flatMap(result => result.rows), partial: batch.partial || current.length !== targets.size };
    },
    async call(environmentId, action, fields, signal) {
      const target = [...targets.values()].find(t => t.environmentId === environmentId);
      if (!target?.ready) fail(503, "Reconnect to the selected host.");
      if (action === "start" || action === "modelChoices") await target.routing;
      const result = await invoke(target, action, fields, signal);
      if ((action === "start" || action === "prepare") && (result?.ref?.environmentId !== environmentId || result.ref.source !== "seszat")) {
        fail(502, "Unexpected work host.");
      }
      return result;
    },
    storage: {
      has: hostId => storageByHostId.has(hostId),
      name: hostId => storageByHostId.get(hostId)?.name ?? hostId,
      hasRoot: (hostId, rootId) => Boolean(storageByHostId.get(hostId)?.roots?.some(r => r.id === rootId)),
      list: () => [...storageByHostId.values()].map(t => ({
        hostId: t.hostId,
        name: t.name,
        device: t.device,
        ready: t.ready,
        roots: t.roots,
        limits: t.limits,
        transport: t.client?.transport?.() ?? {
          mode: "offline",
          relayLimited: (t.retryAt ?? 0) > Date.now(),
          retryAt: (t.retryAt ?? 0) > Date.now() ? t.retryAt : null,
        },
      })),
      async call(hostId, fn) {
        const target = storageByHostId.get(hostId);
        if (!target) {
          if (storageRevoked.has(hostId)) fail(401, "Storage access ended.");
          fail(503, `${hostId} is offline`);
        }
        return invokeStorage(target, fn);
      },
      ensureSpace(hostId, space, opts = {}) {
        const target = storageByHostId.get(hostId);
        if (!target) {
          if (storageRevoked.has(hostId)) fail(401, "Storage access ended.");
          fail(503, `${hostId} is offline`);
        }
        return invokeStorage(target, client => client.ensureSpace(space, opts));
      },
    },
  };
}

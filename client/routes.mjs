// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createSeszatClient } from "@seszat/sdk";
import { routes } from "../shared/routes.mjs";
import { guidanceSession } from "../shared/channel.mjs";
import { attachControl } from "../shared/control.mjs";
import { connectRoute } from "../shared/transport.mjs";
import { endpoint, fail, granted, requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { remoteProviders } from "./remote-providers.mjs";
import { remote, remoteOrigin } from "../shared/remote.mjs";
import { browserClient } from "../shared/browser-protocol.mjs";
import { storageClient } from "../shared/storage-protocol.mjs";
import { draftAccount } from "./hosts.mjs";
import { connectHome } from "./home.mjs";
import { localRoute } from "./local-route.mjs";
import { readHostLoad } from "./inspection.mjs";
import { syncBrowserLocale } from "./browser-service.mjs";

function identity({ host, tet }) {
  const fields = host ? ["host", host.environmentId, host.person?.subject ?? null] : ["tet", tet.homeEnvironmentId, tet.owner];
  return createHash("sha256").update(JSON.stringify(fields)).digest("base64url");
}

function match(condition) {
  if (!condition) fail(403, "The approved connections do not match this profile. Check every computer and Tet home.");
}

async function verify({ host, tet }, signal) {
  if (tet) {
    const service = connectHome(tet);
    try {
      const actual = await service.call("identity", "personal", {}, signal);
      match(actual.owner === tet.owner && actual.homeEnvironmentId === tet.homeEnvironmentId);
    } finally { service.close(); }
    return;
  }
  await using client = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: host.environmentId,
    verifyDescriptor: true, fetch: host.fetch, webSocketConstructor: host.webSocketConstructor, reconnect: { enabled: false } });
  await client.connect();
  if (host.person) await requirePerson({ client, ...host }, host.fetch, signal);
  else await requirePersonal(client);
}

// Probe on temporary channels, without registering hosts, emitting a snapshot,
// reading drafts or changing the running profile. Preserve its draft namespace.
export async function checkRoutes(config, list, directory) {
  const assignments = list.filter(route => !["guidance", "storage", "manage", "browser"].includes(route.service));
  match(assignments.length === config.hosts.length + Number(!!config.tet) && new Set(list.map(r => r.id)).size === list.length);
  const expected = new Map(config.hosts.map(host => [host.environmentId, host]));
  const result = { hosts: [] };
  const channels = [];
  const timeout = AbortSignal.timeout(60000);
  const control = directory && await attachControl(directory.origin, directory.info, { signal: timeout });
  const close = () => { control?.close(); channels.forEach(c => c.close()); };
  timeout.addEventListener("abort", close);
  try {
    await Promise.all(assignments.map(async route => {
      match(route.side === "device" && ["host", "tet"].includes(route.service));
      const ready = Promise.withResolvers();
      const channel = connectRoute(route, { control, Peer: null, onopen: ready.resolve,
        onclose: () => ready.reject(Object.assign(new Error("A required computer is offline."), { status: 503 })) });
      channels.push(channel);
      const service = await remote(await ready.promise);
      const { host, tet } = service;
      const pin = { routeId: route.id, identity: identity(service) };
      if (host) {
        const previous = expected.get(host.environmentId);
        match(route.service === "host" && previous && pin.identity === identity({ host: previous }));
        expected.delete(host.environmentId);
        result.hosts.push({ ...pin, environmentId: host.environmentId, name: previous.name,
          account: draftAccount({ ...previous, url: endpoint(previous.url) }) });
      } else {
        match(route.service === "tet" && config.tet && !result.tet && pin.identity === identity({ tet: config.tet }));
        result.tet = { ...pin, homeEnvironmentId: tet.homeEnvironmentId };
      }
      await verify(service, timeout);
    }));
    timeout.throwIfAborted();
    match(!expected.size && !!config.tet === !!result.tet);
    return result;
  } finally { timeout.removeEventListener("abort", close); close(); }
}

export function connectedServices(pool, app, assignedHome, notify, { idleMs = 60_000 } = {}) {
  const owners = new Map(), services = new Map(), views = new Map();
  const fleet = new Set();
  const management = new Map();
  const channels = new Map();
  const jobs = new Map();
  let home, verified, selected, control, identityKey, generation = 0;

  // Keep the summary when no view needs the SDK. Permission loss still
  // removes the host, while a sleeping operator keeps its draft namespace.
  function idle(service) {
    clearTimeout(service.idle);
    if (!service.lazy || service.users) return;
    service.idle = setTimeout(() => {
      if (services.get(service.id) !== service || service.users ||
          (!service.storage && [...views.values()].some(view => view.environmentId === service.environmentId)) ||
          (!service.tet && !service.storage && [...jobs.values()].some(ids => ids.has(service.environmentId)))) return;
      if (!service.tet && !service.storage && !pool.park(service.environmentId)) return;
      update.park(service.id);
    }, idleMs);
  }
  // A restarting host is back within seconds. An action started meanwhile waits for it, before anything is sent.
  async function reach(service) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { return await update.acquire(service.id); } catch (error) {
        if (!(Date.now() - service.lostAt < 45_000) || Date.now() > deadline || [426, 429].includes(error.status) ||
            services.get(service.id) !== service) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  async function use(service, run, acquire = () => update.acquire(service.id)) {
    service.users++;
    clearTimeout(service.idle);
    try {
      await acquire();
      if (services.get(service.id) !== service) fail(503, "Reconnect to the selected computer.");
      return await run();
    } finally { service.users--; idle(service); }
  }
  function routeTransport(service) {
    const active = service.tet?.transport?.();
    const now = Date.now();
    const retryAt = Math.max(active?.retryAt ?? 0, service.retryAt ?? 0);
    const limited = retryAt > now;
    if (active && active.mode !== "offline") {
      return { ...active, relayLimited: active.relayLimited || limited, retryAt: limited ? retryAt : null };
    }
    return { mode: "offline", relayLimited: limited, retryAt: limited ? retryAt : null };
  }
  function contact(service) {
    const { owner, homeEnvironmentId } = service.tet;
    // The local observer needs only a change indication. Open an encrypted
    // service channel on demand to fetch the actual contact or library state.
    let revision = 1, wake;
    service.changed = () => { revision++; wake?.(); };
    return { owner, homeEnvironmentId, remote: true, routeId: service.id, operator: service.operator,
      interrupted: () => !!control?.waiting,
      // Each new channel says again whether its home accepts edits. Locking Fleet ends them at once.
      get guidance() { return service.tet.guidance && fleet.has(service.id); },
      transport: () => routeTransport(service),
      computer: () => pool.computerName(service.id),
      async request(call, signal) {
        signal.throwIfAborted();
        if (call.method !== "changes") return use(service, () => service.tet.request(call, signal));
        if (call.params.after === revision) {
          const wait = Promise.withResolvers();
          wake = wait.resolve;
          // Match Tet's long poll so a quiet subscription returns its unchanged
          // revision before connectHome's 35-second request deadline.
          const timer = setTimeout(wake, 25_000);
          signal.addEventListener("abort", wake, { once: true });
          try { await wait.promise; } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", wait.resolve);
            if (wake === wait.resolve) wake = null;
          }
        }
        signal.throwIfAborted();
        return { status: 200, data: { revision } };
      },
    };
  }
  function storageTransport(service) {
    const active = service.storageClient?.transport?.();
    const now = Date.now();
    const retryAt = Math.max(active?.retryAt ?? 0, service.retryAt ?? 0);
    const limited = retryAt > now;
    if (active && active.mode !== "offline") {
      return { ...active, relayLimited: active.relayLimited || limited, retryAt: limited ? retryAt : null };
    }
    return { mode: "offline", relayLimited: limited, retryAt: limited ? retryAt : null };
  }
  const computer = service => pool.computerName(service.id, service.name);
  function storageHandle(service) {
    const run = fn => service.lazy
      ? use(service, () => {
        if (!service.storageClient) fail(503, `${computer(service)} is offline`);
        return fn(service.storageClient);
      })
      : (service.storageClient ? fn(service.storageClient) : Promise.reject(Object.assign(new Error(`${computer(service)} is offline`), { status: 503 })));
    // Keep a lazy route held in use for the full lifetime of a streamed download,
    // releasing only when the stream completes, errors, or is cancelled.
    async function readStream(space, path, opts) {
      if (!service.lazy) return run(c => c.readStream(space, path, opts));
      service.users++;
      clearTimeout(service.idle);
      let released = false;
      const releaseHold = () => {
        if (released) return;
        released = true;
        service.users--;
        idle(service);
      };
      try {
        await update.acquire(service.id);
        if (services.get(service.id) !== service || !service.storageClient) {
          fail(503, `${computer(service)} is offline`);
        }
        const opened = await service.storageClient.readStream(space, path, opts);
        const reader = opened.stream.getReader();
        // Release the lazy route immediately if the underlying stream closes or stalls even without another pull().
        void reader.closed.then(releaseHold, releaseHold);
        const guarded = new ReadableStream({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                releaseHold();
                controller.close();
              } else {
                controller.enqueue(value);
              }
            } catch (err) {
              releaseHold();
              controller.error(err);
            }
          },
          async cancel(reason) {
            releaseHold();
            await reader.cancel(reason).catch(() => {});
          },
        });
        return { ...opened, stream: guarded };
      } catch (err) {
        releaseHold();
        throw err;
      }
    }
    return {
      hostId: service.hostId,
      get name() { return computer(service); },
      get roots() { return service.roots; },
      get limits() { return service.limits; },
      transport: () => storageTransport(service),
      call: (action, params, signal) => run(c => c.call(action, params, signal)),
      readStream,
      uploadChunk: (space, uploadId, offset, data, opts) => run(c => c.uploadChunk(space, uploadId, offset, data, opts)),
      uploadBuffer: (space, opts) => run(c => c.uploadBuffer(space, opts)),
      status: (spaces, signal) => run(c => c.status(spaces, signal)),
      ensureSpace: (space, opts, signal) => run(c => c.ensureSpace(space, opts, signal)),
      list: (space, opts, signal) => run(c => c.list(space, opts, signal)),
      stat: (space, path, signal) => run(c => c.stat(space, path, signal)),
      read: (space, path, opts, signal) => run(c => c.read(space, path, opts, signal)),
      write: (space, path, input, signal) => run(c => c.write(space, path, input, signal)),
      uploadStart: (space, input, signal) => run(c => c.uploadStart(space, input, signal)),
      uploadStatus: (space, uploadId, signal) => run(c => c.uploadStatus(space, uploadId, signal)),
      uploadCommit: (space, uploadId, sha256, signal) => run(c => c.uploadCommit(space, uploadId, sha256, signal)),
      uploadAbort: (space, uploadId, signal) => run(c => c.uploadAbort(space, uploadId, signal)),
      mkdir: (space, path, signal) => run(c => c.mkdir(space, path, signal)),
      move: (space, from, to, opts, signal) => run(c => c.move(space, from, to, opts, signal)),
      remove: (space, path, opts, signal) => run(c => c.remove(space, path, opts, signal)),
      trash: (space, path, opts, signal) => run(c => c.trash(space, path, opts, signal)),
      deletePreview: (space, path, opts, signal) => run(c => c.deletePreview(space, path, opts, signal)),
      deletePermanently: (space, path, opts, signal) => run(c => c.deletePermanently(space, path, opts, signal)),
      deletionStatus: (space, opts, signal) => run(c => c.deletionStatus(space, opts, signal)),
      deletedTexts: (space, opts, signal) => run(c => c.deletedTexts(space, opts, signal)),
      undoList: (space, path, signal) => run(c => c.undoList(space, path, signal)),
      undoRead: (space, path, revisionId, signal) => run(c => c.undoRead(space, path, revisionId, signal)),
      undoRestore: (space, path, revisionId, opts, signal) => run(c => c.undoRestore(space, path, revisionId, opts, signal)),
    };
  }
  const update = routes(async (route, channel, current) => {
    if (route.service === "guidance") {
      if (!current() || route.guidance?.access !== "edit") return channel.close();
      app.setGuidance(route.id, guidanceSession(channel, route, current));
      return;
    }
    if (route.service === "browser") {
      if (!current() || !fleet.has(route.id) || route.browser?.scope !== "owner") return channel.close();
      const client = browserClient(channel, () => current() && control?.active && fleet.has(route.id));
      const info = await client.hello(route);
      if (current()) {
        const entry = { client, route, info, channel };
        app.setBrowserHost(route.host, entry);
        void syncBrowserLocale(entry, desktopLanguages).catch(() => {});
      }
      return;
    }
    if (route.service === "storage") {
      const client = storageClient(channel);
      const info = await client.hello();
      if (!current()) return;
      if (info?.storage !== 1 || typeof info.hostId !== "string" || !info.hostId) {
        update.park(route.id);
        return channel.close();
      }
      const previous = services.get(route.id);
      if (previous && previous.hostId !== info.hostId) {
        update.park(route.id);
        return channel.close();
      }
      if ([...services.values()].some(s => s.storage && s.id !== route.id && s.hostId === info.hostId)) {
        update.park(route.id);
        return channel.close();
      }
      const entry = previous ?? { id: route.id, storage: true, hostId: info.hostId, users: 0 };
      entry.lazy = route.mode === "control";
      entry.retryAt = 0;
      entry.name = info.name || info.hostId;
      entry.roots = Array.isArray(info.roots) ? info.roots : [];
      entry.limits = info.limits ?? null;
      entry.storageClient = client;
      entry.hostLoad = signal => entry.storageClient ? entry.storageClient.hostLoad(signal) : Promise.resolve(null);
      entry.handle ??= storageHandle(entry);
      services.set(route.id, entry);
      app.setStorageHost?.(info.hostId, entry.handle);
      if (entry.lazy) idle(entry);
      return;
    }
    const service = await remote(channel);
    const { host, tet } = service;
    if (!current()) return;
    const previous = services.get(route.id);
    const pin = host ? verified?.hosts.find(h => h.environmentId === host.environmentId || h.routeId === route.id) : verified?.tet;
    if (pin) {
      match(route.id === pin.routeId && identity(service) === pin.identity);
      // On host reconnects connectHost verifies descriptor + session/person live before ready.
      if (!previous || tet) {
        await verify(service, AbortSignal.timeout(30000));
        if (!current()) return;
      }
    }
    if (previous && previous.identity !== identity(service)) return channel.close();
    const entry = previous ?? { id: route.id, identity: identity(service), users: 0 };
    entry.lazy = route.mode === "control";
    entry.retryAt = 0;
    services.set(route.id, entry);
    if (route.service === "tet" && tet) {
      if ((!selected && assignedHome()) || (home && home !== route.id)) return;
      home = route.id;
      entry.environmentId = tet.homeEnvironmentId;
      entry.tet = tet;
      entry.operator = route.host;
      entry.hostLoad = tet.hostLoad;
      if (entry.lazy) {
        entry.contact ??= contact(entry);
        app.setHome(entry.contact);
        idle(entry);
      } else app.setHome({ ...tet, routeId: route.id, operator: route.host, interrupted: () => !!control?.waiting, transport: () => routeTransport(entry) });
    } else if (route.service === "host" && host) {
      const { environmentId } = host;
      const existing = pool.hosts.get(environmentId);
      // A local host or an independent assignment always wins.
      if (existing && !existing.restored && existing.routeId !== route.id) { update.park(route.id); return; }
      owners.set(route.id, environmentId);
      entry.environmentId = environmentId;
      entry.hostLoad = host.hostLoad;
      const ready = Promise.withResolvers();
      const synced = Promise.withResolvers();
      entry.synced = synced.promise;
      pool.register({ ...host, browserOperator: route.host, name: pin?.name ?? host.name, routeId: route.id, draftAccount: pin?.account,
        readAllowed: () => current() && control?.active && fleet.has(route.id),
        browserAllowed: () => current() && control?.active && route.expires === undefined && fleet.has(route.id),
        interrupted: () => !!control?.waiting,
        onReady: ready.resolve,
        onSnapshot: () => synced.resolve(true) });
      if (entry.lazy) {
        const previousClose = channel.onclose;
        channel.onclose = () => { ready.resolve(false); synced.resolve(false); previousClose?.(); };
        const timeout = setTimeout(() => channel.close(), 30000);
        const ok = await ready.promise;
        clearTimeout(timeout);
        if (!ok || !current()) {
          if (current()) channel.close();
          return;
        }
        entry.lostAt = undefined;
        // A slow catalog may release its idle hold, never a working route.
        entry.users++;
        const catalogTimeout = setTimeout(() => synced.resolve(false), 30000);
        void synced.promise.finally(() => {
          clearTimeout(catalogTimeout);
          entry.users--;
          if (current()) idle(entry);
        });
      }
    } else channel.close();
  }, (route, removed, error) => {
    if (route.service === "browser") return app.setBrowserHost(route.host, null, route.id, removed);
    if (route.service === "storage") {
      const entry = services.get(route.id);
      if (entry) {
        clearTimeout(entry.idle);
        entry.storageClient = null;
        if (error?.reason === "relay_limited" && error.retryAt) entry.retryAt = error.retryAt;
        if (removed) {
          services.delete(route.id);
          app.setStorageHost?.(entry.hostId, null, { revoked: true, name: computer(entry) });
        } else {
          app.suspendStorageHost?.(entry.hostId, { name: computer(entry), retryAt: entry.retryAt });
        }
      }
      return;
    }
    if (route.service === "guidance") return app.setGuidance(route.id, null, !removed);
    const entry = services.get(route.id);
    if (entry) {
      clearTimeout(entry.idle);
      entry.lostAt ??= Date.now();
      if (error?.reason === "relay_limited" && error.retryAt) entry.retryAt = error.retryAt;
    }
    if (removed) services.delete(route.id);
    const id = owners.get(route.id);
    if (removed) owners.delete(route.id);
    if (id && pool.hosts.get(id)?.routeId === route.id) {
      if (removed && route.id !== local?.id) pool.detach(id);
      else pool.suspend(id);
    }
    if (home === route.id) {
      if (selected || !assignedHome()) {
        if (removed) app.setHome(null);
        else app.suspendHome();
      }
      if (removed) home = null;
    }
  });
  let local, denied, retry, targets = [];
  function networkTargets() {
    const skip = denied ?? (local?.preferred && local.id);
    return skip ? targets.filter(route => route.id !== skip) : targets;
  }
  function updateNetwork() {
    const list = networkTargets();
    update(list, control);
    control?.subscribe(list.filter(r => r.service !== "guidance" && r.service !== "storage").map(r => r.id));
  }
  function detachLocal(revoked = false) {
    const previous = local;
    local = undefined;
    if (!previous) return;
    previous.stop.abort();
    if (previous.browserOnly) pool.setLocalBrowser(null, revoked);
    if (previous.host && pool.hosts.get(previous.environmentId) === previous.host) {
      if (revoked) pool.detach(previous.environmentId);
      else pool.suspend(previous.environmentId);
    }
    return previous.pending;
  }
  async function attachLocal(entry) {
    const { id, environmentId, stop } = entry;
    let grant;
    try {
      grant = await entry.open(stop.signal);
      if (local !== entry) return;
      const pin = verified?.hosts.find(h => h.environmentId === environmentId || h.routeId === id);
      if (pin) match(pin.routeId === id && identity({ host: grant }) === pin.identity);
      // A retry must leave a working remote subscription alone until the
      // loopback session has proved its identity and is ready to take over.
      const other = pool.hosts.get(environmentId);
      if (other && !other.suspended) {
        await verify({ host: { ...grant, fetch } }, AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]));
      }
      const existing = pool.hosts.get(environmentId);
      if (local !== entry || !entry.authorized() || !entry.online() || (existing && !existing.restored && (existing.routeId !== id ||
          existing.person?.subject !== grant.person?.subject))) return;
      entry.preferred = true;
      updateNetwork();
      // The transport can change while a draft is open. Keep the same person
      // and the same draft namespace as the encrypted remote channel.
      pool.register({ ...grant, browserOperator: entry.browserOperator, loopback: true, routeId: id, name: pin?.name ?? grant.name,
        draftAccount: pin?.account ?? draftAccount({ ...grant, url: remoteOrigin }),
        browserAllowed: () => local === entry });
      entry.host = pool.hosts.get(environmentId);
      entry.expires = Date.parse(grant.person?.expiresAt ?? grant.expiresAt);
      await new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
    } catch (error) {
      if (local === entry && [401, 403].includes(error?.status)) denied = id;
    } finally {
      if (local === entry) {
        detachLocal(!!denied);
        updateNetwork();
      }
      await grant?.release();
    }
  }
  async function preferLocal(root, profile, version, personalHome) {
    if (retry) clearTimeout(retry);
    if (profile?.id !== denied) denied = undefined;
    for (const host of pool.hosts.values()) {
      if (host.loopback && profile?.id !== host.routeId) pool.detach(host.environmentId);
    }
    if (!root || !profile || denied) return detachLocal(true);
    if (local) {
      const authorized = profile.id === local.id && local.authorized();
      if (local.host?.denied) denied = local.id;
      if (local.host?.ready) local.offlineSince = null;
      else if (local.host) local.offlineSince ??= Date.now();
      if (!authorized || !local.online() || denied || (local.browserOnly && personalHome !== local.personalHome) ||
          local.expires <= Date.now() + 60000 ||
          (local.offlineSince && Date.now() - local.offlineSince >= 10000)) {
        // A registry read failure suspends the shell, but must never enable the direct launcher channel.
        detachLocal(!!denied || (local.browserOnly ? !authorized : authorized === false));
        updateNetwork();
      } else if (!local.browserOnly && local.preferred && !local.host && Date.now() - local.started >= 15000) {
        local.preferred = false;
        updateNetwork();
      }
    } else {
      const candidate = await localRoute(root, profile).catch(() => null);
      if (version !== generation) return;
      const known = candidate && pool.hosts.get(candidate.environmentId);
      const other = known?.restored ? undefined : known;
      // A paired personal service already has a shell, a local home and drafts.
      // Use its verified Fleet opening for tabs without replacing that session.
      if (candidate?.stale) {
        if (personalHome && candidate.personalHome === personalHome) pool.setLocalBrowser(null, true);
      } else if (personalHome && candidate?.personalHome === personalHome && !verified) {
        local = { ...candidate, preferred: true, browserOnly: true, stop: new AbortController() };
        pool.setLocalBrowser(local);
      } else if (candidate && (!other || other.routeId === candidate.id)) {
        local = { ...candidate, preferred: !other, started: Date.now(), stop: new AbortController() };
        local.pending = attachLocal(local).catch(() => {});
      }
    }
    if (version !== generation) return;
    retry = setTimeout(async () => {
      await preferLocal(root, profile, version, personalHome);
    }, 5000);
    retry.unref();
  }
  let desktopLanguages;
  async function apply(list, pins, tetRouteId, directory, profile, root, personalHome, languages) {
    if (Array.isArray(languages)) desktopLanguages = languages;
    const current = ++generation;
    verified = pins ?? verified;
    selected = verified?.tet?.routeId ?? tetRouteId;
    management.clear();
    for (const route of list) {
      if (route.service === "manage" && route.side === "device" && route.device === directory?.device &&
          route.fleetUnlocked === true && !route.web && route.expires === undefined && route.tetRouteId === undefined &&
          route.mode === "control") management.set(route.id, route);
    }
    for (const [id, { channel, route }] of channels) {
      const next = management.get(id);
      if (!next || next.token !== route.token || next.secret !== route.secret || next.host !== route.host) channel.close();
    }
    const homes = list.filter(r => r.service === "tet");
    const wanted = selected ?? (!assignedHome() && homes.length === 1 ? homes[0].id : null);
    const contact = homes.find(r => r.id === wanted && r.side === "device" && r.fleetUnlocked &&
      r.device === directory?.device);
    targets = list.filter(r => r.side === "device" && (r.service === "host" || r.service === "storage" ||
      (r.service === "browser" && r.fleetUnlocked && r.device === directory?.device && r.browser?.scope === "owner") ||
      (r.service === "tet" && r.id === wanted) ||
      (r.service === "guidance" && r.fleetUnlocked === true && contact &&
        r.host === contact.host && r.device === contact.device && r.guidance?.access === "edit")));
    // The privileged client marks verified routes while locally unlocked.
    // Route refreshes can remove that access without reopening the channel.
    fleet.clear();
    for (const route of targets) {
      if (route.fleetUnlocked === true && ["host", "tet", "storage", "browser"].includes(route.service) &&
          route.mode === "control" && route.device === directory?.device) fleet.add(route.id);
    }
    // A restored computer or Tet stays only while its grant does. An offline unlock knows nothing about the others.
    if (directory || !profile) {
      const granted = new Set(list.map(r => r.id));
      pool.forgetRestored?.(granted);
      app.forgetRestored?.(granted);
    }
    for (const host of pool.hosts.values()) {
      host.tabs?.refresh();
      const previous = host.threadReadSignal;
      host.refreshThreadReads?.();
      if (host.threadReadSignal !== previous) app.changed(host, []);
    }
    const key = directory && JSON.stringify([directory.origin, directory.instance, directory.device]);
    if (identityKey !== key) {
      control?.close();
      identityKey = key;
      control = null;
      update([]);
    }
    const opening = preferLocal(root, profile, current, personalHome);
    update.prune(networkTargets());
    await opening;
    if (current !== generation) return false;
    if (directory && !control?.active) {
      // Apply revocations even when the new control connection fails.
      const endpoint = directory.info && await attachControl(directory.origin, directory.info, {
        onchange(source) { if (control === source) notify(false); },
        onlost(code, source) {
          if (control !== source) return;
          control = null;
          update.pause();
          notify(true);
        },
        // The channels wait for the connection. Views only say so.
        onwaiting(_waiting, source) {
          if (control !== source) return;
          for (const id of owners.values()) if (pool.hosts.has(id)) app.changed(pool.hosts.get(id), []);
          app.homeInterrupted();
        },
        onhint(id, source) {
          if (control !== source) return;
          const service = services.get(id);
          if (!service) return;
          if (service.changed) service.changed();
          else if (pool.hosts.get(service.environmentId)?.parked) void use(service, () => service.synced).catch(() => {});
        },
      }).catch(() => null);
      if (current !== generation) { endpoint?.close(); return false; }
      control = endpoint ?? null;
    }
    updateNetwork();
    if (control && !control.waiting && directory.version !== control.version) notify(false);
    return !!control?.active;
  }

  // The computer woke up or its network changed. Nothing else reports a connection that died meanwhile.
  apply.networkChanged = () => control?.probe(3000);

  // A parked work host misses preview events while a Tet view is open. Each view holds its own subscription.
  apply.watchJobs = (id, threads, signal) => {
    const previous = jobs.get(id);
    const next = new Set(threads.map(job => job.environmentId));
    if (!previous) signal.addEventListener("abort", () => {
      const held = jobs.get(id);
      jobs.delete(id);
      for (const service of services.values()) if (held?.has(service.environmentId)) idle(service);
    }, { once: true });
    jobs.set(id, next);
    for (const service of services.values()) {
      if (service.tet || service.storage || !service.lazy) continue;
      if (!next.has(service.environmentId)) {
        if (previous?.has(service.environmentId)) idle(service);
      } else if (pool.hosts.get(service.environmentId)?.parked) {
        void use(service, () => service.synced).catch(() => {});
      }
    }
  };

  apply.routingAllowed = environmentId => !!control?.active && fleet.has(home) &&
    services.get(home)?.environmentId === environmentId;

  apply.managementRoute = operator => [...management.values()].find(route => route.host === operator)?.id;

  apply.openProviders = (id, onState, stop) => {
    const route = management.get(id);
    if (!route || !control?.active) fail(403, "Provider management unavailable.");
    channels.get(id)?.channel.close();
    const ready = Promise.withResolvers();
    const timer = setTimeout(() => stop.abort(), 30000);
    const channel = connectRoute(route, { control, Peer: null,
      onopen(link) { ready.resolve(remoteProviders(link, onState)); },
      onclose() {
        if (channels.get(id)?.channel === channel) channels.delete(id);
        ready.reject(new Error("Management disconnected."));
        stop.abort();
      },
    });
    channels.set(id, { route, channel });
    stop.signal.addEventListener("abort", () => channel.close(), { once: true });
    return ready.promise.finally(() => clearTimeout(timer));
  };
  apply.closeProviders = id => {
    management.delete(id);
    channels.get(id)?.channel.close();
  };

  apply.hostLoad = async routeId => {
    if (local?.id === routeId && fleet.has(routeId)) {
      const entry = local;
      const host = entry.browserOnly ? pool.hosts.get(entry.environmentId) : entry.host;
      const current = () => local === entry && host?.ready && fleet.has(routeId) &&
        (!entry.browserOnly || host.browserRouteId === routeId && entry.authorized() && entry.online());
      if (!current()) return null;
      const sample = await readHostLoad(host.client, AbortSignal.any([host.controller.signal, AbortSignal.timeout(12000)])).catch(() => null);
      return current() ? { ...sample, peerStatus: host.peerStatus } : null;
    }
    const service = services.get(routeId);
    const allowed = () => control?.active && fleet.has(routeId) && services.get(routeId) === service;
    if (!service?.hostLoad || !allowed()) return null;
    return use(service, async () => {
      if (!allowed()) return null;
      if (service.storage || service.tet) {
        const signal = AbortSignal.timeout(12000);
        const sample = await service.hostLoad(signal);
        return allowed() && !signal.aborted ? sample : null;
      }
      const host = pool.hosts.get(service.environmentId);
      if (!host?.ready || host.routeId !== routeId || !granted(host)) return null;
      const signal = AbortSignal.any([host.controller.signal, AbortSignal.timeout(12000)]);
      const sample = await service.hostLoad(signal).catch(() => null);
      return allowed() && !signal.aborted && granted(host) ? { ...sample, peerStatus: host.peerStatus } : null;
    }).catch(() => null);
  };

  function release(id) {
    const env = views.get(id)?.environmentId;
    views.delete(id);
    for (const service of services.values()) if (service.environmentId === env) idle(service);
  }
  apply.command = async (method, args, run) => {
    if (method === "close") release(args.id);
    let opening;
    if (method === "open") {
      release(args.id);
      opening = { environmentId: args.environmentId };
      views.set(args.id, opening);
    }
    const environment = args.environmentId ?? args.ref?.environmentId ?? views.get(args.id)?.environmentId;
    const requested = [...services.values()].filter(s => !s.tet && !s.storage && s.lazy && s.environmentId === environment);
    try {
      if (!requested.length || !["open", "warm", "resolve", "dispatch", "file", "call", "modelRouting"].includes(method)) return await run();
      // Neither a thread that can already be read nor a message that can wait is held back by a computer that doesn't answer.
      const host = pool.hosts.get(environment);
      if (!host?.ready && (method === "open" ? args.mode === "tet" || host?.threads.has(args.threadId) :
        method === "call" && ["send", "takeWaiting", "dropWaiting"].includes(args.method))) {
        void use(requested[0], () => requested[0].synced, () => reach(requested[0])).catch(() => {});
        return await run();
      }
      return await use(requested[0], async () => {
        // A close or replacement can overtake an open while a lazy host wakes up.
        if (opening && views.get(args.id) !== opening) fail(409, "View closed.");
        if (method === "resolve" && args.ref?.source === "seszat" &&
            !pool.hosts.get(environment)?.threads.has(args.ref.threadId)) {
          await requested[0].synced;
        }
        return run();
      }, () => reach(requested[0]));
    } catch (error) {
      if (opening && views.get(args.id) === opening) release(args.id);
      throw error;
    }
  };
  // Someone opened the thread list and may search next. Waking a computer takes longer than typing a word.
  apply.wakeHosts = () => {
    for (const service of services.values()) {
      if (!service.tet && !service.storage && service.lazy && pool.hosts.get(service.environmentId)?.parked) {
        void use(service, () => service.synced).catch(() => {});
      }
    }
  };
  apply.searchHost = (host, run) => {
    const service = services.get(host.routeId);
    if (!service?.lazy) return run(host);
    return use(service, () => {
      const current = pool.hosts.get(host.environmentId);
      if (current?.routeId !== host.routeId || current.person?.subject !== host.person?.subject) {
        fail(409, "Access changed.");
      }
      return run(current);
    });
  };
  return apply;
}

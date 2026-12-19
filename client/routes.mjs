// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createSeszatClient } from "@seszat/sdk";
import { routes } from "../shared/routes.mjs";
import { guidanceSession } from "../shared/channel.mjs";
import { attachControl } from "../shared/control.mjs";
import { connectRoute } from "../shared/transport.mjs";
import { endpoint, fail, granted, requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { remote } from "../shared/remote.mjs";
import { draftAccount } from "./hosts.mjs";
import { connectHome } from "./home.mjs";

function identity({ host, tet }) {
  const fields = host ? ["host", host.environmentId, host.person?.subject ?? null] : ["tet", tet.homeEnvironmentId, tet.owner];
  return createHash("sha256").update(JSON.stringify(fields)).digest("base64url");
}

function match(condition) {
  if (!condition) fail(403, "The approved connections do not match this profile. Check every host and Tet home.");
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
  const assignments = list.filter(route => route.service !== "guidance");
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
        onclose: () => ready.reject(Object.assign(new Error("A required host is offline."), { status: 503 })) });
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
  const jobs = new Map();
  let home, verified, selected, control, identityKey, generation = 0;

  // Keep the summary when no view needs the SDK. Permission loss still
  // removes the host, while a sleeping operator keeps its draft namespace.
  function idle(service) {
    clearTimeout(service.idle);
    if (!service.lazy || service.users) return;
    service.idle = setTimeout(() => {
      if (services.get(service.id) !== service || service.users ||
          [...views.values()].includes(service.environmentId) ||
          (!service.tet && [...jobs.values()].some(ids => ids.has(service.environmentId)))) return;
      if (!service.tet && !pool.park(service.environmentId)) return;
      update.park(service.id);
    }, idleMs);
  }
  async function use(service, run) {
    service.users++;
    clearTimeout(service.idle);
    try {
      await update.acquire(service.id);
      if (services.get(service.id) !== service) fail(503, "Reconnect to the selected host.");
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
    return { owner, homeEnvironmentId, remote: true,
      transport: () => routeTransport(service),
      async request(call, signal) {
        signal.throwIfAborted();
        if (call.method !== "changes") return use(service, () => service.tet.request(call, signal));
        if (call.params.after === revision) {
          const wait = Promise.withResolvers();
          wake = wait.resolve;
          signal.addEventListener("abort", wake, { once: true });
          try { await wait.promise; } finally {
            signal.removeEventListener("abort", wait.resolve);
            if (wake === wait.resolve) wake = null;
          }
        }
        signal.throwIfAborted();
        return { status: 200, data: { revision } };
      },
    };
  }
  const update = routes(async (route, channel, current) => {
    if (route.service === "guidance") {
      if (!current() || route.guidance?.access !== "edit") return channel.close();
      app.setGuidance(route.id, guidanceSession(channel, route, current));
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
      if (entry.lazy) {
        entry.contact ??= contact(entry);
        app.setHome(entry.contact);
        idle(entry);
      } else app.setHome({ ...tet, transport: () => routeTransport(entry) });
    } else if (route.service === "host" && host) {
      const { environmentId } = host;
      const existing = pool.hosts.get(environmentId);
      // A local host or an independent assignment always wins.
      if (existing && existing.routeId !== route.id) { update.park(route.id); return; }
      owners.set(route.id, environmentId);
      entry.environmentId = environmentId;
      entry.hostLoad = host.hostLoad;
      const ready = Promise.withResolvers();
      const synced = Promise.withResolvers();
      entry.synced = synced.promise;
      pool.register({ ...host, name: pin?.name ?? host.name, routeId: route.id, draftAccount: pin?.account,
        readAllowed: () => current() && control?.active && fleet.has(route.id),
        browserAllowed: () => current() && control?.active && route.expires === undefined && fleet.has(route.id),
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
    if (route.service === "guidance") return app.setGuidance(route.id, null, !removed);
    const entry = services.get(route.id);
    if (entry) {
      clearTimeout(entry.idle);
      if (error?.reason === "relay_limited" && error.retryAt) entry.retryAt = error.retryAt;
    }
    if (removed) services.delete(route.id);
    const id = owners.get(route.id);
    if (removed) owners.delete(route.id);
    if (id && pool.hosts.get(id)?.routeId === route.id) {
      if (removed) pool.detach(id);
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
  async function apply(list, pins, tetRouteId, directory) {
    const current = ++generation;
    verified ??= pins;
    selected = verified?.tet?.routeId ?? tetRouteId;
    const homes = list.filter(r => r.service === "tet");
    const wanted = selected ?? (!assignedHome() && homes.length === 1 ? homes[0].id : null);
    const contact = homes.find(r => r.id === wanted && r.side === "device" && r.fleetUnlocked &&
      r.device === directory?.device);
    const targets = list.filter(r => r.side === "device" && (r.service === "host" || r.id === wanted ||
      (r.service === "guidance" && r.fleetUnlocked === true && contact &&
        r.host === contact.host && r.device === contact.device && r.guidance?.access === "edit")));
    // The privileged client marks verified routes while locally unlocked.
    // Route refreshes can remove that access without reopening the channel.
    fleet.clear();
    for (const route of targets) {
      if (route.fleetUnlocked === true && route.service === "host" && route.mode === "control" &&
          route.device === directory?.device) fleet.add(route.id);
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
    if (directory && !control?.active) {
      // Apply revocations even when the new control connection fails.
      update.prune(targets);
      const endpoint = directory.info && await attachControl(directory.origin, directory.info, {
        onchange(source) { if (control === source) notify(false); },
        onlost(code, source) {
          if (control !== source) return;
          control = null;
          update.pause();
          notify(true);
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
    update(targets, control);
    if (control) {
      control.subscribe(targets.filter(r => r.service !== "guidance").map(r => r.id));
      if (directory.version !== control.version) notify(false);
    }
    return !!control?.active;
  }

  // A parked work host misses preview events while the Tet panel is open.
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
      if (service.tet || !service.lazy) continue;
      if (!next.has(service.environmentId)) {
        if (previous?.has(service.environmentId)) idle(service);
      } else if (pool.hosts.get(service.environmentId)?.parked) {
        void use(service, () => service.synced).catch(() => {});
      }
    }
  };

  apply.hostLoad = async routeId => {
    const service = services.get(routeId);
    const allowed = () => control?.active && fleet.has(routeId) && services.get(routeId) === service;
    if (!service?.hostLoad || !allowed()) return null;
    return use(service, async () => {
      const host = pool.hosts.get(service.environmentId);
      if (!allowed() || !host?.ready || host.routeId !== routeId || !granted(host)) return null;
      const signal = AbortSignal.any([host.controller.signal, AbortSignal.timeout(12000)]);
      const sample = await service.hostLoad(signal);
      return allowed() && !signal.aborted && granted(host) ? sample : null;
    }).catch(() => null);
  };

  function release(id) {
    const env = views.get(id);
    views.delete(id);
    for (const service of services.values()) if (service.environmentId === env) idle(service);
  }
  apply.command = async (method, args, run) => {
    if (method === "close") release(args.id);
    if (method === "open") {
      release(args.id);
      views.set(args.id, args.environmentId);
    }
    const environment = args.environmentId ?? args.ref?.environmentId ?? views.get(args.id);
    const requested = [...services.values()].filter(s => !s.tet && s.lazy && s.environmentId === environment);
    try {
      if (!requested.length || !["open", "warm", "resolve", "dispatch", "file", "call"].includes(method)) return await run();
      return await use(requested[0], async () => {
        if (method === "resolve" && args.ref?.source === "seszat" &&
            !pool.hosts.get(environment)?.threads.has(args.ref.threadId)) {
          await requested[0].synced;
        }
        return run();
      });
    } catch (error) {
      if (method === "open") release(args.id);
      throw error;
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

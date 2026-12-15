// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createSeszatClient } from "@seszat/sdk";
import { routes } from "../shared/routes.mjs";
import { attachControl } from "../shared/control.mjs";
import { connectRoute } from "../shared/transport.mjs";
import { endpoint, fail, requirePerson, requirePersonal } from "../shared/seszat.mjs";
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
  match(list.length === config.hosts.length + Number(!!config.tet) && new Set(list.map(r => r.id)).size === list.length);
  const expected = new Map(config.hosts.map(host => [host.environmentId, host]));
  const result = { hosts: [] };
  const channels = [];
  const timeout = AbortSignal.timeout(60000);
  const control = directory && await attachControl(directory.origin, directory.info, { signal: timeout });
  const close = () => { control?.close(); channels.forEach(c => c.close()); };
  timeout.addEventListener("abort", close);
  try {
    await Promise.all(list.map(async route => {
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

export function connectedServices(pool, app, assignedHome, notify) {
  const owners = new Map(), services = new Map(), views = new Map();
  let home, verified, selected, control, identityKey, generation = 0;

  // Keep the summary when no view needs the SDK. Permission loss still
  // removes the host, while a sleeping operator keeps its draft namespace.
  function idle(service) {
    clearTimeout(service.idle);
    if (!service.lazy || service.users) return;
    service.idle = setTimeout(() => {
      if (services.get(service.id) !== service || service.users ||
          [...views.values()].includes(service.environmentId)) return;
      if (!service.tet && !pool.park(service.environmentId)) return;
      update.park(service.id);
    }, 5000);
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
  function contact(service) {
    const { owner, homeEnvironmentId } = service.tet;
    // The local observer needs only a change indication. Open an encrypted
    // service channel on demand to fetch the actual contact or library state.
    let revision = 1, wake;
    service.changed = () => { revision++; wake?.(); };
    return { owner, homeEnvironmentId, contactOnly: true,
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
    const service = await remote(channel);
    const { host, tet } = service;
    if (!current()) return;
    const pin = host ? verified?.hosts.find(h => h.environmentId === host.environmentId || h.routeId === route.id) : verified?.tet;
    if (pin) {
      match(route.id === pin.routeId && identity(service) === pin.identity);
      await verify(service, AbortSignal.timeout(30000));
      if (!current()) return;
    }
    const previous = services.get(route.id);
    if (previous && previous.identity !== identity(service)) return channel.close();
    const entry = previous ?? { id: route.id, identity: identity(service), users: 0 };
    entry.lazy = route.mode === "control";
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
      } else app.setHome(tet);
    } else if (route.service === "host" && host) {
      const { environmentId } = host;
      const existing = pool.hosts.get(environmentId);
      // A local host or an independent assignment always wins.
      if (existing && existing.routeId !== route.id) { update.park(route.id); return; }
      owners.set(route.id, environmentId);
      entry.environmentId = environmentId;
      const first = Promise.withResolvers();
      pool.register({ ...host, name: pin?.name ?? host.name, routeId: route.id, draftAccount: pin?.account,
        onSnapshot: first.resolve });
      if (entry.lazy) {
        const previous = channel.onclose;
        channel.onclose = () => { first.resolve(); previous?.(); };
        const timeout = setTimeout(() => channel.close(), 30000);
        try { await first.promise; } finally { clearTimeout(timeout); }
        if (current()) idle(entry);
      }
    } else channel.close();
  }, (route, removed) => {
    const entry = services.get(route.id);
    if (entry) clearTimeout(entry.idle);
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
    const targets = list.filter(r => r.side === "device" && (r.service === "host" || r.id === wanted));
    const key = directory && JSON.stringify([directory.origin, directory.instance, directory.device]);
    if (identityKey !== key) {
      control?.close();
      identityKey = key;
      control = null;
      update([]);
    }
    if (directory && !control?.active) {
      if (!directory.info) return false;
      const endpoint = await attachControl(directory.origin, directory.info, {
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
          else if (pool.hosts.get(service.environmentId)?.parked) void use(service, () => {}).catch(() => {});
        },
      });
      if (current !== generation) { endpoint.close(); return false; }
      control = endpoint;
    }
    update(targets, control);
    if (control) {
      control.subscribe(targets.map(r => r.id));
      if (directory.version !== control.version) notify(false);
    }
    return !!control?.active;
  }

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
    if (method === "searchConversations") {
      const idleHosts = [...services.values()].filter(s => !s.tet && s.lazy && pool.hosts.get(s.environmentId)?.parked);
      await Promise.allSettled(Array.from({ length: Math.min(idleHosts.length, 3) }, async () => {
        while (idleHosts.length) await use(idleHosts.shift(), () => {}).catch(() => {});
      }));
    }
    try {
      if (!requested.length || !["open", "resolve", "dispatch", "file", "call"].includes(method)) return await run();
      return await use(requested[0], run);
    } catch (error) {
      if (method === "open") release(args.id);
      throw error;
    }
  };
  return apply;
}

// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createSeszatClient } from "@seszat/sdk";
import { routes } from "../shared/routes.mjs";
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
export async function checkRoutes(config, list) {
  match(list.length === config.hosts.length + Number(!!config.tet) && new Set(list.map(r => r.id)).size === list.length);
  const expected = new Map(config.hosts.map(host => [host.environmentId, host]));
  const result = { hosts: [] };
  const channels = [];
  const timeout = AbortSignal.timeout(60000);
  const close = () => channels.forEach(c => c.close());
  timeout.addEventListener("abort", close);
  try {
    await Promise.all(list.map(async route => {
      match(route.side === "device" && ["host", "tet"].includes(route.service));
      const ready = Promise.withResolvers();
      const channel = connectRoute(route, { Peer: null, onopen: ready.resolve,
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

export function connectedServices(pool, app, assignedHome) {
  const owners = new Map();
  let home, verified, selected;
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
    if (route.service === "tet" && tet) {
      if ((!selected && assignedHome()) || (home && home !== route.id)) return;
      home = route.id;
      app.setHome(tet);
    } else if (route.service === "host" && host) {
      const { environmentId } = host;
      const existing = pool.hosts.get(environmentId);
      // A local host or an independent assignment always wins.
      if (existing && existing.routeId !== route.id) return;
      owners.set(route.id, environmentId);
      pool.register({ ...host, name: pin?.name ?? host.name, routeId: route.id, draftAccount: pin?.account });
    } else channel.close();
  }, (route, removed) => {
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
  return (list, pins, tetRouteId) => {
    verified ??= pins;
    selected = verified?.tet?.routeId ?? tetRouteId;
    const homes = list.filter(r => r.service === "tet");
    const wanted = selected ?? (!assignedHome() && homes.length === 1 ? homes[0].id : null);
    update(list.filter(r => r.side === "device" && (r.service === "host" || r.id === wanted)));
  };
}

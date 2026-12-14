// SPDX-License-Identifier: MPL-2.0
import { routes } from "../shared/routes.mjs";
import { remote } from "../shared/remote.mjs";

export function connectedServices(pool, app, assignedHome) {
  const owners = new Map();
  let home;
  return routes(async (route, channel, current) => {
    const { host, tet } = await remote(channel);
    if (!current()) return;
    if (route.service === "tet" && tet) {
      if (assignedHome() || (home && home !== route.id)) return;
      home = route.id;
      app.setHome(tet);
    } else if (route.service === "host" && host) {
      const { environmentId } = host;
      const existing = pool.hosts.get(environmentId);
      // A local host or an independent assignment always wins. Its drafts,
      // sessions and revocation path belong to the original connection.
      if (existing && existing.routeId !== route.id) return;
      owners.set(route.id, environmentId);
      pool.register({ ...host, routeId: route.id });
    } else channel.close();
  }, (route, removed) => {
    const id = owners.get(route.id);
    if (removed) owners.delete(route.id);
    if (id && pool.hosts.get(id)?.routeId === route.id) {
      if (removed) pool.detach(id);
      else pool.suspend(id);
    }
    if (home === route.id) {
      if (!assignedHome()) {
        if (removed) app.setHome(null);
        else app.suspendHome();
      }
      if (removed) home = null;
    }
  });
}

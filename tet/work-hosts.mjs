// SPDX-License-Identifier: MPL-2.0
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { dirname, resolve } from "node:path";
import { binding, bindingPath } from "../connect/pair.mjs";
import { observe, serve } from "../connect/listener.mjs";
import { requireWorkHost } from "../shared/host-grant.mjs";
import { operator } from "../connect/directory.mjs";
import { workClient } from "../connect/work.mjs";
import { serveRemote } from "../shared/remote.mjs";
import { routes } from "../shared/routes.mjs";
import { fail } from "../shared/seszat.mjs";
import { serveContact } from "../web/channel.mjs";

// These endpoints are not general SDK hosts. Only this home can direct the
// jobs it created with the current tools grant, in their original Space.
export function workHosts(file, home, changed, tet) {
  const targets = new Map();
  // A personal installation has one credential for the host, contact and
  // outbound work. The local Tet supervisor already lives as long as that host.
  const local = file && !tet ? resolve(dirname(file), "../..") : null;
  let saved;
  function idle(target) {
    clearTimeout(target.idle);
    if (!target.lazy || target.users) return;
    target.idle = setTimeout(() => {
      if (!target.users && targets.get(target.id) === target && update.park(target.id)) target.request = null;
    }, 5000);
  }
  async function invoke(target, action, fields) {
    target.users++;
    clearTimeout(target.idle);
    try {
      if (!target.request) await update.acquire(target.id);
      if (!target.request || targets.get(target.id) !== target) fail(503, "Reconnect to the selected host.");
      if (action === "prepare" && !target.prepare) fail(503, "Update the work host before starting work here.");
      if ((action === "result" || fields.requireResult) && !target.result) fail(503, "Update the work host to return results.");
      const request = target.request;
      const result = await request(action, fields);
      if (target.request !== request || targets.get(target.id) !== target) fail(403, "Work access changed.");
      return result;
    } finally { target.users--; idle(target); }
  }
  const update = routes(async (route, channel, current) => {
    if (route.side === "host") {
      if (local) return serve(local, saved, null, route, channel, current);
      if (route.web) return serveContact(channel, route.scope ?? route.device, home, tet);
      return serveRemote(channel, { tet });
    }
    const request = workClient(channel);
    const { environmentId, name, result, prepare } = await request("hello");
    if (!current()) return;
    if (!environmentId || environmentId === home.environmentId ||
        [...targets].some(([id, t]) => id !== route.id && t.environmentId === environmentId)) return channel.close();
    const target = targets.get(route.id) ?? { id: route.id, environmentId, users: 0 };
    if (target.environmentId !== environmentId) return channel.close();
    const refresh = !target.ready || target.name !== name || target.result !== (result === true);
    Object.assign(target, { name, request, ready: true, lazy: route.mode === "control", result: result === true, prepare });
    targets.set(route.id, target);
    if (refresh) changed();
    idle(target);
  }, (route, removed) => {
    const item = targets.get(route.id);
    if (!item) return;
    clearTimeout(item.idle);
    item.ready = false;
    item.request = null;
    if (removed) targets.delete(route.id);
    changed();
  });
  const stop = new AbortController();
  let timer, directory, key;
  async function refresh() {
    try {
      const current = binding(file);
      if (current?.credentials.publicKey !== key || current?.hostOnly || current?.environmentId !== home.environmentId ||
          (tet && tet.owner !== current?.owner)) {
        saved = current;
        directory?.close();
        directory = key = null;
        if (!saved || saved.hostOnly || saved.environmentId !== home.environmentId || (tet && tet.owner !== saved.owner)) return;
        if (local) {
          if (file !== bindingPath(local) || saved.home || saved.owner) return;
          await requireWorkHost(local);
        }
        const client = await Connect.restore(saved.credentials);
        if (stop.signal.aborted) return;
        key = saved.credentials.publicKey;
        directory = operator(saved, client, update, {
          file, services: local ? ["host", "tet"] : ["tet"], retire: true, signal: stop.signal,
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
          select: r => r.side === "device" ? r.service === "tools" : r.service === "tet" || (local && r.service === "host"),
        });
      }
      await directory?.tick();
    } catch (error) {
      if ([401, 403].includes(error.status)) directory?.close();
      else directory?.reset();
    } finally {
      if (!stop.signal.aborted) timer = setTimeout(refresh, 2000);
    }
  }
  if (file) void refresh();
  return {
    close() { stop.abort(); clearTimeout(timer); directory?.close(); },
    list() {
      const hosts = Array.from(targets.values(), ({ environmentId, name, ready, result }) =>
        ({ environmentId, name, ready, result }));
      if (!home.tetOnly) hosts.unshift({ environmentId: home.environmentId, name: home.name, ready: home.ready, result: true });
      return hosts;
    },
    async jobs(space) {
      const pending = [...targets.values()].filter(t => t.ready);
      const jobs = [];
      await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
        while (pending.length) {
          const target = pending.shift();
          const rows = await invoke(target, "jobs", { space }).catch(() => []);
          jobs.push(...rows.filter(row => row.ref?.environmentId === target.environmentId));
        }
      }));
      return jobs;
    },
    async call(environmentId, action, fields) {
      const target = [...targets.values()].find(t => t.environmentId === environmentId);
      if (!target?.ready) fail(503, "Reconnect to the selected host.");
      const result = await invoke(target, action, fields);
      if ((action === "start" || action === "prepare") && (result?.ref?.environmentId !== environmentId || result.ref.source !== "seszat")) {
        fail(502, "Unexpected work host.");
      }
      return result;
    },
  };
}

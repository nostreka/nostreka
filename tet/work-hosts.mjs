// SPDX-License-Identifier: MPL-2.0
import { lstatSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { binding, grants } from "../connect/pair.mjs";
import { workClient } from "../connect/work.mjs";
import { serveRemote } from "../shared/remote.mjs";
import { routes } from "../shared/routes.mjs";
import { fail } from "../shared/seszat.mjs";
import { serveContact } from "../web/channel.mjs";

// These endpoints are not general SDK hosts. Only this home can direct the
// jobs it created with the current tools grant, in their original Space.
export function workHosts(file, home, changed, tet) {
  const targets = new Map();
  const update = routes(async (route, channel, current) => {
    if (route.side === "host") {
      if (route.web) return serveContact(channel, route.device, home, tet);
      return serveRemote(channel, { tet });
    }
    const request = workClient(channel);
    const { environmentId, name, result } = await request("hello");
    if (!current()) return;
    if (!environmentId || environmentId === home.environmentId ||
        [...targets].some(([id, t]) => id !== route.id && t.environmentId === environmentId)) return channel.close();
    targets.set(route.id, { environmentId, name, request, result: result === true });
    changed();
  }, (route, removed) => {
    const item = targets.get(route.id);
    if (!item) return;
    if (removed) targets.delete(route.id);
    else item.request = null;
    changed();
  });
  const stop = new AbortController();
  let timer, watcher, cached;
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
      if (!stat) {
        cached = null;
        return update([]);
      }
      // ctime also invalidates a cached private-file check on chmod, chown or link.
      const key = [stat.mtimeMs, stat.ino, stat.size, stat.ctimeMs].join(":");
      if (key !== cached?.key) {
        cached = null;
        const saved = binding(file);
        if (!saved || saved.hostOnly || saved.environmentId !== home.environmentId ||
            (tet && tet.owner !== saved.owner)) return update([]);
        cached = { key, saved, client: await Connect.restore(saved.credentials) };
      }
      const { saved, client } = cached;
      const { list, pending } = await grants(saved, client, stop.signal);
      if (stop.signal.aborted) return;
      update(list.filter(r => r.side === "device" ? r.service === "tools" : tet && r.service === "tet"));
      if (tet) for (const route of pending) await client.retire(route.id);
    } catch (error) {
      if (!stat || !cached || [401, 403].includes(error.status)) update([]);
    } finally {
      if (!stop.signal.aborted) {
        if (!stat) waitForBinding();
        else timer = setTimeout(refresh, 4000);
      }
    }
  }
  if (file) void refresh();
  return {
    close() { stop.abort(); clearTimeout(timer); watcher?.close(); update([]); },
    list() {
      const hosts = Array.from(targets.values(), ({ environmentId, name, request, result }) =>
        ({ environmentId, name, ready: !!request, result }));
      if (!home.tetOnly) hosts.unshift({ environmentId: home.environmentId, name: home.name, ready: home.ready, result: true });
      return hosts;
    },
    async jobs(space) {
      const lists = await Promise.all([...targets.values()].filter(t => t.request).map(async target => {
        const request = target.request;
        const rows = await request("jobs", { space }).catch(() => []);
        if (target.request !== request || ![...targets.values()].includes(target)) return [];
        return rows.filter(row => row.ref?.environmentId === target.environmentId);
      }));
      return lists.flat();
    },
    async call(environmentId, action, fields) {
      const target = [...targets.values()].find(t => t.environmentId === environmentId);
      if (!target?.request) fail(503, "Reconnect to the selected host.");
      const request = target.request;
      if ((action === "result" || fields.requireResult) && !target.result) fail(503, "Update the work host to return results.");
      const result = await request(action, fields);
      if (target.request !== request || ![...targets.values()].includes(target)) fail(403, "Work access changed.");
      if (action === "start" && (result?.ref?.environmentId !== environmentId || result.ref.source !== "seszat")) {
        fail(502, "Unexpected work host.");
      }
      return result;
    },
  };
}

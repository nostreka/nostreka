// SPDX-License-Identifier: MPL-2.0
import { webPanel } from "./web-panel.js";

// Add-ons of the computers in the web Fleet, by host. `wanted` says whether the page still shows a host
// and `changed` redraws it.
export function webAddons(computers, signal, wanted, changed) {
  const hosts = new Map();
  function entry(id) {
    if (!hosts.has(id)) hosts.set(id, { rows: [], pending: new Map(), calls: Promise.resolve() });
    return hosts.get(id);
  }
  signal.addEventListener("abort", () => { for (const { timer } of hosts.values()) clearTimeout(timer); }, { once: true });

  // A route serves one management channel at a time, so calls to the same host wait for each other.
  function call(id, work) {
    const host = entry(id);
    const result = host.calls.then(async () => {
      signal.throwIfAborted();
      const route = computers.list().find(h => h.id === id)?.route;
      if (!route || route.offline) throw new Error("Management unavailable.");
      const panel = webPanel(computers, null, route.id, () => {}, () => {});
      signal.addEventListener("abort", panel.close, { once: true });
      try { return await work(panel); }
      finally { signal.removeEventListener("abort", panel.close); panel.close(); }
    });
    host.calls = result.catch(() => {});
    return result;
  }

  // Follow an add-on until it has started.
  function follow(id) {
    const host = entry(id);
    clearTimeout(host.timer);
    if (!signal.aborted && host.rows.some(a => a.state === "starting")) host.timer = setTimeout(read, 3000, id);
  }

  async function read(id) {
    if (signal.aborted || !wanted(id)) return;
    const host = entry(id);
    // A failed read keeps the last list, unless the host says that it has no add-ons to offer.
    const rows = await call(id, panel => panel.request("addons.list", {}).catch(async error => {
      if ((await panel.request("capabilities", {})).methods.includes("addons.list")) throw error;
      return [];
    })).catch(() => host.rows);
    if (signal.aborted) return;
    const same = JSON.stringify(rows) === JSON.stringify(host.rows);
    host.rows = rows;
    follow(id);
    if (!same) changed();
  }

  return {
    read,
    // A switch shows the choice, disabled, until the host answers.
    list: id => entry(id).rows.map(row => {
      const { pending } = entry(id);
      return { ...row, enabled: pending.get(row.name) ?? row.enabled, pending: pending.has(row.name) };
    }),
    async set(id, name, enabled) {
      const host = entry(id);
      host.pending.set(name, enabled);
      changed();
      try {
        host.rows = await call(id, panel => panel.request("addons.set", { name, enabled }));
        follow(id);
      } finally {
        host.pending.delete(name);
        if (!signal.aborted) changed();
      }
    },
  };
}

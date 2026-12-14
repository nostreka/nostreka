// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createSeszatClient } from "@seszat/sdk";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { requirePersonal } from "../shared/seszat.mjs";
import { routes } from "../shared/routes.mjs";
import { serveRemote } from "../shared/remote.mjs";
import { servePage } from "../web/channel.mjs";
import { attach } from "../web/host.mjs";
import { binding, bindingPath, grants } from "./pair.mjs";
import { serveWork } from "./work.mjs";

// Each channel owns a separate scoped session. The monitor verifies the
// running installation and revokes that session on EOF, including a crash.
async function serve(home, saved, route, channel, current) {
  const { hostOnly, environmentId, credentials } = saved;
  const link = await attach(home, hostOnly, environmentId, () => channel.close());
  const { origin, access, tet } = link.frame;
  const host = { name: credentials.name, environmentId, url: origin, auth: { type: "bearer", token: access }, personal: true };
  try {
    if (!current()) return link.close();
    const probe = createSeszatClient({ url: origin, auth: host.auth, expectedEnvironmentId: environmentId,
      reconnect: { enabled: false } });
    try {
      await probe.connect();
      await requirePersonal(probe);
      if (!current()) return link.close();
      if (route.service === "tools") {
        serveWork(channel, join(home, "userdata/secrets/work.sqlite"), route.id, { ...host, client: probe, ready: true });
      } else if (route.web) servePage(channel, route.device, host, route.withTet ? tet : null);
      else serveRemote(channel, route.service === "tet" ? { tet } : { host });
    } finally {
      if (route.service !== "tools" || !channel.onmessage) void probe.close();
    }
    const finish = channel.onclose;
    channel.onclose = () => { try { finish(); } finally { link.close(); } };
  } catch (error) {
    link.close();
    throw error;
  }
}

async function main(home) {
  const path = bindingPath(home);
  const saved = binding(path);
  if (!saved) return;
  using lock = new DatabaseSync(path + ".lock", { timeout: 0 });
  lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
  const client = await Connect.restore(saved.credentials);
  const update = routes((...args) => serve(home, saved, ...args), () => {});
  const runtime = () => JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
  const { pid } = runtime();
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
  try {
    while (!stop.signal.aborted && binding(path)?.credentials.publicKey === saved.credentials.publicKey &&
           runtime().pid === pid) {
      process.kill(pid, 0);
      try {
        const { list, pending } = await grants(saved, client);
        const allowed = saved.hostOnly ? ["host", "tools"] : ["host", "tet"];
        const serving = list.filter(r => r.side === "host" && allowed.includes(r.service) && (!r.web || r.service === "host"));
        for (const r of serving) if (r.web) {
          r.withTet = list.find(t => t.service === "tet" && t.device === r.device && t.web)?.id;
        }
        update(serving);
        for (const r of pending) await client.retire(r.id);
      } catch (error) {
        if ([401, 403].includes(error.status)) return;
        // Relay authorization is checked again after each disconnect.
      }
      await delay(4000, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally { update([]); }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.argv[2]).catch(error => {
    if (error.errcode !== 5) process.exitCode = 1;
  });
}

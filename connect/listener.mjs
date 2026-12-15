// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createSeszatClient } from "@seszat/sdk";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { requireWorkHost } from "../shared/host-grant.mjs";
import { existingSessions } from "./existing.mjs";
import { routes } from "../shared/routes.mjs";
import { serveRemote } from "../shared/remote.mjs";
import { servePage } from "../web/channel.mjs";
import { attach } from "../web/host.mjs";
import { binding, bindingPath, grants } from "./pair.mjs";
import { serveWork } from "./work.mjs";

// Each channel owns a separate scoped session. The monitor verifies the
// running installation and revokes that session on EOF, including a crash.
async function serve(home, saved, existing, route, channel, current) {
  const { hostOnly, environmentId, credentials } = saved;
  const link = existing ? null : await attach(home, hostOnly, environmentId, () => channel.close());
  const host = existing ? await existing.acquire(route) : { name: credentials.name, environmentId,
    url: link.frame.origin, auth: { type: "bearer", token: link.frame.access }, personal: true };
  const tet = link?.frame.tet;
  try {
    if (!current()) return link?.close();
    const probe = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: environmentId,
      reconnect: { enabled: false } });
    try {
      await probe.connect();
      if (host.person) await requirePerson({ client: probe, ...host }, fetch, AbortSignal.timeout(12000));
      else await requirePersonal(probe);
      if (!current()) return link?.close();
      if (route.service === "tools") {
        serveWork(channel, join(home, "userdata/secrets/work.sqlite"), route.id, { ...host, client: probe, ready: true });
      } else if (route.web) {
        if (route.service === "tet") servePage(channel, route.device, null, tet);
        else servePage(channel, route.device, host);
      } else serveRemote(channel, route.service === "tet" ? { tet } : { host });
    } finally {
      if (route.service !== "tools" || !channel.onmessage) void probe.close();
    }
    const finish = channel.onclose;
    channel.onclose = () => { try { finish(); } finally { link?.close(); } };
  } catch (error) {
    link?.close();
    throw error;
  }
}

async function main(home, external) {
  const path = bindingPath(home, external);
  const saved = binding(path);
  if (!saved) return;
  if (!!saved.home !== external) throw new Error("Wrong host binding.");
  await requireWorkHost(saved.home ?? home);
  // A replaced listener can still be finishing a status request (30s) or its
  // polling delay (4s). Wait for its exclusive lock before serving the new key.
  using lock = new DatabaseSync(path + ".lock", { timeout: 35_000 });
  lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
  const client = await Connect.restore(saved.credentials);
  const existing = external ? existingSessions(lock, saved) : null;
  const update = routes((...args) => serve(home, saved, existing, ...args), () => {});
  const runtime = () => JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
  const pid = existing ? null : runtime().pid;
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
  let lastVersion;
  const webCache = new Map();
  try {
    while (!stop.signal.aborted && binding(path)?.credentials.publicKey === saved.credentials.publicKey) {
      if (!existing) {
        if (runtime().pid !== pid) return;
        process.kill(pid, 0);
      }
      try {
        if (existing && !existing.online()) {
          lastVersion = undefined;
          update([]);
          await delay(1500, undefined, { signal: stop.signal });
          continue;
        }
        const next = await grants(saved, client, stop.signal, { version: lastVersion, webCache });
        if (!next) continue;
        lastVersion = next.version;
        const allowed = saved.hostOnly ? ["host", "tools"] : ["host", "tet"];
        const serving = next.list.filter(r => r.side === "host" && allowed.includes(r.service));
        update(existing ? await existing.reconcile(serving) : serving);
        for (const r of next.pending) await client.retire(r.id);
        if (lastVersion !== undefined) continue;
      } catch (error) {
        lastVersion = undefined;
        if ([401, 403].includes(error.status)) return;
        // Relay authorization is checked again after each disconnect.
      }
      await delay(4000, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally { update([]); await existing?.reconcile([]); }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.argv[2], process.argv[3] === "--seszat").catch(error => {
    if (error.errcode !== 5) process.exitCode = 1;
  });
}

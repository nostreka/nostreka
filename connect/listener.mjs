// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createSeszatClient } from "@seszat/sdk";
import { connectHome } from "../client/home.mjs";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { requireWorkHost } from "../shared/host-grant.mjs";
import { existingSessions } from "./existing.mjs";
import { routes } from "../shared/routes.mjs";
import { serveRemote } from "../shared/remote.mjs";
import { servePage } from "../web/channel.mjs";
import { attach } from "../web/host.mjs";
import { binding, bindingPath } from "./pair.mjs";
import { operator } from "./directory.mjs";
import { serveWork } from "./work.mjs";

// Each channel owns a separate scoped session. The monitor verifies the
// running installation and revokes that session on EOF, including a crash.
export async function serve(home, saved, existing, route, channel, current) {
  const { hostOnly, environmentId, credentials } = saved;
  const link = existing ? null : await attach(home, hostOnly, environmentId, () => channel.close());
  const host = existing ? await existing.acquire(route) : { name: credentials.name, environmentId,
    url: link.frame.origin, auth: { type: "bearer", token: link.frame.access }, personal: true };
  const tet = link?.frame.tet;
  const expiry = Date.parse(host.person?.expiresAt ?? host.expiresAt ?? link?.frame.expiresAt);
  if (Number.isFinite(expiry)) channel.expires = expiry;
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
        if (route.service === "tet") servePage(channel, route.scope ?? route.device, null, tet, current);
        else servePage(channel, route.scope ?? route.device, host, null, current);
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

// One local observer per visible service. Only a coalesced change bit ever
// reaches control. Titles, message previews and searches stay end to end.
export async function observe(home, saved, existing, service, signal, hint) {
  const lifetime = new AbortController();
  signal = AbortSignal.any([signal, lifetime.signal]);
  const { hostOnly, environmentId } = saved;
  const link = existing ? null : await attach(home, hostOnly, environmentId, () => lifetime.abort());
  let client, contact;
  try {
    signal.throwIfAborted();
    if (service === "tet") {
      contact = connectHome(link.frame.tet, hint);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
    const host = existing ? await existing.acquire({ id: ":navigation" }) :
      { url: link.frame.origin, auth: { type: "bearer", token: link.frame.access }, personal: true };
    signal.throwIfAborted();
    client = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: environmentId,
      reconnect: { enabled: false } });
    await client.connect();
    if (host.person) await requirePerson({ client, ...host }, fetch, signal);
    else await requirePersonal(client);
    for await (const _ of client.shell.subscribe({ signal })) hint();
  } finally {
    contact?.close();
    await client?.close();
    link?.close();
    await existing?.release(":navigation");
  }
}

async function main(home, external) {
  const path = bindingPath(home, external);
  const saved = binding(path);
  // On a personal host the local Tet process owns the whole binding.
  if (!saved?.hostOnly) return;
  if (!!saved.home !== external) throw new Error("Wrong host binding.");
  await requireWorkHost(saved.home ?? home);
  // A replaced listener can still be finishing a status request (30s) or its
  // polling delay (4s). Wait for its exclusive lock before serving the new key.
  using lock = new DatabaseSync(path + ".lock", { timeout: 35_000 });
  lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
  const client = await Connect.restore(saved.credentials);
  const existing = external ? existingSessions(lock, saved) : null;
  const update = routes((...args) => serve(home, saved, existing, ...args), route => {
    existing?.release(route.id)?.catch(() => {});
  });
  const runtime = () => JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
  const pid = existing ? null : runtime().pid;
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop.abort());
  const services = ["host", "tools"];
  const directory = operator(saved, client, update, {
    file: path, services, retire: true, signal: stop.signal,
    observe: (...args) => observe(home, saved, existing, ...args),
    select: r => r.side === "host" && services.includes(r.service),
    reconcile: existing && (list => existing.reconcile(list)),
  });
  try {
    while (!stop.signal.aborted && binding(path)?.credentials.publicKey === saved.credentials.publicKey) {
      if (!existing) {
        if (runtime().pid !== pid) return;
        process.kill(pid, 0);
      }
      try {
        if (existing && !existing.online()) directory.reset();
        else await directory.tick();
      } catch (error) {
        if ([401, 403].includes(error.status)) return;
      }
      await delay(1500, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally { directory.close(); await existing?.reconcile([]); }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.argv[2], process.argv[3] === "--seszat").catch(error => {
    if (error.errcode !== 5) process.exitCode = 1;
  });
}

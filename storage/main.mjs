#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Standalone storage-only Connect operator. Runs with zero Seszat processes and
// zero AI providers, serving host-locally approved storage roots over 1-hop E2EE
// Connect channels (route.service === "storage").
import { lstatSync, watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { operator } from "../connect/directory.mjs";
import { binding, bindingPath, requireBinding } from "../connect/pair.mjs";
import { routes } from "../shared/routes.mjs";
import { serveStorage } from "../shared/storage-protocol.mjs";
import { createStorageStore } from "./store.mjs";

export function startStorageHost({
  home,
  configPath = null,
  storageRoots = null,
  hostId = null,
  name = null,
  file = null,
  pollMs = 2000,
  fs: fsImpl,
  isDataless,
} = {}) {
  const resolvedHome = resolve(home);
  const bindingFile = file ? resolve(file) : bindingPath(resolvedHome, false);
  // Read environmentId from an existing binding if present so hostId always matches saved.environmentId.
  let boundEnvId = hostId;
  let boundName = name;
  try {
    const existingBinding = binding(bindingFile);
    if (existingBinding?.storageOnly) {
      boundEnvId ??= existingBinding.environmentId;
      boundName ??= existingBinding.credentials?.name;
    }
  } catch { /* validated on connect */ }

  const store = createStorageStore({
    home: resolvedHome,
    configPath,
    storageRoots,
    hostId: boundEnvId,
    name: boundName,
    fs: fsImpl,
    isDataless,
  });

  const stop = new AbortController();
  const update = routes(async (route, channel, current) => {
    if (!current() || route.side !== "host" || route.service !== "storage") {
      channel.close();
      return;
    }
    serveStorage(channel, store, {
      hostId: store.hostId,
      name: store.name,
      backupWriter: route.backupWriter,
      current,
    });
  }, () => {});

  let directory = null;
  let key = null;
  let timer = null;
  let watcher = null;

  function waitForBinding() {
    timer = setTimeout(refresh, 5000);
    try {
      const current = watch(dirname(bindingFile), (_event, entry) => {
        if (watcher !== current || (entry && entry !== basename(bindingFile))) return;
        clearTimeout(timer);
        void refresh();
      });
      current.on("error", () => current.close());
      watcher = current;
    } catch { /* secrets directory may not exist yet */ }
  }

  async function refresh() {
    watcher?.close();
    watcher = null;
    if (stop.signal.aborted) return;
    let stat;
    try {
      stat = lstatSync(bindingFile, { throwIfNoEntry: false });
      const currentKey = stat && [stat.mtimeMs, stat.ino, stat.size, stat.ctimeMs].join(":");
      if (!stat || currentKey !== key) {
        directory?.close();
        directory = key = null;
        if (!stat) return;
        const saved = binding(bindingFile);
        if (!saved || !saved.storageOnly) return;
        requireBinding(saved);
        if (saved.environmentId && saved.environmentId !== store.hostId) {
          throw Object.assign(new Error("Storage binding environmentId does not match host."), { status: 403 });
        }
        const client = await Connect.restore(saved.credentials);
        if (stop.signal.aborted) return;
        key = currentKey;
        directory = operator(saved, client, update, {
          file: bindingFile,
          services: ["storage"],
          signal: stop.signal,
          async observe(service, signal, hint) {
            if (service !== "storage") return;
            const unsubscribe = store.subscribe(hint);
            try {
              await new Promise(resolveWait => signal.addEventListener("abort", resolveWait, { once: true }));
            } finally {
              unsubscribe();
            }
          },
          select(route, status) {
            if (route.side !== "host" || route.service !== "storage") return false;
            route.backupWriter = status.devices.some(d => d.id === route.device && d.operator &&
              d.approvedBy === saved.managerId && !d.pending && !d.blocked && d.services?.includes("tet"));
            return true;
          },
        });
      }
      await directory?.tick();
    } catch (error) {
      if (!stat || [401, 403].includes(error.status)) directory?.close();
      else directory?.reset();
    } finally {
      if (!stop.signal.aborted) {
        if (!stat) waitForBinding();
        else timer = setTimeout(refresh, pollMs);
      }
    }
  }

  void refresh();

  return {
    store,
    refresh,
    close() {
      stop.abort();
      clearTimeout(timer);
      watcher?.close();
      directory?.close();
      store.close();
    },
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  const home = args[0] || process.env.NOSTREKA_HOME;
  if (!home) {
    console.error("Usage: nostreka-ai serve --storage-only [NOSTREKA_HOME]");
    process.exit(2);
  }
  const configIdx = args.indexOf("--config");
  const configPath = configIdx >= 0 ? args[configIdx + 1] : null;
  const host = startStorageHost({ home, configPath });
  const shutdown = () => {
    host.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

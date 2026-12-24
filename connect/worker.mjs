// SPDX-License-Identifier: MPL-2.0
// Serves the channels the Rust listener hands over, with the same service code
// Tet uses. The listener owns the directory, the transport, every grant check
// and the sessions; this process starts with the first open channel and ends
// when the listener closes its input.
//
// Frames on stdin and stdout: a 4-byte little-endian length, then kind 0 with
// UTF-8 JSON, or kind 1 with a binary chunk: channel (u32 LE), sequence
// (u32 LE), ID length (u16 LE), the JSON ID and the bytes.
import { openPeer } from "./peer.mjs";
import { serveHost } from "./listener.mjs";

// Frames own stdout. Anything a library logs goes to stderr instead.
for (const name of ["log", "info", "debug"]) console[name] = console.error;

const utf8 = new TextEncoder();
const channels = new Map();
const pending = new Map();
let sequence = 0;
let receiver;
let browser;
let init;
let ownerLibrary;
let ownerLibraryDb;
let ownerLibraryClient;
let ownerLibraryHost;
let ownerLibraryRetry = null;
let repositoryWatch;
let ownerGitSources;
let tasksBridge;
let tasksBridgePromise;
let lastConfirmedSyncRoutes = null;
let pendingLocalHost = null;
let notifier;
let notifierPromise;
let notifyHost = null;
let notifyDevices = null;
let ownerLibraryQueue = Promise.resolve();
const syncRoutes = new Set();
const importRouteSources = new Map(); // routeId -> sourceId

async function ensureTasksBridge() {
  if (tasksBridge || !init) return tasksBridge;
  tasksBridgePromise ??= import("./tasks-bridge.mjs").then(({ createTasksBridge }) => {
    tasksBridge = createTasksBridge({ home: init.home, environmentId: init.saved?.environmentId ?? null });
    if (lastConfirmedSyncRoutes !== null) {
      void tasksBridge.reconcileActiveRoutes(lastConfirmedSyncRoutes);
    }
    return tasksBridge;
  }).catch(() => {
    tasksBridgePromise = null;
    return null;
  });
  return tasksBridgePromise;
}

// Phone notifications start with the first registered key. The listener keeps the
// local host attached while keys exist and sends each notify on its control socket.
async function ensureNotifier({ createIfMissing = false } = {}) {
  if (notifier || !init) return notifier;
  const [{ existsSync, mkdirSync }, { join }] = await Promise.all([import("node:fs"), import("node:path")]);
  const dir = join(init.home, "userdata/secrets");
  const file = join(dir, "notifications.sqlite");
  if (!createIfMissing && !existsSync(file)) return null;
  notifierPromise ??= import("./notifier.mjs").then(({ hostNotifier }) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // stderr is discarded. The listener logs these fixed, content-free lines.
    notifier = hostNotifier({ file, work: join(dir, "work.sqlite"), environmentId: init.saved.environmentId,
      person: init.saved.person, send: notify, log: line => post({ t: "log", line }) });
    if (notifyDevices) notifier.retain(notifyDevices);
    notifier.setHost(notifyHost);
    return notifier;
  }).catch(() => {
    notifierPromise = null;
    return null;
  });
  return notifierPromise;
}

function notify(message) {
  const seq = ++sequence;
  post({ t: "notify", seq, message });
  return wait(seq).then(() => true, () => false);
}

async function registerNotifications(device, key) {
  const current = await ensureNotifier({ createIfMissing: true });
  if (!current) throw new Error("Notifications are unavailable on this host.");
  current.register(device, key);
}

function enqueueOwnerLibrary(task) {
  ownerLibraryQueue = ownerLibraryQueue.then(task).catch(() => {});
  return ownerLibraryQueue;
}

async function ensureOwnerLibrary({ createIfMissing = false } = {}) {
  if (ownerLibrary || !init) return ownerLibrary;
  const [
    { existsSync, mkdirSync },
    { join },
    { DatabaseSync },
    { createLibraryStore },
    { createOwnerLibraryController },
    { createGitSourceManager },
  ] = await Promise.all([
    import("node:fs"),
    import("node:path"),
    import("node:sqlite"),
    import("../shared/library-store.mjs"),
    import("../shared/owner-library.mjs"),
    import("../shared/git-sources.mjs"),
  ]);
  const dir = join(init.home, "userdata/secrets");
  const dbPath = join(dir, "synced-library-cache.sqlite");
  if (!createIfMissing && !existsSync(dbPath)) return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  ownerLibraryDb = new DatabaseSync(dbPath);
  ownerLibraryDb.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  // Synced paired hosts receive resolved bundled+repo+native entries from Tet home,
  // while supporting local-only Git repositories attached directly on this host.
  const store = createLibraryStore(ownerLibraryDb, { defaultsDir: null });
  ownerLibrary = createOwnerLibraryController({
    store,
    environmentId: init.saved.environmentId,
    hostName: init.saved.credentials?.name ?? "",
    mode: "synced",
    onChanged() {
      void enqueueOwnerLibrary(syncOwnerLibraryAttachment);
    },
  });
  ownerGitSources = createGitSourceManager({
    home: init.home,
    store,
    environmentId: init.saved.environmentId,
    hostName: init.saved.credentials?.name ?? "",
    isHome: false,
    onChanged() {
      void enqueueOwnerLibrary(syncOwnerLibraryAttachment);
    },
  });
  ownerGitSources.start();
  return ownerLibrary;
}

async function detachOwnerLibraryClient() {
  repositoryWatch?.abort();
  repositoryWatch = null;
  await ownerLibrary?.detach().catch(() => {});
  await ownerLibraryClient?.close().catch(() => {});
  ownerLibraryClient = null;
}

// The sync route that brings the owner's rules here also lets a thread find its Space.
async function watchThreadRepositories() {
  if (repositoryWatch || !ownerLibraryClient || !syncRoutes.size) return;
  const watch = repositoryWatch = new AbortController(), { signal } = watch, client = ownerLibraryClient;
  try {
    const [bridge, { watchRepositories }] = await Promise.all([ensureTasksBridge(), import("./thread-repositories.mjs")]);
    if (!bridge || signal.aborted) return;
    await watchRepositories({ ...ownerLibraryHost, client }, (id, repositories) => bridge.placeThread(id, repositories, signal), { signal });
  } finally {
    // An older home refused. Its next connection brings a new sync route.
    if (repositoryWatch === watch) repositoryWatch = null;
  }
}

// The engine can drop this connection while the host session goes on. Until the library
// is registered again, no new thread can start.
function retryOwnerLibrary() {
  ownerLibraryRetry ??= setTimeout(() => {
    ownerLibraryRetry = null;
    void enqueueOwnerLibrary(syncOwnerLibraryAttachment);
  }, 5000);
}

async function watchOwnerLibraryClient(client) {
  try {
    for await (const { phase } of client.subscribeState()) if (phase !== "connected") break;
  } catch { /* The connection is gone either way. */ }
  await enqueueOwnerLibrary(async () => {
    if (ownerLibraryClient !== client) return; // Closed here on purpose.
    retryOwnerLibrary();
    await detachOwnerLibraryClient();
  });
}

async function syncOwnerLibraryAttachment() {
  const controller = await ensureOwnerLibrary({ createIfMissing: false });
  const needed = !!controller && controller.shouldRegister();
  if (!needed) {
    await detachOwnerLibraryClient();
    return;
  }
  if (!pendingLocalHost) {
    // Request the Rust listener to attach the local Seszat host immediately (e.g. when the
    // first local-only Git repo is attached on a paired host without a sync route).
    post({ t: "ownerLibraryNeed", needed: true });
    return;
  }
  if (ownerLibraryClient) {
    void watchThreadRepositories().catch(() => {});
    return;
  }
  const host = pendingLocalHost;
  if (init.saved?.person && (!host.person || host.person.subject !== init.saved.person.subject)) {
    return;
  }
  const [{ createSeszatClient }, { requirePerson, requirePersonal }] = await Promise.all([
    import("@seszat/sdk"),
    import("../shared/seszat.mjs"),
  ]);
  const client = createSeszatClient({
    url: host.url,
    auth: host.auth,
    expectedEnvironmentId: init.saved.environmentId,
    reconnect: { enabled: false },
  });
  let environmentOwnerSubject;
  try {
    // With reconnection off, the SDK's connect() never settles after a failed attempt.
    await Promise.race([client.connect(), new Promise((_, reject) => setTimeout(reject, 12_000))]);
    if (init.saved?.person || host.person) {
      environmentOwnerSubject = await requirePerson({ client, ...host }, globalThis.fetch, AbortSignal.timeout(12_000));
    } else {
      await requirePersonal(client);
    }
    if (pendingLocalHost !== host || !controller.shouldRegister()) {
      await client.close().catch(() => {});
      return;
    }
    await controller.attach(client);
  } catch {
    retryOwnerLibrary();
    await client.close().catch(() => {});
    return;
  }
  ownerLibraryClient = client;
  ownerLibraryHost = { person: host.person, environmentOwnerSubject };
  void watchOwnerLibraryClient(client);
  void watchThreadRepositories().catch(() => {});
}

async function setLocalHost(host) {
  await detachOwnerLibraryClient();
  pendingLocalHost = host ?? null;
  if (!pendingLocalHost) return;
  await syncOwnerLibraryAttachment();
}

function write(kind, body) {
  const frame = Buffer.allocUnsafe(5 + body.length);
  frame.writeUInt32LE(1 + body.length);
  frame[4] = kind;
  frame.set(body, 5);
  process.stdout.write(frame);
}
const post = message => write(0, utf8.encode(JSON.stringify(message)));
const disconnected = () => new Error("Disconnected.");

function wait(seq) {
  const result = Promise.withResolvers();
  pending.set(seq, result);
  return result.promise;
}

function shim(ch) {
  let active = true;
  const channel = {
    binary: true, onmessage: null, onbinary: null, onclose: null,
    get active() { return active; },
    set expires(at) { if (active && Number.isFinite(at)) post({ t: "expires", ch, at }); },
    relayOnly() {},
    // Closing ends the session here at once, as on a local channel.
    close() {
      if (!finish()) return;
      post({ t: "close", ch });
    },
    send(value) {
      if (!active) return Promise.reject(disconnected());
      const seq = ++sequence;
      post({ t: "send", ch, seq, value });
      return wait(seq);
    },
    sendBinary(id, bytes) {
      if (!active) return Promise.reject(disconnected());
      const seq = ++sequence;
      const name = utf8.encode(JSON.stringify(id));
      const body = Buffer.allocUnsafe(10 + name.length + bytes.length);
      body.writeUInt32LE(ch, 0);
      body.writeUInt32LE(seq, 4);
      body.writeUInt16LE(name.length, 8);
      body.set(name, 10);
      body.set(bytes, 10 + name.length);
      write(1, body);
      return wait(seq);
    },
  };
  function finish(code) {
    if (!active) return false;
    active = false;
    channels.delete(ch);
    try { channel.onclose?.(code); } catch { /* The session is gone either way. */ }
    return true;
  }
  channels.set(ch, { channel, finish });
  return channel;
}

async function open({ ch, route, host, tet }) {
  const channel = shim(ch);
  const current = () => channel.active;
  try {
    if (route.service === "manage") {
      await serveHost({ home: init.home, saved: init.saved, route, channel, current, host });
      post({ t: "opened", ch, ok: current() });
      return;
    }
    const gitSourcesProxy = async (params, signal) => {
      await ensureOwnerLibrary({ createIfMissing: true });
      if (!ownerGitSources) throw Object.assign(new Error("Git sources are unavailable on this host."), { status: 503 });
      const op = params?.op;
      if (op === "list") return ownerGitSources.list();
      if (op === "attach") return ownerGitSources.attach({ ...params, signal });
      if (op === "refresh") return ownerGitSources.refresh(params.sourceId, { force: true, signal });
      if (op === "setScope") return ownerGitSources.setScope(params.sourceId, params.scope, { signal });
      if (op === "detach") return ownerGitSources.detach(params.sourceId, { signal });
      throw Object.assign(new Error("Unsupported gitSources operation."), { status: 400 });
    };
    await serveHost({ home: init.home, saved: init.saved, route, channel, current, host, tet,
      external: init.external, receiver, gitSources: gitSourcesProxy, notifications: registerNotifications });
    post({ t: "opened", ch, ok: current() });
  } catch {
    // Clean up here (abort the session's requests, close its Seszat socket),
    // then let the listener release the session and close the channel.
    const entry = channels.get(ch);
    if (entry?.channel === channel) {
      entry.finish();
      post({ t: "failed", ch });
    }
  }
}

async function openBrowser({ ch, route, server }) {
  const channel = shim(ch);
  try {
    if (init.external && !server) throw new Error("Missing verified Seszat server.");
    const { executorBridge } = await import("./gecko.mjs");
    if (!channel.active) return;
    browser ??= executorBridge(init.saved.home ?? init.home, init.saved.environmentId);
    await browser.open(route, channel, () => channel.active, server);
    post({ t: "opened", ch, ok: channel.active });
  } catch {
    const entry = channels.get(ch);
    if (entry?.channel === channel) {
      entry.finish();
      post({ t: "failed", ch });
    }
  }
}

async function openStorage({ ch, route }) {
  const channel = shim(ch);
  try {
    const [{ storageClient }, bridge] = await Promise.all([
      import("../shared/storage-protocol.mjs"),
      ensureTasksBridge(),
    ]);
    if (!channel.active || !bridge) throw new Error("Storage bridge unavailable.");
    const client = storageClient(channel);
    const prevClose = channel.onclose;
    channel.onclose = code => {
      bridge.removeStorageChannel(route.id, { revoked: code === 4003 });
      prevClose?.(code);
    };
    const info = await client.hello();
    if (!channel.active || info?.storage !== 1 || typeof info?.hostId !== "string" || !info.hostId) {
      throw new Error("Invalid storage host hello.");
    }
    const accepted = bridge.setStorageChannel(route.id, {
      hostId: info.hostId,
      name: info.name || info.hostId,
      client,
      channel,
    });
    if (!accepted) {
      throw new Error("Rejected storage host identity.");
    }
    post({ t: "opened", ch, ok: channel.active });
  } catch {
    const entry = channels.get(ch);
    if (entry?.channel === channel) {
      entry.finish();
      post({ t: "failed", ch });
    }
  }
}

// Tet's guidance reaches a tools job only through the listener's own channel.
function guidanceGrant(route, grant) {
  return {
    ...grant,
    request(call, signal) {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const seq = ++sequence;
        const abort = () => {
          pending.delete(seq);
          post({ t: "guidance-abort", seq });
          reject(disconnected());
        };
        signal?.addEventListener("abort", abort, { once: true });
        post({ t: "guidance-request", seq, route, call });
        wait(seq).then(reply => {
          signal?.removeEventListener("abort", abort);
          if (reply) resolve(reply);
          else reject(disconnected());
        }, reject);
      });
    },
  };
}

async function handle(message) {
  switch (message.t) {
    case "init":
      init = message;
      receiver = (await import("../shared/guidance.mjs")).guidanceReceiver(init.saved.environmentId);
      break;
    case "open": void open(message); break;
    case "peer-open": {
      const { ch, route } = message;
      const channel = shim(ch);
      openPeer(init.home, init.saved, route, channel, () => channel.active)
        .then(() => post({ t: "opened", ch, ok: channel.active }), () => channel.close());
      break;
    }
    case "browser-open": void openBrowser(message); break;
    case "storage-open": void openStorage(message); break;
    case "storage-down":
      if (tasksBridge || tasksBridgePromise) {
        void Promise.resolve(tasksBridge ?? tasksBridgePromise)
          .then(b => b?.removeStorageChannel(message.routeId, { revoked: message.removed === true }))
          .catch(() => {});
      }
      break;
    case "message": {
      const { channel } = channels.get(message.ch) ?? {};
      if (channel?.active) channel.onmessage?.(message.value);
      break;
    }
    case "closed": channels.get(message.ch)?.finish(message.code); break;
    case "sent": case "guidance-reply": {
      const result = pending.get(message.seq);
      pending.delete(message.seq);
      if (message.t === "guidance-reply") result?.resolve(message.reply);
      else if (message.ok) result?.resolve();
      else result?.reject(disconnected());
      break;
    }
    case "local-host":
      // Run owner-library Seszat lifecycle off the main frame queue so a slow local
      // Seszat connection never stalls host/tools channel frames or exits the worker.
      void enqueueOwnerLibrary(() => setLocalHost(message.host));
      notifyHost = message.host ?? null;
      if (notifier) notifier.setHost(notifyHost);
      else if (notifyHost) void ensureNotifier();
      break;
    case "notify-devices":
      notifyDevices = Array.isArray(message.devices) ? message.devices : [];
      if (notifier) notifier.retain(notifyDevices);
      else void ensureNotifier();
      break;
    case "sync-routes": {
      const active = Array.isArray(message.active) ? message.active : [];
      const activeImportSources = Array.isArray(message.importSources) ? message.importSources : null;
      lastConfirmedSyncRoutes = active;
      if (tasksBridge || tasksBridgePromise) {
        void Promise.resolve(tasksBridge ?? tasksBridgePromise).then(b => b?.reconcileActiveRoutes(active)).catch(() => {});
      }
      void enqueueOwnerLibrary(async () => {
        const controller = await ensureOwnerLibrary({ createIfMissing: false });
        const activeSet = new Set(active);
        for (const id of [...syncRoutes]) {
          if (!activeSet.has(id)) syncRoutes.delete(id);
        }
        if (!controller) return;
        controller.reconcileActiveRoutes(active);
        if (activeImportSources && ownerGitSources) {
          ownerGitSources.reconcileImportRoutes(activeImportSources);
          const sourceSet = new Set(activeImportSources);
          for (const [routeId, srcId] of [...importRouteSources]) {
            if (!sourceSet.has(srcId)) importRouteSources.delete(routeId);
          }
        }
        await syncOwnerLibraryAttachment();
      });
      break;
    }
    case "guidance": {
      const access = message.grant?.guidance?.access;
      if (access === "sync") {
        const routeId = message.route;
        const grant = guidanceGrant(routeId, message.grant);
        syncRoutes.add(routeId);
        void ensureTasksBridge().then(b => b?.setSyncRoute(routeId, grant)).catch(() => {});
        void enqueueOwnerLibrary(async () => {
          const controller = await ensureOwnerLibrary({ createIfMissing: true });
          if (!controller) return;
          controller.setSyncRoute(routeId, grant);
          await syncOwnerLibraryAttachment();
        });
      } else if (access === "import") {
        const routeId = message.route;
        const sourceId = message.grant?.guidance?.sourceId;
        const grant = guidanceGrant(routeId, message.grant);
        if (sourceId) {
          importRouteSources.set(routeId, sourceId);
          void enqueueOwnerLibrary(async () => {
            await ensureOwnerLibrary({ createIfMissing: true });
            ownerGitSources?.setImportRoute(sourceId, routeId, grant);
          });
        }
      } else if (message.grant === null && syncRoutes.has(message.route)) {
        const routeId = message.route;
        syncRoutes.delete(routeId);
        if (tasksBridge || tasksBridgePromise) {
          void Promise.resolve(tasksBridge ?? tasksBridgePromise).then(b => b?.setSyncRoute(routeId, null)).catch(() => {});
        }
        void enqueueOwnerLibrary(async () => {
          const controller = await ensureOwnerLibrary({ createIfMissing: false });
          controller?.setSyncRoute(routeId, null, { removed: false });
          await syncOwnerLibraryAttachment();
        });
      } else if (message.grant === null && importRouteSources.has(message.route)) {
        const routeId = message.route;
        const sourceId = importRouteSources.get(routeId);
        importRouteSources.delete(routeId);
        void enqueueOwnerLibrary(async () => {
          ownerGitSources?.setImportRoute(sourceId, routeId, null);
        });
      }
      if (access !== "sync" && access !== "import") {
        receiver?.setGuidance(message.route, message.grant ? guidanceGrant(message.route, message.grant) : null);
      }
      break;
    }
  }
}

async function binary(body) {
  const ch = body.readUInt32LE(0), seq = body.readUInt32LE(4), length = body.readUInt16LE(8);
  const id = JSON.parse(body.subarray(10, 10 + length).toString("utf8"));
  const { channel } = channels.get(ch) ?? {};
  try {
    if (channel?.active) await channel.onbinary?.(id, body.subarray(10 + length));
  } finally {
    post({ t: "consumed", ch, seq });
  }
}

process.umask(0o077);
let buffer = Buffer.alloc(0);
let queue = Promise.resolve();
process.stdin.on("data", chunk => {
  buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) break;
    const kind = buffer[4], body = buffer.subarray(5, 4 + length);
    buffer = buffer.subarray(4 + length);
    // Messages stay in order; an open runs on its own once its frame is handled.
    if (kind === 0) {
      const message = JSON.parse(body.toString("utf8"));
      queue = queue.then(() => handle(message)).catch(() => process.exit(1));
    }
    // A chunk starts in order after the request that announced it, but never
    // blocks later messages, such as that request's cancellation.
    else {
      const chunk = Buffer.from(body);
      queue = queue.then(() => { void binary(chunk).catch(() => {}); });
    }
  }
});
// Without the listener nothing here is authorized any more.
process.stdin.on("end", () => {
  for (const { finish } of [...channels.values()]) finish();
  void tasksBridge?.close().catch(() => {});
  void ownerLibrary?.detach().catch(() => {});
  void ownerLibraryClient?.close().catch(() => {});
  try { ownerLibraryDb?.close(); } catch {}
  try { notifier?.close(); } catch {}
  process.exit(0);
});

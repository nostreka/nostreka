// SPDX-License-Identifier: MPL-2.0
import { createInterface } from "node:readline";
import { readFileSync, lstatSync, fstatSync } from "node:fs";
import { link, open, rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { numbered } from "./file-batch.mjs";
import { headLength } from "./photo-preview.mjs";
import { downloadStream } from "./space-download.mjs";
import { createHash, randomUUID } from "node:crypto";
import { openProviders } from "../shared/providers.mjs";
import { pages } from "./pages.mjs";
import { closeDevServer } from "./dev-server.mjs";
import { readLimits } from "./usage.mjs";
import { connections } from "./hosts.mjs";
import { workspace } from "./workspace.mjs";
import { scheduledTasks } from "./scheduled-tasks.mjs";
import { checkRoutes, connectedServices } from "./routes.mjs";
import { localOperator, localOperators } from "./local-route.mjs";
import { modelRouting, publishRouting, routingCatalog, routingDocument, validateRouting } from "./model-routing.mjs";
import { savedCopies } from "./saved.mjs";
import { deleteThread } from "./thread-delete.mjs";
import { fail, online } from "../shared/seszat.mjs";
import { keepTraffic } from "../shared/traffic.mjs";
import { threadReadSocket } from "./thread-read.mjs";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

if (![0, 1].every(fd => fstatSync(fd).isFIFO() || fstatSync(fd).isSocket())) {
  throw new Error("Nostreka requires a private browser pipe.");
}
process.umask(0o077);
const waiting = new Map();
const listener = await pages(process.argv[2]);
if (process.argv[3]) keepTraffic(process.argv[3]);
let managed = false;
let localHome;
let localService;
let selectedHome;
let verified;
let closing = false;

// Only chrome can call these commands. The web page has no HTTP API, access
// token or capability to choose a host, executable, local path or SDK method.
const queued = new Map();
let blocked = false;

function flush() {
  blocked = false;
  for (const [key, { frame, body }] of queued) {
    queued.delete(key);
    const json = JSON.stringify(frame);
    const length = Buffer.byteLength(json);
    const bytes = Buffer.allocUnsafe(4 + length + (body?.length ?? 0));
    bytes.writeUInt32LE(length);
    bytes.write(json, 4);
    if (body) bytes.set(body, 4 + length);
    if (!process.stdout.write(bytes)) {
      blocked = true;
      process.stdout.once("drain", flush);
      break;
    }
  }
}

function write(frame, body) {
  if (closing) return;
  // Move replacement states to the tail so they never overtake a reply or access change.
  let key = frame;
  if (frame.event === "view") {
    const prior = queued.get(frame.id)?.frame.update.state;
    queued.delete(frame.id);
    if (frame.update.type === "state") {
      key = frame.id;
      const { state } = frame.update;
      if (prior?.focusId && prior.threadId === state.threadId && prior.environmentId === state.environmentId)
        state.focusId ??= prior.focusId;
    }
  }
  queued.set(key, { frame, body });
  if (!blocked) flush();
}

function emit(event, data = {}) {
  write({ event, ...data });
}

function native(action, data = {}) {
  const request = randomUUID();
  return new Promise((resolve, reject) => {
    waiting.set(request, { resolve, reject });
    write({ request, action, ...data });
  });
}

const saved = savedCopies(native);
const pool = connections({ native, emit, saved,
  changed: (...args) => app.changed(...args),
});
function localOwner(host, tet = false) {
  return !managed && host?.ready && localService?.host === host && host === pool.hosts.get(host.environmentId) &&
    host.personal && !host.person && !host.routeId &&
    (!tet || (!selectedHome && host.environmentId === localHome));
}
const app = workspace({ native, emit, saved, hosts: pool.hosts, localOwner, answerLink,
  watchJobs: (...args) => updateRoutes.watchJobs(...args), useHost: (...args) => updateRoutes.searchHost(...args) });
const updateRoutes = connectedServices(pool, app, () => managed || !!localHome,
  lost => emit("directory", { lost }), { onDirectState: event => emit("directState", event) });

function privateFile(filename) {
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error();
  return JSON.parse(readFileSync(filename, "utf8"));
}

function configure(filename) {
  const config = privateFile(filename);
  const { hosts, tet } = config ?? {};
  if (!Array.isArray(hosts) || !hosts.length || new Set(hosts.map(h => h.environmentId)).size !== hosts.length ||
      (tet && !hosts.some(h => h.environmentId === tet.homeEnvironmentId))) throw new Error();
  managed = config;
  try {
    for (const { environmentId, name, url, auth, person } of hosts) {
      pool.register({ environmentId, name, url, auth, person, personal: !person });
    }
    if (tet) app.setHome(tet);
  } catch (error) {
    for (const id of pool.hosts.keys()) pool.detach(id);
    throw error;
  }
}

const panels = new Map();

async function answerLink(host, input) {
  const routeId = updateRoutes.managementRoute(host.browserOperator);
  if (!routeId && !localOwner(host)) fail(403, "Unlock Fleet on an installed computer to make a new link.");
  const open = [...panels.values()].find(entry => entry.routeId === routeId && entry.manager);
  const panel = randomUUID();
  try {
    if (!open) await openPanel({ panel, routeId });
    const manager = (open ?? panels.get(panel)).manager;
    const { methods } = await manager.request("capabilities", {});
    if (!methods.includes("peerLinks.answerRequest")) fail(426, "Update Nostreka AI on this computer.");
    return await manager.request("peerLinks.answerRequest", input);
  } finally {
    if (!open) panels.get(panel)?.stop.abort();
  }
}

async function openPanel({ panel, routeId }) {
  if (managed || !panel || panels.has(panel)) throw new Error();
  const stop = new AbortController();
  const { signal } = stop;
  const entry = { stop, routeId };
  panels.set(panel, entry);
  const notify = state => {
    if (!signal.aborted) emit("providerAuth", { panel, state });
  };
  signal.addEventListener("abort", () => {
    panels.delete(panel);
    emit("providerAuth", { panel, closed: true });
    entry.closed = Promise.resolve(entry.manager?.close()).catch(() => {}).finally(() => entry.link?.close());
  }, { once: true });
  try {
    if (routeId) {
      entry.manager = await updateRoutes.openProviders(routeId, notify, stop);
    } else {
      const host = localService?.host;
      if (!localOwner(host)) throw new Error();
      const { home, root } = localService;
      const { attach } = await import(pathToFileURL(join(root, "web/host.mjs")));
      signal.throwIfAborted();
      entry.link = await attach(home, false, host.environmentId, () => stop.abort(), { manage: "settings" });
      const { origin, access } = entry.link.frame;
      if (signal.aborted || !localOwner(host) || host.url !== origin) {
        entry.link.close();
        throw new Error();
      }
      // The installed Nostreka AI can be older than this browser.
      const { hostSettingsSync } = await import(pathToFileURL(join(root, "connect/settings-sync.mjs"))).catch(() => ({}));
      signal.throwIfAborted();
      entry.manager = await openProviders({ url: origin, environmentId: host.environmentId,
        auth: { type: "bearer", token: access } }, notify, signal, {
        local: true, legacy: !entry.link.manageSettings,
        hostSettingsSync: hostSettingsSync && ((method, input) => hostSettingsSync(home, method, input)),
        async answerLink(input, signal) {
          const { answerLinkRequest } = await import(pathToFileURL(join(root, "shared/host-grant.mjs")));
          return answerLinkRequest(home, host, input, signal);
        },
      });
    }
    signal.throwIfAborted();
    return true;
  } catch {
    stop.abort();
    throw new Error("Cannot open provider management.");
  }
}

// One version kept by the home, checked as a whole before it gets its name.
async function* savedParts(read) {
  const digest = createHash("sha256");
  for (let offset = 0; ;) {
    const part = await read(offset), bytes = Buffer.from(part.base64, "base64");
    if (part.offset !== offset || (!bytes.length && offset !== part.size)) throw new Error("Incomplete download.");
    digest.update(bytes);
    yield bytes;
    offset += bytes.length;
    if (offset < part.size) continue;
    if (digest.digest("hex") !== part.sha256) throw new Error("File verification failed.");
    return;
  }
}

async function command(method, args, transfer) {
  if ((method === "detach" || method === "suspend") && args.environmentId === localService?.host.environmentId) {
    for (const entry of panels.values()) if (!entry.routeId) entry.stop.abort();
  }
  switch (method) {
    case "restoreSaved": {
      const { computers, home, outbox } = await saved.restore(args.connect);
      app.restoreMessages(outbox);
      if (args.signedOut) app.endAccess([], args.kept);
      for (const computer of computers) pool.restore(computer);
      if (home) app.restoreHome(home);
      return;
    }
    case "configure": return configure(args.path);
    case "prepareBrowserTabs":
    case "startBrowserTabs": {
      const tabs = pool.hosts.get(args.environmentId)?.tabs;
      if (!tabs) throw Object.assign(new Error("No connected computer has a browser for this thread."), { status: 403 });
      return method === "prepareBrowserTabs" ? tabs.prepare(args) : tabs.start(args);
    }
    case "stopBrowserTabs": return pool.hosts.get(args.environmentId)?.tabs?.stop(args);
    case "resumeBrowserTabs": {
      const host = pool.hosts.get(args.environmentId);
      return (args.browserId ? host?.tabs?.resume(args) : host?.resumeBrowserTabs?.(args)) ?? false;
    }
    case "closeDevServer": return closeDevServer(args.id);
    case "browserCatalog":
    case "browserCloseUnused":
    case "browserPersonal":
    case "browserAddress":
    case "browserInvite":
    case "browserStatus":
    case "browserUpdate":
    case "browserRestart":
    case "browserCloseTab":
    case "browserSignIns":
    case "browserSignOut":
    case "browserSignOutAll":
    case "browserKeepSignIns":
    case "browserOnePassword":
      if (managed) fail(403, "Fleet unavailable.");
      return app.browserAdmin(method, args);
    case "hostLoad": return updateRoutes.hostLoad(args.routeId);
    case "localOperator":
      if (managed) throw new Error();
      return localOperator(args.root);
    case "localOperators":
      if (managed) throw new Error();
      return localOperators(args.root, args.personalHome);
    case "checkRoutes":
      if (!managed) throw new Error();
      return checkRoutes(managed, args.routes, args.directory);
    case "routes":
      if (managed) throw new Error();
      pool.setNames(args.names);
      // The privileged client only moves a pin to this computer's new route.
      verified = args.verified ?? verified;
      selectedHome = verified?.tet?.routeId ?? args.tetRouteId;
      if (args.signedOut || args.directory) app.endAccess(args.routes, args.kept);
      return updateRoutes(args.routes, verified, selectedHome, args.directory, args.local, args.root, args.personalHome, args.languages, args.direct);
    case "directConfig":
      if (managed) throw new Error();
      return updateRoutes.setDirectConfig(args);
    case "routePaths":
      if (managed) return {};
      return updateRoutes.paths();
    case "ownerBlock": return updateRoutes.blockDevice(args.block, args.hosts);
    case "networkChanged": return updateRoutes.networkChanged();
    case "computerNames": return pool.setNames(args.names);
    case "desktopInfo": return app.setDesktopInfo(args);
    case "usageLimits": return readLimits(pool.hosts);
    case "modelRouting": {
      const host = online(pool.hosts, args.environmentId);
      if (!host.config.environment.capabilities.threadModelRouting) return [];
      const { signal } = host.controller;
      const tiers = await modelRouting(host.client, args.projectId, signal, host.config);
      signal.throwIfAborted();
      if (online(pool.hosts, args.environmentId) !== host) fail(409, "The computer changed.");
      return tiers;
    }
    case "integrations":
    case "routingSettings":
    case "updateModelRouting":
    case "resetModelRouting":
    case "tetModel": case "backgroundSettings": case "autonomySettings": case "quietHours": case "memoryPages": {
      if (args.homeEnvironmentId || !["routingSettings", "updateModelRouting", "resetModelRouting"].includes(method)) {
        if (managed || (args.remote ? !updateRoutes.routingAllowed(args.homeEnvironmentId) :
            !localOwner(pool.hosts.get(args.homeEnvironmentId), true))) fail(403, "Routing access unavailable.");
        return app.routingSettings(method, args);
      }
      const host = localService?.host;
      if (!localOwner(host) || host.environmentId !== args.environmentId || selectedHome || localHome ||
          method === "resetModelRouting") fail(403, "Use your own Tet home.");
      const { signal } = host.controller;
      const hosts = [{ name: host.name, environmentId: host.environmentId, ready: true, models: routingCatalog(host.config) }];
      const document = await routingDocument(host.client, signal);
      signal.throwIfAborted();
      if (method === "updateModelRouting") {
        const { policy, expectedRevision } = args.params;
        if ((document?.revision ?? null) !== expectedRevision) fail(409, "Model routing changed. Refresh before saving.");
        return publishRouting(host.client, validateRouting(policy, hosts, document?.policy), expectedRevision, signal);
      }
      return { hosts, currentPolicy: document?.policy ?? null, revision: document?.revision ?? null };
    }
    case "openProviders": return openPanel(args);
    case "closeProviders": return panels.get(args.panel)?.stop.abort();
    case "revokeProviders": return updateRoutes.closeProviders(args.routeId);
    case "providerRequest": {
      const entry = panels.get(args.panel);
      if (!entry?.manager || (!entry.routeId && !localOwner(localService?.host))) throw new Error();
      try {
        const value = await entry.manager.request(args.method, args.input);
        entry.stop.signal.throwIfAborted();
        return value;
      } catch { throw new Error("Provider request failed."); }
    }
    case "startLocalPair":
    case "cancelLocalPair": {
      if (managed || !localService) throw new Error();
      const { home, root } = localService;
      const pair = await import(pathToFileURL(join(root, "connect/pair.mjs")));
      return method === "startLocalPair" ? pair.startLocalPair(home, args) : pair.cancelLocalPair(home, args.id);
    }
    // The browser proves the code. Its own local operators then accept the new owner here.
    case "localMove":
    case "agreeLocalMove":
    case "completeLocalMove":
    case "moveLocalHosts": {
      if (managed) throw new Error();
      const home = localService?.home ?? args.personalHome;
      const root = localService?.root ?? args.root;
      if (!root) {
        if (method === "localMove") return [];
        fail(426, "Update Nostreka on this computer first.");
      }
      const move = await import(pathToFileURL(join(root, "connect/move.mjs"))).catch(error => {
        if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "ENOENT") {
          fail(426, "Update Nostreka on this computer first.");
        }
        throw error;
      });
      if (typeof move.movable !== "function" || typeof move.describe !== "function" || typeof move.agree !== "function") {
        fail(426, "Update Nostreka on this computer first.");
      }
      const { binding } = await import(pathToFileURL(join(root, "connect/pair.mjs")));
      const { waiting } = await move.movable([home, binding(join(dirname(root), "hosting.json"))?.operator].filter(Boolean))
        .catch(error => {
          if (error?.status) throw error;
          fail(503, "Couldn’t reach Connect.");
        });
      if (method === "localMove") return waiting.map(move.describe);
      if (method === "agreeLocalMove") return move.agree(waiting, { id: args.id, owner: args.owner });
      if (method === "moveLocalHosts") {
        if (!waiting.length) return [];
        const hosts = waiting.map(move.describe);
        await waiting[0].client.moveComputer(args.code, { hosts, agree: entry => move.agree(waiting, entry) });
        await move.movable([home, binding(join(dirname(root), "hosting.json"))?.operator].filter(Boolean));
        return hosts;
      }
      return { waiting: waiting.map(move.describe) };
    }
    case "register": {
      if (managed || verified?.hosts.some(h => h.environmentId === args.host.environmentId)) throw new Error();
      const local = args.home && args.root && args.host.browserProof && args.host.personal === true &&
        /^http:\/\/127\.0\.0\.1:\d+$/.test(args.host.url);
      pool.register(local ? { ...args.host, personalHome: args.home, threadReadSocket: threadReadSocket(args.home, args.host) } : args.host);
      if (local) {
        const host = pool.hosts.get(args.host.environmentId);
        localService = { home: args.home, root: args.root, host };
        app.setStandalone(args.standaloneLibrary);
      }
      if (args.tet && !selectedHome) {
        localHome = args.host.environmentId;
        app.setHome(args.tet);
      }
      return;
    }
    case "suspend":
      if (args.environmentId === localHome && !selectedHome) app.suspendHome();
      return pool.suspend(args.environmentId);
    case "detach":
      if (args.forget) app.forgetMessages(args.environmentId);
      if (args.environmentId === localService?.host.environmentId) {
        localService = undefined;
        app.setStandalone(null);
      }
      if (args.environmentId === localHome) {
        localHome = undefined;
        if (!selectedHome) app.setHome(null);
      }
      return pool.detach(args.environmentId);
    case "dispatch": return pool.dispatch(args);
    case "deleteThread": return deleteThread(pool, app, args);
    case "resolveIntegrationAction": return app.resolveIntegrationAction(args);
    case "scheduledTasks": {
      const { environmentId, ...params } = args;
      return scheduledTasks(online(pool.hosts, environmentId), params);
    }
    case "peekThreads": return app.peekThreads(args);
    case "wakeHosts": return updateRoutes.wakeHosts();
    case "searchConversations": return app.searchConversations(args, undefined, updateRoutes.searchHost);
    case "similarThreads": return app.similarThreads(args);
    case "resolve": return app.resolveConversation(args);
    case "warm": return app.warm(args);
    case "open": return app.open(args);
    case "close": return app.close(args.id);
    case "call":
      // The first bytes of a photo are small enough for a frame.
      if (args.method === "spaceFilesDownloadChunk" && args.params?.length <= headLength) {
        const { bytes, ...part } = await app.call(args.id, args.method, args.params);
        return { ...part, base64: Buffer.from(bytes).toString("base64") };
      }
      if (["spaceFilesReadStream", "spaceFilesDownloadChunk", "spaceFilesUploadBuffer"].includes(args.method)) {
        fail(400, "Binary streaming requires a dedicated transfer command.");
      }
      return app.call(args.id, args.method, args.params, transfer);
    case "downloadSpaceText":
    case "downloadSavedFile":
    case "downloadSpaceFile": {
      const { id, file, destination, replace, beside } = args;
      const staging = join(dirname(destination), "." + randomUUID() + ".partial");
      const handle = await open(staging, "wx", 0o600);
      try {
        if (method === "downloadSpaceText") {
          await handle.writeFile(file.text);
          await handle.close();
        } else if (method === "downloadSavedFile") {
          // Only the versions that the home stores as files come in parts. The others are small and come whole.
          const version = { id: file.id, versionId: file.versionId };
          const whole = await app.call(id, "previewSaved", version).catch(error => { if (error.status !== 413) throw error; });
          if (whole) await handle.writeFile(Buffer.from(whole.base64, "base64"));
          else await pipeline(savedParts(offset => app.call(id, "savedChunk", { ...version, offset })), handle.createWriteStream());
        } else {
          const stream = downloadStream((method, params) => app.call(id, method, params), file);
          await pipeline(stream, handle.createWriteStream());
        }
        if (replace) await rename(staging, destination);
        else for (let number = 1; ; number++) {
          // One of several files keeps those that are already in the folder.
          try { await link(staging, number === 1 ? destination : numbered(destination, number)); break; } catch (error) {
            if (!beside || error.code !== "EEXIST" || number > 99) throw error;
          }
        }
      } finally {
        await handle.close();
        await rm(staging, { force: true });
      }
      return;
    }
    case "update": return app.update(args);
    case "file": return app.file(args);
    default: throw new Error();
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.reply) {
    const pending = waiting.get(frame.reply);
    waiting.delete(frame.reply);
    if (frame.error) pending?.reject(new Error("Native action unavailable."));
    else pending?.resolve(frame.value);
    return;
  }
  const { id, method, args } = frame;
  // Keep the JSON header and its encoded image together through pipe backpressure.
  let body;
  const transfer = method === "call" && args?.method === "threadMediaRead" && args.binaryMedia
    ? { write(bytes) { body = bytes; } } : undefined;
  updateRoutes.command(method, args ?? {}, () => command(method, args, transfer)).then(value => {
    write({ id, value, mediaSize: body?.length }, body);
  }, error => {
    if (method === "call" && args?.method === "threadMediaOpen" && error.status === 410)
      return write({ id, error: "This tab has expired.", status: 410 });
    const safe = [400, 401, 403, 404, 409, 413, 426, 429, 502, 503].includes(error.status);
    const message = error.name === "AbortError" ? "Stopped." :
      safe ? error.message : "The request could not be completed. Check your connection and try again.";
    write({ id, error: message, status: safe ? error.status : 502 });
  });
});
input.on("close", async () => {
  closing = true;
  queued.clear();
  const closingPanels = [...panels.values()];
  for (const entry of closingPanels) entry.stop.abort();
  listener.close();
  const detached = updateRoutes([]);
  app.dispose();
  for (const entry of waiting.values()) entry.reject(new Error("Browser closed."));
  waiting.clear();
  await Promise.allSettled([detached, ...pool.hosts.values().map(host => host.close()), ...closingPanels.map(p => p.closed)]);
  process.exit(0);
});
emit("listening", { origin: listener.origin });

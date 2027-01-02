// SPDX-License-Identifier: MPL-2.0

import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { locale, t } from "./NostrekaLanguage.sys.mjs";

const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
async function hasFile(path, executable = false) {
  try {
    const info = await IOUtils.stat(path);
    return info.type === "regular" && (!executable || !!(info.permissions & 0o111));
  } catch {
    return false;
  }
}

const clientPath = env.get("NOSTREKA_CLIENT") ||
  PathUtils.join(Services.dirsvc.get("GreD", Ci.nsIFile).path, "nostreka-client");
let runtime;
const data = env.get("XDG_DATA_HOME").startsWith("/")
  ? env.get("XDG_DATA_HOME")
  : PathUtils.join(Services.dirsvc.get("Home", Ci.nsIFile).path, ".local", "share");
const home = env.get("NOSTREKA_HOME") || PathUtils.join(data, "nostreka", "host");
const config = env.get("NOSTREKA_CONFIG") || Services.prefs.getStringPref("nostreka.hostConfig", "");
const root = env.get("NOSTREKA_SESZAT")
  ? PathUtils.parent(env.get("NOSTREKA_SESZAT"))
  : PathUtils.join(data, "nostreka", "ai");
const binary = env.get("NOSTREKA_SESZAT") || PathUtils.join(root, "seszat");
const helper = env.get("NOSTREKA_SESSION") || PathUtils.join(root, "nostreka-ai");
// A launch override always wins. The current broker never changes modes.
const switchPref = "nostreka.useConnectHosts";
export const canSwitch = !!config && !env.get("NOSTREKA_CONFIG");
export const usingConnect = canSwitch && Services.prefs.getBoolPref(switchPref, false);
export const managed = !!config && !usingConnect;
export function chooseAfterRestart(useConnect) {
  if (!canSwitch) throw new Error("Hosts are configured externally.");
  if (useConnect) Services.prefs.setBoolPref(switchPref, true);
  else Services.prefs.clearUserPref(switchPref);
}
export function switching() {
  return canSwitch && Services.prefs.getBoolPref(switchPref, false) !== usingConnect;
}
const useDefaultProject = !env.get("NOSTREKA_PROJECT");
const project = useDefaultProject
  ? PathUtils.join(data, "nostreka", "Conversations")
  : env.get("NOSTREKA_PROJECT");

// Every window uses the same shell subscription for a given environment.
// A remote host is a separate HTTPS authority. Only the local helper sees
// the desktop readiness secret.
const localPref = "nostreka.localHost";
export let canInstallLocalHost = false;
export let localAvailable = false;
export let localUpgradeRequired = false;
export let localUpdateState = "";
export async function refreshLocalHost() {
  localUpgradeRequired = !managed && await hasFile(PathUtils.join(root, "local-session.py"));
  localAvailable = !managed && !localUpgradeRequired && (await Promise.all([
    hasFile(binary, true), hasFile(helper, true), hasFile(PathUtils.join(root, "node"), true),
    hasFile(PathUtils.join(root, "nostreka-ai"), true),
  ])).every(Boolean);
  return localAvailable;
}

function documents() {
  return { files: [], byFile: new Map(), byVersion: new Map() };
}

function indexFile(owner, file) {
  owner.byFile.set(JSON.stringify([file.threadId, file.fileId]), file);
  for (const id of file.versions) {
    if (!owner.byVersion.has(id)) owner.byVersion.set(id, file);
  }
}

const thisComputer = t("This computer", "Ten komputer");
export const host = {
  enabled: false,
  ready: false,
  name: thisComputer,
  ownName: thisComputer,
  threads: new Map(),
  projects: new Map(),
  origin: "",
  environmentId: "",
  ...documents(),
  home,
  project,
  filesPath: home && PathUtils.join(home, "files"),
};

const remotes = new Map();
// A sleeping host may have a verified Fleet grant but no registered SDK yet.
export let hostRoutes;
export let viewOrigin = "";
export let catalog;
export let catalogPending = false;
// The home did not answer while its first catalog was awaited.
export let homeOffline = false;
const credentials = new WeakMap();
export let selectedHome;
let verified;
let reserved = [];
const pinned = id => verified?.hosts.some(h => h.environmentId === id);
const registry = PathUtils.join(PathUtils.profileDir, "nostreka-hosts.json");
const defaultKey = "nostreka.defaultHost";
const required = ["orchestration:read", "orchestration:operate"];
export const catalogTopic = "nostreka-catalog-changed";
export const hostsTopic = "nostreka-hosts-changed";
let callbacks;
let stopped = false;
let loaded;
let desktopName = "";
const computerIdPref = "nostreka.computerId";
const READY_UPDATE_STATES = new Set(["pending", "pending-service", "pending-elevate", "applied", "applied-service"]);

function computerId() {
  let id = Services.prefs.getStringPref(computerIdPref, "").trim();
  if (!id) {
    id = Services.uuid.generateUUID().toString().slice(1, -1);
    Services.prefs.setStringPref(computerIdPref, id);
  }
  return id;
}

function defaultDesktopName() {
  const hostName = Services.dns.myHostName.split(".")[0].slice(0, 60);
  if (hostName && hostName !== "localhost") return hostName;
  return Services.appinfo.OS === "Darwin" ? "Mac" : "Linux";
}

async function pendingUpdate() {
  try {
    const um = Cc["@mozilla.org/updates/update-manager;1"]?.getService(Ci.nsIUpdateManager);
    const ready = await um?.getReadyUpdate();
    if (!ready || !READY_UPDATE_STATES.has(ready.state)) return null;
    let through = null;
    try {
      const raw = ready.getProperty("changesThrough");
      if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) through = raw;
    } catch {}
    return { version: ready.appVersion || "", buildId: ready.buildID || "", ...(through && { through }) };
  } catch {
    return null;
  }
}

export async function desktopInfo() {
  return {
    computer: computerId(),
    name: desktopName || defaultDesktopName(),
    version: Services.appinfo.version || "",
    buildId: Services.appinfo.appBuildID || "",
    keepsTabs: Services.prefs.getIntPref("browser.startup.page", 1) === 3,
    pending: await pendingUpdate(),
  };
}

function syncDesktopInfo() {
  if (stopped || !viewOrigin) return Promise.resolve();
  return desktopInfo().then(info => {
    if (!stopped && viewOrigin) return broker("desktopInfo", info);
  }).catch(() => {});
}

export function setDesktopName(name) {
  const next = typeof name === "string" ? name.trim().slice(0, 80) : "";
  if (next === desktopName) return;
  desktopName = next;
  void syncDesktopInfo();
}

function notify() {
  Services.obs.notifyObservers(null, hostsTopic);
}

export function allHosts() {
  return host.enabled ? [host, ...remotes.values()] : Array.from(remotes.values());
}

export function hostFor(environmentId) {
  return environmentId && host.enabled && environmentId === host.environmentId ? host : remotes.get(environmentId);
}

export function defaultHost() {
  const id = Services.prefs.getStringPref(defaultKey, "");
  if (id) {
    const selected = hostFor(id);
    if (selected && (selected !== host || host.enabled)) return selected;
  }
  if (host.enabled) return host;
  if (remotes.size === 1) return remotes.values().next().value;
}

export function selectHost(owner, projectId) {
  if (!owner || (owner !== host && remotes.get(owner.environmentId) !== owner))
    throw new Error("Unknown host");
  if (owner !== host && projectId) {
    if (!owner.projects.has(projectId)) throw new Error("Unknown project");
    Services.prefs.setStringPref("nostreka.project." + owner.environmentId, projectId);
  }
  Services.prefs.setStringPref(defaultKey, owner === host ? "" : owner.environmentId);
  notify();
}

export function projectFor(owner) {
  const projects = Array.from(owner.projects.values()).filter((p) => !p.archivedAt);
  if (owner === host) return useDefaultProject ? undefined : projects.find((p) => p.workspaceRoot === project);
  const preferred = Services.prefs.getStringPref("nostreka.project." + owner.environmentId, "");
  if (preferred) return projects.find((p) => p.id === preferred);
  return undefined;
}

function vault() {
  return Cc["@mozilla.org/security/sdr;1"].getService(Ci.nsISecretDecoderRing);
}

// nsISecretDecoderRing.encryptString takes bytes. Escape non-ASCII JSON
// code units so project labels, names and drafts survive the round trip.
export function protectLocal(value) {
  const json = JSON.stringify(value).replace(
    /[^\x00-\x7f]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  );
  return vault().encryptString(json);
}

export function readLocal(ciphertext) {
  return JSON.parse(vault().decryptString(ciphertext));
}

// Copies for reading without a connection and messages that wait for one. The client decides what to keep and names it,
// but only this process can open it. They are large, so unlike a draft they are sealed off the main thread.
const copies = PathUtils.join(PathUtils.profileDir, "nostreka-saved");
async function savedCopy({ folder, name, value }) {
  if ([folder, name].some(part => part !== undefined && !/^[\w-]{1,64}$/.test(part))) throw new Error("Invalid copy");
  if (!folder) return Promise.all((await IOUtils.getChildren(copies, { ignoreAbsent: true })).map(async path => {
    const files = await Promise.all((await IOUtils.getChildren(path)).filter(file => !file.endsWith(".tmp")).map(async file =>
      ({ name: PathUtils.filename(file), at: (await IOUtils.stat(file)).lastModified })));
    return { folder: PathUtils.filename(path), names: files.sort((a, b) => a.at - b.at).map(file => file.name) };
  }));
  const parent = PathUtils.join(copies, folder);
  if (value === null) return IOUtils.remove(name ? PathUtils.join(parent, name) : parent, { recursive: true, ignoreAbsent: true });
  const path = PathUtils.join(parent, name);
  if (value === undefined) {
    if (!(await IOUtils.exists(path))) return null;
    return (await vault().asyncDecryptStrings([await IOUtils.readUTF8(path)]))[0] || null;
  }
  for (const directory of [copies, parent]) await IOUtils.makeDirectory(directory, { permissions: 0o700 });
  const [sealed] = await vault().asyncEncryptStrings([value]);
  await IOUtils.writeUTF8(path, sealed, { tmpPath: path + ".tmp" });
  await IOUtils.setPermissions(path, 0o600);
}

// Locking Fleet or losing access removes this file. Without it a restarted browser has no right to the other computers.
const fleetUnlock = PathUtils.join(PathUtils.profileDir, "nostreka-fleet-unlock.json");
async function restoreSaved() {
  const signedOut = callbacks.signedOut();
  if (signedOut && !managed) callbacks.endAccess([]);
  await broker("restoreSaved", { connect: await IOUtils.exists(fleetUnlock), signedOut, kept: callbacks.keptOperators() }).catch(() => {});
}

export const draftOperators = () => callbacks?.draftOperators() ?? [];

async function saveRemotes(list) {
  if (managed) throw new Error();
  const rows = list.filter(owner => !owner.routeId).map((owner) => ({
    origin: owner.origin,
    environmentId: owner.environmentId,
    name: owner.name,
    access: credentials.get(owner),
    person: owner.person,
    account: owner.account,
  }));
  await IOUtils.writeJSON(registry, { hosts: protectLocal([...reserved, ...rows]), }, { tmpPath: registry + ".tmp" });
  await IOUtils.setPermissions(registry, 0o600);
}

function httpsOrigin(value) {
  const url = new URL(value.trim());
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Enter an HTTPS origin without a path or credentials.");
  }
  return url.origin;
}

async function request(origin, path, init = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(origin + path, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error("Host returned " + response.status);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function identify(origin, expected) {
  const info = await request(origin, "/.well-known/seszat/environment");
  if (
    info.orchestrationProtocolVersion !== 2 ||
    !/^[a-z0-9_-]{1,128}$/i.test(info.environmentId ?? "") ||
    (expected && info.environmentId !== expected)
  ) {
    throw new Error("Different or incompatible host");
  }
  return info.environmentId;
}

function exactScopes(scopes) {
  return Array.isArray(scopes) && scopes.length === required.length && required.every(scope => scopes.includes(scope));
}

async function verifyRemote(owner, access) {
  const session = await request(owner.origin, "/api/auth/session", {
    headers: { Authorization: "Bearer " + access },
  });
  const granted = session.permissions ?? session.scopes;
  if (session.authenticated !== true || !required.every(scope => granted?.includes(scope)) ||
      (owner.person && (!exactScopes(session.permissions) || !exactScopes(session.scopes) ||
        session.sessionMethod !== "bearer-access-token" ||
        session.expiresAt !== owner.person.expiresAt || !(Date.parse(session.expiresAt) > Date.now())))) {
    const error = new Error("Invalid host session");
    error.status = 401;
    throw error;
  }
}

// Retire sessions issued by the previous Connect client.
export async function withdrawHost(revoke) {
  if (!/^[a-f0-9]{32}$/.test(revoke)) throw new Error("Unknown host session");
  const { environmentId } = host;
  if (!host.ready || !environmentId)
    throw new Error("Local host unavailable");
  const child = await Subprocess.call({
    command: helper,
    arguments: ["session", "--pairing", home, binary, project],
  });
  await child.stdin.write(JSON.stringify({ environmentId, revoke }));
  await child.stdin.close();
  const response = await child.stdout.readString();
  const { exitCode } = await child.wait();
  if (exitCode !== 0 || !response) throw new Error("Local host declined pairing");
}

function remote({ name, origin, environmentId, access, person, account }) {
  const owner = {
    name,
    ...documents(),
    origin: httpsOrigin(origin),
    environmentId, person, account,
    ready: false, denied: !access,
    threads: new Map(),
    projects: new Map(),
  };
  credentials.set(owner, access);
  return owner;
}

async function exchange(origin, credential) {
  const result = await request(origin, "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:seszat:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      subject_token: credential.trim(),
      scope: required.join(" "),
      client_label: "Nostreka",
    }),
  });
  if (result.token_type !== "Bearer" || !result.access_token || !exactScopes(result.scope?.split(" "))) {
    throw new Error("Unexpected host permissions");
  }
  return result.access_token;
}

export async function addHost(address, name, credential) {
  if (managed) throw new Error("Hosts are configured externally.");
  if (!(await ensureClient())) throw new Error("Host client unavailable");
  const origin = httpsOrigin(address);
  const environmentId = await identify(origin);
  const existing = remotes.get(environmentId);
  if (pinned(environmentId) || host.environmentId === environmentId || existing?.routeId || existing?.person ||
      (existing && existing.origin !== origin) || allHosts().some(owner => owner.origin === origin && owner !== existing)) {
    throw new Error("Host already in use");
  }
  const access = await exchange(origin, credential);
  const owner = remote({ name: name.trim().slice(0, 60) || new URL(origin).host, origin, environmentId, access });
  await verifyRemote(owner, access);
  if (host.environmentId === environmentId || remotes.get(environmentId) !== existing) throw new Error("Host changed");
  const others = Array.from(remotes.values()).filter((h) => h !== existing);
  await saveRemotes([...others, owner]);
  if (existing) await forget(existing);
  remotes.set(environmentId, owner);
  connect(owner);
  notify();
  return owner;
}

async function forget(owner) {
  Services.prefs.clearUserPref("nostreka.project." + owner.environmentId);
  // Forget saved choices from profiles that used Zen Spaces, too.
  Services.prefs.deleteBranch("nostreka.spaceProject." + encodeURIComponent(owner.environmentId) + ":");
  disconnected(owner, true);
  remotes.delete(owner.environmentId);
  credentials.delete(owner);
  if (processHandle) await broker("detach", { environmentId: owner.environmentId, forget: true }).catch(() => {});
}

export async function removeHost(owner) {
  if (!owner || owner.routeId || remotes.get(owner.environmentId) !== owner) throw new Error("Unknown host");
  await saveRemotes(Array.from(remotes.values()).filter((h) => h !== owner));
  if (owner === defaultHost()) Services.prefs.clearUserPref(defaultKey);
  await forget(owner);
  // Pairing the same host again also goes through forget(), and must not reopen its handled returns.
  Services.prefs.deleteBranch(returnPrefs(owner));
  notify();
}

async function loadRemotes() {
  const initial = await callbacks.initialRoutes();
  verified = initial.verified;
  selectedHome = verified?.tet?.routeId ?? initial.tetRouteId;
  // Pin the original identities before any independent host can register,
  // even when the directory is offline on this first start.
  if (usingConnect && !verified) throw new Error("Missing verified host assignments.");
  if (verified || selectedHome) await broker("routes", { ...initial, local: undefined });
  await restoreSaved();
  if (initial.local || initial.routes?.length) void connectRoutes(initial).catch(() => {});
  if (!(await IOUtils.exists(registry))) return;
  const saved = await IOUtils.readJSON(registry);
  // Drop legacy Connect invitations before any network access. Keep
  // independently paired hosts, including the ones reserved by managed mode.
  const rows = readLocal(saved.hosts);
  const manual = rows.filter(row => !row.deviceId && !row.issuedBy && !row.grant);
  if (saved.tet || manual.length !== rows.length) {
    await IOUtils.writeJSON(registry, { hosts: protectLocal(manual) }, { tmpPath: registry + ".tmp" });
    await IOUtils.setPermissions(registry, 0o600);
  }
  reserved = [];
  for (const row of manual) {
    if (pinned(row.environmentId)) {
      reserved.push(row);
      continue;
    }
    const owner = remote(row);
    remotes.set(owner.environmentId, owner);
    await connect(owner);
  }
  notify();
}

let processHandle;
let monitor;
let startingLocal = false;
let starting;
let nextId = 0;
const pending = new Map();
function output(frame) {
  if (!processHandle) throw new Error("Client offline");
  return processHandle.stdin.write(JSON.stringify(frame) + "\n");
}

export function broker(method, args = {}) {
  if (method === "call" && args.method === "threadMediaRead" && args.params?.pipelined) {
    args = { ...args, binaryMedia: true };
  }
  const id = String(++nextId);
  return new Promise((resolve, reject) => {
    if (!viewOrigin) throw new Error("Client unavailable");
    pending.set(id, { resolve, reject });
    output({ id, method, args }).catch(error => {
      pending.delete(id);
      reject(error);
    });
  });
}

export async function localOperator() {
  if (managed || !localAvailable || !(await ensureClient())) return;
  return broker("localOperator", { root });
}

export async function localOperators() {
  if (managed || !localAvailable || !(await ensureClient())) return;
  return broker("localOperators", { root, personalHome: home });
}

export async function localMove() {
  if (managed || !localAvailable || !(await ensureClient())) return [];
  return broker("localMove", { root, personalHome: home });
}

export async function agreeLocalMove(move) {
  if (managed || !localAvailable || !(await ensureClient())) {
    throw Object.assign(new Error("Update Nostreka on this computer first."), { status: 426 });
  }
  return broker("agreeLocalMove", { ...move, root, personalHome: home });
}

export async function completeLocalMove() {
  if (managed || !localAvailable || !(await ensureClient())) {
    throw Object.assign(new Error("Couldn’t reach Nostreka AI on this computer."), { status: 503 });
  }
  return broker("completeLocalMove", { root, personalHome: home });
}

export async function moveLocalHosts(code) {
  if (managed || !localAvailable || !(await ensureClient())) {
    throw Object.assign(new Error("Update Nostreka on this computer first."), { status: 426 });
  }
  return broker("moveLocalHosts", { code, root, personalHome: home });
}

// An assigned host, including one still connecting, owns its environment.
// Wait for the encrypted registry before offering a network route to it.
export async function connectRoutes(args) {
  if (managed || !loaded) return;
  if (usingConnect && !args.verified && args.routes.length) throw new Error("Verify the host assignments.");
  await loaded;
  verified = args.verified ?? verified;
  selectedHome = verified?.tet?.routeId ?? args.tetRouteId;
  // An offline unlock knows nothing about the other computers' grants.
  if (args.directory || (hostRoutes && !args.local)) {
    const routes = new Set(args.routes.filter(r => r.service === "host" && r.side === "device" &&
      r.fleetUnlocked && r.expires === undefined).map(r => r.id));
    if (!hostRoutes || routes.size !== hostRoutes.size || [...routes].some(id => !hostRoutes.has(id))) {
      hostRoutes = routes;
      // A restarted broker cannot report removal of its predecessor’s hosts.
      for (const owner of remotes.values()) {
        if (owner.routeId && !args.routes.some(route => route.id === owner.routeId)) {
          disconnected(owner, true, false);
          remotes.delete(owner.environmentId);
        }
      }
      catalogChanged();
    }
  }
  const languages = Services.locale.acceptLanguages.split(",").map(s => s.trim()).filter(Boolean);
  // Locking Fleet empties the list too. Only a directory or a sign-out says that access is gone.
  const signedOut = callbacks.signedOut();
  if (signedOut || args.directory) callbacks.endAccess(args.routes);
  const payload = { ...args, languages, signedOut, kept: callbacks.keptOperators() };
  return broker("routes", args.local && localAvailable ? { ...payload, root, personalHome: host.enabled ? home : undefined } : payload);
}

async function native(frame) {
  if (frame.action === "saved") return savedCopy(frame);
  if (frame.action === "browserStarted") return callbacks.browserStarted(frame);
  if (frame.action === "browserRequest") {
    try {
      return { ok: true, result: await callbacks.browserRequest(frame.browserRequest, frame) };
    } catch (error) {
      return { ok: false, error: {
        _tag: error.tag || "PreviewAutomationExecutionError",
        // Another error can quote the page, so it stays here.
        message: error.tag ? error.message : "This action is unavailable in Nostreka.",
        ...(error.detail && { detail: error.detail }),
      } };
    }
  }
  return callbacks.native(frame);
}

// Only silence presentation, long enough for a host to restart. Drop readiness, browser access and grants
// immediately. client/view/app.js holds the open view for the same time.
function deferOffline(target) {
  target.offlineTimer = setTimeout(() => {
    delete target.offlineTimer;
    callbacks.refreshAvailability();
    notify();
  }, 45_000);
}

function cancelOffline(target) {
  if (target?.offlineTimer === undefined) return;
  clearTimeout(target.offlineTimer);
  delete target.offlineTimer;
}

// Without access nothing stays on the screen. Only `lost` access also ends the drafts, unlike a locked Fleet.
function disconnected(owner, denied = false, lost = denied) {
  if (!owner) return;
  if (denied) cancelOffline(owner);
  else if (owner.ready && owner.routeId) deferOffline(owner);
  owner.ready = false;
  delete owner.browserRouteId;
  delete owner.staleBrowserRoute;
  delete owner.threadMenu;
  delete owner.signIn;
  owner.denied ||= denied;
  if (denied) {
    owner.threads.clear();
    owner.returnedThreads?.clear();
    owner.projects.clear();
    Object.assign(owner, documents());
  }
  callbacks.disconnected(owner, lost);
  notify();
}

function catalogChanged(previous) {
  callbacks.catalog(previous);
  Services.obs.notifyObservers(null, catalogTopic);
}

const providerPanels = new Map();

export function providerPanel(routeId, onState, onClose) {
  const panel = Services.uuid.generateUUID().toString();
  providerPanels.set(panel, { routeId, onState, onClose });
  const ready = broker("openProviders", { panel, routeId });
  return {
    async request(method, input) {
      await ready;
      if (!providerPanels.has(panel)) throw new Error("Provider panel closed.");
      return broker("providerRequest", { panel, method, input });
    },
    close() {
      if (providerPanels.delete(panel)) broker("closeProviders", { panel }).catch(() => {});
    },
  };
}

export async function usageSummary(routeId, input, signal) {
  // A second channel to the same host would interrupt a sign-in in another tab.
  if (Array.from(providerPanels.values()).some(p => p.routeId === routeId)) throw new Error("Management busy.");
  signal.throwIfAborted();
  const panel = providerPanel(routeId, () => {}, () => {});
  signal.addEventListener("abort", panel.close, { once: true });
  try {
    return await panel.request("server.getUsageSummary", input);
  } finally {
    signal.removeEventListener("abort", panel.close);
    panel.close();
  }
}

// For work outside Settings. A second panel on a route would interrupt provider sign-in in another tab.
export function sharedPanel(routeId, onClose) {
  if (routeId && Array.from(providerPanels.values()).some(p => p.routeId === routeId)) throw new Error("Management unavailable.");
  return providerPanel(routeId, () => {}, onClose);
}

async function manageHost(routeId, work) {
  if (!routeId) throw new Error("Management unavailable.");
  const panel = sharedPanel(routeId, () => {});
  try {
    return await work(panel);
  } finally {
    panel.close();
  }
}

export function hostUpdate(routeId, operation) {
  return manageHost(routeId, panel => panel.request("hostUpdate." + operation, {}));
}

// The route serves one channel at a time, so one channel reads both. `addons` is empty for a host
// that does not offer them and undefined when this read failed.
export function hostStatus(routeId) {
  return manageHost(routeId, async panel => ({
    update: await panel.request("hostUpdate.status", {}),
    addons: await panel.request("addons.list", {}).catch(async () =>
      (await panel.request("capabilities", {})).methods.includes("addons.list") ? undefined : []).catch(() => undefined),
  }));
}

export function switchAddon(routeId, name, enabled) {
  return manageHost(routeId, panel => panel.request("addons.set", { name, enabled }));
}

const returnPrefs = ({ account, environmentId }) =>
  "nostreka.handledReturn." + encodeURIComponent(JSON.stringify([account, environmentId])) + ":";

// A return can outlive the run and arrive before Tet knows the thread's Space.
// An older host sends no return ID, so there only a change seen live counts.
function trackReturn(owner, thread) {
  const returned = owner.returnedThreads ??= new Map();
  const id = thread.backgroundReturnId;
  if (thread.scheduledInBackground || thread.settledAt || thread.archivedAt) {
    returned.delete(thread.id);
  } else if (id) {
    const handled = Services.prefs.getStringPref(returnPrefs(owner) + encodeURIComponent(thread.id), "");
    if (handled === id) returned.delete(thread.id);
    else returned.set(thread.id, id);
  } else if (thread.scheduledInBackground === false && owner.threads.get(thread.id)?.scheduledInBackground) {
    returned.set(thread.id, undefined);
  } else if (returned.get(thread.id)) {
    returned.delete(thread.id);
  }
}

// The thread has a tab. Closing that tab must not bring the same return back, even after a restart.
export function finishReturn(owner, threadId) {
  const id = owner?.returnedThreads?.get(threadId);
  if (id) Services.prefs.setStringPref(returnPrefs(owner) + encodeURIComponent(threadId), id);
  owner?.returnedThreads?.delete(threadId);
}

function replaceThreads(owner, rows) {
  const threads = new Map();
  for (const thread of rows) {
    trackReturn(owner, thread);
    threads.set(thread.id, thread);
  }
  for (const id of owner.returnedThreads?.keys() ?? []) if (!threads.has(id)) owner.returnedThreads.delete(id);
  owner.threads = threads;
}

function receive(frame) {
  if (frame.request && frame.action) {
    const current = processHandle;
    const respond = reply => current === processHandle && output({ reply: frame.request, ...reply });
    native(frame).then(value => respond({ value }), () => respond({ error: true })).catch(() => {});
    return;
  }
  if (!frame.event) {
    const waiter = pending.get(frame.id);
    pending.delete(frame.id);
    if (frame.error) waiter?.reject(Object.assign(new Error(frame.error), { userSafe: true, status: frame.status }));
    else waiter?.resolve(frame.value);
    return;
  }
  const { event, environmentId, routeId } = frame;
  if (event === "providerAuth") {
    const listener = providerPanels.get(frame.panel);
    if (frame.closed) {
      providerPanels.delete(frame.panel);
      listener?.onClose();
    } else listener?.onState(frame.state);
    return;
  }
  if (event === "directory") return callbacks.directory(frame.lost);
  if (event === "directState") return callbacks.directState?.(frame);
  let owner = hostFor(environmentId);
  if (routeId && (managed || (owner && owner.routeId !== routeId))) return;
  if (!routeId && owner?.routeId && (event === "removed" || event === "disconnected")) return;
  switch (event) {
    case "registered":
      if ((managed || routeId) && (!owner || owner.account !== frame.account)) {
        if (owner) disconnected(owner, true);
        owner = { name: frame.name, environmentId, origin: frame.url, account: frame.account, routeId,
          ...documents(), ready: false, projects: new Map(), threads: new Map() };
        remotes.set(environmentId, owner);
      }
      if (owner) callbacks.registered("host", { ...frame, direct: !managed && !routeId });
      if (owner) {
        owner.loopback = !!frame.loopback;
        owner.name = frame.name;
        owner.ownName = frame.ownName;
      }
      notify();
      break;
    case "renamed":
      if (!owner) return;
      owner.name = frame.name;
      callbacks.refreshAvailability();
      notify();
      break;
    case "localBrowser":
      if (owner === host) {
        // A group held for private sign-in no longer has a channel to report its stop.
        if (host.browserRouteId !== frame.browserRouteId || frame.stale) callbacks.browserStopped({ environmentId });
        host.browserRouteId = frame.browserRouteId;
        host.staleBrowserRoute = frame.stale;
        if (!frame.stale && host.ready) callbacks.browserConnected?.(host);
        notify();
      }
      break;
    case "threadMenu":
      if (owner) owner.threadMenu = frame.options;
      break;
    case "providerSignIn":
      if (owner) owner.signIn = frame.providers;
      break;
    // The last known list, before its computer answers. It stays as quiet as after a brief drop.
    case "saved":
      if (!owner || owner.ready) return;
      owner.projects = new Map(frame.projects.map(row => [row.id, row]));
      replaceThreads(owner, frame.threads);
      cancelOffline(owner);
      deferOffline(owner);
      callbacks.refreshAvailability();
      notify();
      break;
    case "snapshot":
      if (!owner) return;
      owner.projects = new Map(frame.projects.map(row => [row.id, row]));
      replaceThreads(owner, frame.threads);
      cancelOffline(owner);
      owner.ready = true;
      owner.standingBrowserTabs = frame.standingBrowserTabs === true;
      owner.denied = false;
      callbacks.connected(owner);
      notify();
      break;
    case "delta": {
      if (!owner?.ready) return;
      const projects = owner.projects.values();
      const projectsChanged = frame.projects.length !== owner.projects.size || frame.projects.some(project => {
        const previous = projects.next().value;
        return previous.id !== project.id || previous.title !== project.title || previous.workspaceRoot !== project.workspaceRoot ||
          previous.archivedAt !== project.archivedAt;
      });
      if (projectsChanged) owner.projects = new Map(frame.projects.map(row => [row.id, row]));
      if (frame.removed.length) {
        const removed = new Set(frame.removed);
        for (const id of removed) {
          owner.threads.delete(id);
          owner.returnedThreads?.delete(id);
        }
        owner.files = owner.files.filter(file => !removed.has(file.threadId));
        owner.byFile.clear();
        owner.byVersion.clear();
        for (const file of owner.files) indexFile(owner, file);
      }
      const changed = new Map();
      for (const thread of frame.threads) {
        const previous = owner.threads.get(thread.id);
        trackReturn(owner, thread);
        owner.threads.set(thread.id, thread);
        if (JSON.stringify(previous) !== JSON.stringify(thread)) changed.set(thread.id, thread);
      }
      if (changed.size || frame.removed.length || projectsChanged) callbacks.changed(owner, changed);
      notify();
      break;
    }
    case "documents": {
      if (!owner?.ready) return;
      for (const file of frame.files) {
        if (file.threadId !== frame.threadId) continue;
        const versions = new Set(file.versions);
        const refs = frame.refs.filter(ref => versions.has(ref.fileId));
        let row = owner.byFile.get(JSON.stringify([file.threadId, file.fileId]));
        if (row) {
          row.title = file.title;
          row.versions = [...new Set([...file.versions, ...row.versions])];
          row.refs = [...refs, ...row.refs.filter(ref => !versions.has(ref.fileId))];
        } else {
          row = { ...file, refs };
          owner.files.push(row);
        }
        indexFile(owner, row);
      }
      callbacks.files(owner);
      break;
    }
    case "disconnected":
      if (frame.denied && owner?.person && credentials.delete(owner)) {
        // Keep the binding so a pairing cannot replace a rejected person.
        saveRemotes([...remotes.values()]).catch(() => console.warn("Nostreka: could not clear host access"));
      }
      disconnected(owner, frame.denied, frame.lost);
      break;
    case "removed":
      hostRoutes?.delete(routeId);
      disconnected(owner, true, managed || !routeId);
      if (managed || routeId) remotes.delete(environmentId);
      notify();
      break;
    case "catalogPending":
      catalogPending = true;
      homeOffline = false;
      catalogChanged();
      break;
    case "catalog": {
      catalogPending = homeOffline = false;
      const previous = catalog;
      cancelOffline(previous);
      catalog = frame.catalog;
      if (catalog) callbacks.registered("tet", { ...catalog, environmentId: catalog.homeEnvironmentId });
      else callbacks.homeRemoved(previous, frame.lost);
      catalogChanged(previous);
      break;
    }
    case "homeOffline":
      homeOffline = true;
      if (catalog?.available) deferOffline(catalog);
      if (catalog) catalog.available = false;
      catalogChanged();
      break;
    case "browserConnected": if (owner?.ready) callbacks.browserConnected?.(owner); break;
    case "browserStopped": callbacks.browserStopped(frame); break;
    default: callbacks.event(frame);
  }
}

// The installer keeps a release it already has, so a damaged one has to make room for a fresh copy.
async function setDamagedAside() {
  const link = await IOUtils.exists(root) && new FileUtils.File(root);
  if (!link || !link.isSymlink() || await hasFile(PathUtils.join(data, "nostreka", "hosting.json"))) return;
  const path = link.target;
  if (PathUtils.parent(path) !== PathUtils.parent(root)) return;
  await IOUtils.remove(path + "-damaged", { recursive: true, ignoreAbsent: true });
  await IOUtils.move(path, path + "-damaged");
  return path;
}

let installingLocal;
export async function installLocalHost(again = false) {
  if (!canInstallLocalHost) return false;
  const complete = await refreshLocalHost();
  if (complete && !again) {
    enableLocalHost();
    return true;
  }
  if (installingLocal) return installingLocal;
  installingLocal = (async () => {
    clearTimeout(retryLocal);
    retryLocal = null;
    const damaged = await setDamagedAside();
    try {
      await runInstaller();
    } catch (e) {
      if (damaged && !(await IOUtils.exists(damaged))) await IOUtils.move(damaged + "-damaged", damaged);
      throw e;
    }
    if (damaged) IOUtils.remove(damaged + "-damaged", { recursive: true }).catch(() => {});
  })().finally(() => {
    installingLocal = null;
  }).then(() => {
    if (host.enabled) retryLocalHost();
    else enableLocalHost();
    scheduleLocalUpdate();
    return true;
  });
  return installingLocal;
}

async function runInstaller() {
  const installer = await Subprocess.call({
    command: PathUtils.join(runtime, "nostreka-install"),
    arguments: [],
  });
  while (await installer.stdout.readString()) {}
  const { exitCode } = await installer.wait();
  if (exitCode === 3) {
    throw Object.assign(new Error("Nostreka AI needs the system library libatomic.so.1."), { needsLibatomic: true });
  }
  if (exitCode !== 0 || !(await refreshLocalHost())) {
    throw new Error("Couldn’t download or install Nostreka AI. Check your connection and try again.");
  }
}

const updateIntervalMs = 6 * 60 * 60 * 1000;
let updateTimer;
let updatingLocal = false;

function scheduleLocalUpdate(delay = updateIntervalMs) {
  if (stopped || !canInstallLocalHost || localUpgradeRequired) return;
  clearTimeout(updateTimer);
  updateTimer = setTimeout(() => {
    updateTimer = null;
    checkLocalHostUpdate().finally(() => {
      if (!stopped && localAvailable && canInstallLocalHost && !localUpgradeRequired) {
        scheduleLocalUpdate(updateIntervalMs);
      }
    });
  }, delay);
}

export async function checkLocalHostUpdate() {
  if (stopped || updatingLocal || installingLocal || !canInstallLocalHost || localUpgradeRequired) return false;
  if (!(await refreshLocalHost())) return false;
  // A service registered by setup checks for releases and updates itself.
  if (await hasFile(PathUtils.join(data, "nostreka", "hosting.json"))) return false;
  updatingLocal = true;
  try {
    const proc = await Subprocess.call({
      command: PathUtils.join(runtime, "nostreka-install"),
      arguments: ["--update"],
    });
    let out = "";
    for (let chunk; (chunk = await proc.stdout.readString()); ) out += chunk;
    const { exitCode } = await proc.wait();
    const state = out.trim();
    if (exitCode === 0 && (state === "updated" || state === "staged")) {
      localUpdateState = state;
      notify();
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    updatingLocal = false;
  }
}

export function enableLocalHost() {
  if (!localAvailable || host.enabled) return;
  Services.prefs.setBoolPref(localPref, true);
  host.enabled = true;
  host.denied = false;
  host.setup = host.problem = null;
  ensureClient();
  notify();
  if (viewOrigin && loaded) loaded.then(() => connect(host)).catch(() => {});
}

export async function disableLocalHost() {
  Services.prefs.setBoolPref(localPref, false);
  clearTimeout(retryLocal);
  retryLocal = null;
  const wasEnabled = host.enabled;
  const activeMonitor = monitor;
  monitor = null;
  const envId = host.environmentId;
  host.enabled = false;
  host.setup = host.problem = null;
  host.ready = false;
  host.denied = false;
  delete host.threadMenu;
  delete host.signIn;
  host.threads.clear();
  host.returnedThreads?.clear();
  host.projects.clear();
  Object.assign(host, documents());
  const currentDefault = Services.prefs.getStringPref(defaultKey, "");
  if (!currentDefault || (envId && currentDefault === envId)) {
    const remoteList = Array.from(remotes.values());
    const fallback = remoteList.find(owner => owner.ready) ?? remoteList[0];
    if (fallback && remoteList.length > 1) {
      Services.prefs.setStringPref(defaultKey, fallback.environmentId);
    } else {
      Services.prefs.clearUserPref(defaultKey);
    }
  }
  if (wasEnabled) callbacks?.disconnected(host);
  notify();
  activeMonitor?.stdin.close().catch(() => {});
  if (processHandle && envId) {
    await broker("detach", { environmentId: envId }).catch(() => {});
  }
}

async function start(ready) {
  const client = processHandle = await Subprocess.call({
    command: PathUtils.join(runtime, "node"),
    arguments: [PathUtils.join(runtime, "client", "main.mjs"), locale,
      PathUtils.join(PathUtils.profileDir, "nostreka-traffic.json")],
  });
  async function read() {
    const size = await client.stdout.readUint32();
    if (!size || size > 100 * 1024 * 1024) throw new Error("Invalid client response");
    const frame = await client.stdout.readJSON(size);
    if (frame.mediaSize !== undefined) {
      const message = frame.value?.message;
      if (message?.type !== "frame" || !Number.isSafeInteger(frame.mediaSize) || frame.mediaSize <= 0 ||
          frame.mediaSize > 576 * 1024 || frame.mediaSize !== message.size) throw new Error("Invalid media response");
      message.bytes = await client.stdout.read(frame.mediaSize);
    }
    return frame;
  }
  try {
    const hello = await read();
    if (hello.event !== "listening" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(hello.origin)) {
      throw new Error("Unexpected conversation client");
    }
    viewOrigin = hello.origin;
    // The servers this profile left decide which waiting messages stay.
    loaded = (managed ? callbacks.initialRoutes().then(restoreSaved).then(() => broker("configure", { path: config })) : loadRemotes())
      .then(() => syncDesktopInfo());
    loaded.then(() => {
      if (client !== processHandle) return;
      // Bind saved drafts to the encrypted registry even when the SDK is offline.
      clientConnectedAt = Date.now();
      host.problem = null;
      ready.resolve(true);
      callbacks.listening();
      if (host.enabled) connect(host);
    }).catch(() => {
      ready.resolve(false);
      console.warn("Nostreka: could not load conversation hosts");
    });
    while (!stopped) {
      const frame = await read();
      try { receive(frame); } catch { console.warn("Nostreka: could not update a view"); }
    }
  } finally {
    viewOrigin = "";
    loaded = null;
    processHandle = null;
    client.stdin.close().catch(() => {});
    monitor?.stdin.close().catch(() => {});
    for (const request of pending.values()) request.reject(new Error("Client disconnected"));
    pending.clear();
    for (const listener of providerPanels.values()) listener.onClose();
    providerPanels.clear();
    for (const owner of allHosts()) disconnected(owner);
    callbacks.browserStopped();
  }
}

let initialized;
let clientConnectedAt;
let clientDelay = 3000;
let localDelay = 3000;
let retryClient;
let retryLocal;

function launch() {
  if (stopped || !runtime || retryClient) return false;
  if (starting) return starting;
  const ready = Promise.withResolvers();
  starting = ready.promise;
  clientConnectedAt = null;
  start(ready).catch(() => {
    if (stopped) return;
    console.warn("Nostreka: conversation client disconnected");
    if (host.enabled && !clientConnectedAt) {
      host.problem = { kind: "client" };
      notify();
    }
  }).finally(() => {
    ready.resolve(false);
    starting = null;
    if (stopped) return;
    if (clientConnectedAt && Date.now() - clientConnectedAt > 30000) clientDelay = 3000;
    retryClient = setTimeout(() => {
      retryClient = null;
      launch();
    }, clientDelay);
    clientDelay = Math.min(clientDelay * 2, 60000);
  });
  return starting;
}

export async function ensureClient() {
  await initialized;
  if (retryClient) {
    clearTimeout(retryClient);
    retryClient = null;
  }
  return launch();
}

async function initialize() {
  const [available, client, installer, pubKey, releaseHelper, service, localData, saved, device] = await Promise.all([
    refreshLocalHost(),
    hasFile(PathUtils.join(clientPath, "node"), true),
    hasFile(PathUtils.join(clientPath, "nostreka-install"), true),
    hasFile(PathUtils.join(clientPath, "nostreka-ai.pub.pem")),
    hasFile(PathUtils.join(clientPath, "ai-release.mjs")),
    hasFile(PathUtils.join(home, "service.json")),
    hasFile(PathUtils.join(home, "userdata", "environment-id")),
    hasFile(registry),
    hasFile(PathUtils.join(PathUtils.profileDir, "nostreka-connect-device.json")),
  ]);
  if (stopped) return;
  if (client) runtime = clientPath;
  canInstallLocalHost = !managed && client && installer && pubKey && releaseHelper && !env.get("NOSTREKA_SESZAT");
  const localPrefSet = Services.prefs.prefHasUserValue(localPref);
  host.enabled = available && (!useDefaultProject || (localPrefSet
    ? Services.prefs.getBoolPref(localPref, false)
    : (!usingConnect && (service || localData))));
  notify();
  if (managed || host.enabled || service || localData || saved || device) launch();
  if (available && canInstallLocalHost && !localUpgradeRequired) scheduleLocalUpdate(15000);
}

export function startHost(listeners) {
  if (callbacks) return initialized;
  callbacks = listeners;
  const onDesktopChange = () => { void syncDesktopInfo(); };
  for (const topic of ["update-downloaded", "update-staged", "update-swap"]) {
    Services.obs.addObserver(onDesktopChange, topic);
  }
  Services.prefs.addObserver("browser.startup.page", onDesktopChange);
  Services.obs.addObserver(() => {
    stopped = true;
    for (const topic of ["update-downloaded", "update-staged", "update-swap"]) {
      try { Services.obs.removeObserver(onDesktopChange, topic); } catch {}
    }
    try { Services.prefs.removeObserver("browser.startup.page", onDesktopChange); } catch {}
    clearTimeout(retryClient);
    clearTimeout(retryLocal);
    clearTimeout(updateTimer);
    monitor?.stdin.close().catch(() => {});
    processHandle?.stdin.close().catch(() => {});
  }, "quit-application-granted");
  return initialized = initialize();
}

// The program that took local AI's port, if any. Our own engine answers with this home's identity.
async function takenPort() {
  const { port } = await IOUtils.readJSON(PathUtils.join(home, "service.json")).catch(() => ({}));
  if (!port) return;
  const socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
  try {
    socket.init(port, true, -1);
    socket.close();
    return;
  } catch {}
  const id = await IOUtils.readUTF8(PathUtils.join(home, "userdata", "environment-id")).catch(() => "");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 3000);
  const answer = await fetch(`http://127.0.0.1:${port}/.well-known/seszat/environment`, { signal: abort.signal })
    .then(response => response.json()).catch(() => null);
  clearTimeout(timer);
  if (!id || answer?.environmentId !== id.trim()) return port;
}

// The helper explains only some failures, so look for the usual reasons on this computer first.
async function findProblem(reason) {
  if (!(await refreshLocalHost())) return { kind: "missing" };
  const port = await takenPort();
  if (port) return { kind: "port", detail: String(port) };
  if (reason.includes("Unsafe local service directory")) return { kind: "shared", detail: home };
  const folder = [home, project, PathUtils.parent(home)].map(path => new FileUtils.File(path)).find(dir => dir.exists());
  if (folder && !folder.isWritable()) return { kind: "folder", detail: folder.path };
  if (folder && folder.diskSpaceAvailable < 100 * 1024 * 1024) return { kind: "disk" };
  if (reason.includes("No running local service")) return { kind: "service" };
  if (reason.includes("Local service failed to start")) return { kind: "stopped" };
  if (reason.includes("Local service startup stalled")) return { kind: "slow" };
  return { kind: "unknown", detail: reason.includes("Nostreka local service unavailable") ? "" : reason.trim() };
}

/** Starts local AI now instead of waiting for the next automatic attempt. */
export function retryLocalHost() {
  if (!host.enabled || host.ready || installingLocal) return;
  clearTimeout(retryLocal);
  retryLocal = null;
  localDelay = 3000;
  host.problem = null;
  notify();
  if (viewOrigin) return connect(host);
  return ensureClient();
}

export async function connect(owner) {
  if (stopped || !owner || !viewOrigin) return;
  if (managed) return;
  if (owner !== host) {
    if (remotes.get(owner.environmentId) !== owner) return;
    const token = credentials.get(owner);
    if (!token) return;
    return broker("register", { host: { environmentId: owner.environmentId, name: owner.name,
      url: owner.origin, auth: { type: "bearer", token }, person: owner.person, personal: !owner.person } });
  }
  if (startingLocal || retryLocal || installingLocal || !host.enabled) return;
  let connectedAt, reason = "";
  startingLocal = true;
  const process = processHandle;
  try {
    host.setup = null;
    if (stopped || !host.enabled) return;
    if (useDefaultProject) await IOUtils.makeDirectory(project, { permissions: 0o700 });
    monitor = await Subprocess.call({
      command: helper, arguments: ["session", ...(selectedHome ? ["--host-only"] : []), home, binary, project],
      stderr: "pipe",
    });
    const { stderr } = monitor;
    const explained = (async () => {
      for (let text; (text = await stderr.readString()); ) reason = (reason + text).slice(-2000);
    })().catch(() => {});
    const length = await monitor.stdout.readUint32().catch(async e => {
      // A helper that gave up says why just before it exits.
      await Promise.race([explained, new Promise(resolve => setTimeout(resolve, 1000))]);
      throw e;
    });
    if (!length || length > 65536) throw new Error("Unexpected host");
    const { access, origin, environmentId, browserProof, tet, standaloneLibrary } = await monitor.stdout.readJSON(length);
    if (!access || !environmentId || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Invalid local session");
    if (stopped || !host.enabled) return;
    if (pinned(environmentId) || remotes.has(environmentId)) {
      host.setup = "This computer is already connected remotely.";
      return;
    }
    host.origin = origin;
    host.environmentId = environmentId;
    await broker("register", {
      host: { environmentId, url: origin, name: host.ownName, auth: { type: "bearer", token: access }, browserProof, personal: true }, tet, standaloneLibrary, home, root,
    });
    connectedAt = Date.now();
    host.problem = null;
    await monitor.stdout.readString();
  } catch {
    if (!stopped && host.enabled) {
      console.warn("Nostreka: local service unavailable", reason.trim());
      host.problem = await findProblem(reason).catch(() => ({ kind: "unknown" }));
    }
  } finally {
    monitor?.stdin.close().catch(() => {});
    monitor = null;
    startingLocal = false;
    if (processHandle === process && host.environmentId) {
      broker(host.enabled ? "suspend" : "detach", { environmentId: host.environmentId }).catch(() => {});
    }
    disconnected(host);
    if (!stopped && host.enabled && !host.setup) {
      if (connectedAt && Date.now() - connectedAt > 30000) localDelay = 3000;
      retryLocal = setTimeout(() => {
        retryLocal = null;
        connect(host);
      }, localDelay);
      localDelay = Math.min(localDelay * 2, 60000);
    }
  }
}

export function moveThread(owner, threadId, projectId) {
  return dispatch(owner, { type: "threads.moveWorkspace", threadId,
    target: projectId ? { type: "project", projectId } : { type: "scratch" } });
}

export async function dispatch(owner, command) {
  if (!owner?.ready) throw new Error("Host disconnected");
  return broker("dispatch", { environmentId: owner.environmentId,
    command: { ...command, commandId: Services.uuid.generateUUID().toString().slice(1, -1) } });
}

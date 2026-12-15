// SPDX-License-Identifier: MPL-2.0

import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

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
const helper = env.get("NOSTREKA_SESSION") || PathUtils.join(root, "local-session.py");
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
export async function refreshLocalHost() {
  localAvailable = !managed && (await Promise.all([
    hasFile(binary, true), hasFile(helper), hasFile(PathUtils.join(root, "node"), true),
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

export const host = {
  enabled: false,
  ready: false,
  name: "This computer",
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
export let viewOrigin = "";
export let catalog;
export let unread = 0;
const credentials = new WeakMap();
let connectedHome;
let selectedHome;
let verified;
let reserved = [];
const pinned = id => verified?.hosts.some(h => h.environmentId === id);
const registry = PathUtils.join(PathUtils.profileDir, "nostreka-hosts.json");
const defaultKey = "nostreka.defaultHost";
const required = ["orchestration:read", "orchestration:operate"];
export const hostsTopic = "nostreka-hosts-changed";
let callbacks;
let stopped = false;
let loaded;

function notify() {
  Services.obs.notifyObservers(null, hostsTopic);
}

export function allHosts() {
  return host.enabled ? [host, ...remotes.values()] : Array.from(remotes.values());
}

export function hostFor(environmentId) {
  return environmentId && environmentId === host.environmentId ? host : remotes.get(environmentId);
}

export function defaultHost() {
  const id = Services.prefs.getStringPref(defaultKey, "");
  if (id) return hostFor(id);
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

function spaceProjectKey(owner, space = "") {
  return "nostreka.spaceProject." + encodeURIComponent(owner.environmentId) + ":" + space;
}

export function rememberProject(owner, space, projectId) {
  if (space) Services.prefs.setStringPref(spaceProjectKey(owner, space), projectId);
}

export function projectFor(owner, space) {
  const projects = Array.from(owner.projects.values()).filter((p) => !p.archivedAt);
  if (space) {
    const id = Services.prefs.getStringPref(spaceProjectKey(owner, space), "");
    const last = projects.find((p) => p.id === id);
    if (last) return last;
  }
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

async function saveRemotes(list) {
  if (managed) throw new Error();
  const rows = list.filter(owner => !owner.routeId).map((owner) => ({
    origin: owner.origin,
    environmentId: owner.environmentId,
    name: owner.name,
    access: credentials.get(owner),
    person: owner.person,
    account: owner.account,
    deviceId: owner.deviceId,
    grant: owner.grant,
    issuedBy: owner.issuedBy,
  }));
  await IOUtils.writeJSON(registry, { hosts: protectLocal([...reserved, ...rows]),
    ...(connectedHome ? { tet: protectLocal(connectedHome) } : {}),
  }, { tmpPath: registry + ".tmp" });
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

// An invitation carries a one-time host code in its own encrypted envelope.
// A separate direct TLS exchange creates the receiving computer's session.
async function pairingCommand(environmentId, revoke) {
  if (!host.ready || host.environmentId !== environmentId)
    throw new Error("Local host unavailable");
  const child = await Subprocess.call({
    command: "/usr/bin/python3",
    arguments: ["-I", helper, "--pairing", home, binary, project],
  });
  await child.stdin.write(JSON.stringify({ environmentId, revoke }));
  await child.stdin.close();
  const response = await child.stdout.readString();
  const { exitCode } = await child.wait();
  if (exitCode !== 0 || !response) throw new Error("Local host declined pairing");
  return JSON.parse(response);
}

export async function offerHost(address, name) {
  const origin = httpsOrigin(address);
  if (!host.ready) throw new Error("Local host unavailable");
  const environmentId = await identify(origin, host.environmentId);
  const { credential, tag } = await pairingCommand(environmentId);
  return { origin, name, environmentId, credential, tag };
}

export async function withdrawHost(tag) {
  if (!/^[a-f0-9]{32}$/.test(tag)) throw new Error("Unknown host session");
  await pairingCommand(host.environmentId, tag);
}

function remote({ name, origin, environmentId, access, deviceId, grant, issuedBy, person, account }) {
  const owner = {
    name,
    ...documents(),
    origin: httpsOrigin(origin),
    environmentId, deviceId, grant, issuedBy, person, account,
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

export function addHost(origin, name, credential) {
  return installHost({ origin, name, credential });
}

async function installHost(entry, deviceId, issuedBy) {
  if (managed) throw new Error("Hosts are configured externally.");
  if (!(await ensureClient())) throw new Error("Host client unavailable");
  const { name, session, credential, tag: grant } = entry;
  const origin = httpsOrigin(entry.origin);
  const environmentId = await identify(origin, entry.environmentId);
  const existing = remotes.get(environmentId);
  if (pinned(environmentId) || host.environmentId === environmentId || existing?.routeId || (existing && existing.origin !== origin) ||
      (existing?.person && !session) ||
      (deviceId && existing && (existing.deviceId !== deviceId || existing.issuedBy !== issuedBy)) ||
      allHosts().some(owner => owner.origin === origin && owner !== existing)) {
    throw new Error("Host already in use");
  }
  if (grant && existing?.grant === grant) {
    if (existing.person?.subject !== session?.subject || existing.person?.expiresAt !== session?.expiresAt ||
        (session && credentials.get(existing) !== session.token)) throw new Error("Grant changed");
    return existing;
  }
  const access = session ? session.token : await exchange(origin, credential);
  const owner = remote({
    name: name.trim().slice(0, 60) || new URL(origin).host,
    origin, environmentId, access, deviceId, grant, issuedBy,
    person: session && { subject: session.subject, expiresAt: session.expiresAt },
    // SessionStore and draft keys need an opaque local identity, never the subject.
    account: session && (!existing?.denied && existing?.person?.subject === session.subject
      ? existing.account : Services.uuid.generateUUID().toString()),
  });
  await verifyRemote(owner, access);
  if (host.environmentId === environmentId || remotes.get(environmentId) !== existing) throw new Error("Host changed");
  const others = Array.from(remotes.values()).filter((h) => h !== existing);
  await saveRemotes([...others, owner]);
  if (existing && (!owner.person || existing.account !== owner.account)) await forget(existing);
  remotes.set(environmentId, owner);
  connect(owner);
  notify();
  return owner;
}

async function forget(owner) {
  Services.prefs.clearUserPref("nostreka.project." + owner.environmentId);
  Services.prefs.deleteBranch(spaceProjectKey(owner));
  disconnected(owner, true);
  remotes.delete(owner.environmentId);
  credentials.delete(owner);
  if (processHandle) await broker("detach", { environmentId: owner.environmentId }).catch(() => {});
}

export async function removeHost(owner) {
  if (!owner || owner.routeId || remotes.get(owner.environmentId) !== owner) throw new Error("Unknown host");
  await saveRemotes(Array.from(remotes.values()).filter((h) => h !== owner));
  if (owner === defaultHost()) Services.prefs.clearUserPref(defaultKey);
  await forget(owner);
  notify();
}

function validGrant(entry) {
  if (!entry || Object.keys(entry).length !== 5 || typeof entry.origin !== "string" ||
      typeof entry.name !== "string" || !entry.name.trim() || typeof entry.environmentId !== "string" ||
      !entry.environmentId || typeof entry.tag !== "string" || !/^[a-f0-9]{32}$/.test(entry.tag)) return false;
  if (!Object.hasOwn(entry, "session")) return typeof entry.credential === "string" && !!entry.credential.trim();
  const session = entry.session;
  return session && Object.keys(session).length === 3 && typeof session.token === "string" &&
    !!session.token && !/\s/.test(session.token) && typeof session.subject === "string" &&
    !!session.subject && session.subject.trim() === session.subject && !/[\0\r\n\u2028\u2029]/.test(session.subject) &&
    typeof session.expiresAt === "string" && Date.parse(session.expiresAt) > Date.now();
}

// A Connect delivery is decrypted in chrome. An invitation is redeemed only
// at its named origin and never changes an unrelated, manually paired host.
export async function receiveGrants(deviceId, offer, issuedBy) {
  if (!viewOrigin || !loaded) throw new Error("Host client unavailable");
  await loaded;
  const { hosts = [], tet } = offer;
  if (managed || typeof deviceId !== "string" || !deviceId || typeof issuedBy !== "string" || !issuedBy ||
      !Array.isArray(hosts) || hosts.length > 32 || (!hosts.length && !tet) || !hosts.every(validGrant)) {
    throw new Error("Invalid device grants");
  }
  for (const entry of hosts) await installHost(entry, deviceId, issuedBy);
  if (!tet) return;
  if (selectedHome) throw new Error("Tet already has a home.");
  const url = httpsOrigin(tet.url);
  if (!tet.owner || !tet.homeEnvironmentId || !/^[\w-]{32,128}$/.test(tet.token) ||
      !/^[a-f0-9]{32}$/.test(tet.tag) || (connectedHome &&
      (connectedHome.deviceId !== deviceId || connectedHome.issuedBy !== issuedBy || connectedHome.url !== url ||
        connectedHome.owner !== tet.owner || connectedHome.homeEnvironmentId !== tet.homeEnvironmentId))) {
    throw new Error("Unexpected Tet home");
  }
  const previous = connectedHome;
  connectedHome = { url, token: tet.token, owner: tet.owner, homeEnvironmentId: tet.homeEnvironmentId,
    grant: tet.tag, deviceId, issuedBy };
  try {
    await saveRemotes([...remotes.values()]);
  } catch (error) {
    connectedHome = previous;
    throw error;
  }
  await broker("connectHome", { tet: connectedHome });
  notify();
}

export async function dropGrants(deviceId, issuedBy) {
  if (managed) return;
  if (!loaded && !await IOUtils.exists(registry)) return;
  if (!loaded) throw new Error("Host registry is still loading");
  await loaded;
  const matches = entry => entry?.deviceId === deviceId && (!issuedBy || entry.issuedBy === issuedBy);
  if (matches(connectedHome)) {
    connectedHome = undefined;
    if (viewOrigin && !selectedHome) await broker("connectHome", {});
  }
  for (const owner of [...remotes.values()]) {
    if (matches(owner)) await removeHost(owner);
  }
  await saveRemotes([...remotes.values()]);
}

async function loadRemotes() {
  const initial = await callbacks.initialRoutes();
  verified = initial.verified;
  selectedHome = verified?.tet?.routeId ?? initial.tetRouteId;
  // Pin the original identities before any independent host can register,
  // even when the directory is offline on this first start.
  if (usingConnect && !verified) throw new Error("Missing verified host assignments.");
  if (verified || selectedHome) await broker("routes", initial);
  if (!(await IOUtils.exists(registry))) return;
  const saved = await IOUtils.readJSON(registry);
  connectedHome = saved.tet ? readLocal(saved.tet) : null;
  if (connectedHome && !selectedHome) await broker("connectHome", { tet: connectedHome });
  reserved = [];
  for (const row of readLocal(saved.hosts)) {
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

async function localSetup() {
  const python = "/usr/bin/python3";
  if (Services.appinfo.OS === "Darwin") {
    // The system python3 stub can start the developer tools installer. Browsing
    // should never trigger an installation prompt, even on a brand new Mac.
    const select = await Subprocess.call({
      command: "/usr/bin/xcode-select",
      arguments: ["--print-path"],
    });
    const path = (await select.stdout.readString()).trim();
    const { exitCode } = await select.wait();
    if (exitCode !== 0 || !path || !(await IOUtils.exists(path + python))) {
      return "To install Apple’s Command Line Tools, run this command in Terminal.\nxcode-select --install";
    }
  } else if (!(await IOUtils.exists(python))) {
    return "To run conversations on this computer, install Python 3.9 or later at /usr/bin/python3.";
  }
  return null;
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

// An assigned host, including one still connecting, owns its environment.
// Wait for the encrypted registry before offering a network route to it.
export async function connectRoutes(args) {
  if (managed || !loaded) return;
  if (usingConnect && !args.verified && args.routes.length) throw new Error("Verify the host assignments.");
  await loaded;
  selectedHome = verified?.tet?.routeId ?? args.tetRouteId;
  return broker("routes", args);
}

async function native(frame) {
  if (frame.action === "browserRequest") {
    try {
      return { ok: true, result: await callbacks.browserRequest(frame.request) };
    } catch (error) {
      return { ok: false, error: {
        _tag: error.tag || "PreviewAutomationExecutionError",
        message: "This action is unavailable in Nostreka.",
      } };
    }
  }
  return callbacks.native(frame);
}

function disconnected(owner, denied = false) {
  if (!owner) return;
  owner.ready = false;
  owner.denied = denied;
  if (denied) {
    owner.threads.clear();
    owner.projects.clear();
    Object.assign(owner, documents());
  }
  callbacks.disconnected(owner);
  notify();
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
  if (event === "directory") return callbacks.directory(frame.lost);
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
      notify();
      break;
    case "snapshot":
      if (!owner) return;
      owner.projects = new Map(frame.projects.map(row => [row.id, row]));
      owner.threads = new Map(frame.threads.map(row => [row.id, row]));
      owner.ready = true;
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
        for (const id of removed) owner.threads.delete(id);
        owner.files = owner.files.filter(file => !removed.has(file.threadId));
        owner.byFile.clear();
        owner.byVersion.clear();
        for (const file of owner.files) indexFile(owner, file);
      }
      const changed = new Map();
      for (const thread of frame.threads) {
        const previous = owner.threads.get(thread.id);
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
      disconnected(owner, frame.denied);
      break;
    case "removed":
      disconnected(owner, true);
      if (managed || routeId) remotes.delete(environmentId);
      notify();
      break;
    case "catalog": {
      const previous = catalog;
      catalog = frame.catalog;
      if (!catalog) callbacks.homeRemoved(previous);
      callbacks.catalog();
      break;
    }
    case "homeOffline":
      if (catalog) catalog.available = false;
      callbacks.catalog();
      break;
    case "inbox":
      unread = frame.unread;
      callbacks.catalog();
      break;
    case "browserStopped": callbacks.browserStopped(); break;
    default: callbacks.event(frame);
  }
}

export async function installLocalHost(window) {
  if (!canInstallLocalHost || await refreshLocalHost()) return false;
  const problem = await localSetup();
  if (problem) throw new Error(problem);
  const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
  picker.init(window.browsingContext, "Choose the Nostreka AI release archive", Ci.nsIFilePicker.modeOpen);
  picker.appendFilter("Nostreka AI", "*.tar.gz");
  if (await new Promise(resolve => picker.open(resolve)) !== Ci.nsIFilePicker.returnOK) return false;
  const installer = await Subprocess.call({
    command: "/usr/bin/python3",
    arguments: ["-I", PathUtils.join(runtime, "install.py"), picker.file.path],
  });
  const { exitCode } = await installer.wait();
  if (exitCode === 2) throw new Error("Choose the Nostreka AI archive that came with this browser release.");
  if (exitCode !== 0 || !(await refreshLocalHost())) throw new Error("Couldn’t install Nostreka AI on this computer.");
  notify();
  return true;
}

export function enableLocalHost() {
  if (!localAvailable || host.enabled) return;
  Services.prefs.setBoolPref(localPref, true);
  host.enabled = true;
  ensureClient();
  notify();
  if (viewOrigin && loaded) loaded.then(() => connect(host)).catch(() => {});
}

async function start(ready) {
  const client = processHandle = await Subprocess.call({
    command: PathUtils.join(runtime, "node"),
    arguments: [PathUtils.join(runtime, "client", "main.mjs")],
  });
  async function read() {
    const size = await client.stdout.readUint32();
    if (!size || size > 100 * 1024 * 1024) throw new Error("Invalid client response");
    return client.stdout.readJSON(size);
  }
  try {
    const hello = await read();
    if (hello.event !== "listening" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(hello.origin)) {
      throw new Error("Unexpected conversation client");
    }
    viewOrigin = hello.origin;
    loaded = managed ? broker("configure", { path: config }) : loadRemotes();
    loaded.then(() => {
      if (client !== processHandle) return;
      // Bind saved drafts to the encrypted registry even when the SDK is offline.
      clientConnectedAt = Date.now();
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
    if (!stopped) console.warn("Nostreka: conversation client disconnected");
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
  const [available, client, checksum, service, localData, saved, device] = await Promise.all([
    refreshLocalHost(), hasFile(PathUtils.join(clientPath, "node"), true),
    hasFile(PathUtils.join(clientPath, "nostreka-ai.sha256")), hasFile(PathUtils.join(home, "service.json")),
    hasFile(PathUtils.join(home, "userdata", "environment-id")),
    hasFile(registry), hasFile(PathUtils.join(PathUtils.profileDir, "nostreka-connect-device.json")),
  ]);
  if (stopped) return;
  if (client) runtime = clientPath;
  canInstallLocalHost = !managed && client && checksum && !env.get("NOSTREKA_SESZAT");
  host.enabled = available && (!useDefaultProject || Services.prefs.getBoolPref(localPref, false) ||
    (!usingConnect && (service || localData)));
  notify();
  if (managed || host.enabled || service || localData || saved || device) launch();
}

export function startHost(listeners) {
  if (callbacks) return;
  callbacks = listeners;
  Services.obs.addObserver(() => {
    stopped = true;
    clearTimeout(retryClient);
    clearTimeout(retryLocal);
    monitor?.stdin.close().catch(() => {});
    processHandle?.stdin.close().catch(() => {});
  }, "quit-application-granted");
  initialized = initialize();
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
  if (startingLocal || retryLocal || !host.enabled) return;
  let connectedAt;
  startingLocal = true;
  const process = processHandle;
  try {
    host.setup = await localSetup();
    if (host.setup || stopped) return;
    if (useDefaultProject) await IOUtils.makeDirectory(project, { permissions: 0o700 });
    monitor = await Subprocess.call({
      command: "/usr/bin/python3", arguments: ["-I", helper, ...(connectedHome || selectedHome ? ["--host-only"] : []), home, binary, project],
    });
    const length = await monitor.stdout.readUint32();
    if (!length || length > 65536) throw new Error("Unexpected host");
    const { access, origin, environmentId, browserProof, tet } = await monitor.stdout.readJSON(length);
    if (!access || !environmentId || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Invalid local session");
    if (pinned(environmentId) || remotes.has(environmentId)) {
      host.setup = "This host is already connected remotely.";
      return;
    }
    host.origin = origin;
    host.environmentId = environmentId;
    await broker("register", {
      host: { environmentId, url: origin, name: host.name, auth: { type: "bearer", token: access }, browserProof, personal: true }, tet, home, root,
    });
    connectedAt = Date.now();
    await monitor.stdout.readString();
  } catch {
    if (!stopped) console.warn("Nostreka: local service unavailable");
  } finally {
    monitor?.stdin.close().catch(() => {});
    monitor = null;
    startingLocal = false;
    if (processHandle === process && host.environmentId) {
      broker("suspend", { environmentId: host.environmentId }).catch(() => {});
    }
    disconnected(host);
    if (!stopped && !host.setup) {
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

// SPDX-License-Identifier: MPL-2.0

import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
// A development launcher provides all four paths. A packaged browser finds
// its own host in the application resources, including inside the macOS bundle.
const resources = Services.dirsvc.get("GreD", Ci.nsIFile);
resources.append("seszat");
const bundled = !env.get("NOSTREKA_SESSION") && resources.exists() && resources.isDirectory();
const binary = bundled ? PathUtils.join(resources.path, "t3") : env.get("NOSTREKA_T3");
const helper = bundled
  ? PathUtils.join(resources.path, "local-session.py")
  : env.get("NOSTREKA_SESSION");
const data = env.get("XDG_DATA_HOME").startsWith("/")
  ? env.get("XDG_DATA_HOME")
  : PathUtils.join(Services.dirsvc.get("Home", Ci.nsIFile).path, ".local", "share");
const home = env.get("NOSTREKA_HOME") || PathUtils.join(data, "nostreka", "seszat");
const useDefaultProject = bundled && !env.get("NOSTREKA_PROJECT");
const project = useDefaultProject
  ? PathUtils.join(data, "nostreka", "Conversations")
  : env.get("NOSTREKA_PROJECT");

// Every window uses the same shell subscription for a given environment.
// A remote host is a separate HTTPS authority. Only the local helper sees
// the desktop readiness secret.
export const host = {
  enabled: Boolean(helper && binary && home && project),
  ready: false,
  name: "This computer",
  threads: new Map(),
  projects: new Map(),
  origin: "",
  environmentId: "",
  files: [],
  home,
  project,
  filesPath: home && PathUtils.join(home, "files"),
};

const remotes = new Map();
const connections = new Map();
const credentials = new WeakMap();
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
  return id ? hostFor(id) : host.enabled ? host : undefined;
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
  if (owner === host) return projects.find((p) => p.workspaceRoot === project);
  const preferred = Services.prefs.getStringPref("nostreka.project." + owner.environmentId, "");
  if (preferred) return projects.find((p) => p.id === preferred);
  return projects.length === 1 ? projects[0] : undefined;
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
  const rows = list.map((owner) => ({
    origin: owner.origin,
    environmentId: owner.environmentId,
    name: owner.name,
    access: credentials.get(owner),
  }));
  await IOUtils.writeJSON(registry, { hosts: protectLocal(rows) }, { tmpPath: registry + ".tmp" });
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
  const info = await request(origin, "/.well-known/t3/environment");
  if (
    info.orchestrationProtocolVersion !== 2 ||
    !/^[a-z0-9_-]{1,128}$/i.test(info.environmentId ?? "") ||
    (expected && info.environmentId !== expected)
  ) {
    throw new Error("Different or incompatible host");
  }
  return info.environmentId;
}

async function verifyRemote(owner, access) {
  await identify(owner.origin, owner.environmentId);
  const session = await request(owner.origin, "/api/auth/session", {
    headers: { Authorization: "Bearer " + access },
  });
  const granted = session.permissions ?? session.scopes;
  if (!session.authenticated || !required.every((scope) => granted?.includes(scope))) {
    const error = new Error("Pair again to reconnect");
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

function remote({ name, origin, environmentId, access }) {
  const owner = {
    name,
    files: [],
    origin: httpsOrigin(origin),
    environmentId,
    ready: false,
    threads: new Map(),
    projects: new Map(),
  };
  credentials.set(owner, access);
  return owner;
}

export async function addHost(address, name, credential, expected) {
  await loaded;
  const origin = httpsOrigin(address);
  const environmentId = await identify(origin, expected);
  const existing = remotes.get(environmentId);
  if (
    host.environmentId === environmentId ||
    (existing && existing.origin !== origin) ||
    allHosts().some((owner) => owner.origin === origin && owner !== existing)
  ) {
    throw new Error("Host already in use");
  }
  const result = await request(origin, "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      subject_token: credential.trim(),
      scope: required.join(" "),
      client_label: "Nostreka",
    }),
  });
  const granted = result.scope?.split(" ");
  if (
    result.token_type !== "Bearer" ||
    !result.access_token ||
    granted?.length !== required.length ||
    !required.every((scope) => granted.includes(scope))
  )
    throw new Error("Unexpected host permissions");
  const owner = remote({
    name: name.trim().slice(0, 60) || new URL(origin).host,
    origin,
    environmentId,
    access: result.access_token,
  });
  await verifyRemote(owner, result.access_token);
  const others = Array.from(remotes.values()).filter((h) => h !== existing);
  await saveRemotes([...others, owner]);
  if (existing) forget(existing);
  remotes.set(environmentId, owner);
  if (!host.enabled && !defaultHost()) selectHost(owner);
  connect(owner);
  notify();
  return owner;
}

function forget(owner) {
  remotes.delete(owner.environmentId);
  credentials.delete(owner);
  connections.get(owner)?.disconnect();
  owner.threads.clear();
  owner.projects.clear();
  owner.files = [];
}

export async function removeHost(owner) {
  if (!owner || remotes.get(owner.environmentId) !== owner) throw new Error("Unknown host");
  await saveRemotes(Array.from(remotes.values()).filter((h) => h !== owner));
  if (owner === defaultHost()) Services.prefs.clearUserPref(defaultKey);
  Services.prefs.clearUserPref("nostreka.project." + owner.environmentId);
  Services.prefs.deleteBranch(spaceProjectKey(owner));
  forget(owner);
  notify();
}

async function loadRemotes() {
  if (!(await IOUtils.exists(registry))) return;
  const saved = await IOUtils.readJSON(registry);
  for (const row of readLocal(saved.hosts)) {
    const owner = remote(row);
    remotes.set(owner.environmentId, owner);
    connect(owner);
  }
  notify();
}

export function startHost(listeners) {
  if (callbacks) return;
  callbacks = listeners;
  Services.obs.addObserver(() => {
    stopped = true;
    for (const session of connections.values()) session.disconnect();
  }, "quit-application-granted");
  if (host.enabled) connect(host);
  loaded = loadRemotes();
  loaded.catch(() => console.warn("Nostreka: could not unlock the host list"));
}

export async function connect(owner) {
  if (stopped || !owner || connections.has(owner) || (owner !== host && !credentials.has(owner)))
    return;
  const session = new Session(owner, callbacks);
  connections.set(owner, session);
  try {
    owner.denied = false;
    await session.run();
  } catch (error) {
    owner.denied = error.status === 401 || error.status === 403;
    if (owner.denied) {
      owner.threads.clear();
      owner.projects.clear();
      owner.files = [];
    }
  } finally {
    session.disconnect();
    connections.delete(owner);
    if (!stopped && !owner.denied && !owner.setup && (owner === host || credentials.has(owner))) {
      setTimeout(() => connect(owner), 5000);
    }
  }
}

export async function moveThread(owner, threadId, projectId) {
  if (!owner?.ready) throw new Error("Host disconnected");
  return connections.get(owner).call("threads.moveWorkspace", {
    threadId,
    target: { type: "project", projectId },
  });
}

export async function dispatch(owner, command) {
  if (!owner?.ready) throw new Error("Host disconnected");
  const method =
    command.type === "project.create" ? "projects.mutate" : "orchestration.dispatchCommand";
  return connections.get(owner).call(method, {
    ...command,
    commandId: Services.uuid.generateUUID().toString().slice(1, -1),
  });
}

const filesPrefix = "/api/nostreka/files/";
export function fileURL(owner, id) {
  if (
    !owner ||
    !/^[a-z0-9_-]+-html$/i.test(id) ||
    !owner.files.some((file) => file.versions.includes(id))
  )
    return null;
  if (owner === host) return PathUtils.toFileURI(PathUtils.join(host.filesPath, id + ".html"));
  return owner.origin + filesPrefix + id;
}

export async function readFiles(owner = host) {
  if (!owner?.ready) return [];
  const session = connections.get(owner);
  try {
    const rows =
      owner === host
        ? await IOUtils.readJSON(PathUtils.join(owner.filesPath, "index.json"))
        : await request(owner.origin, filesPrefix + "index.json", {
            headers: { Authorization: "Bearer " + credentials.get(owner) },
          });
    if (session === connections.get(owner) && owner.ready) {
      owner.files = rows.filter(
        (f) =>
          typeof f?.threadId === "string" &&
          typeof f.title === "string" &&
          Array.isArray(f.versions) &&
          f.versions.length &&
          f.versions.every((id) => typeof id === "string" && /^[a-z0-9_-]+-html$/i.test(id))
      );
    }
  } catch {
    if (session === connections.get(owner)) owner.files = [];
  }
  return owner.files;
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

class Session {
  #host;
  #access;
  #browserProof;
  #browserConnection;
  #resolve;
  #timeout;
  #socket;
  #monitor;
  #closed = false;
  #requests = new Map();
  #nextId = 0;
  #callbacks;
  #listening = false;

  constructor(owner, callbacks) {
    this.#host = owner;
    this.#callbacks = callbacks;
  }

  async run() {
    if (this.#host !== host) {
      const access = credentials.get(this.#host);
      await verifyRemote(this.#host, access);
      if (this.#closed) return;
      this.#listen(access);
      await new Promise((resolve) => {
        this.#resolve = resolve;
      });
      return;
    }
    host.setup = await localSetup();
    if (this.#closed || host.setup) return;
    if (useDefaultProject) {
      await IOUtils.makeDirectory(project, { permissions: 0o700 });
    }
    this.#monitor = await Subprocess.call({
      command: "/usr/bin/python3",
      arguments: ["-I", helper, home, binary, project],
    });
    try {
      const stdout = this.#monitor.stdout;
      const length = await stdout.readUint32();
      if (!length || length > 65536) {
        return;
      }
      const { access, origin, environmentId, browserProof } = await stdout.readJSON(length);
      if (
        this.#closed ||
        !access ||
        !environmentId ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
      ) {
        return;
      }
      this.#host.origin = origin;
      this.#host.environmentId = environmentId;
      this.#browserProof = browserProof;
      this.#listen(access);
      await stdout.readString();
    } finally {
      this.disconnect();
    }
  }

  #listen(access) {
    this.#access = access;
    Services.obs.addObserver(this, "http-on-modify-request");
    this.#listening = true;
    this.#timeout = setTimeout(() => this.disconnect(), 20000);
    this.#connectSocket();
  }

  disconnect() {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    clearTimeout(this.#timeout);
    this.#access = this.#browserProof = this.#browserConnection = null;
    if (this.#host === host) this.#callbacks.browserStopped();
    this.#resolve?.();
    this.#host.ready = false;
    if (this.#listening) {
      Services.obs.removeObserver(this, "http-on-modify-request");
    }
    this.#monitor?.stdin.close().catch(() => {});
    if (this.#socket) {
      try {
        this.#socket.close(1000, "");
      } catch {
        // The socket may already have stopped.
      }
    }
    for (const { reject, timeout } of this.#requests.values()) {
      clearTimeout(timeout);
      reject(new Error("Host disconnected"));
    }
    this.#requests.clear();
    this.#callbacks.disconnected(this.#host);
    notify();
  }

  // Cookies are shared across localhost ports. Never put the grant in a
  // cookie, URL, content script or page storage.
  observe(subject) {
    const channel = subject.QueryInterface(Ci.nsIHttpChannel);
    if (
      !this.#access ||
      channel.URI.prePath !== this.#host.origin ||
      channel.loadInfo.redirectChain.length
    ) {
      return;
    }
    const {
      loadingPrincipal,
      browsingContext,
      innerWindowID,
      externalContentPolicyType: type,
    } = channel.loadInfo;
    const policy = Ci.nsIContentPolicy;
    const path = channel.URI.filePath;
    if (type === policy.TYPE_DOCUMENT && path.startsWith(filesPrefix)) {
      // A file tab can load its own immutable document. Its scripts never receive API access.
      if (
        this.#host.ready &&
        channel.requestMethod === "GET" &&
        browsingContext &&
        browsingContext === browsingContext.top &&
        this.#callbacks.authorizedFile(browsingContext, channel.URI.spec, this.#host)
      ) {
        channel.setRequestHeader("Authorization", "Bearer " + this.#access, false);
      }
      return;
    }
    const socket = type === policy.TYPE_WEBSOCKET && path === "/ws";
    const api =
      (type === policy.TYPE_FETCH || type === policy.TYPE_XMLHTTPREQUEST) &&
      (path.startsWith("/api/") || path.startsWith("/attachments/"));
    if (!socket && !api) {
      return;
    }
    const system =
      socket &&
      loadingPrincipal?.isSystemPrincipal &&
      !browsingContext &&
      channel.loadInfo === this.#socket?.loadInfo;
    if (
      !system &&
      (!this.#host.ready ||
        !browsingContext ||
        browsingContext !== browsingContext.top ||
        innerWindowID !== browsingContext.currentWindowGlobal?.innerWindowId ||
        !this.#callbacks.authorized(browsingContext, loadingPrincipal, this.#host))
    ) {
      return;
    }
    channel.setRequestHeader("Authorization", "Bearer " + this.#access, false);
  }

  #connectSocket() {
    const scheme = this.#host.origin.startsWith("https:") ? "wss" : "ws";
    const socket = Cc["@mozilla.org/network/protocol;1?name=" + scheme]
      .getService(Ci.nsIWebSocketProtocolHandler)
      .newWebSocketChannel();
    socket.initLoadInfo(
      null,
      Services.scriptSecurityManager.getSystemPrincipal(),
      null,
      Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
      Ci.nsIContentPolicy.TYPE_WEBSOCKET
    );
    socket.loadInfo.allowDeprecatedSystemRequests = true;
    this.#socket = socket;
    const uri = Services.io.newURI(
      this.#host.origin.replace(/^http/, "ws") + "/ws?orchestrationProtocol=2"
    );
    socket.asyncOpen(uri, this.#host.origin, {}, 0, this, null);
  }

  #send(id, method, payload) {
    this.#socket.sendMsg(
      JSON.stringify({
        _tag: "Request",
        id,
        tag: method,
        payload,
        headers: [],
      })
    );
  }

  call(method, payload) {
    return new Promise((resolve, reject) => {
      const id = String(++this.#nextId);
      const timeout = setTimeout(() => {
        this.#requests.delete(id);
        reject(new Error("Host did not acknowledge the command"));
      }, 10000);
      this.#requests.set(id, { resolve, reject, timeout });
      this.#send(id, method, payload);
    });
  }

  #browserEvent(reply) {
    if (reply._tag === "Exit") {
      if (this.#browserConnection) {
        this.#browserConnection = null;
        this.#callbacks.browserStopped();
        // The broker ends a stream after a timeout. Resume with no inherited grants.
        if (this.#host.ready)
          this.#send("tabs", "nostreka.subscribeBrowserTabs", { proof: this.#browserProof });
      }
      return;
    }
    if (reply._tag !== "Chunk" || !this.#browserProof) return;
    for (const event of reply.values) {
      if (event.type === "connected") this.#browserConnection = event.connectionId;
      if (event.type === "request" && event.connectionId === this.#browserConnection) {
        this.#answerBrowser(event).catch(() => {});
      }
    }
    if (!this.#closed) this.#socket.sendMsg(JSON.stringify({ _tag: "Ack", requestId: "tabs" }));
  }

  async #answerBrowser({ connectionId, request }) {
    let response;
    try {
      const result = await this.#callbacks.browserRequest(request);
      response = { ok: true, result };
    } catch (error) {
      response = {
        ok: false,
        error: {
          _tag: error.tag || "PreviewAutomationExecutionError",
          message: "This action is unavailable in Nostreka.",
        },
      };
    }
    if (this.#closed || this.#browserConnection !== connectionId) return;
    await this.call("nostreka.respondBrowserTab", {
      clientId: "nostreka",
      connectionId,
      requestId: request.requestId,
      ...response,
    });
  }

  onStart() {
    // A snapshot on each connection avoids applying deltas from a different host.
    this.#send("shell", "orchestration.subscribeShell", {
      omitIdleSubagents: true,
      acceptShellDeltas: true,
    });
  }

  onMessageAvailable(_, message) {
    if (this.#closed) {
      return;
    }
    const reply = JSON.parse(message);
    const id = reply.requestId;
    if (id === "tabs") return this.#browserEvent(reply);
    if (id === "shell") {
      if (reply._tag === "Exit") {
        this.disconnect();
      } else if (reply._tag === "Chunk") {
        for (const item of reply.values) {
          this.#update(item);
        }
        // T3 stops the shell stream when its window of unacknowledged chunks fills.
        if (!this.#closed) {
          this.#socket.sendMsg(JSON.stringify({ _tag: "Ack", requestId: id }));
        }
      }
      return;
    }
    const request = this.#requests.get(id);
    if (reply._tag === "Exit" && request) {
      this.#requests.delete(id);
      clearTimeout(request.timeout);
      if (reply.exit._tag === "Success") {
        request.resolve(reply.exit.value);
      } else {
        request.reject(new Error("Host refused the command"));
      }
    }
  }

  #refreshArchive() {
    // The active shell only emits a removal when a thread moves to the archive.
    this.call("orchestration.getArchivedShellSnapshot", {})
      .then((snapshot) => {
        if (this.#closed) {
          return;
        }
        for (const [id, thread] of this.#host.threads) {
          if (thread.archivedAt) {
            this.#host.threads.delete(id);
          }
        }
        for (const thread of snapshot.threads) {
          if (!this.#host.threads.has(thread.id)) {
            this.#host.threads.set(thread.id, thread);
          }
        }
        this.#callbacks.archiveReady(this.#host);
      })
      .catch(() => {});
  }

  #update(item) {
    const { threads, projects } = this.#host;
    switch (item.kind) {
      case "snapshot":
        // T3 also sends project enrichments in a snapshot with no thread rows.
        if (item.resolvedRepositoryIdentityRoots !== undefined) {
          return;
        }
        threads.clear();
        projects.clear();
        for (const p of item.snapshot.projects) {
          projects.set(p.id, p);
        }
        for (const t of item.snapshot.threads) {
          threads.set(t.id, t);
        }
        this.#refreshArchive();
        clearTimeout(this.#timeout);
        if (!this.#host.ready && this.#browserProof)
          this.#send("tabs", "nostreka.subscribeBrowserTabs", { proof: this.#browserProof });
        this.#host.ready = true;
        this.#callbacks.connected(this.#host);
        notify();
        return;
      case "thread.updated":
        threads.set(item.thread.id, item.thread);
        this.#callbacks.changed(this.#host, item.thread);
        break;
      case "thread.patched": {
        const previous = threads.get(item.threadId);
        if (!previous) {
          this.disconnect();
          return;
        }
        const thread = { ...previous, ...item.patch };
        threads.set(thread.id, thread);
        this.#callbacks.changed(this.#host, thread);
        break;
      }
      case "snapshot-required":
        this.disconnect();
        break;
      case "thread.removed":
        if (Boolean(threads.get(item.threadId)?.archivedAt) === (item.location === "archive")) {
          threads.delete(item.threadId);
          this.#refreshArchive();
        }
        break;
      case "project.updated":
        projects.set(item.project.id, item.project);
        notify();
        break;
      case "project.removed":
        projects.delete(item.projectId);
        notify();
        break;
    }
  }

  onAcknowledge() {}
  onBinaryMessageAvailable() {}
  onStop() {
    this.disconnect();
  }
  onServerClose() {
    this.disconnect();
  }
}

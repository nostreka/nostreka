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

// One connection for the tab strip, independent of the number of open views.
// The monitor owns the grant. It closes its pipe as soon as the host exits.
export const host = {
  enabled: Boolean(helper && binary && home && project),
  ready: false,
  threads: new Map(),
  projects: new Map(),
  origin: "",
  environmentId: "",
  files: [],
  project,
  filesPath: home && PathUtils.join(home, "files"),
};

let current;
let stopped = false;
let started = false;

export function startHost(callbacks) {
  if (started || !host.enabled) {
    return;
  }
  started = true;
  Services.obs.addObserver(() => {
    stopped = true;
    current?.disconnect();
  }, "quit-application-granted");

  async function connect() {
    if (stopped) {
      return;
    }
    const session = new Session(callbacks);
    current = session;
    try {
      await session.run();
    } catch {
      console.warn("Nostreka: local conversation host unavailable");
    } finally {
      session.disconnect();
      if (!stopped) {
        setTimeout(connect, 5000);
      }
    }
  }
  connect();
}

export async function dispatch(command) {
  if (!host.ready) {
    throw new Error("Host disconnected");
  }
  return current.call("dispatchCommand", {
    ...command,
    commandId: Services.uuid.generateUUID().toString().slice(1, -1),
  });
}

export async function readFiles() {
  const path = PathUtils.join(host.filesPath, "index.json");
  try {
    host.files = await IOUtils.readJSON(path);
  } catch {
    host.files = [];
  }
  return host.files;
}

class Session {
  #access;
  #socket;
  #monitor;
  #closed = false;
  #requests = new Map();
  #nextId = 0;
  #callbacks;
  #listening = false;

  constructor(callbacks) {
    this.#callbacks = callbacks;
  }

  async run() {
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
      const { access, origin, environmentId } = await stdout.readJSON(length);
      if (
        this.#closed ||
        !access ||
        !environmentId ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
      ) {
        return;
      }
      host.origin = origin;
      host.environmentId = environmentId;
      this.#access = access;
      Services.obs.addObserver(this, "http-on-modify-request");
      this.#listening = true;
      this.#connectSocket();
      await stdout.readString();
    } finally {
      this.disconnect();
    }
  }

  disconnect() {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#access = null;
    host.ready = false;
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
    this.#callbacks.disconnected();
  }

  // Cookies are shared across localhost ports. Never put the grant in a
  // cookie, URL, content script or page storage.
  observe(subject) {
    const channel = subject.QueryInterface(Ci.nsIHttpChannel);
    if (
      !this.#access ||
      channel.URI.prePath !== host.origin ||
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
      (!host.ready ||
        !browsingContext ||
        browsingContext !== browsingContext.top ||
        innerWindowID !== browsingContext.currentWindowGlobal?.innerWindowId ||
        !this.#callbacks.authorized(browsingContext, loadingPrincipal))
    ) {
      return;
    }
    channel.setRequestHeader("Authorization", "Bearer " + this.#access, false);
  }

  #connectSocket() {
    const socket = Cc["@mozilla.org/network/protocol;1?name=ws"]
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
      host.origin.replace("http:", "ws:") + "/ws?orchestrationProtocol=2"
    );
    socket.asyncOpen(uri, host.origin, {}, 0, this, null);
  }

  #send(id, method, payload) {
    this.#socket.sendMsg(
      JSON.stringify({
        _tag: "Request",
        id,
        tag: "orchestration." + method,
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

  onStart() {
    // A snapshot on each connection avoids applying deltas from a different host.
    this.#send("shell", "subscribeShell", { omitIdleSubagents: true, acceptShellDeltas: true });
  }

  onMessageAvailable(_, message) {
    if (this.#closed) {
      return;
    }
    const reply = JSON.parse(message);
    const id = reply.requestId;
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
    this.call("getArchivedShellSnapshot", {})
      .then((snapshot) => {
        if (this.#closed) {
          return;
        }
        for (const [id, thread] of host.threads) {
          if (thread.archivedAt) {
            host.threads.delete(id);
          }
        }
        for (const thread of snapshot.threads) {
          if (!host.threads.has(thread.id)) {
            host.threads.set(thread.id, thread);
          }
        }
      })
      .catch(() => {});
  }

  #update(item) {
    const { threads, projects } = host;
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
        host.ready = true;
        this.#callbacks.connected();
        return;
      case "thread.updated":
        threads.set(item.thread.id, item.thread);
        this.#callbacks.changed(item.thread);
        break;
      case "thread.patched": {
        const previous = threads.get(item.threadId);
        if (!previous) {
          this.disconnect();
          return;
        }
        const thread = { ...previous, ...item.patch };
        threads.set(thread.id, thread);
        this.#callbacks.changed(thread);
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
        break;
      case "project.removed":
        projects.delete(item.projectId);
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

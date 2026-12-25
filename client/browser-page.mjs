// SPDX-License-Identifier: MPL-2.0
// Browser tabs in the web page. The page talks to Browser over its own Connect
// channel, like to a computer or storage. The work host only names the tab.
import { browserClient } from "../shared/browser-protocol.mjs";
import { closeRemoteTab, inviteTab, keptSignIns, onePassword, personalTab, remoteTabCatalog, remoteViewer, reopenRemoteTab } from "./browser-service.mjs";

const failure = (status, message) => Object.assign(new Error(message), { status });
const idleMs = 10_000;
const noAccess = () => Object.assign(failure(403, "No Browser access."), { code: "browser-access" });

export function browserTabs(dial) {
  const services = new Map(), viewers = new Map();

  function connect(route, background = false) {
    const known = services.get(route.id);
    if (known) return known;
    const lost = new AbortController(), ready = Promise.withResolvers();
    const entry = { route, ready: ready.promise, users: 0, end(reason, error = failure(503, "Browser unavailable.")) {
      if (services.get(route.id) === entry) services.delete(route.id);
      clearTimeout(entry.idle);
      lost.abort(reason);
      ready.reject(error);
      entry.channel?.close();
    } };
    ready.promise.catch(() => {});
    services.set(route.id, entry);
    const handlers = {
      async onopen(channel) {
        if (lost.signal.aborted) return channel.close();
        try {
          const client = browserClient(channel, () => !lost.signal.aborted && channel.active);
          // Saved passwords and passkeys belong to the desktop. The page types them under private control.
          const info = { ...await client.hello(route), signIn: false };
          ready.resolve({ client, info, route, channel, signal: lost.signal });
        } catch { entry.end(); }
      },
      onclose(code, reason) {
        entry.end(code === 4003 ? "revoked" : undefined,
          reason === "upgrade_required" ? failure(426, "Update Browser.") : undefined);
      },
    };
    // Without a control connection dial throws. Forget the entry, or every later try would wait for it.
    try { entry.channel = dial(route, handlers, { background }); } catch (error) { entry.end(undefined, error); }
    return entry;
  }
  async function use(route, run, { background = false } = {}) {
    const entry = connect(route, background);
    clearTimeout(entry.idle);
    entry.users++;
    let kept = false;
    const release = () => {
      if (!--entry.users) entry.idle = setTimeout(entry.end, idleMs);
    };
    try {
      const service = await entry.ready;
      if (!background) service.channel.recordUse?.();
      return await run(service, () => { kept = true; return release; });
    } finally { if (!kept) release(); }
  }
  function stop(id) {
    const viewer = viewers.get(id);
    if (!viewers.delete(id)) return;
    viewer.stop.abort();
    viewer.release();
  }

  return {
    // The tab that a viewer of this page shows.
    shows: id => viewers.get(id)?.tab,
    // A viewer ends with the view that opened it.
    leave(match) {
      for (const [id, { view }] of viewers) if (match(view)) stop(id);
    },
    sync(routes) {
      for (const [id, entry] of services) {
        const route = routes.find(r => r.id === id && r.token === entry.route.token);
        if (!route) entry.end("revoked");
        else if (route.mode === "offline") entry.end();
      }
    },
    close() {
      for (const id of [...viewers.keys()]) stop(id);
      for (const entry of [...services.values()]) entry.end("revoked");
    },
    open: (route, remote, { view, environmentId, signal }) => use(route, async (service, keep) => {
      const controller = new AbortController();
      const session = await remoteViewer(service, remote, environmentId, controller.signal);
      if (signal?.aborted) { session.close(); throw signal.reason; }
      const id = crypto.randomUUID();
      viewers.set(id, { view, tab: remote.tab, service, session, stop: controller, release: keep(), reads: 0, sequence: 0, tail: Promise.resolve() });
      return { id, pipelined: true };
    }),
    end: (route, remote, environmentId) => use(route, service => closeRemoteTab(service, remote, environmentId)),
    reopen: (route, remote) => use(route, service => reopenRemoteTab(service, remote)),
    catalog: (route, options) => use(route, remoteTabCatalog, options),
    capabilities: (route, options) => use(route, ({ info }) => ({ personalTabs: info.personalTabs === true }), options),
    personal: (route, url, ref) => use(route, service => personalTab(service, url, ref)),
    invite: (route, page, target, ref) => use(route, service => inviteTab(service, page, target, ref)),
    signIns: (route, action, target) => use(route, service =>
      action === "onePassword" ? onePassword(service, target) : keptSignIns(service, action, target)),
    async call(method, { id, data, change }, signal) {
      const viewer = viewers.get(id);
      if (method === "threadMediaClose") return stop(id);
      if (method === "threadMediaSend") {
        const inputs = Array.isArray(data) ? data : [data];
        if (!inputs.length || inputs.length > 128) throw failure(400, "Invalid media input.");
        for (const input of inputs) await viewer.session.send(input);
        return;
      }
      if (method === "threadMediaControl") return viewer.session.change(change);
      if (method !== "threadMediaRead") throw failure(400, "Unavailable for a Browser tab.");
      // Number replies in the order of the requests, as a work host does.
      if (viewer.reads >= 2) throw failure(409, "Too many media reads.");
      viewer.reads++;
      const sequence = viewer.sequence++;
      const read = viewer.tail.then(() => viewer.session.read(signal, true));
      viewer.tail = read.then(() => {}, () => {});
      try {
        const message = await read;
        if (viewer.session.terminal && viewer.service.signal.reason === "revoked") throw noAccess();
        return { sequence, message: viewer.session.terminal ?? message };
      } finally { viewer.reads--; }
    },
  };
}

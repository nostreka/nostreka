// SPDX-License-Identifier: MPL-2.0
import { check, device } from "./device.js";
import { connectRoute } from "./transport.mjs";
import { button, el } from "./ui.js";

const failure = (status, message) => Object.assign(new Error(message), { status });
const offline = () => failure(503, "This computer is offline. Try again when it reconnects.");
const ended = () => failure(410, "Reopen this conversation.");

// Requests and view handles live for exactly one channel. Losing an answer to
// a call is ambiguous. Only the reader in web.js may reopen a view and poll it.
function exchange(channel) {
  let next = 0;
  const pending = new Map();
  channel.onmessage = reply => pending.get(reply.request)?.(reply);
  channel.onclose = () => {
    for (const finish of pending.values()) finish();
  };
  return (action, data, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request = ++next;
    const abort = () => finish();
    function finish(reply) {
      if (!pending.delete(request)) return;
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason);
      else if (!reply && action === "call") reject(failure(503,
        "No confirmation received. Check the conversation before repeating this action."));
      else if (!reply) reject(action === "poll" ? ended() : offline());
      else if (reply.status >= 200 && reply.status < 300) resolve(reply.value);
      else reject(failure(reply.status, reply.error || "Couldn’t complete the request."));
    }
    pending.set(request, finish);
    signal?.addEventListener("abort", abort, { once: true });
    channel.send({ request, action, data }).catch(abort);
  });
}

export function connectPortal({ gate, resetView, renderNav, open, active, restore }) {
  const hosts = new Map();
  const views = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  let saved, opening, timer;

  function stop() {
    controller.abort();
    clearTimeout(timer);
    for (const host of hosts.values()) host.channel?.close();
    hosts.clear();
    resetView();
    document.documentElement.hidden = false;
  }
  function leave() {
    stop();
    sessionStorage.setItem("connect-sign-out", "1");
    location.replace("/login");
  }
  const exit = () => button("Sign out", leave);
  const retry = () => button("Try again", () => location.reload(), "primary");

  function navigation() {
    const environments = [], threads = [];
    let homeId, unread;
    for (const host of hosts.values()) {
      if (!host.nav) continue;
      for (const row of host.nav.environments) {
        environments.push(host.request ? row : { ...row, ready: false });
      }
      threads.push(...host.nav.threads);
      if (host.tet && host.nav.home && !homeId) {
        homeId = host.nav.homeId;
        unread = host.nav.unread;
      }
    }
    return { environments, threads, home: !!homeId, homeId, unread };
  }

  function target(route) {
    const nav = navigation();
    const home = route.mode === "tet" || route.mode === "spaces" || route.originRef;
    if (home && (!nav.homeId || route.environmentId && route.environmentId !== nav.homeId)) {
      throw failure(503, "Tet’s home is offline.");
    }
    route.environmentId ??= home ? nav.homeId : nav.environments.find(row => row.ready)?.environmentId;
    const matches = [...hosts.values()].filter(h => h.nav?.environments.some(e => e.environmentId === route.environmentId));
    const host = matches[0];
    if (matches.length !== 1 || !host.request || (route.operator && route.operator !== host.route.host)) throw offline();
    route.operator = host.route.host;
  }

  async function post(action, data, signal) {
    const { operator, ...body } = data;
    const view = views.get(data.id);
    const host = action === "open" ? hosts.get(operator) : view?.host;
    if (!host?.request) throw action === "poll" ? ended() : offline();
    if (view) body.id = view.id;
    if (action === "close") views.delete(data.id);
    const request = host.request;
    let value;
    try {
      value = await request(action, body, signal);
    } catch (error) {
      if (error.status === 401 || (action === "poll" && error.status === 403)) revoke(host);
      throw error;
    }
    if (host.request !== request) throw ended();
    if (action === "open") {
      const id = crypto.randomUUID();
      views.set(id, { host, id: value.id });
      value.id = id;
    }
    if ((action === "open" || action === "poll") && value.navigation) {
      host.nav = value.navigation;
      value.navigation = navigation();
    }
    return { value };
  }

  function unavailable(view) {
    if (view !== active()) return;
    saved = {};
    resetView();
    refresh();
  }

  function refresh() {
    if (signal.aborted) return;
    const nav = navigation();
    if (active()) return renderNav(nav);
    if (opening) return;
    const available = nav.environments.find(row => row.ready);
    if (available) {
      const route = saved.operator ? saved : nav.home ? { mode: "tet" } : { environmentId: available.environmentId };
      opening = open(route).catch(error => {
        if (signal.aborted || active()) return;
        if ([403, 404].includes(error.status)) saved = {};
        gate("Conversation unavailable", "We’ll keep trying. Your draft stays on this device.",
          button("Open available conversations", () => open({ environmentId: available.environmentId }), "primary"), exit());
      }).finally(() => { opening = null; });
    } else if (hosts.size) {
      gate("Waiting for your computers", "Your conversations will open when a computer comes online.", exit());
    } else {
      gate("No access yet", "On a trusted device, open Connected computers and give this browser access to a host.", exit());
    }
  }

  function revoke(host) {
    if (hosts.get(host.route.host) !== host) return;
    hosts.delete(host.route.host);
    host.channel?.close();
    if (active()?.route.operator === host.route.host) {
      saved = active().route;
      resetView();
    }
    refresh();
  }

  async function readNavigation(host) {
    if (!host.request || host.reading) return;
    host.reading = true;
    try {
      const request = host.request;
      const nav = await request("navigation", {});
      if (request !== host.request) return;
      host.nav = nav;
      refresh();
    } catch (error) {
      if (error.status === 401 || error.status === 403) revoke(host);
    } finally { host.reading = false; }
  }

  function connect(host) {
    host.channel = connectRoute(host.route, {
      onopen(channel) {
        host.request = exchange(channel);
        void readNavigation(host);
      },
      onclose(code) {
        host.channel = host.request = null;
        for (const [id, view] of views) if (view.host === host) views.delete(id);
        if (signal.aborted || !hosts.has(host.route.host)) return;
        if (code === 4003) revoke(host);
        else if (code === 4009 && !active()) {
          gate("Already open", "Close the other tab to continue here.", retry(), exit());
        } else refresh();
      },
    });
  }

  function sync(routes) {
    const granted = routes.filter(r => r.service === "host");
    const tet = id => routes.find(r => r.service === "tet" && r.host === id)?.id;
    for (const host of hosts.values()) {
      if (!granted.some(r => r.id === host.route.id) || host.tet !== tet(host.route.host)) revoke(host);
    }
    for (const route of granted) {
      const host = hosts.get(route.host) ?? { route, tet: tet(route.host) };
      hosts.set(route.host, host);
      if (!host.channel) connect(host);
      else if (active()?.route.operator !== route.host) void readNavigation(host);
    }
    refresh();
  }

  async function watch(client) {
    try {
      const status = await client.status(signal);
      if (signal.aborted) return;
      if (status.status === "connected") {
        const routes = await client.routes(status);
        if (!signal.aborted) sync(routes);
      } else {
        const first = status.status === "first";
        gate(first ? "Set up a trusted device first" : "Approve this browser",
          first ? "Sign in to Nostreka on your computer, then return here." :
            "On a trusted device, open Connected computers. Compare this phrase before approving the browser.",
          el("div", "command", el("code", "", client.signIn.phrase)),
          el("small", "", "Waiting for approval…"), exit());
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401 || error.status === 403) {
        stop();
        return gate("Access ended", "Sign in again to check this browser’s access.", retry(), exit());
      }
      if (!active()) gate("Can’t reach Connect", "Check your connection. We’ll keep trying.", exit());
    }
    if (!signal.aborted) timer = setTimeout(() => watch(client), hosts.size ? 5000 : 2000);
  }

  async function start() {
    try {
      if (!isSecureContext || !crypto.subtle || !globalThis.indexedDB) {
        return gate("Secure storage unavailable", "Open this page over HTTPS and allow website data in your browser.");
      }
      const token = sessionStorage.getItem("connect-session");
      sessionStorage.removeItem("connect-session");
      if (!token) return location.replace("/login");
      window.addEventListener("pagehide", stop, { once: true });
      const tabs = new BroadcastChannel("nostreka.sign-out");
      signal.addEventListener("abort", () => tabs.close());
      tabs.onmessage = () => {
        stop();
        gate("Disconnected", "Sign in to continue your conversations.", button("Sign in", () => location.reload(), "primary"));
      };
      const client = await navigator.locks.request("nostreka.connect", { signal }, () => device(token, signal));
      if (signal.aborted) return;
      saved = restore(client.id);
      // Safari can resume a suspended tab without a new page load. Keep the
      // view covered until Connect confirms the session or Clerk renews it.
      document.addEventListener("visibilitychange", async () => {
        document.documentElement.hidden = true;
        if (document.hidden) return;
        try {
          await check(client.id, token, signal);
          if (!document.hidden) document.documentElement.hidden = false;
        } catch {
          if (signal.aborted) return;
          stop();
          location.replace("/login");
        }
      }, { signal });
      await watch(client);
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 403) {
        return gate("Different account", "Sign in with the account that approved this browser.", exit());
      }
      if (error.status === 410) {
        return gate("Approval ended", "Pair this browser again to open your conversations.",
          button("Pair again", () => location.reload(), "primary"), exit());
      }
      gate("Couldn’t open Nostreka AI", "Check your connection and allow website data, then sign in again.", retry(), exit());
    }
  }
  return { start, post, target, leave, unavailable };
}

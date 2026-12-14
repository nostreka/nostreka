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
  let saved, opening, timer, waitForHome;

  function stop() {
    controller.abort();
    clearTimeout(timer);
    clearTimeout(waitForHome);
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

  function grants(service) {
    return [...hosts.values()].filter(h => h.route.service === service);
  }

  function navigation() {
    const executors = grants("host");
    const homes = grants("tet");
    const home = homes.length === 1 && homes[0].nav ? homes[0] : null;
    const homeId = home?.nav.homeId;
    const contacts = home?.nav.contacts ?? [];
    const linked = new Set(contacts.map(c => c.ref.threadId));
    const environments = [], threads = [];
    for (const host of executors) {
      if (!host.nav) continue;
      for (const row of host.nav.environments) {
        environments.push(host.request ? row : { ...row, ready: false });
      }
      threads.push(...host.nav.threads.filter(row => row.environmentId !== homeId || !linked.has(row.threadId)));
    }
    return { environments, threads, home: !!home, homeId, contacts, split: home?.route.host, unread: home?.nav.unread,
      defaultEnvironmentId: executors.length === 1 ? environments[0]?.environmentId ?? null : null };
  }

  function executor(environmentId) {
    const matches = grants("host").filter(h => h.nav?.environments.some(e => e.environmentId === environmentId));
    if (matches.length !== 1) throw failure(403, "Host access is unavailable.");
    if (!matches[0].request) throw offline();
    return matches[0];
  }

  function target(route) {
    const nav = navigation();
    if (route.mode === "spaces" || (route.originRef && (route.mode !== "tet" || route.originRef.source !== "tet"))) {
      throw failure(403, "Only the Tet contact is available.");
    }
    if (route.mode === "tet") {
      if (!nav.homeId || (route.environmentId && route.environmentId !== nav.homeId) ||
          (route.contact && route.contact !== nav.split)) throw failure(503, "Tet’s home is offline.");
      route.environmentId = nav.homeId;
      route.contact = route.operator = nav.split;
      return;
    }
    route.environmentId ??= nav.defaultEnvironmentId;
    if (!route.environmentId) throw offline();
    const host = executor(route.environmentId);
    if (route.operator && route.operator !== host.route.host) throw offline();
    route.operator = host.route.host;
  }

  async function post(action, data, signal) {
    const { operator, contact, ...body } = data;
    const view = views.get(data.id);
    const host = action === "open" ? grants(body.mode === "tet" ? "tet" : "host").find(h => h.route.host === operator) : view?.host;
    if (!host?.request) throw action === "poll" ? ended() : offline();
    if (view) body.id = view.id;
    if (action === "close") views.delete(data.id);
    const request = host.request;
    const ref = action === "call" && body.method === "reference" && body.params.ref;
    const link = ref?.source === "seszat" && ref.fileId === undefined;
    let value;
    try {
      // Old links retain the original Seszat IDs. The home checks only its contact and archive.
      if (!link || host.route.service === "tet") value = await request(action, body, signal);
    } catch (error) {
      if (error.status === 401 || (action === "poll" && error.status === 403)) revoke(host);
      if (!link || error.status !== 404) throw error;
    }
    if (link && !value) {
      if (views.get(data.id) !== view) throw ended();
      const owner = executor(ref.environmentId);
      const resolve = owner.request;
      value = await resolve("resolve", { ref }, signal);
      if (owner.request !== resolve) throw ended();
    }
    if (link && views.get(data.id) !== view) throw ended();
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
    if (nav.home || nav.environments.some(row => row.ready)) {
      if (!nav.home && !saved.operator && waitForHome !== null && grants("tet").length) {
        waitForHome ??= setTimeout(() => { waitForHome = null; refresh(); }, 2000);
        return;
      }
      const initial = nav.home ? { mode: "tet" } : {};
      opening = open(saved.operator ? saved : initial).catch(() => {
        if (signal.aborted || active()) return;
        gate("Conversation unavailable", "We’ll keep trying. Your draft stays on this device.",
          button("Open available conversations", () => { saved = {}; refresh(); }, "primary"), exit());
      }).finally(() => { opening = null; });
    } else if (hosts.size) {
      gate("Waiting for your computers", "Your conversations will open when a computer comes online.", exit());
    } else {
      gate("No access yet", "Give this browser access to Tet or a host in Connected computers or your manager terminal.", exit());
    }
  }

  function selected(host) {
    const route = active()?.route;
    return route?.operator === host.route.host && (route.mode === "tet" ? "tet" : "host") === host.route.service;
  }

  function revoke(host) {
    if (hosts.get(host.route.id) !== host) return;
    hosts.delete(host.route.id);
    host.channel?.close();
    if (selected(host)) {
      saved = {};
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
        if (host.route.service === "tet") host.nav = null;
        for (const [id, view] of views) {
          if (view.host === host) views.delete(id);
        }
        if (signal.aborted || !hosts.has(host.route.id)) return;
        if (code === 4003) revoke(host);
        else if (code === 4009 && !active()) {
          gate("Already open", "Close the other tab to continue here.", retry(), exit());
        } else refresh();
      },
    });
  }

  function sync(routes) {
    const granted = routes.filter(r => r.service === "host" || r.service === "tet");
    for (const host of hosts.values()) {
      if (!granted.some(r => r.id === host.route.id)) revoke(host);
    }
    for (const route of granted) {
      const host = hosts.get(route.id) ?? { route };
      hosts.set(route.id, host);
      if (!host.channel) connect(host);
      else if (!selected(host)) void readNavigation(host);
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
          first ? "Use Connected computers in Nostreka or run the command below in a private owner terminal outside the work host account." :
            "Compare these words and digits in Connected computers or your manager terminal before approving this browser.",
          el("div", "command", el("code", "", first
            ? "nostreka-ai connect manage --origin " + location.origin : client.signIn.phrase)),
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
        return gate("Access restricted", "Sign in with the account allowed to use this browser and server.", exit());
      }
      if (error.status === 410) {
        return gate("Approval ended", "Pair this browser again to open your conversations.",
          button("Pair again", () => location.reload(), "primary"), exit());
      }
      gate("Couldn’t open Nostreka AI", "Check your connection and allow website data, then sign in again.", retry(), exit());
    }
  }
  return { start, post, target, leave, unavailable, navigation };
}

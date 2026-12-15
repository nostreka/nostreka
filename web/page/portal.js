// SPDX-License-Identifier: MPL-2.0
import { device } from "./device.js";
import { connectRoute } from "./transport.mjs";
import { button, t } from "./ui.js";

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

export function connectPortal({ gate, resetView, renderNav, open, active, restore, forget, pause }) {
  const hosts = new Map();
  const views = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  let client, saved, opening, timer, waitForHome;
  let revision = 0, seeded = false, navPolledAt = 0;

  function disconnect() {
    ++revision;
    seeded = false;
    clearTimeout(timer);
    clearTimeout(waitForHome);
    waitForHome = opening = null;
    const previous = [...hosts.values()];
    hosts.clear();
    views.clear();
    resetView();
    for (const host of previous) {
      host.request = null;
      host.channel?.close();
    }
  }
  function suspend() {
    if (signal.aborted) return;
    document.documentElement.hidden = true;
    saved = active()?.route ?? saved;
    pause();
    disconnect();
    if (!document.hidden) timer = setTimeout(watch, 0);
  }
  function stop() {
    controller.abort();
    disconnect();
  }
  function end() {
    if (signal.aborted) return;
    document.documentElement.hidden = true;
    stop();
    if (client) forget();
    location.replace("/login");
  }
  function leave() {
    client?.logout();
    sessionStorage.setItem("connect-sign-out", "1");
    end();
  }
  const exit = () => button(t("Sign out", "Wyloguj się"), leave);
  const retry = () => button(t("Try again", "Spróbuj ponownie"), () => location.reload(), "primary");
  const available = () => button(t("Open available conversations", "Otwórz dostępne rozmowy"), () => {
    if (opening) resetView();
    forgetSaved();
    refresh();
  }, "primary");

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
      route.grant = grants("tet")[0].route.grant;
      return;
    }
    route.environmentId ??= nav.defaultEnvironmentId;
    if (!route.environmentId) throw offline();
    const host = executor(route.environmentId);
    if (route.operator && route.operator !== host.route.host) throw offline();
    route.operator = host.route.host;
    route.grant = host.route.grant;
  }

  // The host and the contact can live on different computers. Ask each
  // current grant directly and discard replies from any replaced channel.
  async function search({ query, spaceId }, signal) {
    const nav = navigation();
    const sources = [...grants("host"), ...(nav.home ? grants("tet") : [])];
    const deadline = AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]);
    const results = await Promise.all(sources.map(async host => {
      const request = host.request;
      if (!request || !host.nav) return;
      try {
        const value = await request("search", { query, spaceId }, deadline);
        return { host, request, value };
      } catch (error) {
        if (error.status === 401 && host.request === request) revoke(host);
      }
    }));
    signal?.throwIfAborted();
    const current = navigation();
    const visible = new Set(current.threads.map(row => JSON.stringify([row.environmentId, row.threadId])));
    let partial = !current.home && !!grants("tet").length;
    const hits = [];
    for (const result of results) {
      if (!result || result.host.request !== result.request) { partial = true; continue; }
      const { host, value } = result;
      partial ||= !!value.partial;
      for (const hit of value.hits) {
        const { environmentId, threadId } = hit.ref;
        if (host.route.service === "tet") {
          if (current.split === host.route.host && hit.contact) hits.push(hit);
        } else if (!hit.contact && hit.ref.source === "seszat" &&
            host.nav.threads.some(row => row.threadId === threadId && row.environmentId === environmentId) &&
            visible.has(JSON.stringify([environmentId, threadId]))) hits.push(hit);
      }
    }
    return { hits, partial };
  }

  async function post(action, data, signal) {
    const { operator, contact, grant, ...body } = data;
    const view = views.get(data.id);
    if (action === "search" || action === "resolve") {
      if (!view) throw ended();
      let value;
      if (action === "search") value = await search(body, signal);
      else {
        const source = contact ? grants("tet").find(h => h.route.host === navigation().split) : executor(body.ref.environmentId);
        if (!source?.request) throw ended();
        const request = source.request;
        value = await request("resolve", { ref: body.ref, spaceId: body.spaceId, contact }, signal);
        if (source.request !== request || (contact && !value.contact)) throw ended();
      }
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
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

  function forgetSaved() {
    saved = {};
    if (!active()) {
      opening = null;
      pause();
    }
  }

  function unavailable(view) {
    if (view !== active()) return;
    resetView();
    forgetSaved();
    refresh();
  }

  // Only restore a disconnected view if the reader isn't switching to a different one.
  function reconnect() {
    const view = active();
    if (!view || [...hosts.values()].some(host => selected(host) && host.request)) return false;
    saved = view.route;
    resetView();
    refresh();
    return true;
  }

  function refresh() {
    if (signal.aborted) return;
    const nav = navigation();
    if (active()) return renderNav(nav);
    if (opening) return;
    // A different service can finish connecting before the one that owns the saved conversation.
    const owner = saved.operator && [...hosts.values()].find(host => selected(host, saved));
    if (saved.operator && !owner) forgetSaved();
    const ready = nav.home || nav.environments.some(row => row.ready);
    if (owner && (!owner.request || !owner.nav)) {
      return gate(t("Waiting for your computer", "Czekam na połączenie z komputerem"),
        t("Your conversation will open when it connects. Your draft stays in this tab.",
          "Rozmowa otworzy się po połączeniu. Szkic zostaje w tej karcie."), ...(ready ? [available()] : []), exit());
    }
    if (ready) {
      if (!nav.home && !saved.operator && waitForHome !== null && grants("tet").length) {
        waitForHome ??= setTimeout(() => { waitForHome = null; refresh(); }, 2000);
        return;
      }
      const initial = nav.home ? { mode: "tet" } : {};
      const request = opening = open(saved.operator ? saved : initial).catch(() => {
        if (opening !== request || signal.aborted || active()) return;
        gate(t("Conversation unavailable", "Rozmowa niedostępna"),
          t("We’ll keep trying. Your draft stays in this tab.", "Spróbujemy ponownie. Szkic zostaje w tej karcie."),
          available(), exit());
      }).finally(() => { if (opening === request) opening = null; });
    } else if (hosts.size) {
      gate(t("Waiting for your computers", "Czekam na połączenie z komputerami"),
        t("Your conversations will open when a computer comes online.",
          "Rozmowy otworzą się, gdy któryś z komputerów będzie dostępny."), exit());
    } else {
      gate(t("No services connected", "Brak podłączonych usług"),
        t("Use a trusted device to grant Web access to Tet or a computer for this account. For first-time setup, open /web-access.",
          "Na zaufanym urządzeniu przyznaj temu kontu dostęp przez WWW do Teta lub komputera. Przy pierwszej konfiguracji otwórz /web-access."), exit());
    }
  }

  function selected(host, route = active()?.route) {
    return route?.operator === host.route.host && route.grant === host.route.grant &&
      (route.mode === "tet" ? "tet" : "host") === host.route.service;
  }

  function revoke(host, notify = true) {
    if (hosts.get(host.route.id) !== host) return;
    hosts.delete(host.route.id);
    forget(host.route.grant);
    if (saved?.grant === host.route.grant) forgetSaved();
    host.request = null;
    host.channel?.close();
    if (selected(host)) {
      saved = {};
      resetView();
    }
    if (notify) refresh();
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
        if (hosts.get(host.route.id) !== host) return channel.close();
        host.request = exchange(channel);
        void readNavigation(host);
      },
      onclose(code) {
        host.channel = host.request = null;
        if (host.route.service === "tet") host.nav = null;
        for (const [id, view] of views) {
          if (view.host === host) views.delete(id);
        }
        if (signal.aborted || hosts.get(host.route.id) !== host) return;
        if (selected(host, active()?.route ?? saved)) {
          host.nav = null;
          opening = null;
        }
        if (code === 4003) client.suspend();
        else if (code === 4009 && !active()) {
          gate(t("Already open", "Nostreka AI jest już otwarta"),
            t("Close the other tab to continue here.", "Zamknij drugą kartę, żeby kontynuować tutaj."), retry(), exit());
        } else refresh();
      },
    });
  }

  function sync(routes, pollNav = false) {
    const granted = routes.filter(r => r.service === "host" || r.service === "tet");
    for (const host of hosts.values()) {
      if (!granted.some(r => r.id === host.route.id && r.grant === host.route.grant)) revoke(host, false);
    }
    for (const route of granted) {
      const host = hosts.get(route.id) ?? { route };
      hosts.set(route.id, host);
      if (!host.channel) connect(host);
      else if (pollNav && !selected(host)) void readNavigation(host);
    }
    refresh();
  }

  async function watch() {
    clearTimeout(timer);
    const current = ++revision;
    let delayMs = hosts.size ? 5000 : 2000;
    try {
      const status = await client.status(seeded);
      if (signal.aborted || current !== revision) return;
      if (client.expires <= Date.now()) return client.suspend();
      const now = Date.now();
      const pollNav = !seeded || !status.unchanged || now - navPolledAt >= 30_000;
      if (!status.unchanged || !seeded) {
        const routes = await client.routes(status).catch(() => { if (current === revision) end(); });
        if (signal.aborted || current !== revision) return;
        sync(routes, pollNav);
      } else if (pollNav) {
        for (const host of hosts.values()) if (host.channel && !selected(host)) void readNavigation(host);
      }
      if (pollNav) navPolledAt = now;
      seeded = true;
      document.documentElement.hidden = document.hidden;
      if (status.version !== undefined && (status.unchanged || client.expires - Date.now() > 26000)) delayMs = 0;
    } catch (error) {
      seeded = false;
      if (signal.aborted || current !== revision) return;
      if (error.status === 401 || error.status === 403) return end();
      if (!active()) gate(t("Can’t reach Connect", "Brak połączenia z Connect"),
        t("Check your connection. We’ll keep trying.", "Sprawdź połączenie z siecią. Spróbujemy ponownie."), exit());
    }
    timer = setTimeout(watch, delayMs);
  }

  async function start() {
    try {
      if (!isSecureContext || !crypto.subtle) {
        return gate(t("Secure connection required", "Wymagane bezpieczne połączenie"),
          t("Open this page over HTTPS.", "Otwórz tę stronę przez HTTPS."));
      }
      const token = sessionStorage.getItem("connect-session");
      sessionStorage.removeItem("connect-session");
      if (!token) return end();
      window.addEventListener("pagehide", stop, { once: true });
      const tabs = new BroadcastChannel("nostreka.sign-out");
      signal.addEventListener("abort", () => tabs.close(), { once: true });
      tabs.onmessage = end;
      client = await device(token, signal, end, suspend);
      if (signal.aborted) return;
      saved = restore(client.id);
      // Never reveal a suspended tab until both account and grants are current.
      document.addEventListener("visibilitychange", () => {
        document.documentElement.hidden = true;
        seeded = false;
        ++revision;
        clearTimeout(timer);
        if (!document.hidden) void watch();
      }, { signal });
      await watch();
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) return end();
      if (error.status === 403) {
        return gate(t("Access restricted", "Brak dostępu"),
          t("Sign in with the account allowed to use this browser and server.",
            "Zaloguj się na konto z dostępem do tej przeglądarki i serwera."), exit());
      }
      gate(t("Couldn’t open Nostreka AI", "Nie udało się otworzyć Nostreki AI"),
        t("Check your connection, then sign in again.", "Sprawdź połączenie z siecią i zaloguj się ponownie."), retry(), exit());
    }
  }
  return { start, post, target, leave, unavailable, reconnect, navigation };
}
